// src/jobs/productImportDrain.js
//
// Drains ProductImportItem rows queued by golfcare-backend's
// start_bulk_product_import tool (supplierAgentTools.js) — a supplier
// sending a large new-product catalog/price list (hundreds of items) in
// one WhatsApp message can't be processed inline during that chat turn:
// each item potentially needs a Claude web-search research call plus
// 2-3 real Shopify Admin API calls, which would blow well past a Vercel
// function's timeout and Shopify's ~2 req/sec rate limit if attempted in
// one request. This job does the same per-item work
// (findExistingCatalogMatch -> researchProductSpecs -> createDraftProduct
// -> ProductDraft) gradually, from a process with no request-timeout
// ceiling — same isRunning-guard + small-batch + sequential-paced pattern
// as shopifySyncQueueDrain.js, for the same reason (pacing by item, not
// bounded concurrency, since each item itself is several sequential API
// calls, not one).
//
// Approval emails are NOT sent per item (hundreds would flood the staff
// inbox, same reasoning as the backend's SUPPLIER_BULK_NEW_PRODUCT_LIMIT
// cap on the one-by-one flow) — one digest email per finished batch
// instead, listing every drafted item's individual review link (there's
// no bulk-review frontend yet, so the link list is the only way to
// actually approve them until that's built).

const cron = require("node-cron");
const crypto = require("crypto");
const axios = require("axios");
const { prisma } = require("../lib/prisma");
const { setAvailability, ttlHoursForSupplier } = require("../services/availabilityService");
const { findExistingCatalogMatch, findPendingDraftMatch } = require("../lib/productCatalogMatch");
const { broadTagFor } = require("../lib/shopifyTaxonomy");
const { researchProductSpecs } = require("../lib/claude/researchProductSpecs");
const { extractBulkCatalogItems, computeCost, EXTRACT_MODEL } = require("../lib/claude/extractBulkCatalogItems");
const { normalizeBrand } = require("../lib/brandNormalizer");
const { extractPdfPagesWithImages, isPdf } = require("../lib/pdfImageExtractor");
const { extractXlsxRows, isXlsx } = require("../lib/xlsxRowExtractor");
const { extractDocxFullText, isDocx } = require("../lib/docxTextExtractor");
const { uploadDocumentImage } = require("../lib/supabaseStorage");
const { rehostImage } = require("../lib/rehostImage");
const { createDraftProduct, addVariantImage } = require("../lib/shopify");
const { updateInventoryItemCost, setInitialStockQuantity } = require("../lib/shopifyInventory");
const { computeCostPrice } = require("../lib/pricingCalculator");
const { sendBulkImportDigestEmail } = require("../lib/email/sendBulkImportDigestEmail");
const { sendBulkImportCompletionMessage } = require("../lib/sendBulkImportCompletionMessage");

const BATCH_SIZE = Number(process.env.PRODUCT_IMPORT_BATCH_SIZE || 5);
const PACE_MS = Number(process.env.PRODUCT_IMPORT_PACE_MS || 2000);
const TOKEN_EXPIRY_DAYS = Number(process.env.PRODUCT_DRAFT_TOKEN_EXPIRY_DAYS || 7);
// Sane upper bound on one document's extraction — a guard against a
// garbled/duplicated extraction producing an absurd item count, not a
// real business limit.
const MAX_ITEMS_PER_BATCH = Number(process.env.BULK_PRODUCT_IMPORT_MAX_ITEMS || 1000);

function normalizeRateKey(s) {
  return (s || "").toLowerCase().trim();
}

// true if ruleVal doesn't filter on this dimension, or if it fuzzily
// matches itemVal. False (never a match) when the rule DOES filter on
// this dimension but the item's own value is unknown (null) — a rule
// should never apply to something it can't actually confirm.
function fuzzyFieldMatch(ruleVal, itemVal) {
  if (!ruleVal) return true;
  if (!itemVal) return false;
  const a = normalizeRateKey(ruleVal);
  const b = normalizeRateKey(itemVal);
  return a === b || a.includes(b) || b.includes(a);
}

// Resolves one extracted item's margin/GST against the batch's rateRules
// — the supplier's actual given rates, never a guess (see
// start_bulk_product_import's tool description, backend repo). Picks the
// MOST SPECIFIC matching rule (brand+category beats either alone beats
// a bare default with neither set); returns null if nothing matches, in
// which case the caller marks the item NEEDS_RATE instead of drafting it
// with an invented number.
function resolveRate(rateRules, item) {
  const rules = Array.isArray(rateRules) ? rateRules : [];
  let best = null;
  let bestSpecificity = -1;
  for (const rule of rules) {
    if (!fuzzyFieldMatch(rule.brand, item.brand)) continue;
    if (!fuzzyFieldMatch(rule.category, item.category)) continue;
    const specificity = (rule.brand ? 1 : 0) + (rule.category ? 1 : 0);
    if (specificity > bestSpecificity) {
      best = rule;
      bestSpecificity = specificity;
    }
  }
  return best ? { marginPercent: best.marginPercent, gstPercent: best.gstPercent } : null;
}

