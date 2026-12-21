import { getPool, closeDatabase } from '../server/database.js';
try {
 const db=getPool();
 const identity=await db.query('select current_database() as db');
 console.log('DATABASE',identity.rows[0].db);
 for(const table of ['purchase_orders','inventory_items','inventory_stock_balances','consumables_stock','consumables_inward_documents','consumables_inward_lines','consumables_stock_movements','consumables_audit','material_receipts','incoming_quality_checks']){
  const r=await db.query('select column_name,data_type from information_schema.columns where table_schema=$1 and table_name=$2 order by ordinal_position',['public',table]);
  console.log('TABLE',table,JSON.stringify(r.rows));
 }
 for(const table of ['purchase_orders','consumables_stock','consumables_inward_documents','consumables_inward_lines','consumables_stock_movements','consumables_audit']){
  const r=await db.query('select count(*)::int n from public.'+table);console.log('COUNT',table,r.rows[0].n);
 }
 const idx=await db.query(`select tablename,indexname,indexdef from pg_indexes where schemaname='public' and tablename=any($1::text[]) order by tablename,indexname`,[['purchase_orders','consumables_stock','consumables_inward_documents','consumables_inward_lines','consumables_stock_movements','consumables_audit']]);
 console.log('INDEXES',JSON.stringify(idx.rows));
}finally{await closeDatabase()}
