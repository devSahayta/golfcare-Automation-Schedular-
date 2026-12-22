// src/services/productDraftApproval.js
//
// Scheduler copy of golfcare-backend's services/productDraftService.js
// approveAndPublish(), used by jobs/productBulkApprovalDrain.js. Same
// steps in the same order, so a draft approved here ends up exactly like
// one approved by the dashboard's single "Approve & publish" button:
//   1. Shopify product status -> active, published to every sales channel
//   2. ProductDraft -> APPROVED (approvedVia DASHBOARD, decidedBy the staff
//      member who started the bulk run)
//   3. product synced into our Product/Variant tables right away (the same
//      upsert as backend's handleProductUpsert, incl. classifyNewProduct)
//   4. supplier linked per variant with the draft's margin/GST/cost
// Duplicated rather than imported (separate repo) — keep it in step with
// the backend's version if that changes.

const axios = require("axios");
const { prisma } = require("../lib/prisma");
const { getValidAccessToken, upsertProduct } = require("../lib/shopify");

const SHOPIFY_API_VERSION = "2024-10";

// Mirrors backend shopifyWebhookController.js classifyNewProduct() —
// applied only when the product row is first created.
const CONSUMABLE_REPLENISH_DAYS = {
  Balls: 50,
  "Golf Balls": 50,
  "High Visibility Balls": 50,
  Tees: 30,
  Gloves: 105,
};
const CLUB_UPSELL_TYPES = new Set([
  "Drivers",
  "Fairway Woods",
  "Hybrids",
  "Irons",
  "Iron Sets",
  "Individual Irons",
  "Utility Irons",
  "Wedges",
  "Putters",
  "Package Sets",
  "Individual Club",
  "Junior Individual Club",
  "Chippers",
]);
const UPSELL_BALL_TARGET_ID = "3cb474b6-79c2-4976-b0f2-b577f07eabfd";
const UPSELL_GLOVE_TARGET_ID = "f4b8646d-8787-4aad-9227-69f8dc6771d3";

