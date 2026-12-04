import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

const projectTracker = await read('src/utils/projectTracker.js');
const drawingLookup = await read('src/utils/drawingLookup.js');
const workflowService = await read('src/utils/workflowService.js');
const app = await read('src/App.jsx');
const debitPage = await read('src/pages/DebitNotesPage.jsx');

/* Project lifecycle reads must be PostgreSQL-authority snapshots. */
assert.match(projectTracker, /listEnquiries/);
assert.match(projectTracker, /listQuotations/);
assert.match(projectTracker, /getCustomerPurchaseOrders/);
assert.match(projectTracker, /listDeliveryChallans/);
assert.match(projectTracker, /authorityEnquiries/);
assert.match(projectTracker, /export const setProjectAuthorityData/);
assert.match(projectTracker, /export const hydrateProjectAuthorityData/);
assert.doesNotMatch(projectTracker, /getStoredList\(/);
assert.doesNotMatch(projectTracker, /localStorage\.getItem/);
assert.doesNotMatch(projectTracker, /getStoredList\('projectRequests'\)/);
assert.doesNotMatch(projectTracker, /getStoredList\('quotationHistory'\)/);
assert.doesNotMatch(projectTracker, /getStoredList\('customerPOHistory'\)/);
assert.doesNotMatch(projectTracker, /getStoredList\('deliveryChallanHistory'\)/);

assert.match(drawingLookup, /getAuthorityProjectRequests/);
assert.doesNotMatch(drawingLookup, /localStorage\.getItem\(['\"]projectRequests/);

/* Public Debit Note relationship reads use the PostgreSQL-backed authority
 * cache; only the legacy mutation helpers keep the historical browser list. */
assert.match(workflowService, /import \{ listDebitNotes \} from '..\/services\/debitNoteApi\.js'/);
assert.match(workflowService, /export const hydrateDebitNoteAuthority/);
assert.match(workflowService, /export const setDebitNoteAuthorityCache/);
assert.match(workflowService, /export const getDebitNotes = \(\) => debitNoteAuthorityCache/);
assert.match(workflowService, /export const getDebitNotesForRejection/);
assert.match(workflowService, /export const getDebitNotesForQualityCheck/);
assert.match(workflowService, /export const getDebitNotesForReceipt/);
assert.match(workflowService, /excludeDebitNoteNumber/);
assert.match(workflowService, /const getLegacyDebitNotes = \(\) => getList\(WF\.debitNotes\)/);

assert.match(app, /hydrateProjectAuthorityData\(\)/);
assert.match(app, /hydrateDebitNoteAuthority\(\)/);
assert.match(app, /Project lifecycle authority could not be loaded from PostgreSQL/);
assert.match(app, /Debit Note relationship authority could not be loaded from PostgreSQL/);
assert.match(debitPage, /setDebitNoteAuthorityCache\(nextNotes\)/);

console.log('Project lifecycle and Debit Note authority consumer checks passed.');
