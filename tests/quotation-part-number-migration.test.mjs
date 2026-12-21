import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing to use DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') {
  throw new Error('Refusing to run quotation migration tests outside vyavastha_test.');
}

const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing quotation migration test writes outside vyavastha_test.');
}

const client = await pool.connect();
const suffix = randomUUID().replace(/-/g, '');
const standardNumber = `QTMIG-S-${suffix}`;
const machineNumber = `QTMIG-M-${suffix}`;
const today = new Date().toISOString().slice(0, 10);
const makePayload = (quotationNumber, template, item) => ({
  quotationDetails: { quotationNumber, quotationDate: today, quotationTemplate: template },
  customerDetails: { customerName: 'Quotation Migration Test' },
  items: [item],
  totals: { subtotal: 20, grandTotal: 20 }
});

try {
  await client.query('BEGIN');
  const standardItem = { drawingNo: 'DRAW-001', itemName: 'Standard description', quantity: 2, unitPrice: 10, amount: 20 };
  const machineItem = { itemName: 'MACHINE-DRAW-002', description: 'Machine description', quantity: 2, unitPrice: 10, amount: 20 };
  for (const [number, template, item] of [
    [standardNumber, 'standard_part', standardItem],
    [machineNumber, 'machine_equipment', machineItem]
  ]) {
    await client.query(
      `INSERT INTO quotations(quotation_number,customer_name,quotation_date,grand_total,payload,created_by,updated_by)
       VALUES($1,'Quotation Migration Test',$2,20,$3::jsonb,'migration-test','migration-test')`,
      [number, today, JSON.stringify(makePayload(number, template, item))]
    );
    await client.query(
      `INSERT INTO quotation_items(quotation_number,line_number,item_name,quantity,unit_price,line_amount,payload)
       VALUES($1,1,$2,2,10,20,$3::jsonb)`,
      [number, item.itemName, JSON.stringify(item)]
    );
  }

  const migration = await readFile(new URL('../migrations/086_quotation_item_part_number.sql', import.meta.url), 'utf8');
  await client.query(migration);

  const standard = await client.query(
    `SELECT q.payload->'items'->0 AS item, qi.item_part_number, qi.item_name, qi.payload AS line_payload
     FROM quotations q JOIN quotation_items qi USING (quotation_number)
     WHERE q.quotation_number=$1`,
    [standardNumber]
  );
  assert.equal(standard.rows[0].item.partNumber, 'DRAW-001');
  assert.equal(standard.rows[0].item.itemName, 'Standard description');
  assert.equal(standard.rows[0].item.drawingNo, 'DRAW-001');
  assert.equal(standard.rows[0].item_part_number, 'DRAW-001');
  assert.equal(standard.rows[0].item_name, 'Standard description');
  assert.equal(standard.rows[0].line_payload.partNumber, 'DRAW-001');

  const machine = await client.query(
    `SELECT q.payload->'items'->0 AS item, q.grand_total, qi.item_part_number, qi.item_name, qi.payload AS line_payload
     FROM quotations q JOIN quotation_items qi USING (quotation_number)
     WHERE q.quotation_number=$1`,
    [machineNumber]
  );
  assert.equal(machine.rows[0].item.partNumber, 'MACHINE-DRAW-002');
  assert.equal(machine.rows[0].item.itemName, 'Machine description');
  assert.equal(machine.rows[0].item.description, 'Machine description');
  assert.equal(machine.rows[0].item_part_number, 'MACHINE-DRAW-002');
  assert.equal(machine.rows[0].item_name, 'Machine description');
  assert.equal(machine.rows[0].line_payload.partNumber, 'MACHINE-DRAW-002');
  assert.equal(Number(machine.rows[0].grand_total), 20);

  const drawingColumn = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name='ballooning_drawings' AND column_name='drawing_no'`
  );
  assert.equal(drawingColumn.rowCount, 1, 'Unrelated ballooning drawing-number column remains present.');
  console.log('Quotation item/part-number migration tests passed.');
} finally {
  await client.query('ROLLBACK');
  client.release();
  await pool.end();
}