// Pulls the original PDF's embedded product photos + per-page text
// (pdfImageExtractor.js) out of its already-downloaded bytes (see
// extractPendingBatch, which downloads sourceMediaUrl once and sniffs its
// format before calling this), uploading each DISTINCT image exactly once
// (by content hash — a repeated logo/banner across many pages shouldn't
// become many uploads) to Supabase Storage. Images are renumbered with a
// GLOBALLY unique index across the whole document before being handed to
// extractBulkCatalogItems — a per-page-local index (0, 1, 2...) would
// collide across pages once several pages' images land in the same Claude
// call (page-batched, see PAGES_PER_SEGMENT), so there'd be no way to tell
// "page 1's image 0" from "page 4's image 0" apart when resolving
// documentImageIndex back to a real URL afterward.
async function extractPagesWithUploadedImages(batch, pdfBuffer) {
  const { pages, skippedNonJpegImageCount } = await extractPdfPagesWithImages(pdfBuffer);

  const hashToGlobalIndex = new Map();
  const globalIndexToUrl = new Map();
  let nextGlobalIndex = 0;
  const pagesForExtraction = [];

  for (const page of pages) {
    const renumberedImages = [];
    for (const img of page.images) {
      let globalIndex = hashToGlobalIndex.get(img.contentHash);
      if (globalIndex === undefined) {
        globalIndex = nextGlobalIndex++;
        hashToGlobalIndex.set(img.contentHash, globalIndex);
        const url = await uploadDocumentImage(img.bytes, `batch-${batch.id}-img-${globalIndex}.jpg`);
        globalIndexToUrl.set(globalIndex, url);
      }
      renumberedImages.push({ index: globalIndex, mimeType: img.mimeType, bytes: img.bytes });
    }
    pagesForExtraction.push({
      pageNumber: page.pageNumber,
      text: page.text,
      images: renumberedImages,
      skippedNonJpeg: page.skippedNonJpeg || 0,
    });
  }

  if (skippedNonJpegImageCount > 0) {
    console.log(
      `[job] productImportDrain: batch ${batch.id} had ${skippedNonJpegImageCount} non-JPEG embedded image(s) that couldn't be extracted (v1 is JPEG/DCTDecode only).`,
    );
  }

  return { pagesForExtraction, globalIndexToUrl };
}

// A variant whose SKU exactly matches a supplier correction gets the
// supplier's price, whatever the extractor read off the document. Only
// exact SKU matches — a correction given by product name is left to the
// extractor's own prompt (buildCorrectionsNote), since name matching here
// could hit the wrong product.
function applyPriceCorrections(variants, corrections) {
  const bySku = new Map(
    (Array.isArray(corrections) ? corrections : [])
      .filter((c) => c && c.skuOrName && Number(c.mrp) > 0)
      .map((c) => [String(c.skuOrName).trim().toLowerCase(), Number(c.mrp)]),
  );
  if (bySku.size === 0) return variants;
  return variants.map((v) => {
    const mrp = v.sku ? bySku.get(String(v.sku).trim().toLowerCase()) : undefined;
    return mrp ? { ...v, mrp } : v;
  });
}

