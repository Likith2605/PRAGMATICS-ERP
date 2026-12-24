import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (relativePath) => readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
const button = read('../src/components/DeleteIconButton.jsx');
const buttonCss = read('../src/components/delete-icon-button.css');
const quotationCss = read('../src/styles/quotation.css');
const enquiriesPage = read('../src/pages/ProjectRequestPage.jsx');
const enquiryRoutes = read('../server/enquiryRoutes.js');
const tallyPage = read('../src/pages/TallyExportPage.jsx');
const tallyRoutes = read('../server/tallyExportRoutes.js');
const enquiryTests = read('./enquiries-api.test.mjs');

assert.match(button, /import \{ Trash2 \} from 'lucide-react'/, 'shared delete control imports the valid Lucide Trash2 icon');
assert.match(button, /aria-label=\{accessibleLabel\}/, 'shared delete control always has an accessible name');
assert.match(button, /title=\{title \|\| accessibleLabel\}/, 'shared delete control has a Delete tooltip by default');
assert.match(button, /if \(busy \|\| disabled \|\| pendingRef\.current\) return/, 'shared control blocks duplicate actions while deletion is pending');
assert.match(buttonCss, /\.erp-delete-icon-btn\.erp-delete-icon-btn\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;[^}]*padding:\s*0;[^}]*color:\s*#b91c1c;/s, 'specific shared styles retain a visible red square icon despite button-small rules');
assert.match(buttonCss, /\.erp-delete-icon-btn\.erp-delete-icon-btn svg\s*\{[^}]*display:\s*block;[^}]*width:\s*16px;[^}]*height:\s*16px;/s, 'icon keeps an explicit visible size');
assert.match(buttonCss, /\.erp-delete-icon-btn\.erp-delete-icon-btn:hover:not\(:disabled\)[\s\S]*?background:\s*#fef2f2;/, 'delete button has a red hover state');
assert.match(quotationCss, /\.history-table\.project-request-table th:last-child, \.history-table\.project-request-table td:last-child\s*\{\s*min-width:\s*260px;\s*\}/, 'Customer Enquiries action column reserves space for all actions');
assert.match(quotationCss, /\.history-table-wrapper\s*\{\s*overflow-x:\s*auto;\s*\}/, 'tables can scroll instead of clipping the delete control');

assert.match(enquiriesPage, /\{isAdmin\(\)\s*&&\s*\([\s\S]*?<DeleteIconButton[\s\S]*?onClick=\{\(\) => deleteProject\(project\.projectId\)\}/, 'Customer Enquiry deletion remains Admin-only and uses its existing handler');
assert.match(enquiriesPage, /window\.prompt\(`Reason for deleting enquiry/,'Customer Enquiry deletion keeps its reason prompt');
assert.match(enquiriesPage, /await deleteEnquiry\(id, project\.version, reason\)/, 'Customer Enquiry deletion uses the existing API');
assert.match(enquiriesPage, /await listEnquiries\(\);\s*setProjects\(updated\)/, 'Customer Enquiry list refreshes after deletion');
assert.match(enquiriesPage, /Enquiry \$\{id\} deleted successfully\./, 'successful Customer Enquiry deletion is reported');
assert.match(enquiriesPage, /window\.alert\(error\.message \|\| 'Enquiry deletion failed\.'/ , 'Customer Enquiry deletion errors are reported');
assert.match(enquiryRoutes, /router\.delete\('\/:id',\s*requireAdmin,/, 'the enquiry API continues to enforce Admin authorization');
assert.match(enquiryTests, /unauthenticatedDelete\.status === 401/, 'the Enquiry API regression suite verifies unauthorized deletion is rejected');

assert.match(tallyPage, /isAdmin\(\)\s*&&\s*String\(rec\.export_status\)\.toLowerCase\(\) === 'failed'\s*&&\s*\(\s*<DeleteIconButton/, 'Tally delete is shown only to Admins for failed exports');
assert.match(tallyPage, /await loadExportHistory\(\);\s*setExportMessage\(\{ type: 'success'/, 'Tally history refreshes and reports successful deletion');
assert.match(tallyPage, /setExportMessage\(\{ type: 'error'/, 'Tally delete errors are shown to the user');
assert.match(tallyPage, /window\.confirm\('Delete this failed export record\?/, 'Tally deletion keeps its confirmation dialog');
assert.match(tallyRoutes, /router\.delete\('\/tally-export\/history\/:id',\s*requireAdmin,/, 'Tally deletion continues to enforce backend Admin authorization');

console.log('Delete icon regression checks passed.');
