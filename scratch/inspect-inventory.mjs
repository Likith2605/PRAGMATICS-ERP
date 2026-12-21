import { getPool, closeDatabase } from '../server/database.js';
try {
 const db=getPool();
 const ind=await db.query(`select indent_number,so_number,project_id,status,payload from purchase_indents where deleted_at is null order by created_at desc limit 2`);
 for (const row of ind.rows) console.log('INDENT',JSON.stringify({number:row.indent_number,so:row.so_number,project:row.project_id,status:row.status,keys:Object.keys(row.payload||{}),items:row.payload?.items?.slice?.(0,4)?.map(x=>({keys:Object.keys(x),id:x.id,itemCode:x.itemCode||x.item_code,name:x.itemName||x.materialName,qty:x.quantity||x.requiredQty}))}));
 const po=await db.query(`select po_number,indent_number,vendor_name,status,payload from purchase_orders where deleted_at is null order by created_at desc limit 2`);
 for (const row of po.rows) console.log('PO',JSON.stringify({number:row.po_number,indent:row.indent_number,vendor:row.vendor_name,status:row.status,keys:Object.keys(row.payload||{}),items:row.payload?.items?.slice?.(0,4)?.map(x=>({keys:Object.keys(x),id:x.id,itemCode:x.itemCode||x.item_code,name:x.itemName||x.materialName,qty:x.quantity||x.orderedQty})),receipts:row.payload?.receipts||row.payload?.receiptReferences}));
} finally { await closeDatabase(); }