// Turns ONE unit-batch's (a row-batch, page-batch, or text-segment) raw
// extracted items into real ProductImportItem rows and advances the
// batch's running counters — called incrementally, once per unit-batch, as
// extractBulkCatalogItems produces them (see its onUnitComplete param),
// instead of once for the whole document at the very end. This is the
// actual fix for a worker restart losing everything: confirmed live that a
// 1,352-row real supplier sheet ran for 10+ minutes making real paid
// Claude calls with ZERO rows yet written to the DB, because the old code
// only persisted after extraction of the ENTIRE document finished — a
// restart at any point before that lost 100% of the cost and progress.
// Each call here commits durably the moment it returns, regardless of what
// happens to any later unit.
//
// Each extracted entry is one PRODUCT (possibly several real variants —
// see extractBulkCatalogItems.js), stored as one ProductImportItem row
// with the full variant list in variantOptions, not one row per SKU.
// Top-level sku/mrp mirror the first variant for simple display. Each
// item's margin/GST are resolved against the batch's rateRules here, once
// — nothing downstream (processItem, etc.) needs to know rates ever varied
// by brand/category, it just reads the already-resolved value off the row.
async function persistExtractedUnit(batch, rawItems, globalIndexToUrl, { inputTokens, outputTokens, unitsProcessed, totalItemsSoFar }) {
  // Resolve each variant's documentImageIndex (meaningless outside this
  // function — a global index into globalIndexToUrl, nothing else knows
  // what to do with it) into a real documentImageUrl, or null when there
  // wasn't a confident match (text-only paths: always null here, same as
  // every variant always has been until this feature existed).
  const items = rawItems.map((it) => ({
    ...it,
    variants: it.variants.map((v) => ({
      value: v.value,
      sku: v.sku,
      mrp: v.mrp,
      quantity: v.quantity ?? null,
      documentImageUrl: v.documentImageIndex != null ? globalIndexToUrl.get(v.documentImageIndex) || null : null,
    })),
  }));

  // Logged for every batch. conversationId is null for a batch staff
  // uploaded from the dashboard — the cost is keyed by productImportBatchId.
  try {
    const cost = computeCost({ inputTokens, outputTokens });
    await prisma.agentUsage.create({
      data: {
        conversationId: batch.conversationId || null,
        productImportBatchId: batch.id,
        agentName: "SUPPLIER_BULK_IMPORT",
        model: EXTRACT_MODEL,
        inputTokens,
        outputTokens,
        costUsd: cost.usd,
        costInr: cost.inr,
        toolCallCount: 1,
        outcome: items.length > 0 ? "extracted" : "no_items_found",
      },
    });
  } catch (err) {
    console.error(`[job] productImportDrain: AgentUsage log failed for batch ${batch.id} extraction:`, err.message);
  }

  const supplierBrands = batch.Supplier?.brands || [];
  // MAX_ITEMS_PER_BATCH is a running budget across every incremental call
  // for this batch, not a per-call limit — same overall cap as before,
  // just enforced cumulatively instead of in one slice at the end.
  const remainingBudget = Math.max(0, MAX_ITEMS_PER_BATCH - totalItemsSoFar);
  const cleanItems = items
    .filter((i) => Array.isArray(i.variants) && i.variants.length > 0)
    .slice(0, remainingBudget)
    .map((i) => {
      i.variants = applyPriceCorrections(i.variants, batch.supplierCorrections);
      // Brand authorization takes priority over rate-resolution — no point
      // resolving a margin/GST rate for an item that's going to be held
      // back regardless. A supplier should only ever draft brands on their
      // own Supplier.brands list; an unidentified brand is treated the
      // same as a disallowed one (never assume it's fine just because we
      // can't tell).
      //
      // The document itself doesn't always name a brand per item — a
      // supplier's own single-brand catalog can just list product names
      // ("Fineline Polo") with no brand column at all. batch.defaultBrand
      // is what the supplier told the live agent covers the whole document
      // in that case (see start_bulk_product_import, backend repo) — only
      // used when extraction found nothing on the page itself, never
      // overriding a brand the document actually states.
      //
      // normalizeBrand maps the supplier's own shorthand/spelling ("FJ",
      // "BAGBOY", "Callaway Golf") onto the exact name on their allowed
      // list before the exact-match check below — see brandNormalizer.js.
      const brand = normalizeBrand(i.brand || batch.defaultBrand, supplierBrands);
      const brandAllowed = brand && supplierBrands.some((b) => b.toLowerCase() === brand.toLowerCase());
      const rate = brandAllowed ? resolveRate(batch.rateRules, { ...i, brand }) : null;

      let status = "PENDING";
      let errorMessage = null;
      if (!brandAllowed) {
        status = "NEEDS_BRAND_REVIEW";
        errorMessage = brand
          ? `Brand "${brand}" is not in this supplier's allowed brands list.`
          : "No brand could be identified for this item.";
      } else if (!rate) {
        status = "NEEDS_RATE";
        errorMessage = "No margin/GST rate rule matched this item's brand/category.";
      }

      return {
        batchId: batch.id,
        title: i.title,
        sku: i.variants[0].sku || null,
        brand,
        category: i.category || null,
        shopifyProductType: i.productType || null,
        mrp: i.variants[0].mrp,
        marginPercent: rate?.marginPercent ?? null,
        gstPercent: rate?.gstPercent ?? null,
        variantOptionName: i.variantOptionName || null,
        variantOptions: i.variants,
        status,
        errorMessage,
        // NEEDS_RATE/NEEDS_BRAND_REVIEW items are already "done" from the
        // drain loop's perspective (it only ever queries PENDING) —
        // processedAt now marks that explicitly rather than leaving it
        // looking stuck.
        processedAt: status === "PENDING" ? null : new Date(),
      };
    });

  if (cleanItems.length > 0) {
    await prisma.productImportItem.createMany({ data: cleanItems });
  }

  const needsRateCount = cleanItems.filter((i) => i.status === "NEEDS_RATE").length;
  const needsBrandReviewCount = cleanItems.filter((i) => i.status === "NEEDS_BRAND_REVIEW").length;
  await prisma.productImportBatch.update({
    where: { id: batch.id },
    data: {
      totalItems: { increment: cleanItems.length },
      processedItems: { increment: needsRateCount + needsBrandReviewCount },
      needsRateCount: { increment: needsRateCount },
      needsBrandReviewCount: { increment: needsBrandReviewCount },
      extractedUnitCount: { increment: unitsProcessed },
    },
  });

  return cleanItems.length;
}

