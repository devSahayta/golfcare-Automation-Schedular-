//src/index.js

require("dotenv").config();
const { registerAvailabilityDecayJob } = require("./jobs/availabilityDecay");
const {
  registerSupplierCheckDispatchJob,
} = require("./jobs/supplierCheckDispatch");
const {
  registerCampaignTriggerEvalJob,
} = require("./jobs/campaignTriggerEval");
const { registerTemplateStatusPollJob } = require("./jobs/templateStatusPoll");
const {
  registerTemplateDeletionSweepJob,
} = require("./jobs/templateDeletionSweep");
const {
  registerApprovalTokenExpirySweepJob,
} = require("./jobs/approvalTokenExpirySweep");

const {
  registerShopifyReconciliationJob,
} = require("./jobs/shopifyReconciliation");
const {
  registerShopifySyncQueueDrainJob,
} = require("./jobs/shopifySyncQueueDrain");
const { registerProductImportDrainJob } = require("./jobs/productImportDrain");
const {
  registerProductBulkApprovalDrainJob,
} = require("./jobs/productBulkApprovalDrain");

const {
  registerCampaignImageCleanupJob,
} = require("./jobs/campaignImageCleanup");

const {
  registerProductImportImageCleanupJob,
} = require("./jobs/productImportImageCleanup");

const {
  registerBroadcastSchedulePollJob,
} = require("./jobs/broadcastSchedulePoll");

const {
  registerComputeLtvPercentileJob,
} = require("./jobs/computeLtvPercentile");

console.log("Golf Care OS scheduler starting...");
registerAvailabilityDecayJob();
registerSupplierCheckDispatchJob();
registerCampaignTriggerEvalJob();
registerTemplateStatusPollJob();
registerTemplateDeletionSweepJob();
registerApprovalTokenExpirySweepJob();

// add near the other register calls:
registerShopifyReconciliationJob();
registerShopifySyncQueueDrainJob();
registerProductImportDrainJob();
registerProductBulkApprovalDrainJob();
registerCampaignImageCleanupJob();
registerProductImportImageCleanupJob();
registerBroadcastSchedulePollJob();
registerComputeLtvPercentileJob();

console.log("Golf Care OS scheduler: all jobs registered.");
