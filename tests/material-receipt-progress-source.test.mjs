import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync('src/pages/MaterialReceiptsPage.jsx', 'utf8');
assert.match(source, /match\(Array\.isArray\(prog\?\.lines\) \? prog\.lines : \[\], it\)/);
assert.match(source, /hydrateDebitNoteAuthority\(\)/);
assert.match(source, /debit-note-authority-updated/);
assert.match(source, /totalClaimedQty/);
assert.match(source, /debitNoteLabels\(dn\.numbers\)/);
console.log('Material Receipt PO progress line guard passed.');