// Parses one PENDING_EXTRACTION batch's raw document text (and, when
// sourceMediaUrl is set, its real embedded product photos) into real
// ProductImportItem rows, then flips it to PROCESSING so the normal
// draining loop below picks it up exactly like any other batch. One batch
// per tick — a genuinely huge document's extraction (several Claude calls,
// see extractBulkCatalogItems.js) can take a while, and there's no reason
// to block that tick on more than one.
//
// Resumable: batch.extractedUnitCount records how far a PRIOR attempt at
// this same batch already got (persistExtractedUnit advances it as each
// unit-batch completes), so re-picking up a batch that was interrupted
// mid-document (worker restart/deploy/crash) continues from there instead
// of re-extracting (and re-paying for) rows/pages already done.
async function extractPendingBatch() {
  const batch = await prisma.productImportBatch.findFirst({
    where: { status: "PENDING_EXTRACTION" },
    orderBy: { createdAt: "asc" },
    include: { Supplier: true },
  });
  if (!batch) return null;

  let totalItemsSoFar = batch.totalItems;
  let globalIndexToUrl = new Map();
  const startUnitIndex = batch.extractedUnitCount;

  const onUnitComplete = async ({ items: rawItems, inputTokens, outputTokens, unitsProcessed }) => {
    totalItemsSoFar += await persistExtractedUnit(batch, rawItems, globalIndexToUrl, {
      inputTokens,
      outputTokens,
      unitsProcessed,
      totalItemsSoFar,
    });
  };

  // Supplier price corrections from chat (start_bulk_product_import,
  // backend repo) — handed to the extractor so a product with an
  // unreadable printed price isn't dropped, and re-applied by SKU in
  // persistExtractedUnit as a deterministic backstop.
  const corrections = Array.isArray(batch.supplierCorrections) ? batch.supplierCorrections : [];

  try {
    let rawResult;

    // No sourceMediaUrl means this batch predates the feature — falls back
    // to the original text-only path untouched, not a backfill target.
    if (batch.sourceMediaUrl) {
      // Downloaded once, then sniffed by its own magic bytes — not by
      // filename/extension (start_bulk_product_import never stores one) —
      // so the right full-fidelity extraction path is used regardless of
      // attachment type. Re-reading the RAW file here (not
      // batch.rawDocumentText) is the whole point for both formats: that
      // field was already truncated to env.documentExtractMaxChars at
      // message-ingestion time (backend's documentExtractor.js), which a
      // real catalog of any size blows past.
      const sourceRes = await axios.get(batch.sourceMediaUrl, { responseType: "arraybuffer" });
      const sourceBuffer = Buffer.from(sourceRes.data);

      if (isPdf(sourceBuffer)) {
        const prepared = await extractPagesWithUploadedImages(batch, sourceBuffer);
        globalIndexToUrl = prepared.globalIndexToUrl;
        rawResult = await extractBulkCatalogItems({ pages: prepared.pagesForExtraction, corrections, startUnitIndex, onUnitComplete });
      } else if (isDocx(sourceBuffer)) {
        // Checked before isXlsx — .xlsx/.docx/.pptx all share the same
        // zip signature, and isDocx's own word/document.xml check is the
        // specific, unambiguous one; isXlsx only confirms the ABSENCE of
        // that (plus pptx's own marker), so it must run second.
        const fullText = await extractDocxFullText(sourceBuffer);
        rawResult = await extractBulkCatalogItems({ documentText: fullText, corrections, startUnitIndex, onUnitComplete });
      } else if (isXlsx(sourceBuffer)) {
        const { headerLine, rows } = await extractXlsxRows(sourceBuffer);
        rawResult = await extractBulkCatalogItems({ headerLine, rows, corrections, startUnitIndex, onUnitComplete });
      } else {
        // No full-fidelity reader for this format (e.g. a .pptx catalog)
        // — fail loudly into the same extractionError path below rather
        // than silently mis-parsing it as the wrong format.
        throw new Error("Attachment is not a PDF, spreadsheet, or Word document this pipeline can read in full.");
      }
    } else {
      rawResult = await extractBulkCatalogItems({ documentText: batch.rawDocumentText || "", corrections, startUnitIndex, onUnitComplete });
    }

    // Every remaining unit has now been extracted AND persisted
    // (incrementally, via onUnitComplete above) — extractedUnitCount
    // already reflects this through persistExtractedUnit's own increments,
    // but set it explicitly to the real total here too, defensively: a run
    // that started already fully caught up (a stale PENDING_EXTRACTION
    // batch re-picked up after a prior attempt already finished reading
    // the source) processes zero new units, so onUnitComplete never fires
    // to bump it.
    await prisma.productImportBatch.update({
      where: { id: batch.id },
      data: { extractedUnitCount: rawResult.totalUnitCount },
    });

    const freshBatch = await prisma.productImportBatch.findUnique({ where: { id: batch.id } });

    if (freshBatch.totalItems === 0) {
      await prisma.productImportBatch.update({
        where: { id: batch.id },
        data: { status: "DONE", completedAt: new Date(), extractionError: "No priced product rows found in document." },
      });
      return { batchId: batch.id, extracted: 0 };
    }

    await prisma.productImportBatch.update({
      where: { id: batch.id },
      data: { status: "PROCESSING" },
    });
    // No-ops unless EVERY item came back NEEDS_RATE/NEEDS_BRAND_REVIEW
    // (nothing PENDING for the normal drain loop to ever reach this batch
    // through) — see finalizeBatchIfComplete's own comment.
    await finalizeBatchIfComplete(batch.id);
    return { batchId: batch.id, extracted: freshBatch.totalItems, needsRate: freshBatch.needsRateCount };
  } catch (err) {
    console.error(`[job] productImportDrain: extraction failed for batch ${batch.id}:`, err.message);
    // Whatever units completed before this error already persisted via
    // onUnitComplete — extractionError is just a breadcrumb, not a signal
    // that nothing happened. The batch stays PENDING_EXTRACTION, so the
    // next tick resumes from batch.extractedUnitCount, not from scratch.
    await prisma.productImportBatch.update({
      where: { id: batch.id },
      data: { extractionError: String(err.message).slice(0, 500) },
    });
    return { batchId: batch.id, extracted: 0, failed: true };
  }
}

