// src/lib/productCatalogMatch.js
//
// Mirrors golfcare-backend's services/supplierAgent/supplierAgentTools.js
// findExistingCatalogMatch (plus its tokenize/STOPWORDS helpers) —
// duplicated rather than imported (separate repo, see lib/shopify.js's
// header for the same tradeoff note). Used by jobs/productImportDrain.js
// to check a bulk-import item against Golf Care's whole catalog before
// creating a new Shopify product — the same "this might not be new at
// all" check the backend's one-by-one create_product_draft tool does.
// Keep in sync manually if the matching logic changes.
//
// Errs toward "no match" on real ambiguity — a false "already exists"
// (skips creating a real new listing) and a false "genuinely new"
// (creates a duplicate Shopify product) are both bad, but a duplicate is
// far more annoying to clean up than asking again, so this only returns a
// match when it's confident.

const { prisma } = require("./prisma");

const STOPWORDS = new Set([
  "the", "and", "for", "with", "size", "have", "any", "golf", "set", "of",
]);

function tokenize(s) {
  return (s || "")
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

/**
 * @param {object} input
 * @param {string} input.title
 * @param {string} [input.sku]
 * @param {{name: string, value: string}[]} [input.variantOptions]
 * @returns {Promise<{product: object, variant: object} | null>}
 */
// Both sides have a SKU and they differ → a different item, whatever the
// title says. Confirmed live: Adidas KBG277 (Ultimate365 Tapered Golf
// Pants, Wonder Sage) title-matched the store's existing single-variant
// "Ultimate365 Tapered Golf Pants" (Hemp, IU2835) — a bulk import would
// have marked HEMP in stock and linked the supplier to it, and the Wonder
// Sage pants would never have been added. A different colour/article is
// not "already in the store". Missing SKU on either side → no opinion.
//
// Golf Care's own store SKUs ("WC-16323" — 4,878 of ~4,900 live variants)
// are internal codes, never a maker's article number, so a supplier's code
// can't be compared with them: treated as "no SKU", or nearly every
// legitimate title match would flip to "new" (checked against past bulk
// imports: 19 of 20 linked items would have).
const INTERNAL_STORE_SKU_RE = /^WC-\d+$/i;
function skuConflicts(sku, otherSku) {
  if (!sku || !otherSku) return false;
  if (INTERNAL_STORE_SKU_RE.test(String(otherSku).trim())) return false;
  return String(sku).trim().toLowerCase() !== String(otherSku).trim().toLowerCase();
}

// Model-word rule. Title overlap alone (>= 60% of the supplier's words)
// let look-alikes through, because the shared words were generic:
// "Titleist AVX Dozen" matched "Titleist Pro V1 Golf Balls (Dozen)",
// "GS Solid Lisle Black Shirt" matched "Jungle Leaves Lisle Golf Polo -
// Black", "Pro SL Carbon BOA" matched "Pro SLX Boa XW Spikeless Golf
// Shoes". What tells products apart is the model word (avx, solid, carbon),
// so every MODEL WORD in the incoming title must also be in the store
// title. A model word is one that appears in only a few store titles
// (1..MODEL_WORD_MAX_TITLES) — measured from the live catalog, not a
// hand-kept list — and isn't:
//   - a brand: store titles mostly leave the brand out ("adidas" is in 7
//     of 1,847 titles), so brand words come from Product.vendor instead;
//   - a packaging/marketing word that's rare in titles but says nothing
//     about which product it is (GENERIC_WORDS);
//   - unknown to the store (0 titles): likely supplier shorthand ("GS"),
//     which no store title could contain anyway.
const MODEL_WORD_MAX_TITLES = 20;
const GENERIC_WORDS = new Set([
  "dozen", "pack", "pcs", "pc", "piece", "pieces", "box", "new", "edition",
  "mens", "womens", "ladies", "unisex", "junior", "kids", "youth",
  "2022", "2023", "2024", "2025", "2026", "2027",
]);
const STATS_TTL_MS = 10 * 60 * 1000;
let titleStatsCache = null;

async function getTitleStats() {
  if (titleStatsCache && Date.now() - titleStatsCache.at < STATS_TTL_MS) return titleStatsCache;
  const products = await prisma.product.findMany({
    where: { status: "active" },
    select: { title: true, vendor: true },
  });
  const titleCount = new Map();
  const brandWords = new Set();
  for (const p of products) {
    for (const t of new Set(tokenize(p.title))) titleCount.set(t, (titleCount.get(t) || 0) + 1);
    for (const t of tokenize(p.vendor)) brandWords.add(t);
  }
  titleStatsCache = { at: Date.now(), titleCount, brandWords };
  return titleStatsCache;
}

function modelWords(titleTokens, stats, extraBrandWords) {
  return titleTokens.filter((t) => {
    const n = stats.titleCount.get(t) || 0;
    return (
      n >= 1 &&
      n <= MODEL_WORD_MAX_TITLES &&
      !GENERIC_WORDS.has(t) &&
      !stats.brandWords.has(t) &&
      !extraBrandWords.has(t)
    );
  });
}

// --- "Clearly a different product" rules (both matchers) ---
//
// Confirmed live on the Trinity Golf import (Dec 2026), where title overlap
// alone matched:
//   - across brands: Original Penguin "Heritage Stripe Polo" → Ben Hogan
//     "Fine Line Stripe Polo"; Ben Hogan "Feeder Stripe 1/4 Zip" → a Greg
//     Norman polo (marked it in stock for the wrong supplier);
//   - different models: Iomic Sticky 1.8 / 2.3 → the Sticky 3.5 draft;
//     PXG6 hybrid → PXG9 hybrid;
//   - a replacement shaft → the full driver ("... [SHAFT ONLY]");
//   - a men's glove → the Junior glove.
// Each rule below only ever turns a match into "no match": the cost is an
// occasional duplicate draft for staff to reject, never a lost product or
// a stock update on the wrong product.

// Vendors that aren't a real brand (a product filed under the shop's own
// name) — no brand opinion either way.
const PLACEHOLDER_BRANDS = new Set(["", "mystore", "assorted"]);
function compactBrand(s) {
  const c = String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
  return c.endsWith("golf") && c.length > 4 ? c.slice(0, -4) : c;
}
function brandConflicts(brand, otherBrand) {
  const a = compactBrand(brand);
  const b = compactBrand(otherBrand);
  if (PLACEHOLDER_BRANDS.has(a) || PLACEHOLDER_BRANDS.has(b)) return false;
  return a !== b;
}

// Tokens carrying a digit — model numbers and specs: "1.8", "pxg6",
// "qi10", "tm26", "10.5". Two titles conflict when both have some and
// neither set contains the other ("Sticky 2.3" vs "Sticky 3.5"). One side
// having none is no opinion ("TM19 Select Plus Stand Bag" vs the store's
// "Select Plus Stand Bag").
function modelNumbers(title) {
  return new Set(String(title || "").toLowerCase().match(/[a-z]*\d+(?:[.,]\d+)*[a-z]*/g) || []);
}
function isSubset(a, b) {
  for (const x of a) if (!b.has(x)) return false;
  return true;
}
function modelNumbersConflict(titleA, titleB) {
  const a = modelNumbers(titleA);
  const b = modelNumbers(titleB);
  if (a.size === 0 || b.size === 0) return false;
  return !isSubset(a, b) && !isSubset(b, a);
}

// A word that changes what the product is when only one title has it.
const ONE_SIDED_WORDS = [
  ["shaft"],
  ["junior", "juniors", "jr", "kids", "youth"],
  ["women", "womens", "ladies", "lady", "wmns"],
];
function oneSidedWordConflict(tokensA, tokensB) {
  return ONE_SIDED_WORDS.some((group) => {
    const inA = group.some((w) => tokensA.has(w));
    const inB = group.some((w) => tokensB.has(w));
    return inA !== inB;
  });
}

function titlesClearlyDiffer(titleA, titleB) {
  return (
    modelNumbersConflict(titleA, titleB) ||
    oneSidedWordConflict(new Set(tokenize(titleA)), new Set(tokenize(titleB)))
  );
}

async function findExistingCatalogMatch({ title, sku, variantOptions, brand }) {
  if (sku) {
    const bySku = await prisma.variant.findFirst({
      where: { sku: { equals: sku, mode: "insensitive" }, Product: { status: "active" } },
      include: { Product: true },
    });
    if (bySku) return { product: bySku.Product, variant: bySku };
  }

  const titleTokens = tokenize(title);
  if (titleTokens.length === 0) return null;

  const candidates = await prisma.product.findMany({
    where: {
      status: "active",
      OR: titleTokens.slice(0, 6).map((w) => ({ title: { contains: w, mode: "insensitive" } })),
    },
    include: { Variant: true },
    take: 15,
  });
  if (candidates.length === 0) return null;

  const stats = await getTitleStats();
  const required = modelWords(titleTokens, stats, new Set(tokenize(brand)));
  const scored = candidates
    .map((p) => {
      const candidateTokens = new Set(tokenize(p.title));
      const overlap = titleTokens.filter((t) => candidateTokens.has(t)).length;
      return { product: p, score: overlap / titleTokens.length, candidateTokens };
    })
    .filter((s) => s.score >= 0.6)
    .filter((s) => required.every((t) => s.candidateTokens.has(t)))
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return null;
  if (scored.length > 1 && scored[1].score >= scored[0].score - 0.15) return null;
  // Applied AFTER the tie check, to the winner only: these rules may turn a
  // match into "no match", never promote a runner-up into one. (Filtering
  // before the tie check made OJ "Burrows Polo" link to "Bullock Tour
  // Polo" once a third, tied candidate was filtered out.)
  if (brand && brandConflicts(brand, scored[0].product.vendor)) return null;
  if (titlesClearlyDiffer(title, scored[0].product.title)) return null;

  const product = scored[0].product;
  if (product.Variant.length === 0) return null;
  if (product.Variant.length === 1) {
    if (skuConflicts(sku, product.Variant[0].sku)) return null;
    return { product, variant: product.Variant[0] };
  }

  const optionTokens = (variantOptions || []).flatMap((o) => tokenize(o.value));
  if (optionTokens.length === 0) return null;

  const variantScored = product.Variant.map((v) => {
    const vTokens = new Set(tokenize(v.title));
    const overlap = optionTokens.filter((t) => vTokens.has(t)).length;
    return { variant: v, score: overlap / optionTokens.length };
  }).sort((a, b) => b.score - a.score);

  if (variantScored[0].score < 0.5) return null;
  if (variantScored.length > 1 && variantScored[1].score >= variantScored[0].score) return null;

  if (skuConflicts(sku, variantScored[0].variant.sku)) return null;
  return { product, variant: variantScored[0].variant };
}

// Catches the gap findExistingCatalogMatch can't: a product that's been
// SUBMITTED (one-by-one chat flow or an earlier bulk batch) but not yet
// approved/published, so it has no Product/Variant row to match against
// yet, even though a real ProductDraft already exists for it. Confirmed
// live: the same item got drafted twice, a day apart, once via each flow.
// Scoped across ALL suppliers (not just the one submitting now) — "already
// present" shouldn't depend on who sent it first. PENDING and APPROVED
// both count as "already present"; REJECTED/EXPIRED are excluded on
// purpose so a resubmission after either of those can go through fresh.
// Same tokenize/scoring thresholds as findExistingCatalogMatch above, for
// consistency rather than a third matching style — fetches all
// PENDING/APPROVED rows (now indexed on approvalStatus) and scores in JS,
// since rawPayload is a Json column with no efficient DB-side text search.
// Pending drafts get one extra rule the catalog can't use: if EACH title
// has a distinctive word the other lacks, they're two different products —
// "Oscar Jacobson Austin Midlayer" vs "Oscar Jacobson Lockhart MidLayer",
// "Base Layer Performance Earl 1/4 Zip" vs "Base Layer LS Midweight 1/4 Zip
// Textured Layering". Store titles can't use it: they're long marketing
// names ("Men's Bullock Tour Golf Polo T-shirt - White/Size-M") that always
// have extra words against a supplier's short "OJ Bullock Polo". Draft
// titles come from the same kind of supplier documents, so they line up.
// Colour and brand words are ignored ("Baynes Padded Gilet-NAVY" is the
// same product as "Oscar Jacobson Baynes Padded Gilet"), and a trailing
// plural "s" too ("Womens" / "Women").
const COLOUR_WORDS = new Set([
  "black", "white", "navy", "blue", "red", "green", "grey", "gray", "pink", "orange",
  "yellow", "purple", "brown", "khaki", "charcoal", "silver", "gold", "teal", "olive",
  "sage", "burgundy", "maroon", "beige", "cream", "multi", "multicolor", "multicolour",
  "blk", "bk", "wht", "wh", "nvy", "nv", "rd", "gry", "grn", "blu",
]);
const NON_DISTINCTIVE = new Set([
  ...GENERIC_WORDS, "men", "mens", "women", "womens", "golf", "upgraded", "the", "and", "with",
]);
function stem(w) {
  return w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w;
}
function distinctiveWords(title, brandWordSet) {
  return new Set(
    tokenize(title)
      .filter((w) => !COLOUR_WORDS.has(w) && !NON_DISTINCTIVE.has(w) && !brandWordSet.has(w))
      .map(stem),
  );
}
function eachHasOwnWord(titleA, titleB, brandWordSet) {
  const a = distinctiveWords(titleA, brandWordSet);
  const b = distinctiveWords(titleB, brandWordSet);
  const aOnly = [...a].some((w) => !b.has(w));
  const bOnly = [...b].some((w) => !a.has(w));
  return aOnly && bOnly;
}

// Is this pending draft a different line of the supplier's range, although
// one title is just a shorter version of the other? Confirmed live on the
// Neeraj import (Dec 2026), where nine products were skipped as already
// drafted: "Srixon Stand Bag" vs "Srixon Floral Stand Bag", "Volvik Condor
// S3" vs "Condor S3 DL360", "Srixon Boston Bag" at Rs. 19000 vs the one at
// Rs. 16000.
//   - Same document: a supplier lists a product once, so two lines are two
//     products unless they have the same words (colour included) AND price.
//   - Another document: wording and prices both drift between price lists, so
//     only a difference in BOTH means a different product.
function isSeparateListing({ title, draftTitle, brandWordSet, prices, draftPrices, sameBatch }) {
  const words = (t) => {
    const w = distinctiveWords(t, brandWordSet);
    if (sameBatch) for (const c of tokenize(t)) if (COLOUR_WORDS.has(c)) w.add(c);
    return w;
  };
  const a = words(title);
  const b = words(draftTitle);
  const wordsDiffer = !isSubset(a, b) || !isSubset(b, a);
  const known = prices.length > 0 && draftPrices.length > 0;
  if (sameBatch) return wordsDiffer || (known && !prices.some((p) => draftPrices.includes(p)));
  // Starting price, not "any price in common": a Rs. 25000 cart bag with a
  // Rs. 26000 camo colour isn't the Rs. 26000 Premium Cart Bag.
  return wordsDiffer && known && Math.min(...prices) !== Math.min(...draftPrices);
}

/**
 * @param {object} input
 * @param {string} input.title
 * @param {string} [input.sku]
 * @param {string} [input.brand] - the item's (normalized) brand
 * @param {number[]} [input.prices] - the item's MRP(s)
 * @param {Set<string>} [input.sameBatchDraftIds] - drafts created from this same document
 * @returns {Promise<{draftId: string} | null>}
 */
async function findPendingDraftMatch({ title, sku, brand, prices = [], sameBatchDraftIds = new Set() }) {
  const drafts = await prisma.productDraft.findMany({
    where: { approvalStatus: { in: ["PENDING", "APPROVED"] } },
    select: { id: true, rawPayload: true },
  });
  if (drafts.length === 0) return null;

  // A draft's title can be tidied after creation (a sheet's "MWD-Qi10LS…
  // 9.0/Rh" becoming "Qi10 LS Driver 9.0° RH"); the supplier's next sheet
  // still says the raw line, so the original title, kept in
  // rawPayload.originalTitle, counts as well.
  const draftTitles = (p) => [p.title || "", p.originalTitle].filter((t) => typeof t === "string");

  if (sku) {
    const skuLower = sku.toLowerCase();
    // Same article code isn't always the same product: a supplier's sheet
    // can list a driver and its replacement shaft under one code
    // ("M1405709 … Qi10 LS 9.0" and "M1405709 … [SHAFT ONLY]"). The
    // brand / clearly-different rules apply to a SKU hit too.
    const bySku = drafts.find((d) => {
      const p = d.rawPayload || {};
      if (brand && brandConflicts(brand, p.brand)) return false;
      if (draftTitles(p).every((t) => titlesClearlyDiffer(title, t))) return false;
      if ((p.sku || "").toLowerCase() === skuLower) return true;
      return (Array.isArray(p.variants) ? p.variants : []).some(
        (v) => (v.sku || "").toLowerCase() === skuLower,
      );
    });
    if (bySku) return { draftId: bySku.id };
  }

  const titleTokens = tokenize(title);
  if (titleTokens.length === 0) return null;

  // Same different-SKU rule as findExistingCatalogMatch: a pending draft
  // for another colour/article of the same title isn't this item.
  const draftSkus = (p) =>
    [p.sku, ...(Array.isArray(p.variants) ? p.variants.map((v) => v.sku) : [])].filter(Boolean);
  const scored = drafts
    .filter((d) => {
      const skus = draftSkus(d.rawPayload || {});
      return !sku || skus.length === 0 || !skus.every((x) => skuConflicts(sku, x));
    })
    .filter((d) => !brand || !brandConflicts(brand, d.rawPayload?.brand))
    .map((d) => {
      // Best of the draft's current and original title.
      const brandWordSet = new Set([...tokenize(brand), ...tokenize(d.rawPayload?.brand)]);
      const p = d.rawPayload || {};
      const draftPrices = [p.price, ...(Array.isArray(p.variants) ? p.variants.map((v) => v.mrp) : [])]
        .map(Number)
        .filter((n) => n > 0);
      const sameBatch = sameBatchDraftIds.has(d.id);
      let score = -1;
      for (const draftTitle of draftTitles(d.rawPayload || {})) {
        if (titlesClearlyDiffer(title, draftTitle) || eachHasOwnWord(title, draftTitle, brandWordSet)) continue;
        if (isSeparateListing({ title, draftTitle, brandWordSet, prices, draftPrices, sameBatch })) continue;
        const draftTokens = new Set(tokenize(draftTitle));
        const overlap = titleTokens.filter((t) => draftTokens.has(t)).length;
        score = Math.max(score, overlap / titleTokens.length);
      }
      return { draft: d, score };
    })
    .filter((s) => s.score >= 0.6)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return null;
  // Deliberately NO dominance-gap tie-break here, unlike findExistingCatalogMatch
  // above — that check exists to avoid confidently picking between two
  // DIFFERENT real products that happen to score similarly, where picking
  // wrong means silently updating the wrong product's stock. Here, a tie
  // just means several pending drafts already match this title (confirmed
  // real case: the same item got drafted twice) — any one of them is a
  // valid "this already exists" signal, so a tie is if anything stronger
  // evidence to block, never a reason to give up and create yet another.

  return { draftId: scored[0].draft.id };
}

module.exports = { findExistingCatalogMatch, findPendingDraftMatch };
