import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = read('../src/App.jsx');
const sidebar = read('../src/components/Sidebar.jsx');
const addableSelect = read('../src/components/AddableSelect.jsx');
const inventoryPage = read('../src/pages/InventoryPage.jsx');

assert.equal(existsSync(new URL('../src/pages/MasterDataPage.jsx', import.meta.url)), false, 'obsolete page component is removed');
assert.equal(app.includes("import MasterDataPage from './pages/MasterDataPage.jsx';"), false, 'obsolete component is not imported');
assert.equal(app.includes('<Route path="/master-data" element={<Navigate to="/" replace />} />'), true, 'old route redirects to the authenticated home route');
assert.equal(sidebar.includes("label: 'Material & UOM Master'"), false, 'obsolete page is absent from Utilities navigation');
assert.equal(/listMasters\(\s*masterMeta\.kind\s*\)/.test(addableSelect), true, 'shared unit selectors still read PostgreSQL UOM values');
assert.equal(addableSelect.includes("createMaster('uoms'"), true, 'shared unit selectors still support authorized UOM additions');
assert.equal(inventoryPage.includes("listMasters('uoms')"), true, 'Inventory retains PostgreSQL UOM handling');

console.log('Material & UOM Master page removal checks: 7 passed.');