async function mapSequentialPaced(items, delayMs, fn) {
  for (let i = 0; i < items.length; i++) {
    await fn(items[i]);
    if (i < items.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

// One item, start to finish: duplicate-check against the whole catalog
// (not just this supplier's known items — same "might not be new at all"
// reasoning as the backend's create_product_draft), and either link the
// existing product or research + create a real Shopify draft.
async function processItem(item, batch) {
  try {
    // item.variantOptions holds the real variant list (one entry per
    // Shopify variant this product should have) — see
    // extractBulkCatalogItems.js. Falls back to a single implied variant
    // (the item's own top-level sku/mrp) for a row that somehow has none,
    // which shouldn't happen from the extractor but keeps this function
    // from crashing if it ever does.
    const variants = Array.isArray(item.variantOptions) && item.variantOptions.length > 0
      ? item.variantOptions
      : [{ value: null, sku: item.sku, mrp: Number(item.mrp), quantity: null, documentImageUrl: null }];

    // Duplicate-check against the whole catalog, one probe per variant —
    // if ANY variant matches something that already exists, the simplest
    // safe call is to treat the WHOLE product as already-existing rather
    // than trying to split it into "these 2 variants are new, these 2
    // aren't" (that would mean adding variants to an existing live
    // Shopify product, a riskier operation this doesn't attempt). Known
    // simplification — rare in practice (a supplier catalog's items are
    // either all-new or all-already-stocked almost always).
    let catalogMatch = null;
    for (const v of variants) {
      catalogMatch = await findExistingCatalogMatch({
        title: item.title,
        sku: v.sku,
        variantOptions: item.variantOptionName && v.value ? [{ name: item.variantOptionName, value: v.value }] : [],
        brand: item.brand,
      });
      if (catalogMatch?.variant) break;
    }

    // Another line of this same document already linked to that product at a
    // different price, so this line is something else the store doesn't have
    // yet. Confirmed live: Daphne's "Tiger" hybrid cover (Rs. 3000) linked to
    // the store's Tiger WOOD cover, right after the wood cover's own line
    // (Rs. 4000), and never got listed.
    const prices = variants.map((v) => Number(v.mrp)).filter((n) => n > 0);
    if (catalogMatch?.variant) {
      const siblings = await prisma.productImportItem.findMany({
        where: {
          batchId: item.batchId,
          id: { not: item.id },
          status: "LINKED_EXISTING",
          resultMatchedProductId: catalogMatch.product.id,
        },
        select: { mrp: true },
      });
      if (siblings.length > 0 && siblings.every((s) => !prices.includes(Number(s.mrp)))) catalogMatch = null;
    }

    if (catalogMatch?.variant) {
      let supplierProduct = await prisma.supplierProduct.findFirst({
        where: { supplierId: batch.supplierId, variantId: catalogMatch.variant.id },
      });
      if (!supplierProduct) {
        supplierProduct = await prisma.supplierProduct.create({
          data: {
            supplierId: batch.supplierId,
            productId: catalogMatch.product.id,
            variantId: catalogMatch.variant.id,
            supplierSku: item.sku || null,
            isPrimary: true,
            marginPercent: item.marginPercent,
            gstPercent: item.gstPercent,
          },
        });
      }
      await prisma.supplierProduct.update({
        where: { id: supplierProduct.id },
        data: { lastConfirmedStatus: "IN_STOCK", lastConfirmedAt: new Date() },
      });
      if (supplierProduct.isPrimary && supplierProduct.variantId) {
        const supplier = await prisma.supplier.findUnique({
          where: { id: batch.supplierId },
          select: { stockConfirmationDays: true },
        });
        await setAvailability({
          variantId: supplierProduct.variantId,
          productId: supplierProduct.productId,
          status: "IN_STOCK",
          source: "SUPPLIER_CONFIRMED",
          changedBy: batch.supplierId,
          ttlHours: ttlHoursForSupplier(supplier),
        });
      }
      await prisma.productImportItem.update({
        where: { id: item.id },
        data: { status: "LINKED_EXISTING", resultMatchedProductId: catalogMatch.product.id, processedAt: new Date() },
      });
      return { kind: "linked" };
    }

    // Not live in the catalog yet — but it might already be SUBMITTED
    // (one-by-one chat flow, or an earlier bulk batch) and just sitting
    // unapproved, which findExistingCatalogMatch above can't see (no
    // Product/Variant row exists for it yet). Confirmed live: the same
    // item got drafted twice, a day apart, once via each flow.
    const sameBatchDrafts = await prisma.productImportItem.findMany({
      where: { batchId: item.batchId, status: "DRAFTED", resultProductDraftId: { not: null } },
      select: { resultProductDraftId: true },
    });
    const pendingMatch = await findPendingDraftMatch({
      title: item.title,
      sku: variants[0]?.sku,
      brand: item.brand,
      prices,
      sameBatchDraftIds: new Set(sameBatchDrafts.map((d) => d.resultProductDraftId)),
    });
    if (pendingMatch) {
      await prisma.productImportItem.update({
        where: { id: item.id },
        data: { status: "ALREADY_DRAFTED", resultProductDraftId: pendingMatch.draftId, processedAt: new Date() },
      });
      return { kind: "already_drafted" };
    }

    // Genuinely new: ONE research call covers everything this product
    // still needs (researchProductSpecs.js) —
    //   - specs, always (bulk-imported rows never carry a description);
    //   - one product photo, for a single-variant product the document
    //     gave no photo for;
    //   - one photo per color/size, for a multi-variant product, only for
    //     the variants with no document photo. Each variant still gets its
    //     OWN photo, never one image reused across colors — just found in
    //     the same call instead of one separate web search per color.
    const isMultiVariant = variants.length > 1;
    const needsSharedImage = !isMultiVariant && !variants[0].documentImageUrl;
    const variantValuesNeedingImage = isMultiVariant
      ? variants.filter((v) => !v.documentImageUrl && v.value).map((v) => v.value)
      : [];
    const research = await researchProductSpecs({
      title: item.title,
      brand: item.brand,
      needsImage: needsSharedImage,
      variantValues: variantValuesNeedingImage,
    });

    // Logged for every batch, dashboard uploads included (null conversationId).
    const foundAnyImage = research.imageUrl || Object.values(research.variantImages).some(Boolean);
    try {
      await prisma.agentUsage.create({
        data: {
          conversationId: batch.conversationId || null,
          productImportBatchId: batch.id,
          agentName: "SUPPLIER_BULK_IMPORT",
          model: research.model,
          inputTokens: research.usage.inputTokens,
          outputTokens: research.usage.outputTokens,
          costUsd: research.cost.usd,
          costInr: research.cost.inr,
          toolCallCount: 1,
          outcome: research.specs || foundAnyImage ? "researched" : "no_result",
        },
      });
    } catch (err) {
      console.error(`[job] productImportDrain: AgentUsage log failed for item ${item.id}:`, err.message);
    }

    // Copy every image research found into our own storage before Shopify
    // sees it — Shopify can't download from sites that block non-browser
    // requests (footjoy.com, carlsgolfland.com…), and a dead or non-image
    // URL is dropped here instead of being written onto the draft. See
    // rehostImage.js. One copy per distinct URL.
    const rehosted = new Map();
    const rehost = async (url, hint) => {
      if (!url) return null;
      if (!rehosted.has(url)) rehosted.set(url, await rehostImage(url, hint));
      return rehosted.get(url);
    };
    const itemHint = `import-${item.id}`;
    research.imageUrl = await rehost(research.imageUrl, `${itemHint}-main`);
    for (const [value, url] of Object.entries(research.variantImages || {})) {
      research.variantImages[value] = await rehost(url, `${itemHint}-${value}`);
    }

    // Resolve each variant's own final image: the document's own photo if
    // it has one (free — already extracted/uploaded), else what research
    // found for that exact variant (or the product photo, single-variant).
    for (const v of variants) {
      if (v.documentImageUrl) {
        v.resolvedImageUrl = v.documentImageUrl;
      } else if (!isMultiVariant) {
        v.resolvedImageUrl = research.imageUrl || null;
      } else {
        v.resolvedImageUrl = (v.value && research.variantImages[v.value]) || null;
      }
    }

    // Initial product-level image for the creation call itself — real
    // per-variant images get attached as a follow-up step below (Shopify
    // variant IDs don't exist until after creation), this is just so the
    // product isn't image-less in the meantime if that follow-up partially
    // fails. Prefers the shared research result, else the first variant
    // that actually resolved one.
    const fallbackImageUrl = research.imageUrl || variants.find((v) => v.resolvedImageUrl)?.resolvedImageUrl || null;

    // product_type/tags drive this store's real collections (mostly smart
    // collections keyed on vendor or tags, confirmed against live data) —
    // broadTagFor looks up the matching UPPERCASE category tag for
    // whatever specific type the extraction call chose (shopifyTaxonomy.js).
    const broadTag = broadTagFor(item.shopifyProductType);
    const tags = [broadTag, item.shopifyProductType, item.brand].filter(Boolean);

    const shopifyResult = await createDraftProduct({
      title: item.title,
      category: item.shopifyProductType || item.category,
      specs: research.specs,
      brand: item.brand || undefined,
      variantOptionName: item.variantOptionName || null,
      variants,
      imageUrl: fallbackImageUrl,
      tags,
    });

    // Attach each variant's own resolved image (document- or web-sourced)
    // now that real Shopify variant IDs exist — variantResults is
    // positionally matched to `variants`, same guarantee the cost-sync
    // loop right below already relies on. Best-effort: a failed attach
    // here doesn't lose the draft, same posture as the cost-sync loop.
    // Sequential, with one retry: Shopify drops some of several image
    // writes sent to the same product at once (a 7-colour bag kept only
    // 3 of its 7 colour photos when these ran in parallel; the rest
    // attached fine one at a time).
    // One write per distinct photo. The photo the product was created with
    // (fallbackImageUrl) is usually a variant's own photo, so it's attached
    // rather than uploaded again — uploading it again left nearly every
    // draft showing its first photo twice.
    const variantIdsByImage = new Map();
    shopifyResult.variantResults.forEach((vr, i) => {
      const url = variants[i]?.resolvedImageUrl;
      if (!url) return;
      if (!variantIdsByImage.has(url)) variantIdsByImage.set(url, []);
      variantIdsByImage.get(url).push(vr.shopifyVariantId);
    });
    for (const [url, variantIds] of variantIdsByImage) {
      const existingImageId = url === fallbackImageUrl ? shopifyResult.shopifyImageId : null;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          await addVariantImage(shopifyResult.shopifyProductId, variantIds, url, existingImageId);
          break;
        } catch (err) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 2000));
            continue;
          }
          console.error(
            `[job] productImportDrain: addVariantImage failed for variant(s) ${variantIds.join(", ")} on ${shopifyResult.shopifyProductId}:`,
            err.response?.data || err.message,
          );
        }
      }
    }

    // One cost-price sync per real Shopify variant — margin/GST are the
    // batch's blanket rate, but each variant can have its own MRP (rare
    // in practice for this catalog shape, but the document sometimes does
    // vary price by size), so cost price is computed per variant, not once
    // for the whole product.
    const variantCostResults = await Promise.all(
      shopifyResult.variantResults.map(async (vr, idx) => {
        const costPrice = computeCostPrice({
          mrp: vr.mrp,
          marginPercent: Number(item.marginPercent),
          gstPercent: Number(item.gstPercent),
        });
        const costResult = await updateInventoryItemCost(vr.shopifyVariantId, costPrice);
        if (!costResult.ok) {
          console.error(
            `[job] productImportDrain: Shopify cost sync failed for variant ${vr.shopifyVariantId} on ${shopifyResult.shopifyProductId}:`,
            costResult.error,
          );
        }

        // Only when the document itself stated this variant's stock count
        // (see extractBulkCatalogItems.js's `quantity` field) — a variant
        // with none falls through to the existing untracked-stock behavior
        // exactly as before this feature existed.
        const quantity = variants[idx]?.quantity;
        if (quantity != null) {
          const stockResult = await setInitialStockQuantity(vr.shopifyVariantId, quantity);
          if (!stockResult.ok) {
            console.error(
              `[job] productImportDrain: Shopify stock sync failed for variant ${vr.shopifyVariantId} on ${shopifyResult.shopifyProductId}:`,
              stockResult.error,
            );
          }
        }

        return { shopifyVariantId: vr.shopifyVariantId, mrp: vr.mrp, costPrice };
      }),
    );

    const approvalToken = crypto.randomBytes(24).toString("hex");
    const tokenExpiresAt = new Date(Date.now() + TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);

    const anyDocumentImage = variants.some((v) => v.documentImageUrl);
    const draft = await prisma.productDraft.create({
      data: {
        shopifyDraftProductId: shopifyResult.shopifyProductId,
        supplierId: batch.supplierId,
        // A real photo pulled from the supplier's own document is more
        // "SUPPLIER_PROVIDED" in spirit than "WEB_SCRAPED", even though it
        // arrived via the bulk-document pipeline rather than a direct
        // WhatsApp photo — takes priority over whether research also ran.
        sourceType: anyDocumentImage || !(research.specs || research.imageUrl) ? "SUPPLIER_PROVIDED" : "WEB_SCRAPED",
        rawPayload: {
          title: item.title,
          brand: item.brand || null,
          variantOptionName: item.variantOptionName || null,
          variants: variantCostResults.map((vr, i) => ({
            value: variants[i]?.value || null,
            sku: variants[i]?.sku || null,
            mrp: vr.mrp,
            costPrice: vr.costPrice,
            imageUrl: variants[i]?.resolvedImageUrl || null,
          })),
          // Mirrors of the first/primary variant, in the exact field
          // names backend's productDraftController.js (the shared
          // approval page, not touched by this change) already reads —
          // so that page keeps rendering sensibly for a multi-variant
          // draft without needing its own rewrite. variantOptions here is
          // display-only, a hint that more variants exist; it doesn't
          // drive creation (variants above already did that).
          price: variants[0]?.mrp,
          sku: variants[0]?.sku || null,
          costPrice: variantCostResults[0]?.costPrice ?? null,
          variantOptions:
            item.variantOptionName && variants[0]?.value
              ? [{
                  name: item.variantOptionName,
                  value: variants.length > 1 ? `${variants[0].value} (+${variants.length - 1} more variant${variants.length > 2 ? "s" : ""})` : variants[0].value,
                }]
              : [],
          marginPercent: Number(item.marginPercent),
          gstPercent: Number(item.gstPercent),
          specs: research.specs,
          imageUrl: fallbackImageUrl,
          sourceNotes: research.sourceNotes || "Bulk catalog import — no per-item supplier Q&A, margin/GST are the batch's blanket rate.",
        },
        approvalToken,
        tokenExpiresAt,
      },
    });

    await prisma.productImportItem.update({
      where: { id: item.id },
      data: { status: "DRAFTED", resultProductDraftId: draft.id, processedAt: new Date() },
    });

    return { kind: "drafted", title: item.title, token: approvalToken };
  } catch (err) {
    console.error(`[job] productImportDrain: item ${item.id} (${item.title}) failed:`, err.message);
    await prisma.productImportItem.update({
      where: { id: item.id },
      data: { status: "FAILED", errorMessage: String(err.message).slice(0, 500), processedAt: new Date() },
    });
    return { kind: "failed" };
  }
}

