import('./server/database.js').then(async db => {
  const pool = await db.getPool();
  const { rows } = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name='customer_invoice_items' ORDER BY ordinal_position`);
  console.log('customer_invoice_items:', JSON.stringify(rows, null, 2));
  const { rows: rows2 } = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name='delivery_challan_items' ORDER BY ordinal_position`);
  console.log('delivery_challan_items:', JSON.stringify(rows2, null, 2));
  const { rows: rows3 } = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name='delivery_challans' ORDER BY ordinal_position`);
  console.log('delivery_challans:', JSON.stringify(rows3, null, 2));
  const { rows: rows4 } = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name='customer_invoices' ORDER BY ordinal_position`);
  console.log('customer_invoices:', JSON.stringify(rows4, null, 2));
})();
