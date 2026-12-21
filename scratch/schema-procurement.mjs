import {getPool,closeDatabase} from '../server/database.js';
try{const p=getPool();for(const t of ['vendor_quotation_revisions']){const r=await p.query('select column_name,is_nullable,column_default from information_schema.columns where table_schema=$1 and table_name=$2 order by ordinal_position',['public',t]);console.log(t,JSON.stringify(r.rows));}}finally{await closeDatabase()}