// Flips a batch to DONE and sends the one digest email once every item
// is accounted for (drafted/linked/failed, OR already pre-counted as
// NEEDS_RATE at extraction time — see extractPendingBatch). Shared by the
// normal per-tick drain loop AND extraction itself, because a batch where
// EVERY item comes back NEEDS_RATE never has anything PENDING for the
// drain loop to ever touch — without this being called from extraction
// too, such a batch would sit at PROCESSING forever with no completion
// email, leaving staff with no signal that it's stuck needing rate info.
async function finalizeBatchIfComplete(batchId) {
  const batch = await prisma.productImportBatch.findUnique({ where: { id: batchId } });
  if (!batch || batch.status !== "PROCESSING") return;
  if (batch.processedItems < batch.totalItems) return;

  const updated = await prisma.productImportBatch.update({
    where: { id: batchId },
    data: { status: "DONE", completedAt: new Date() },
  });

  // Re-fetch every drafted item across the WHOLE batch (not just the
  // triggering tick's slice) for the digest — earlier ticks' drafts need
  // to be in the same email too.
  const allDrafted = await prisma.productImportItem.findMany({
    where: { batchId, status: "DRAFTED", resultProductDraftId: { not: null } },
    select: { title: true, resultProductDraftId: true },
  });
  const drafts = await prisma.productDraft.findMany({
    where: { id: { in: allDrafted.map((d) => d.resultProductDraftId) } },
    select: { id: true, approvalToken: true },
  });
  const tokenByDraftId = new Map(drafts.map((d) => [d.id, d.approvalToken]));
  const draftedItems = allDrafted
    .map((d) => ({ title: d.title, token: tokenByDraftId.get(d.resultProductDraftId) }))
    .filter((d) => d.token);

  const needsRateItems = await prisma.productImportItem.findMany({
    where: { batchId, status: "NEEDS_RATE" },
    select: { title: true, brand: true, category: true },
  });

  const needsBrandReviewItems = await prisma.productImportItem.findMany({
    where: { batchId, status: "NEEDS_BRAND_REVIEW" },
    select: { title: true, brand: true, category: true },
  });

  const supplier = await prisma.supplier.findUnique({ where: { id: updated.supplierId } });
  try {
    await sendBulkImportDigestEmail({
      supplierName: supplier?.name || "Unknown supplier",
      totalItems: updated.totalItems,
      draftedItems,
      linkedCount: updated.linkedCount,
      failedCount: updated.failedCount,
      needsRateItems,
      needsBrandReviewItems,
    });
  } catch (err) {
    console.error(`[job] productImportDrain: digest email failed for batch ${batchId}:`, err.message);
  }

  // Only a batch the supplier started from their WhatsApp chat gets a
  // WhatsApp reply. A dashboard upload (no conversationId) was started by
  // staff — the supplier never sent anything, so a "your list is done"
  // message would come out of nowhere. Staff get the digest email above.
  if (supplier && updated.conversationId) {
    try {
      await sendBulkImportCompletionMessage({
        supplier,
        draftedCount: draftedItems.length,
        linkedCount: updated.linkedCount,
        needsRateCount: needsRateItems.length,
        needsBrandReviewCount: needsBrandReviewItems.length,
      });
    } catch (err) {
      console.error(`[job] productImportDrain: supplier completion message failed for batch ${batchId}:`, err.message);
    }
  }
}

