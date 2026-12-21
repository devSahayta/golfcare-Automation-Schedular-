// src/lib/stripResearchNotes.js
//
// Product descriptions go on the live store word for word, but the research
// model sometimes writes for whoever asked instead of for a shopper: "The
// listing does not confirm the material", "Retailers disagree on the weight".
// The prompt asks for shopper-ready text; this is the safety net that drops
// any sentence still talking about sources or about what wasn't found.
// Found on the Neeraj import (Dec 2026): 63 of 154 descriptions had some.
//
// Same file in both golfcare-backend (src/services) and the scheduler
// (src/lib) — keep in sync manually.

const NOTE_RE = new RegExp(
  [
    "\\blistings?\\b",
    "\\b(retailers?|resellers?|sellers?|reviewers?|marketplaces?|third-party)\\b",
    "\\b(catalog(ue)?|web ?page|product page)\\b",
    "\\b(the|these|other|some|multiple|online) sources?\\b|\\bsources (disagree|differ|list|say|vary)|\\bvar(y|ies) by source",
    "\\b(amazon|ebay|walmart)\\b",
    "\\b(could|can|did|does|do|is|are|was|were)(n[’']t| not) (be )?(\\w+ )?(confirm|verif|specif|state|list|describe|mention|document|disclose|available|found|find|give|name)",
    "\\b(unconfirmed|unverified|provisional|unclear|conflict(s|ing)?|disagree)\\b",
    "\\b(according to|reportedly|closely related|related model)\\b",
    "\\bI (could|can|found|checked|reviewed|did)\\b",
  ].join("|"),
  "i",
);

/**
 * @param {string|null|undefined} text
 * @returns {string|null} the text without research-note sentences, null if nothing is left
 */
function stripResearchNotes(text) {
  if (typeof text !== "string") return null;
  const kept = text
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .filter((sentence) => sentence && !NOTE_RE.test(sentence));
  return kept.join(" ").trim() || null;
}

module.exports = { stripResearchNotes };
