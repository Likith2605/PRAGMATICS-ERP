import('./server/database.js').then(async mod => {
  const { getPool } = mod;
  const pool = await getPool();
  const res = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name");
  console.log('Tables:');
  res.rows.forEach(r => console.log('  ', r.table_name));
  await pool.end();
});