async function drainProductImportQueue() {
  // Only batches still genuinely in flight — confirmed live that staff
  // marking a batch DONE to halt a runaway import didn't stop drafting,
  // because this used to pick up ANY PENDING item regardless of its
  // batch's status. Setting a batch to DONE is now a real stop switch.
  const pending = await prisma.productImportItem.findMany({
    where: { status: "PENDING", Batch: { status: "PROCESSING" } },
    orderBy: { createdAt: "asc" },
    take: BATCH_SIZE,
  });
  if (pending.length === 0) return { processed: 0 };

  const batchIds = [...new Set(pending.map((p) => p.batchId))];
  const batches = await prisma.productImportBatch.findMany({ where: { id: { in: batchIds } } });
  const batchById = new Map(batches.map((b) => [b.id, b]));

  const perBatchTally = new Map(); // batchId -> { drafted: [{title,token}], linked: number, failed: number }
  const tallyFor = (batchId) => {
    if (!perBatchTally.has(batchId)) perBatchTally.set(batchId, { drafted: [], linked: 0, failed: 0 });
    return perBatchTally.get(batchId);
  };

  await mapSequentialPaced(pending, PACE_MS, async (item) => {
    const batch = batchById.get(item.batchId);
    const tally = tallyFor(item.batchId);
    const result = await processItem(item, batch);
    if (result.kind === "drafted") tally.drafted.push({ title: result.title, token: result.token });
    else if (result.kind === "linked") tally.linked += 1;
    // already_drafted isn't a failure — it's counted in processedItems
    // below (processedThisTick counts every item regardless of kind), just
    // not in any of the drafted/linked/failed buckets specifically. No
    // batch-level counter for it yet (informational, not actionable —
    // visible per-item via ImportItemStatus.ALREADY_DRAFTED).
    else if (result.kind === "already_drafted") {
      // no-op
    } else tally.failed += 1;
  });

  for (const [batchId, tally] of perBatchTally) {
    const processedThisTick = pending.filter((p) => p.batchId === batchId).length;
    await prisma.productImportBatch.update({
      where: { id: batchId },
      data: {
        processedItems: { increment: processedThisTick },
        draftedCount: { increment: tally.drafted.length },
        linkedCount: { increment: tally.linked },
        failedCount: { increment: tally.failed },
      },
    });
    await finalizeBatchIfComplete(batchId);
  }

  return { processed: pending.length };
}

let isRunning = false;

function registerProductImportDrainJob() {
  cron.schedule("*/5 * * * *", async () => {
    if (isRunning) {
      console.log("[job] product import drain already running, skipping this tick.");
      return;
    }
    isRunning = true;
    try {
      const extraction = await extractPendingBatch();
      if (extraction) {
        console.log(
          `[job] product import drain — extracted ${extraction.extracted} item(s) for batch ${extraction.batchId}${extraction.failed ? " (failed, will retry)" : ""}.`,
        );
      }
      const { processed } = await drainProductImportQueue();
      if (processed > 0) {
        console.log(`[job] product import drain complete — ${processed} item(s) processed.`);
      }
    } catch (err) {
      console.error("[job] product import drain failed:", err.message);
    } finally {
      isRunning = false;
    }
  });
}

module.exports = { registerProductImportDrainJob, drainProductImportQueue, extractPendingBatch };
