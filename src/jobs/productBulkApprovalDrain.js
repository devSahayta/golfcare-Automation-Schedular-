// src/jobs/productBulkApprovalDrain.js
//
// Works through dashboard "approve all / approve selected" runs
// (ProductBulkApproval rows, created by golfcare-backend's
// productImportController.js createBulkApproval). Approving one draft is a
// few Shopify calls plus DB writes, so a run of hundreds takes far longer
// than a Vercel request may last — that's why it happens here.
//
// One draft at a time, in the order the run snapshotted them, writing
// progress back to the row after each one so the dashboard's progress bar
// survives a reload. processedCount is also the resume point: if the
// scheduler restarts (e.g. a Render redeploy) mid-run, the next tick picks
// the RUNNING row back up from there. A draft that was published but not
// yet counted when the process died is still PENDING (the DB update comes
// after the Shopify call), so it's simply approved again — setting a
// product active twice is harmless.
//
// Drafts someone approved/rejected by hand while the run was going are
// counted as skipped, not failed. Staff can cancel: the run stops before
// the next draft; anything already approved stays live.

const cron = require("node-cron");
const { prisma } = require("../lib/prisma");
const { approveAndPublish } = require("../services/productDraftApproval");

// Between drafts — each approval is ~4 Shopify calls, and Shopify allows
// ~2/sec; the client also retries 429s, this just keeps us clear of them.
const PACE_MS = Number(process.env.PRODUCT_BULK_APPROVAL_PACE_MS || 700);
const MAX_FAILURES_KEPT = 200;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function claimNextRun() {
  // A RUNNING row with no live worker means this process restarted mid-run.
  const running = await prisma.productBulkApproval.findFirst({
    where: { status: "RUNNING" },
    orderBy: { createdAt: "asc" },
  });
  if (running) return running;

  const queued = await prisma.productBulkApproval.findFirst({
    where: { status: "QUEUED" },
    orderBy: { createdAt: "asc" },
  });
  if (!queued) return null;
  const now = new Date();
  const { count } = await prisma.productBulkApproval.updateMany({
    where: { id: queued.id, status: "QUEUED" },
    data: { status: "RUNNING", startedAt: now, heartbeatAt: now },
  });
  if (count === 0) return null; // cancelled in the meantime
  return prisma.productBulkApproval.findUnique({ where: { id: queued.id } });
}

async function approveOne(run, draftId) {
  try {
    const { linkError } = await approveAndPublish(draftId, {
      approvedVia: "DASHBOARD",
      decidedBy: run.requestedBy,
    });
    return {
      outcome: "approved",
      // Live on Shopify, but margin/GST/cost not linked — worth listing.
      note: linkError ? `Published, but linking the supplier failed: ${linkError}` : null,
    };
  } catch (err) {
    if (err.status === 404) return { outcome: "skipped" };
    if (err.status === 409) {
      // Approved by this run just before a restart, or decided by someone else?
      const d = await prisma.productDraft.findUnique({
        where: { id: draftId },
        select: { approvalStatus: true, decidedBy: true, decidedAt: true },
      });
      const ours =
        d?.approvalStatus === "APPROVED" &&
        d.decidedBy === run.requestedBy &&
        run.startedAt &&
        d.decidedAt >= run.startedAt;
      return { outcome: ours ? "approved" : "skipped" };
    }
    const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    return { outcome: "failed", error: String(detail).slice(0, 500) };
  }
}

async function processRun(run) {
  const failures = Array.isArray(run.failures) ? [...run.failures] : [];
  let { processedCount, approvedCount, skippedCount, failedCount } = run;
  console.log(`[job] bulk approval ${run.id}: ${processedCount}/${run.totalCount} done, continuing`);

  while (processedCount < run.draftIds.length) {
    const fresh = await prisma.productBulkApproval.findUnique({
      where: { id: run.id },
      select: { cancelRequested: true, status: true },
    });
    if (!fresh || fresh.status !== "RUNNING") return; // cancelled while queued / removed
    if (fresh.cancelRequested) {
      await prisma.productBulkApproval.update({
        where: { id: run.id },
        data: { status: "CANCELLED", finishedAt: new Date() },
      });
      console.log(`[job] bulk approval ${run.id}: cancelled at ${processedCount}/${run.totalCount}`);
      return;
    }

    const draftId = run.draftIds[processedCount];
    const result = await approveOne(run, draftId);
    if (result.outcome === "approved") approvedCount++;
    else if (result.outcome === "skipped") skippedCount++;
    else failedCount++;

    if ((result.outcome === "failed" || result.note) && failures.length < MAX_FAILURES_KEPT) {
      const d = await prisma.productDraft.findUnique({ where: { id: draftId }, select: { rawPayload: true } });
      failures.push({
        draftId,
        title: d?.rawPayload?.title || null,
        error: result.error || result.note,
        published: result.outcome === "approved",
      });
    }

    processedCount++;
    await prisma.productBulkApproval.update({
      where: { id: run.id },
      data: { processedCount, approvedCount, skippedCount, failedCount, failures, heartbeatAt: new Date() },
    });
    if (processedCount < run.draftIds.length) await wait(PACE_MS);
  }

  await prisma.productBulkApproval.update({
    where: { id: run.id },
    data: { status: "DONE", finishedAt: new Date(), heartbeatAt: new Date() },
  });
  console.log(
    `[job] bulk approval ${run.id} done: ${approvedCount} approved, ${skippedCount} skipped, ${failedCount} failed`,
  );
}

async function drainBulkApprovals() {
  for (;;) {
    const run = await claimNextRun();
    if (!run) return;
    await processRun(run);
    const after = await prisma.productBulkApproval.findUnique({ where: { id: run.id }, select: { status: true } });
    if (after?.status === "RUNNING") return; // didn't finish (shouldn't happen) — retry next tick
  }
}

let isRunning = false;

function registerProductBulkApprovalDrainJob() {
  // Every 10 seconds, so "Approve all" starts almost straight away. A run
  // keeps this tick busy until it finishes; isRunning stops overlap.
  cron.schedule("*/10 * * * * *", async () => {
    if (isRunning) return;
    isRunning = true;
    try {
      await drainBulkApprovals();
    } catch (err) {
      // e.g. the DB was briefly unreachable — the run stays RUNNING and the
      // next tick resumes it from processedCount.
      console.error("[job] bulk approval drain failed:", err.message);
      await prisma.productBulkApproval
        .updateMany({ where: { status: "RUNNING" }, data: { lastError: String(err.message).slice(0, 500) } })
        .catch(() => {});
    } finally {
      isRunning = false;
    }
  });
}

module.exports = { registerProductBulkApprovalDrainJob, drainBulkApprovals };
