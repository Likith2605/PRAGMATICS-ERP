import {getPool,closeDatabase} from '../server/database.js';
try{const p=getPool();for(const q of [
`select table_name from information_schema.tables where table_schema='public' and (table_name ilike '%stock%' or table_name ilike '%inventory%' or table_name ilike '%quality%' or table_name ilike '%qc%') order by table_name`,
`select table_name,column_name from information_schema.columns where table_schema='public' and table_name in ('inventory_items','stock_ledger_entries','consumables_stock','inventory_locations','incoming_quality_checks','material_receipts') order by table_name,ordinal_position`,
`select store_type,display_name from inventory_locations order by store_type`
]){try{console.log(JSON.stringify((await p.query(q)).rows))}catch(e){console.log('ERROR',e.message)}}}finally{await closeDatabase()}