function classifyNewProduct(productType) {
  const replenishDays = CONSUMABLE_REPLENISH_DAYS[productType];
  if (replenishDays) return { isConsumable: true, replenishDays };
  if (CLUB_UPSELL_TYPES.has(productType)) {
    return { upsellPath: [UPSELL_BALL_TARGET_ID, UPSELL_GLOVE_TARGET_ID] };
  }
  return {};
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Shopify allows ~2 REST calls/sec; a long bulk run will hit 429 now and
// then — wait and retry instead of failing the draft.
async function shopifyClient(path = "") {
  const token = await getValidAccessToken();
  const client = axios.create({
    baseURL: `https://${process.env.SHOPIFY_SHOP_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}${path}`,
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
    timeout: 30000,
  });
  client.interceptors.response.use(null, async (err) => {
    const cfg = err.config;
    cfg.__tries = (cfg.__tries || 0) + 1;
    if (err.response?.status === 429 && cfg.__tries < 6) {
      const retryAfter = Number(err.response.headers?.["retry-after"]) || cfg.__tries;
      await wait(retryAfter * 1000);
      return client.request(cfg);
    }
    throw err;
  });
  return client;
}

let cachedPublicationIds = null;
async function publishToAllChannels(shopifyProductId) {
  const gql = await shopifyClient("/graphql.json");
  if (!cachedPublicationIds) {
    const r = await gql.post("", { query: "{ publications(first: 10) { edges { node { id } } } }" });
    if (r.data.errors) throw new Error(JSON.stringify(r.data.errors));
    cachedPublicationIds = r.data.data.publications.edges.map((e) => e.node.id);
  }
  const res = await gql.post("", {
    query: `mutation publishablePublish($id: ID!, $input: [PublicationInput!]!) {
      publishablePublish(id: $id, input: $input) { userErrors { field message } }
    }`,
    variables: {
      id: `gid://shopify/Product/${shopifyProductId}`,
      input: cachedPublicationIds.map((id) => ({ publicationId: id })),
    },
  });
  const errors = res.data.errors || res.data.data?.publishablePublish?.userErrors;
  if (errors?.length) console.error("[productDraftApproval] publishablePublish errors:", JSON.stringify(errors));
}

async function publishProduct(shopifyProductId) {
  const client = await shopifyClient();
  await client.put(`/products/${shopifyProductId}.json`, {
    product: { id: Number(shopifyProductId), status: "active" },
  });
  try {
    await publishToAllChannels(shopifyProductId);
  } catch (err) {
    // Same as backend: the product is live either way.
    console.error("[productDraftApproval] publishToAllChannels failed:", err.response?.data || err.message);
  }
}

async function linkSupplierToApprovedProduct(draft) {
  if (!draft.supplierId || !draft.shopifyDraftProductId) return;

  const client = await shopifyClient();
  const shopifyProduct = (await client.get(`/products/${draft.shopifyDraftProductId}.json`)).data.product;
  await upsertProduct(shopifyProduct, { createExtras: classifyNewProduct(shopifyProduct.product_type || null) });

  const localProduct = await prisma.product.findUnique({
    where: { shopifyProductId: draft.shopifyDraftProductId },
  });
  if (!localProduct) return;

  const localVariants = await prisma.variant.findMany({ where: { productId: localProduct.id } });
  if (localVariants.length === 0) return;

  const p = draft.rawPayload || {};
  const payloadVariants =
    Array.isArray(p.variants) && p.variants.length > 0
      ? p.variants
      : [{ sku: p.sku || null, value: null, mrp: p.price ?? null, costPrice: p.costPrice ?? null }];

  for (let i = 0; i < localVariants.length; i++) {
    const localVariant = localVariants[i];
    const alreadyLinked = await prisma.supplierProduct.findFirst({
      where: { supplierId: draft.supplierId, variantId: localVariant.id },
    });
    if (alreadyLinked) continue;

    const match =
      payloadVariants.find((v) => v.sku && localVariant.sku && v.sku === localVariant.sku) ||
      payloadVariants.find((v) => v.value && localVariant.optionValues?.option1 === v.value) ||
      payloadVariants[i] ||
      payloadVariants[0];

    await prisma.supplierProduct.create({
      data: {
        supplierId: draft.supplierId,
        productId: localProduct.id,
        variantId: localVariant.id,
        supplierSku: match.sku || localVariant.sku || null,
        costPrice: match.costPrice ?? null,
        marginPercent: p.marginPercent ?? null,
        gstPercent: p.gstPercent ?? null,
        isPrimary: i === 0,
        lastConfirmedStatus: "IN_STOCK",
        lastConfirmedAt: new Date(),
      },
    });
  }
}

/**
 * Same contract as backend approveAndPublish: throws { status: 404 } when the
 * draft is gone and { status: 409, message: "already_decided" } when it isn't
 * PENDING anymore.
 * @returns {Promise<{draft: object, linkError: string|null}>}
 */
async function approveAndPublish(draftId, { approvedVia, decidedBy = null } = {}) {
  const draft = await prisma.productDraft.findUnique({ where: { id: draftId } });
  if (!draft) throw Object.assign(new Error("not_found"), { status: 404 });
  if (draft.approvalStatus !== "PENDING") {
    throw Object.assign(new Error("already_decided"), { status: 409 });
  }

  if (draft.shopifyDraftProductId) {
    await publishProduct(draft.shopifyDraftProductId);
  }
  const updated = await prisma.productDraft.update({
    where: { id: draft.id },
    data: { approvalStatus: "APPROVED", approvedVia, decidedBy, decidedAt: new Date() },
  });

  let linkError = null;
  try {
    await linkSupplierToApprovedProduct(updated);
  } catch (err) {
    // Product is live either way (same as backend) — reported back so the
    // bulk run can list it, instead of only a log line.
    linkError = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    console.error("[productDraftApproval] linkSupplierToApprovedProduct failed:", linkError);
  }

  return { draft: updated, linkError };
}

module.exports = { approveAndPublish };
