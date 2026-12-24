import { getPool, closeDatabase } from '../server/database.js';

for (const table of ['inventory_items', 'consumables_stock', 'consumables_low_stock_alert_state', 'inventory_low_stock_alert_state', 'erp_notifications', 'erp_notification_reads', 'erp_notification_failures']) {
  const columns = await getPool().query(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1
      ORDER BY ordinal_position`,
    [table]
  );
  console.log(`\n== ${table}`);
  for (const row of columns.rows) {
    console.log(`${row.column_name} ${row.data_type} ${row.is_nullable === 'NO' ? 'NOT NULL' : ''} ${row.column_default ? `DEFAULT ${row.column_default}` : ''}`);
  }
}
await closeDatabase();
