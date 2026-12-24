import('./server/database.js').then(async (mod) => {
  const pool = mod.getPool();
  const r = await pool.query("SELECT * FROM role_permission_catalog LIMIT 20");
  console.log('role_permission_catalog rows (first 20):');
  r.rows.forEach(c => console.log(' -', JSON.stringify(c)));
  const departments = await pool.query("SELECT DISTINCT department FROM role_permission_catalog");
  console.log('departments:', departments.rows.map(r => r.department));
  await pool.end();
}).catch(error => { console.error(error.message); process.exit(1); });
