import 'dotenv/config';
const url = process.env.ERP_TEST_DATABASE_URL;
if (!url) throw new Error('ERP_TEST_DATABASE_URL required');
const pg = (await import('pg')).default;
const pool = new pg.Pool({ connectionString: url });
if ((await pool.query('SELECT current_database() AS n')).rows[0].n !== 'vyavastha_test') throw new Error('Refusing cleanup outside test database');
const qcs = (await pool.query("SELECT qc_number FROM purchase_indent_quality_checks WHERE qc_number LIKE 'QC-IQ-%'")).rows.map((r) => r.qc_number);
const indents = (await pool.query("SELECT indent_number FROM purchase_indents WHERE indent_number LIKE 'IND-IQ-%'")).rows.map((r) => r.indent_number);
const pos = (await pool.query("SELECT po_number FROM purchase_orders WHERE po_number LIKE 'PO-IQ-%'")).rows.map((r) => r.po_number);
const quotes = (await pool.query("SELECT quotation_number FROM vendor_quotations WHERE quotation_number LIKE 'VQ-IQ-%'")).rows.map((r) => r.quotation_number);
const enquiries = (await pool.query("SELECT enquiry_number FROM vendor_enquiries WHERE enquiry_number LIKE 'VE-IQ-%'")).rows.map((r) => r.enquiry_number);
const items = (await pool.query("SELECT item_code FROM inventory_items WHERE item_code LIKE 'IQ-%' OR item_code LIKE 'FOREIGN-%'")).rows.map((r) => r.item_code);
console.log({ qcs: qcs.length, indents: indents.length, pos: pos.length, quotes: quotes.length, enquiries: enquiries.length, items: items.length });
for (const qc of qcs) {
  await pool.query('DELETE FROM purchase_indent_qc_stock_audit WHERE qc_number=$1', [qc]);
  await pool.query('DELETE FROM purchase_indent_qc_stock_movements WHERE qc_number=$1', [qc]);
  await pool.query('DELETE FROM purchase_indent_quality_audit WHERE qc_number=$1', [qc]);
}
for (const item of items) {
  await pool.query('DELETE FROM stock_ledger_entries WHERE item_code=$1', [item]);
  await pool.query('DELETE FROM inventory_location_batch_balances WHERE item_code=$1', [item]);
  await pool.query('DELETE FROM inventory_location_balances WHERE item_code=$1', [item]);
  await pool.query('DELETE FROM inventory_batches WHERE item_code=$1', [item]);
}
await pool.query("DELETE FROM erp_audit_log WHERE module='inventoryItems' AND record_id LIKE 'IQ-%'");
await pool.query("DELETE FROM erp_audit_log WHERE module='purchaseIndent' AND record_id LIKE 'IND-IQ-%'");
await pool.query("DELETE FROM procurement_record_audit WHERE record_id LIKE 'IND-IQ-%'");
for (const qc of qcs) await pool.query('DELETE FROM purchase_indent_quality_checks WHERE qc_number=$1', [qc]);
for (const po of pos) {
  await pool.query('DELETE FROM purchase_order_audit WHERE po_number=$1', [po]);
  await pool.query('DELETE FROM purchase_orders WHERE po_number=$1', [po]);
}
for (const q of quotes) await pool.query('DELETE FROM vendor_quotations WHERE quotation_number=$1', [q]);
for (const e of enquiries) await pool.query('DELETE FROM vendor_enquiries WHERE enquiry_number=$1', [e]);
for (const i of indents) await pool.query('DELETE FROM purchase_indents WHERE indent_number=$1', [i]);
for (const item of items) await pool.query('DELETE FROM inventory_items WHERE item_code=$1', [item]);
console.log('Removed Stage 1 test fixtures.');
await pool.end();
