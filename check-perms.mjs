import('./server/database.js').then(async (mod) => {
  const pool = mod.getPool();
  const r = await pool.query("SELECT role_key, department, permissions FROM role_permission_catalog WHERE role_key IN ('production_manager','production_employee') ORDER BY role_key");
  console.log('role_permission_catalog for production roles:');
  r.rows.forEach(c => console.log(' -', c.role_key, c.department, JSON.stringify(c.permissions)));
  await pool.end();
}).catch(error => { console.error(error.message); process.exit(1); });
