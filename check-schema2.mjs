import('./server/database.js').then(async (mod) => {
  const pool = mod.getPool();
  const r = await pool.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name='vyavastha_purchase_requests' ORDER BY ordinal_position");
  console.log('vyavastha_purchase_requests columns:');
  r.rows.forEach(c => console.log(' -', c.column_name, c.data_type));
  const ri = await pool.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name='vyavastha_purchase_request_items' ORDER BY ordinal_position");
  console.log('vyavastha_purchase_request_items columns:');
  ri.rows.forEach(c => console.log(' -', c.column_name, c.data_type));
  const ra = await pool.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name='vyavastha_purchase_request_attachments' ORDER BY ordinal_position");
  console.log('vyavastha_purchase_request_attachments columns:');
  ra.rows.forEach(c => console.log(' -', c.column_name, c.data_type));
  await pool.end();
}).catch(error => { console.error(error.message); process.exit(1); });
