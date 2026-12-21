// Read the database directly using the existing pool setup
import { getPool } from './server/database.js';

async function main() {
  const pool = await getPool();
  
  console.log('=== customer_invoice_items ===');
  const { rows: ciItems } = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name='customer_invoice_items' ORDER BY ordinal_position`);
  console.log(JSON.stringify(ciItems, null, 2));
  
  console.log('\n=== delivery_challan_items ===');
  const { rows: dcItems } = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name='delivery_challan_items' ORDER BY ordinal_position`);
  console.log(JSON.stringify(dcItems, null, 2));
  
  console.log('\n=== delivery_challans ===');
  const { rows: dc } = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name='delivery_challans' ORDER BY ordinal_position`);
  console.log(JSON.stringify(dc, null, 2));
  
  console.log('\n=== customer_invoices ===');
  const { rows: inv } = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name='customer_invoices' ORDER BY ordinal_position`);
  console.log(JSON.stringify(inv, null, 2));
  
  await pool.end();
}

main().catch(console.error);
