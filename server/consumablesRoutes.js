import express from 'express';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import XLSX from 'xlsx';
import { getPool } from './database.js';
import { hasPermissionForRole } from './departmentAccess.js';
import { reconcileConsumablesLowStock, reconcileAllConsumablesLowStock } from './consumablesLowStock.js';
import { notifyEvent } from './notificationService.js';

const router=express.Router();
const admin=u=>u?.roleKey==='admin'||u?.role==='Administrator';
const can=(req,perm)=>admin(req.user)||hasPermissionForRole(req.user?.roleKey,[perm,'store.module'],req.user?.rolePermissions);
const guard=(perm)=>(req,res,next)=>can(req,perm)?next():res.status(403).json({error:'Permission denied'});
const userId=req=>String(req.user?.id||req.user?.employeeId||req.user?.email||'');
const fail=(res,e)=>res.status(e.status||500).json({error:e.message||'Request failed'});
const actorName=req=>String(req.user?.username||req.user?.email||userId(req));
const badRequest=(message)=>Object.assign(new Error(message),{status:400});
const conflict=(message)=>Object.assign(new Error(message),{status:409});
const forbiddenError=(message)=>Object.assign(new Error(message),{status:403});
const notFoundError=(message)=>Object.assign(new Error(message),{status:404});
const isConsumablesPurchaseOrder=(po)=>String(po?.payload?.poDetails?.purchaseType||po?.payload?.purchaseType||po?.indent_purchase_type||'').toUpperCase()==='CONSUMABLES';
const normalizeInwardAttachments=(attachments)=>Array.isArray(attachments)?attachments.filter(item=>item&&typeof item==='object'&&item.id).map(item=>({id:String(item.id),name:String(item.name||item.fileName||'document'),type:String(item.type||item.mimeType||'application/octet-stream'),size:Number(item.size||item.sizeBytes||0),kind:String(item.kind||'Supporting Document'),uploadedAt:item.uploadedAt||new Date().toISOString()})):[];
const isDateText=(value)=>/^\d{4}-\d{2}-\d{2}$/.test(String(value||''))&&!Number.isNaN(Date.parse(String(value)));
const normalizeRequestLines=(items)=>{
 if(!Array.isArray(items)||!items.length)throw badRequest('At least one consumable item is required');
 const lines=items.map(it=>({itemCode:String(it?.itemCode||'').trim(),quantity:Number(it?.quantity),description:String(it?.description||'').trim().slice(0,500),unit:String(it?.unit||'').trim().slice(0,40),requiredDate:String(it?.requiredDate||'').trim()}));
 if(lines.some(l=>!l.itemCode||!Number.isFinite(l.quantity)||l.quantity<=0))throw badRequest('Every request line requires an item and positive quantity');
 if(new Set(lines.map(l=>l.itemCode.toLowerCase())).size!==lines.length)throw badRequest('Duplicate item lines are not allowed. Combine the quantity for each item into a single line.');
 if(lines.some(l=>l.requiredDate&&!isDateText(l.requiredDate)))throw badRequest('Required Date must be a valid date (YYYY-MM-DD)');
 return lines;
};
const resolveRequestLines=async(client,items)=>{
 const lines=normalizeRequestLines(items);
 for(const line of lines){
  const master=await client.query('SELECT item_code,material_name,unit FROM inventory_items WHERE item_code=$1 AND deleted_at IS NULL',[line.itemCode]);
  if(!master.rowCount)throw badRequest(`Consumables item ${line.itemCode} was not found`);
  if(!line.description)line.description=master.rows[0].material_name||'';
  if(!line.unit)line.unit=master.rows[0].unit||'Nos';
 }
 return lines;
};
const ensureConsumablesInventoryItem=async(client,line)=>{
 const partNumber=String(line?.partNumber||'').trim();
 const material=String(line?.materialName||line?.material||'').trim();
 const description=String(line?.itemName||line?.description||material||partNumber).trim();
 const unit=String(line?.unit||'Nos').trim()||'Nos';
 const rawPrice=Number(line?.unitPrice);
 const unitPrice=Number.isFinite(rawPrice)&&rawPrice>0?rawPrice:0;
 const identity=partNumber||material||description;
 if(!identity)throw badRequest('Purchase Request item requires a part number or material description');
 await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`consumables-item:${identity.toLowerCase()}`]);
 const existing=await client.query(`SELECT i.item_code,COALESCE(s.item_overrides,'{}'::jsonb) item_overrides
   FROM inventory_items i LEFT JOIN consumables_stock s USING(item_code)
   WHERE i.deleted_at IS NULL AND (s.item_code IS NOT NULL OR lower(COALESCE(i.category,''))='consumables')
     AND (($1<>'' AND (lower(i.item_code)=lower($1)
       OR lower(COALESCE(s.item_overrides->>'partNumber',i.payload->>'partNumber',i.payload->>'part_number',i.payload->>'partNo',''))=lower($1)))
       OR ($1='' AND (($2<>'' AND lower(COALESCE(s.item_overrides->>'material',i.payload->>'material',i.payload->>'materialName',i.material_name,''))=lower($2))
       OR ($3<>'' AND lower(COALESCE(s.item_overrides->>'description',i.payload->>'description',i.material_name,''))=lower($3)))))
   ORDER BY CASE WHEN $1<>'' AND lower(i.item_code)=lower($1) THEN 0
                 WHEN $1<>'' AND lower(COALESCE(s.item_overrides->>'partNumber',i.payload->>'partNumber',i.payload->>'part_number',i.payload->>'partNo',''))=lower($1) THEN 1
                 WHEN $2<>'' AND lower(COALESCE(s.item_overrides->>'material',i.payload->>'material',i.payload->>'materialName',i.material_name,''))=lower($2) THEN 2 ELSE 3 END,
            i.item_code
   LIMIT 1 FOR UPDATE OF i`,[partNumber,material,description]);
 let itemCode=existing.rows[0]?.item_code;
 if(!itemCode){
   itemCode=`CS-CONS-${randomUUID().replaceAll('-','').slice(0,16).toUpperCase()}`;
   await client.query(`INSERT INTO inventory_items(item_code,material_name,category,unit,current_qty,reorder_level,min_order_qty,unit_price,payload)
     VALUES($1,$2,'Consumables',$3,0,0,0,$4,$5::jsonb)`,[itemCode,material||description,unit,unitPrice,JSON.stringify({partNumber,description,material,unit,...(unitPrice>0?{unitPrice}:{})})]);
   await client.query('INSERT INTO consumables_stock(item_code,item_overrides) VALUES($1,$2::jsonb) ON CONFLICT(item_code) DO NOTHING',[itemCode,JSON.stringify({partNumber,description,material,unit,...(unitPrice>0?{unitPrice}:{})})]);
   return itemCode;
 }
 await client.query('INSERT INTO consumables_stock(item_code) VALUES($1) ON CONFLICT(item_code) DO NOTHING',[itemCode]);
 const current=await client.query('SELECT item_overrides FROM consumables_stock WHERE item_code=$1 FOR UPDATE',[itemCode]);
 const prior=current.rows[0]?.item_overrides||{};
 const overrides={...prior,
   ...(!String(prior.partNumber||'').trim()&&partNumber?{partNumber}:{}),
   ...(!String(prior.description||'').trim()&&description?{description}:{}),
   ...(!String(prior.material||'').trim()&&material?{material}:{}),
   ...(!String(prior.unit||'').trim()&&unit?{unit}:{}),
   ...(!(Number(prior.unitPrice)>0)&&unitPrice>0?{unitPrice}:{})
 };
 await client.query('UPDATE consumables_stock SET item_overrides=$2::jsonb,updated_at=now() WHERE item_code=$1',[itemCode,JSON.stringify(overrides)]);
 return itemCode;
};
const reorderSql=`
WITH open_request_lines AS (
 SELECT i.item_code, r.pr_number, line.id request_item_id,
        CASE WHEN r.status='Approved' THEN COALESCE(NULLIF(line.payload->>'approvedQty','')::numeric,line.quantity)
             WHEN r.status='Partially Approved' THEN COALESCE(NULLIF(line.payload->>'approvedQty','')::numeric,0)
             ELSE line.quantity END approved_or_requested_qty,
        COALESCE((SELECT SUM(receipt.received_qty)::numeric
          FROM consumables_inward_lines receipt
          JOIN consumables_inward_documents doc ON doc.id=receipt.inward_id AND doc.posted=true
          WHERE receipt.po_number=r.pr_number AND receipt.po_item_key=line.id),0)::numeric received_qty
 FROM vyavastha_purchase_requests r
 JOIN vyavastha_purchase_request_items line ON line.purchase_request_id=r.id
 JOIN inventory_items i ON i.deleted_at IS NULL AND (
   lower(i.item_code)=lower(line.part_number)
   OR lower(COALESCE(i.payload->>'partNumber',i.payload->>'part_number',i.payload->>'partNo',''))=lower(line.part_number)
   OR lower(COALESCE((SELECT st.item_overrides->>'partNumber' FROM consumables_stock st WHERE st.item_code=i.item_code),''))=lower(line.part_number)
 )
 WHERE r.deleted_at IS NULL AND r.request_category='CONSUMABLES_STORE'
   AND upper(r.status) IN ('PENDING APPROVAL','PARTIALLY APPROVED','APPROVED')
), open_requests AS (
 SELECT item_code, COUNT(*) FILTER(WHERE approved_or_requested_qty>received_qty)::integer request_count,
        SUM(GREATEST(0,approved_or_requested_qty-received_qty))::numeric quantity,
        jsonb_agg(pr_number) FILTER(WHERE approved_or_requested_qty>received_qty) request_numbers
 FROM open_request_lines GROUP BY item_code
)
SELECT i.item_code,
       COALESCE(NULLIF(s.item_overrides->>'description',''),i.material_name) material_name,
       COALESCE(s.quantity,0)::numeric quantity,
       GREATEST(0,COALESCE(s.quantity,0)-COALESCE(s.reserved_qty,0))::numeric available,
       COALESCE(s.minimum_quantity,0)::numeric minimum,
       COALESCE(s.reorder_quantity,i.reorder_level,0)::numeric reorder_level,
       COALESCE(i.min_order_qty,0)::numeric minimum_order_quantity,
       COALESCE(o.request_count,0)::integer open_request_count,
       COALESCE(o.quantity,0)::numeric open_requested_quantity,
       COALESCE(o.quantity,0)::numeric procurement_outstanding_quantity,
       COALESCE(o.request_numbers,'[]'::jsonb) open_request_numbers,
       0::numeric indent_outstanding_quantity,
       0::numeric po_outstanding_quantity,
       GREATEST(0,COALESCE(s.reorder_quantity,i.reorder_level,0)-GREATEST(0,COALESCE(s.quantity,0)-COALESCE(s.reserved_qty,0))-COALESCE(o.quantity,0))::numeric uncovered_shortage,
       CASE WHEN COALESCE(o.quantity,0)=0
         THEN GREATEST(COALESCE(i.min_order_qty,0),COALESCE(s.reorder_quantity,i.reorder_level,0)-GREATEST(0,COALESCE(s.quantity,0)-COALESCE(s.reserved_qty,0)))::numeric
         ELSE GREATEST(0,COALESCE(s.reorder_quantity,i.reorder_level,0)-GREATEST(0,COALESCE(s.quantity,0)-COALESCE(s.reserved_qty,0))-COALESCE(o.quantity,0))::numeric END suggested
FROM inventory_items i LEFT JOIN consumables_stock s USING(item_code)
LEFT JOIN open_requests o USING(item_code)
 WHERE i.deleted_at IS NULL AND (s.item_code IS NOT NULL OR lower(COALESCE(i.category,''))='consumables')
 AND GREATEST(COALESCE(s.minimum_quantity,0),COALESCE(s.reorder_quantity,i.reorder_level,0))>0
 AND GREATEST(0,COALESCE(s.quantity,0)-COALESCE(s.reserved_qty,0))<=GREATEST(COALESCE(s.minimum_quantity,0),COALESCE(s.reorder_quantity,i.reorder_level,0))
ORDER BY i.material_name`;
router.get('/stock',(req,res,next)=>can(req,'inventory.view')||can(req,'material_request.create')||can(req,'inventory.item.lookup')?next():res.status(403).json({error:'Consumables stock read access denied'}),async(req,res)=>{try{const r=await getPool().query(`SELECT i.item_code,
 COALESCE(NULLIF(s.item_overrides->>'partNumber',''),NULLIF(i.payload->>'partNumber',''),NULLIF(i.payload->>'part_number',''),NULLIF(i.payload->>'partNo',''),NULLIF(i.payload->>'part_no',''),pr.part_number) part_number,
 COALESCE(NULLIF(s.item_overrides->>'material',''),NULLIF(i.payload->>'material',''),NULLIF(i.payload->>'materialName',''),pr.material_name) material,
 COALESCE(NULLIF(i.category,''),NULLIF(i.payload->>'category','')) category,
 COALESCE(NULLIF(s.item_overrides->>'unit',''),NULLIF(i.payload->>'unit',''),NULLIF(i.unit,''),pr.unit) unit,COALESCE(CASE WHEN COALESCE(s.item_overrides->>'unitPrice','') ~ '^[0-9]+([.][0-9]+)?$' AND (s.item_overrides->>'unitPrice')::numeric>0 THEN (s.item_overrides->>'unitPrice')::numeric END,price.unit_price,po.unit_price,NULLIF(i.unit_price,0),CASE WHEN COALESCE(i.payload->>'unitPrice','') ~ '^[0-9]+([.][0-9]+)?$' THEN (i.payload->>'unitPrice')::numeric END) unit_price,
 COALESCE(i.payload->>'specification',i.payload->>'spec','') specification,
 COALESCE(s.quantity,0) quantity,COALESCE(s.reserved_qty,0) reserved_qty,
 GREATEST(0,COALESCE(s.quantity,0)-COALESCE(s.reserved_qty,0)) available_qty,
 COALESCE(s.minimum_quantity,0) minimum_quantity,COALESCE(s.reorder_quantity,i.reorder_level,0) reorder_level,
 GREATEST(COALESCE(s.minimum_quantity,0),COALESCE(s.reorder_quantity,i.reorder_level,0)) effective_reorder_level,
 CASE WHEN GREATEST(0,COALESCE(s.quantity,0)-COALESCE(s.reserved_qty,0))<=0 THEN 'OUT_OF_STOCK'
       WHEN GREATEST(COALESCE(s.minimum_quantity,0),COALESCE(s.reorder_quantity,i.reorder_level,0))>0 AND GREATEST(0,COALESCE(s.quantity,0)-COALESCE(s.reserved_qty,0))<=GREATEST(COALESCE(s.minimum_quantity,0),COALESCE(s.reorder_quantity,i.reorder_level,0)) THEN 'LOW_STOCK'
       ELSE 'IN_STOCK' END stock_status,
 CASE WHEN GREATEST(COALESCE(s.minimum_quantity,0),COALESCE(s.reorder_quantity,i.reorder_level,0))>0 THEN GREATEST(0,GREATEST(COALESCE(s.minimum_quantity,0),COALESCE(s.reorder_quantity,i.reorder_level,0))-GREATEST(0,COALESCE(s.quantity,0)-COALESCE(s.reserved_qty,0))) ELSE 0 END shortage_qty
 FROM inventory_items i LEFT JOIN consumables_stock s USING(item_code)
 LEFT JOIN LATERAL (SELECT NULLIF(l.unit_cost,0) unit_price FROM consumables_inward_lines l JOIN consumables_inward_documents d ON d.id=l.inward_id AND d.posted=true WHERE l.item_code=i.item_code AND l.unit_cost>0 ORDER BY d.posted_at DESC NULLS LAST,d.created_at DESC,l.line_number DESC LIMIT 1) price ON true
 LEFT JOIN LATERAL (SELECT line.part_number,line.material_name,line.unit FROM consumables_inward_lines l JOIN consumables_inward_documents d ON d.id=l.inward_id AND d.posted=true JOIN vyavastha_purchase_requests r ON r.pr_number=l.po_number AND r.deleted_at IS NULL AND r.request_category='CONSUMABLES_STORE' JOIN vyavastha_purchase_request_items line ON line.id=l.po_item_key WHERE l.item_code=i.item_code ORDER BY d.posted_at DESC NULLS LAST,d.created_at DESC,l.line_number DESC LIMIT 1) pr ON true
 LEFT JOIN LATERAL (SELECT
   COALESCE(NULLIF(line.value->>'partNumber',''),NULLIF(line.value->>'part_number',''),NULLIF(line.value->>'partNo',''),NULLIF(line.value->>'part_no','')) part_number,
   CASE WHEN COALESCE(line.value->>'unitPrice',line.value->>'rate','') ~ '^[0-9]+([.][0-9]+)?$' AND COALESCE(line.value->>'unitPrice',line.value->>'rate')::numeric>0 THEN COALESCE(line.value->>'unitPrice',line.value->>'rate')::numeric END unit_price
   FROM purchase_orders po LEFT JOIN purchase_indents pi ON pi.indent_number=po.indent_number AND pi.deleted_at IS NULL
   CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(po.payload->'items')='array' THEN po.payload->'items' ELSE '[]'::jsonb END) line(value)
   WHERE po.deleted_at IS NULL AND upper(COALESCE(pi.purchase_type,po.payload->'poDetails'->>'purchaseType',po.payload->>'purchaseType',''))='CONSUMABLES'
     AND COALESCE(line.value->>'itemCode',line.value->>'materialCode',line.value->>'item_code')=i.item_code
   ORDER BY po.created_at DESC LIMIT 1) po ON true
 WHERE i.deleted_at IS NULL AND (s.item_code IS NOT NULL OR lower(COALESCE(i.category,''))='consumables') ORDER BY i.material_name`);res.json({records:r.rows});}catch(e){fail(res,e);}});
router.patch('/inventory/:itemCode/thresholds',guard('inventory.adjust'),async(req,res)=>{const c=await getPool().connect();try{const minimum=Number(req.body?.minimum),reorder=Number(req.body?.reorder);if(!Number.isFinite(minimum)||minimum<0||!Number.isFinite(reorder)||reorder<minimum)throw badRequest('Alert levels must be non-negative and Reorder Alert Level cannot be below Minimum Alert Level');await c.query('BEGIN');const item=await c.query(`SELECT i.item_code FROM inventory_items i WHERE i.item_code=$1 AND i.deleted_at IS NULL AND (lower(COALESCE(i.category,''))='consumables' OR EXISTS(SELECT 1 FROM consumables_stock s WHERE s.item_code=i.item_code)) FOR UPDATE`,[req.params.itemCode]);if(!item.rowCount)throw notFoundError('Consumables item not found');await c.query('INSERT INTO consumables_stock(item_code) VALUES($1) ON CONFLICT(item_code) DO NOTHING',[req.params.itemCode]);await c.query('UPDATE consumables_stock SET minimum_quantity=$2,reorder_quantity=$3,updated_at=now() WHERE item_code=$1',[req.params.itemCode,minimum,reorder]);await c.query('UPDATE inventory_items SET reorder_level=$2 WHERE item_code=$1',[req.params.itemCode,reorder]);await reconcileConsumablesLowStock(c,req.user?.email||'System',req.params.itemCode);await c.query('COMMIT');res.json({itemCode:req.params.itemCode,minimum,reorder});}catch(e){await c.query('ROLLBACK');fail(res,e);}finally{c.release();}});
router.get('/reorder-alerts',guard('inventory.view'),async(req,res)=>{const c=await getPool().connect();try{await c.query('BEGIN');await reconcileAllConsumablesLowStock(c,req.user?.email||'System');const r=await c.query(reorderSql);await c.query('COMMIT');res.json({records:r.rows});}catch(e){try{await c.query('ROLLBACK');}catch{}fail(res,e);}finally{c.release();}});
export const inventoryImportHeaders=['SL No.','Part Number','Material','Category','Quantity','Unit','Min. Level','Reorder Level Alert'];
const inventoryImportItems=async(executor)=>{const result=await executor.query(`SELECT i.item_code,COALESCE(s.item_overrides->>'partNumber',i.payload->>'partNumber',i.payload->>'part_number',i.payload->>'partNo','') part_number,COALESCE(s.minimum_quantity,0) minimum,COALESCE(s.reorder_quantity,i.reorder_level,0) reorder FROM inventory_items i LEFT JOIN consumables_stock s USING(item_code) WHERE i.deleted_at IS NULL AND (s.item_code IS NOT NULL OR lower(COALESCE(i.category,''))='consumables')`);return result.rows;};
export const normalizeInventoryImport=(rows,items)=>{
 const errors=[],records=[],seen=new Set();
 for(const [index,row] of (Array.isArray(rows)?rows:[]).entries()){
  const line=index+2,part=String(row?.['Part Number']??'').trim();
  const material=String(row?.Material??'').trim(),category=String(row?.Category??'').trim(),unit=String(row?.Unit??'').trim();
  const quantity=Number(row?.Quantity),optional=(value)=>value===''||value===null||value===undefined?null:Number(value);
  const minimum=optional(row?.['Min. Level']),reorder=optional(row?.['Reorder Level Alert']);
  const matched=(items||[]).find((item)=>part&&part.toLowerCase()===String(item.part_number||'').toLowerCase());
  if(!part)errors.push({row:line,reason:'Part Number is required'});
  if(!material)errors.push({row:line,reason:'Material is required'});
  if(!category)errors.push({row:line,reason:'Category is required'});
  if(!unit)errors.push({row:line,reason:'Unit is required'});
  if(row?.Quantity===''||row?.Quantity===null||row?.Quantity===undefined||!Number.isFinite(quantity)||quantity<0)errors.push({row:line,reason:'Quantity must be a non-negative number'});
  for(const [name,value] of [['Min. Level',minimum],['Reorder Level Alert',reorder]])if(value!==null&&(!Number.isFinite(value)||value<0))errors.push({row:line,reason:`${name} must be a non-negative number`});
  if((reorder??Number(matched?.reorder||0))<(minimum??Number(matched?.minimum||0)))errors.push({row:line,reason:'Reorder Alert Level cannot be lower than Minimum Alert Level'});
  const duplicateKey=String(matched?.item_code||part).toLowerCase();
  if(duplicateKey&&seen.has(duplicateKey))errors.push({row:line,reason:`Duplicate item ${part} in this file`});
  if(duplicateKey)seen.add(duplicateKey);
  records.push({row:line,itemIdentifier:matched?.item_code||'',isNew:!matched,'Part Number':part,Material:material,Category:category,Quantity:quantity,Unit:unit,'Min. Level':minimum,'Reorder Level Alert':reorder});
 }
 if(!Array.isArray(rows)||!rows.length)errors.push({row:0,reason:'The worksheet contains no inventory rows'});
 return {records,errors};
};
router.get('/inventory/template',guard('inventory.view'),async(req,res)=>{try{const result=await getPool().query(`SELECT i.item_code,i.material_name,i.category,i.unit,i.payload,s.item_overrides,COALESCE(s.quantity,0) quantity,COALESCE(s.minimum_quantity,0) minimum,COALESCE(s.reorder_quantity,i.reorder_level,0) reorder, (SELECT line.part_number FROM consumables_inward_lines l JOIN consumables_inward_documents d ON d.id=l.inward_id AND d.posted=true JOIN vyavastha_purchase_request_items line ON line.id=l.po_item_key WHERE l.item_code=i.item_code ORDER BY d.posted_at DESC NULLS LAST,d.created_at DESC,l.line_number DESC LIMIT 1) pr_part_number,(SELECT line.material_name FROM consumables_inward_lines l JOIN consumables_inward_documents d ON d.id=l.inward_id AND d.posted=true JOIN vyavastha_purchase_request_items line ON line.id=l.po_item_key WHERE l.item_code=i.item_code ORDER BY d.posted_at DESC NULLS LAST,d.created_at DESC,l.line_number DESC LIMIT 1) material FROM inventory_items i LEFT JOIN consumables_stock s USING(item_code) WHERE i.deleted_at IS NULL AND (s.item_code IS NOT NULL OR lower(COALESCE(i.category,''))='consumables') ORDER BY i.material_name`);const rows=[inventoryImportHeaders,...result.rows.map((item,index)=>[index+1,item.item_overrides?.partNumber||item.payload?.partNumber||item.payload?.part_number||item.payload?.partNo||item.pr_part_number||'',item.item_overrides?.material||item.payload?.material||item.material||'',item.category,item.quantity,item.item_overrides?.unit||item.payload?.unit||item.unit,item.minimum,item.reorder])];const workbook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet(rows),'Inventory Import');const buffer=XLSX.write(workbook,{bookType:'xlsx',type:'buffer'});res.set({'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':'attachment; filename="consumables-inventory-template.xlsx"','Cache-Control':'private, no-store'});res.send(buffer);}catch(e){fail(res,e);}});
router.post('/inventory/import/preview',guard('inventory.adjust'),async(req,res)=>{try{res.json(normalizeInventoryImport(req.body?.rows,await inventoryImportItems(getPool())));}catch(e){fail(res,e);}});
router.post('/inventory/import',guard('inventory.adjust'),async(req,res)=>{
 const c=await getPool().connect();
 try{
  await c.query('BEGIN');
  const normalized=normalizeInventoryImport(req.body?.rows,await inventoryImportItems(c));
  if(normalized.errors.length)throw Object.assign(new Error('Import validation failed: '+normalized.errors.map((error)=>'Row '+error.row+': '+error.reason).join('; ')),{status:400});
  let imported=0;
  for(const row of normalized.records){
   await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`consumables-inventory-part:${row['Part Number'].toLowerCase()}`]);
   let code=row.itemIdentifier;
   let existing=code?await c.query('SELECT * FROM inventory_items WHERE item_code=$1 AND deleted_at IS NULL FOR UPDATE',[code]):{rowCount:0,rows:[]};
   if(!existing.rowCount)existing=await c.query(`SELECT i.* FROM inventory_items i LEFT JOIN consumables_stock s USING(item_code) WHERE i.deleted_at IS NULL AND lower(COALESCE(s.item_overrides->>'partNumber',i.payload->>'partNumber',i.payload->>'part_number',i.payload->>'partNo',''))=lower($1) FOR UPDATE OF i`,[row['Part Number']]);
   const current=existing.rows[0]||null;
   if(current)code=current.item_code;
   else{
    code='CS-CONS-'+randomUUID();
    await c.query('INSERT INTO inventory_items(item_code,material_name,category,unit,current_qty,reorder_level,min_order_qty,unit_price,payload) VALUES($1,$2,$3,$4,0,0,0,0,$5::jsonb)',[code,row.Material,row.Category,row.Unit||'Nos',JSON.stringify({partNumber:row['Part Number'],material:row.Material,unit:row.Unit||'Nos'})]);
   }
   await c.query('INSERT INTO consumables_stock(item_code) VALUES($1) ON CONFLICT(item_code) DO NOTHING',[code]);
   const prior=await c.query('SELECT item_overrides,quantity,reserved_qty FROM consumables_stock WHERE item_code=$1 FOR UPDATE',[code]);
   const overrides={...(prior.rows[0]?.item_overrides||{}),partNumber:row['Part Number'],...(row.Material?{material:row.Material}:{}),...(row.Unit?{unit:row.Unit}:{})};
   await c.query('UPDATE consumables_stock SET item_overrides=$2::jsonb,updated_at=now() WHERE item_code=$1',[code,JSON.stringify(overrides)]);
   if(row.Category)await c.query('UPDATE inventory_items SET category=$2 WHERE item_code=$1',[code,row.Category]);
   const before=Number(prior.rows[0]?.quantity||0),reserved=Number(prior.rows[0]?.reserved_qty||0),target=Number(row.Quantity),delta=target-before;
   if(target<reserved)throw Object.assign(new Error(`Row ${row.row}: Quantity cannot be below reserved stock (${reserved}).`),{status:409});
   if(row['Min. Level']!==null||row['Reorder Level Alert']!==null)await c.query('UPDATE consumables_stock SET minimum_quantity=COALESCE($2,minimum_quantity),reorder_quantity=COALESCE($3,reorder_quantity),updated_at=now() WHERE item_code=$1',[code,row['Min. Level'],row['Reorder Level Alert']]);
   if(delta!==0){
    await c.query('UPDATE consumables_stock SET quantity=$2,updated_at=now() WHERE item_code=$1',[code,target]);
    await c.query('INSERT INTO consumables_stock_movements(id,movement_number,movement_type,item_code,quantity,balance_after,reference,reason,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[randomUUID(),'IMP-'+randomUUID(),delta>0?'ADJUSTMENT_IN':'ADJUSTMENT_OUT',code,Math.abs(delta),target,'EXCEL IMPORT '+row.row,'Excel inventory quantity reconciliation',userId(req)]);
   }
   await reconcileConsumablesLowStock(c,req.user?.email||'System',code);
   const reference='IMP-'+randomUUID();
   await c.query(`INSERT INTO consumables_audit(id,reference,action,actor_id,actor_name,department,before_values,after_values) VALUES($1,$2,'INVENTORY_EXCEL_IMPORT',$3,$4,$5,$6::jsonb,$7::jsonb)`,[randomUUID(),reference,userId(req),req.user?.username||'',req.user?.department||'',JSON.stringify({quantity:before}),JSON.stringify({quantity:target,itemCode:code,partNumber:row['Part Number']})]);
   imported++;
  }
  await c.query('COMMIT');res.json({imported});
 }catch(e){await c.query('ROLLBACK');fail(res,e);}finally{c.release();}
});
router.post('/adjustments',guard('inventory.adjust'),async(req,res)=>{const c=await getPool().connect();try{const {itemCode,quantity,direction,reason='',idempotencyKey}=req.body||{};const n=Number(quantity);if(!idempotencyKey||!itemCode||!Number.isFinite(n)||n<=0||!['IN','OUT'].includes(direction)||!String(reason).trim())throw Object.assign(new Error('Item, positive quantity, direction, reason and idempotency key are required'),{status:400});await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`consumables-adjust:${idempotencyKey}`]);const fp=createHash('sha256').update(JSON.stringify({itemCode,quantity:n,direction,reason})).digest('hex');const dup=await c.query(`SELECT payload->>'payloadFingerprint' AS payload_fingerprint,movement_number FROM consumables_stock_movements WHERE payload->>'idempotencyKey'=$1 FOR UPDATE`,[idempotencyKey]);if(dup.rowCount){if(dup.rows[0].payload_fingerprint!==fp)throw Object.assign(new Error('Idempotency key payload mismatch'),{status:409});await c.query('COMMIT');return res.json({movementNumber:dup.rows[0].movement_number,duplicate:true});}const item=await c.query('SELECT item_code FROM inventory_items WHERE item_code=$1 AND deleted_at IS NULL',[itemCode]);if(!item.rowCount)throw Object.assign(new Error('Active inventory item not found'),{status:404});await c.query('INSERT INTO consumables_stock(item_code) VALUES($1) ON CONFLICT DO NOTHING',[itemCode]);const bal=await c.query('SELECT quantity,reserved_qty FROM consumables_stock WHERE item_code=$1 FOR UPDATE',[itemCode]);const before=Number(bal.rows[0].quantity),reserved=Number(bal.rows[0].reserved_qty||0),after=direction==='OUT'?before-n:before+n;if(after<reserved)throw Object.assign(new Error('Adjustment would reduce available stock below zero or consume reserved stock'),{status:409});await c.query('UPDATE consumables_stock SET quantity=$2,updated_at=now() WHERE item_code=$1',[itemCode,after]);const id=randomUUID(),number=`CSM-${randomUUID()}`;await c.query(`INSERT INTO consumables_stock_movements(id,movement_number,movement_type,item_code,quantity,balance_after,reference,reason,actor_id,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,[randomUUID(),number,direction==='IN'?'ADJUSTMENT_IN':'ADJUSTMENT_OUT',itemCode,n,after,`ADJ-${randomUUID()}`,reason,userId(req),JSON.stringify({idempotencyKey,payloadFingerprint:fp,balanceBefore:before})]);await c.query(`INSERT INTO consumables_audit(id,reference,action,actor_id,actor_name,department,before_values,after_values) VALUES($1,$2,'STOCK_ADJUSTED',$3,$4,$5,$6::jsonb,$7::jsonb)`,[randomUUID(),number,userId(req),req.user?.username||'',req.user?.department||'',JSON.stringify({quantity:before}),JSON.stringify({quantity:after,adjustmentQuantity:n,direction,reason})]);await reconcileConsumablesLowStock(c,req.user?.email||'System',itemCode);await c.query('COMMIT');res.status(201).json({movementNumber:number,balance:after});}catch(e){await c.query('ROLLBACK');fail(res,e);}finally{c.release();}});
router.get('/movements',guard('inventory.transaction.view'),async(req,res)=>{try{if(req.query.period==='today'){const r=await getPool().query('SELECT count(*)::int AS count FROM consumables_stock_movements WHERE created_at::date=CURRENT_DATE');return res.json({count:r.rows[0]?.count||0});}const r=await getPool().query('SELECT * FROM consumables_stock_movements ORDER BY created_at DESC LIMIT 500');res.json({records:r.rows});}catch(e){fail(res,e);}});
router.get('/purchase-orders/:number/lines',guard('receipt.view'),async(req,res)=>{try{const c=await getPool().connect();try{const number=String(req.params.number||'').trim();const po=await c.query(`SELECT po.po_number,po.indent_number,po.vendor_name,po.payload,pi.purchase_type AS indent_purchase_type FROM purchase_orders po LEFT JOIN purchase_indents pi ON pi.indent_number=po.indent_number AND pi.deleted_at IS NULL WHERE po.po_number=$1 AND po.deleted_at IS NULL`,[number]);if(!po.rowCount)return res.status(404).json({error:'Purchase Order not found'});const p=po.rows[0];if(!isConsumablesPurchaseOrder(p))return res.status(400).json({error:'This Purchase Order is not assigned to Consumables Store'});const items=p.payload?.items||[];const prior=await c.query('SELECT l.po_item_key,COALESCE(sum(l.received_qty),0)::numeric received FROM consumables_inward_lines l JOIN consumables_inward_documents d ON d.id=l.inward_id WHERE l.po_number=$1 AND d.posted=true GROUP BY l.po_item_key',[p.po_number]);const received=new Map(prior.rows.map(x=>[x.po_item_key,Number(x.received)]));res.json({record:{poNumber:p.po_number,indentNumber:p.indent_number,vendorName:p.vendor_name,vendor:p.payload?.vendorDetails||{},items:items.map((it,i)=>{const key=String(it.id||it.lineId||i),ordered=Number(it.quantity||0),prev=received.get(key)||0;return {key,itemCode:it.itemCode||it.materialCode||'',description:it.itemName||it.materialName||'',unit:it.unit||'Nos',orderedQuantity:ordered,previouslyReceived:prev,outstanding:Math.max(0,ordered-prev),unitCost:Number(it.unitPrice||it.rate||0)}})}});}finally{c.release()}}catch(e){fail(res,e);}});
router.get('/inward/qc-pending',guard('receipt.quality.manage'),async(req,res)=>{try{const r=await getPool().query(`SELECT d.*,COALESCE(jsonb_agg(jsonb_build_object('id',l.id,'lineNumber',l.line_number,'itemCode',l.item_code,'receivedQty',l.received_qty,'acceptedQty',l.accepted_qty,'rejectedQty',l.rejected_qty,'rejectionReason',l.rejection_reason,'unit',l.unit) ORDER BY l.line_number) FILTER (WHERE l.id IS NOT NULL),'[]'::jsonb) lines FROM consumables_inward_documents d LEFT JOIN consumables_inward_lines l ON l.inward_id=d.id WHERE d.inspection_required AND d.qc_status='QC_PENDING' GROUP BY d.id ORDER BY d.created_at`);res.json({records:r.rows})}catch(e){fail(res,e)}});
router.post('/inward/post',guard('receipt.create'),async(req,res)=>{
 const c=await getPool().connect();
 try{
  const {requestNumber='',poNumber:legacyPoNumber='',vendorId='',vendorName='',invoiceNumber='',invoiceDate=null,challanNumber='',receivedBy='',receivedByName='',remarks='',lines=[],attachments=[],idempotencyKey}=req.body||{};
  const requestRef=String(requestNumber||legacyPoNumber||'').trim();
  const storedAttachments=normalizeInwardAttachments(attachments);
  if(!idempotencyKey||String(idempotencyKey).length>200)throw Object.assign(new Error('A valid inward idempotency key is required'),{status:400});
  if(!requestRef||!Array.isArray(lines)||!lines.length)throw Object.assign(new Error('Purchase Request and inward lines are required'),{status:400});
  await c.query('BEGIN');
  const canonical=JSON.stringify({requestRef,vendorId,vendorName,invoiceNumber,invoiceDate,challanNumber,receivedBy,receivedByName,remarks,attachments:storedAttachments,lines:[...lines].sort((a,b)=>Number(a.lineIndex)-Number(b.lineIndex))});
  const fingerprint=createHash('sha256').update(canonical).digest('hex');
  const existing=await c.query('SELECT * FROM consumables_inward_documents WHERE idempotency_key=$1 FOR UPDATE',[idempotencyKey]);
  if(existing.rowCount){
   if(existing.rows[0].payload_fingerprint!==fingerprint)throw Object.assign(new Error('Idempotency key was already used with a different inward payload'),{status:409});
   const oldLines=await c.query('SELECT l.*,i.material_name FROM consumables_inward_lines l LEFT JOIN inventory_items i ON i.item_code=l.item_code WHERE l.inward_id=$1 ORDER BY l.line_number',[existing.rows[0].id]);
   await c.query('COMMIT');return res.json({record:{...existing.rows[0],lines:oldLines.rows},lines:oldLines.rows,duplicate:true});
  }
  await c.query('SELECT id FROM vyavastha_purchase_requests WHERE lower(pr_number)=lower($1) AND deleted_at IS NULL FOR UPDATE',[requestRef]);
  const result=await c.query(`SELECT r.id,r.pr_number,r.department,r.vendor_id,r.vendor_name,r.status,r.request_category,
      COALESCE(r.payload->>'indentNumber',r.payload->'indentNumbers'->>0,'') indent_number,
      i.id item_id,i.line_number,i.part_number,i.material_name,i.description,i.unit,i.unit_price,i.quantity,
      COALESCE(NULLIF(i.payload->>'approvedQty','')::numeric,i.quantity)::numeric approved_qty,
      COALESCE(i.payload->>'status',r.payload->'items'->(i.line_number-1)->>'status',CASE WHEN r.status='Approved' THEN 'Approved' ELSE 'Pending Approval' END) item_status
    FROM vyavastha_purchase_requests r JOIN vyavastha_purchase_request_items i ON i.purchase_request_id=r.id
    WHERE lower(r.pr_number)=lower($1) AND r.deleted_at IS NULL AND r.request_category='CONSUMABLES_STORE'
    ORDER BY i.line_number`,[requestRef]);
  if(!result.rowCount)throw Object.assign(new Error('Consumables Store Purchase Request not found'),{status:404});
  const head=result.rows[0];
  if(!['Approved','Partially Approved'].includes(head.status))throw Object.assign(new Error('Purchase Request must be approved before inward posting'),{status:409});
  const items=result.rows.filter(row=>['Approved','Partially Approved'].includes(row.item_status)).map(row=>({
    id:row.item_id,lineNumber:Number(row.line_number),partNumber:row.part_number,materialName:row.material_name,description:row.description,
    unit:row.unit,unitPrice:Number(row.unit_price),quantity:Number(row.approved_qty)
  }));
  if(!items.length)throw Object.assign(new Error('This Purchase Request has no approved item quantities'),{status:409});
  const prior=await c.query('SELECT l.po_item_key,COALESCE(sum(l.received_qty),0)::numeric received FROM consumables_inward_lines l JOIN consumables_inward_documents d ON d.id=l.inward_id WHERE l.po_number=$1 AND d.posted=true GROUP BY l.po_item_key',[head.pr_number]);
  const received=new Map(prior.rows.map(row=>[row.po_item_key,Number(row.received)]));
  const docId=randomUUID(),inwardNo=`CIN-${Date.now()}-${randomUUID().slice(0,6).toUpperCase()}`;
  const resolvedVendorId=head.vendor_id||vendorId||'';
  const resolvedVendorName=head.vendor_name||vendorName||'';
  const doc=await c.query(`INSERT INTO consumables_inward_documents(id,inward_number,po_number,vendor_id,vendor_name,invoice_number,invoice_date,challan_number,received_by,received_by_name,remarks,posted,created_by,posted_at,idempotency_key,payload_fingerprint,inspection_required,qc_status,qc_number,attachments)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true,$12,now(),$13,$14,false,'DIRECT_POSTED','',$15::jsonb) RETURNING *`,
    [docId,inwardNo,head.pr_number,resolvedVendorId,resolvedVendorName,invoiceNumber,invoiceDate,challanNumber,receivedBy||userId(req),receivedByName||req.user?.username||'',remarks,userId(req),idempotencyKey,fingerprint,JSON.stringify(storedAttachments)]);
  const inwardCodes=[];for(const [lineNumber,ln] of lines.entries()){
   const idx=ln.lineIndex===undefined?NaN:Number(ln.lineIndex),requestItemId=String(ln.requestItemId||''),it=requestItemId?items.find(item=>item.id===requestItemId):items[idx],qty=Number(ln.quantity);
   if((!requestItemId&&!Number.isInteger(idx))||!it||!Number.isFinite(qty)||qty<=0)throw Object.assign(new Error('Invalid Purchase Request line or received quantity'),{status:400});
   const key=it.id,approved=Number(it.quantity),previous=received.get(key)||0,remaining=Math.max(0,approved-previous);
   if(qty>remaining+0.00005)throw Object.assign(new Error(`Receipt exceeds the approved remaining quantity (${remaining} ${it.unit||''})`),{status:409});
   const code=await ensureConsumablesInventoryItem(c,it);inwardCodes.push(code);
   const unitCost=Number(it.unitPrice)>0?Number(it.unitPrice):0;
   await c.query(`INSERT INTO consumables_inward_lines(id,inward_id,line_number,po_number,po_item_key,item_code,ordered_qty,previously_received,received_qty,unit,unit_cost,accepted_qty,rejected_qty,stock_posted)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$9,0,true)`,[randomUUID(),docId,lineNumber+1,head.pr_number,key,code,approved,previous,qty,it.unit||'Nos',unitCost]);
   const stock=await c.query('SELECT quantity FROM consumables_stock WHERE item_code=$1 FOR UPDATE',[code]);
   const balance=Number(stock.rows[0]?.quantity||0)+qty;
   await c.query('UPDATE consumables_stock SET quantity=$2,updated_at=now() WHERE item_code=$1',[code,balance]);
   await c.query(`INSERT INTO consumables_stock_movements(id,movement_number,movement_type,item_code,quantity,balance_after,reference,reason,actor_id)
     VALUES($1,$2,'INWARD',$3,$4,$5,$6,$7,$8)`,[randomUUID(),`CSM-${randomUUID()}`,code,qty,balance,inwardNo,`Purchase Request ${head.pr_number}`,userId(req)]);
   const receivedQty=previous+qty;
   await c.query(`UPDATE vyavastha_purchase_request_items SET payload=COALESCE(payload,'{}'::jsonb)||jsonb_build_object('receivedQty',$2::numeric,'remainingQty',$3::numeric) WHERE id=$1`,[key,receivedQty,Math.max(0,approved-receivedQty)]);
   const itemIndex=Number(it.lineNumber)-1;
   await c.query(`UPDATE vyavastha_purchase_requests SET payload=jsonb_set(COALESCE(payload,'{}'::jsonb),ARRAY['items',$2::text],COALESCE(payload->'items'->$2::integer,'{}'::jsonb)||jsonb_build_object('receivedQty',$3::numeric,'remainingQty',$4::numeric),true),updated_by=$5,updated_at=now() WHERE id=$1`,[head.id,itemIndex,receivedQty,Math.max(0,approved-receivedQty),userId(req)]);
   await c.query(`INSERT INTO consumables_audit(id,reference,action,actor_id,actor_name,department,after_values)
     VALUES($1,$2,'INWARD_POSTED',$3,$4,$5,$6::jsonb)`,[randomUUID(),inwardNo,userId(req),req.user?.username||'',req.user?.department||'',JSON.stringify({requestNumber:head.pr_number,itemCode:code,partNumber:it.partNumber,quantity:qty,balanceAfter:balance})]);
   received.set(key,receivedQty);
  }
  for(const code of new Set(inwardCodes))await reconcileConsumablesLowStock(c,req.user?.email||'System',code);const savedLines=await c.query('SELECT l.*,i.material_name FROM consumables_inward_lines l LEFT JOIN inventory_items i ON i.item_code=l.item_code WHERE l.inward_id=$1 ORDER BY l.line_number',[docId]);
  await c.query('COMMIT');
  res.status(201).json({record:{...doc.rows[0],lines:savedLines.rows}});
 }catch(e){await c.query('ROLLBACK');fail(res,e)}finally{c.release()}
});

router.post('/inward/:id/qc',guard('receipt.quality.manage'),async(req,res)=>{const c=await getPool().connect();try{const {lines=[],idempotencyKey}=req.body||{};if(!idempotencyKey||!Array.isArray(lines)||!lines.length)throw Object.assign(new Error('QC lines and idempotency key are required'),{status:400});const qcFingerprint=createHash('sha256').update(JSON.stringify([...lines].sort((a,b)=>String(a.id).localeCompare(String(b.id))))).digest('hex');await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`consumables-qc:${req.params.id}`]);const d=await c.query("SELECT * FROM consumables_inward_documents WHERE id=$1 FOR UPDATE",[req.params.id]);if(!d.rowCount)throw Object.assign(new Error('Consumables inward receipt not found'),{status:404});if(!d.rows[0].inspection_required)throw Object.assign(new Error('This receipt does not require inspection'),{status:409});if(d.rows[0].qc_status!=='QC_PENDING'){if(d.rows[0].qc_idempotency_key===idempotencyKey&&d.rows[0].qc_payload_fingerprint===qcFingerprint){await c.query('COMMIT');return res.json({record:d.rows[0],duplicate:true})}throw Object.assign(new Error('QC has already been completed for this receipt'),{status:409})}const reused=await c.query('SELECT id FROM consumables_inward_documents WHERE qc_idempotency_key=$1 AND id<>$2',[idempotencyKey,req.params.id]);if(reused.rowCount)throw Object.assign(new Error('This QC idempotency key was already used for another receipt'),{status:409});const stored=await c.query('SELECT * FROM consumables_inward_lines WHERE inward_id=$1 ORDER BY po_item_key FOR UPDATE',[req.params.id]);if(lines.length!==stored.rowCount)throw Object.assign(new Error('QC must include every inward line'),{status:400});let acceptedTotal=0,rejectedTotal=0;const rejectedLines=[];for(const row of stored.rows){const line=lines.find(x=>String(x.id)===row.id);if(!line)throw Object.assign(new Error('QC line does not match this receipt'),{status:400});const accepted=Number(line.acceptedQty),rejected=Number(line.rejectedQty);if(!Number.isFinite(accepted)||accepted<0||!Number.isFinite(rejected)||rejected<0||Math.abs(accepted+rejected-Number(row.received_qty))>0.00005)throw Object.assign(new Error('Accepted and rejected quantities must equal the received quantity'),{status:400});if(rejected>0&&!String(line.rejectionReason||'').trim())throw Object.assign(new Error('A rejection reason is required for rejected material'),{status:400});acceptedTotal+=accepted;rejectedTotal+=rejected;if(rejected>0)rejectedLines.push({receiptLineNumber:Number(row.line_number),poItemKey:row.po_item_key,materialCode:row.item_code,materialName:row.description||row.item_code,unit:row.unit,rejectedQty:rejected,rejectionReason:String(line.rejectionReason||'')});await c.query('UPDATE consumables_inward_lines SET accepted_qty=$2,rejected_qty=$3,rejection_reason=$4,stock_posted=true WHERE id=$1',[row.id,accepted,rejected,String(line.rejectionReason||'')]);if(!accepted)continue;await c.query('INSERT INTO consumables_stock(item_code) VALUES($1) ON CONFLICT DO NOTHING',[row.item_code]);const st=await c.query('SELECT quantity,reserved_qty FROM consumables_stock WHERE item_code=$1 FOR UPDATE',[row.item_code]);const balance=Number(st.rows[0].quantity)+accepted;await c.query('UPDATE consumables_stock SET quantity=$2,updated_at=now() WHERE item_code=$1',[row.item_code,balance]);await c.query(`INSERT INTO consumables_stock_movements(id,movement_number,movement_type,item_code,quantity,balance_after,reference,reason,actor_id) VALUES($1,$2,'INWARD',$3,$4,$5,$6,$7,$8)`,[randomUUID(),'CSM-'+randomUUID(),row.item_code,accepted,balance,d.rows[0].inward_number,`QC accepted for PO ${d.rows[0].po_number}`,userId(req)]);}if(rejectedLines.length){const reportNumber='CSRR-'+d.rows[0].inward_number;const poInfo=await c.query('SELECT indent_number,payload FROM purchase_orders WHERE po_number=$1',[d.rows[0].po_number]);const report={rejectionNumber:reportNumber,rejectionDate:new Date().toISOString().slice(0,10),sourceType:'CONSUMABLES_STORE',receiptNumber:d.rows[0].inward_number,poNumber:d.rows[0].po_number,indentNumber:poInfo.rows[0]?.indent_number||'',invoiceNumber:d.rows[0].invoice_number,vendor:d.rows[0].vendor_name,items:rejectedLines};await c.query(`INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by) VALUES('rejectionReports',$1,$2::jsonb,1,now(),$3) ON CONFLICT(storage_key,record_id) DO UPDATE SET data=EXCLUDED.data,version=module_records.version+1,updated_at=now(),updated_by=EXCLUDED.updated_by`,[reportNumber,JSON.stringify(report),userId(req)]);}const seenLowStockCodes=new Set();const status=acceptedTotal===0?'QC_FAILED':rejectedTotal===0?'QC_PASSED':'QC_PARTIAL';const updated=await c.query('UPDATE consumables_inward_documents SET qc_status=$2,qc_by=$3,qc_posted_at=now(),qc_idempotency_key=$4,qc_payload_fingerprint=$5 WHERE id=$1 RETURNING *',[req.params.id,status,userId(req),idempotencyKey,qcFingerprint]);for(const row of stored.rows){if(seenLowStockCodes.has(row.item_code))continue;seenLowStockCodes.add(row.item_code);await reconcileConsumablesLowStock(c,req.user?.email||'System',row.item_code);}await c.query(`INSERT INTO consumables_audit(id,reference,action,actor_id,actor_name,department,after_values) VALUES($1,$2,'QC_POSTED',$3,$4,$5,$6::jsonb)`,[randomUUID(),d.rows[0].inward_number,userId(req),req.user?.username||'',req.user?.department||'',JSON.stringify({status,acceptedTotal,rejectedTotal,lines})]);await c.query('COMMIT');res.json({record:updated.rows[0]})}catch(e){await c.query('ROLLBACK');fail(res,e)}finally{c.release()}});
router.get('/reports/:kind',guard('reports.view'),async(req,res)=>{try{let sql='SELECT * FROM consumables_stock_movements WHERE created_at::date BETWEEN COALESCE($1::date,created_at::date) AND COALESCE($2::date,created_at::date) ORDER BY created_at DESC';if(req.params.kind==='inward')sql="SELECT d.*,l.*,i.material_name AS item_name FROM consumables_inward_documents d JOIN consumables_inward_lines l ON l.inward_id=d.id LEFT JOIN inventory_items i ON i.item_code=l.item_code WHERE d.posted=true AND d.created_at::date BETWEEN COALESCE($1::date,d.created_at::date) AND COALESCE($2::date,d.created_at::date) ORDER BY d.created_at DESC,l.line_number";if(req.params.kind==='vendor-inward')sql="SELECT vendor_name,COUNT(*) receipts,SUM(received_qty) quantity FROM consumables_inward_documents d JOIN consumables_inward_lines l ON l.inward_id=d.id WHERE d.posted=true GROUP BY vendor_name ORDER BY vendor_name";const r=await getPool().query(sql,req.params.kind==='vendor-inward'?[]:[req.query.from||null,req.query.to||null]);res.json({records:r.rows});}catch(e){fail(res,e);}});
router.post('/inward',guard('receipt.create'),async(req,res)=>movement(req,res,'INWARD'));
router.post('/outward',guard('material_issue.create'),async(req,res)=>movement(req,res,'OUTWARD'));
router.get('/employees/departments',guard('material_issue.create'),async(req,res)=>{try{const r=await getPool().query("SELECT DISTINCT department FROM employees WHERE active=true AND deleted_at IS NULL AND NULLIF(trim(department),'') IS NOT NULL ORDER BY department");res.json({records:r.rows.map((row)=>row.department)})}catch(e){fail(res,e)}});
router.get('/employees',guard('material_issue.create'),async(req,res)=>{try{const term=String(req.query.q||'');const r=await getPool().query("SELECT employee_id,name,department,active FROM employees WHERE active=true AND deleted_at IS NULL AND ($1='' OR employee_id ILIKE $2 OR name ILIKE $2) ORDER BY name LIMIT 50",[term,'%'+term+'%']);res.json({records:r.rows})}catch(e){fail(res,e)}});
router.get('/outward-documents',guard('inventory.transaction.view'),async(req,res)=>{try{const r=await getPool().query(`SELECT d.*,COALESCE(jsonb_agg(jsonb_build_object('id',l.id,'itemCode',l.item_code,'quantity',l.quantity,'unit',l.unit,'description',l.description,'balanceBefore',l.balance_before,'balanceAfter',l.balance_after) ORDER BY l.id) FILTER (WHERE l.id IS NOT NULL),'[]'::jsonb) lines FROM consumables_outward_documents d LEFT JOIN consumables_outward_lines l ON l.outward_id=d.id GROUP BY d.id ORDER BY d.issue_date DESC,d.created_at DESC`);res.json({records:r.rows})}catch(e){fail(res,e)}});
router.post('/outward-documents',guard('material_issue.create'),async(req,res)=>{
 const c=await getPool().connect();
 try{
  const body=req.body||{},employeeId=String(body.employeeId||'').trim(),manual=Boolean(body.manualEmployee);
  const employeeName=String(body.employeeName||'').trim(),requestedDepartment=String(body.department||'').trim();
  const purpose=String(body.purpose||'').trim(),remarks=String(body.remarks||'').trim(),machineName=String(body.machineName||'').trim();
  const idempotencyKey=String(body.idempotencyKey||'').trim();
  const requestedLines=Array.isArray(body.lines)?body.lines:(body.itemCode?[{itemCode:body.itemCode,quantity:body.quantity}]:[]);
  const lines=requestedLines.map((line)=>({itemCode:String(line?.itemCode||'').trim(),quantity:Number(line?.quantity)}));
  if(!idempotencyKey||!employeeId||!requestedDepartment||!purpose||!lines.length||lines.length>100)throw badRequest('Employee, department, purpose, at least one material line and an idempotency key are required');
  if(manual&&!employeeName)throw badRequest('Manual employee name is required');
  if(lines.some((line)=>!line.itemCode||!Number.isFinite(line.quantity)||line.quantity<=0||Math.abs(line.quantity*10000-Math.round(line.quantity*10000))>1e-7))throw badRequest('Every material line requires an item and a positive quantity up to four decimals');
  if(new Set(lines.map((line)=>line.itemCode.toLowerCase())).size!==lines.length)throw badRequest('Duplicate material lines are not allowed. Combine each item into one line.');
  await c.query('BEGIN');
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`consumables-outward:${idempotencyKey}`]);
  const canonical={employeeId,employeeName:manual?employeeName:'',department:requestedDepartment,manualEmployee:manual,lines:[...lines].sort((a,b)=>a.itemCode.localeCompare(b.itemCode)),purpose,remarks,machineName};
  const fingerprint=createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  const previous=await c.query('SELECT * FROM consumables_outward_documents WHERE idempotency_key=$1 FOR UPDATE',[idempotencyKey]);
  if(previous.rowCount){if(previous.rows[0].payload_fingerprint!==fingerprint)throw conflict('Idempotency key was already used with different issue details');const saved=await c.query(`SELECT l.item_code AS "itemCode",l.quantity,l.unit,l.description,l.balance_before AS "balanceBefore",l.balance_after AS "balanceAfter" FROM consumables_outward_lines l WHERE l.outward_id=$1 ORDER BY l.id`,[previous.rows[0].id]);await c.query('COMMIT');return res.json({record:{...previous.rows[0],lines:saved.rows},duplicate:true});}
  let employee;
  if(manual)employee={employee_id:employeeId,name:employeeName,department:requestedDepartment};
  else{const result=await c.query('SELECT employee_id,name,department,active FROM employees WHERE employee_id=$1 AND deleted_at IS NULL FOR SHARE',[employeeId]);if(!result.rowCount||!result.rows[0].active)throw badRequest('Employee is invalid or inactive');employee=result.rows[0];if(String(employee.department||'').trim()!==requestedDepartment)throw conflict('Employee department changed. Select the employee again.');}
  if(machineName){const machine=await c.query("SELECT machine_id FROM machines WHERE machine_id=$1 AND deleted_at IS NULL AND lower(status)='active'",[machineName]);if(!machine.rowCount)throw badRequest('Machine is invalid or inactive');}
  const lockedItems=new Map();
  for(const line of [...lines].sort((a,b)=>a.itemCode.localeCompare(b.itemCode))){const result=await c.query(`SELECT i.item_code,COALESCE(NULLIF(s.item_overrides->>'description',''),i.material_name) description,COALESCE(NULLIF(s.item_overrides->>'unit',''),i.unit) unit,s.quantity,s.reserved_qty FROM inventory_items i JOIN consumables_stock s USING(item_code) WHERE i.item_code=$1 AND i.deleted_at IS NULL FOR UPDATE OF s`,[line.itemCode]);if(!result.rowCount)throw notFoundError(`Consumables item ${line.itemCode} was not found in Consumables Inventory`);const row=result.rows[0],balance=Number(row.quantity),reserved=Number(row.reserved_qty||0),available=balance-reserved;if(line.quantity>available)throw conflict(`Insufficient unreserved Consumables stock for ${line.itemCode}. Available: ${Math.max(0,available)} ${row.unit||''}`);lockedItems.set(line.itemCode,{...row,balance,reserved,after:balance-line.quantity});}
  const outwardId=randomUUID(),outwardNumber=`CO-${Date.now()}-${randomUUID().slice(0,6).toUpperCase()}`;
  const doc=await c.query(`INSERT INTO consumables_outward_documents(id,outward_number,employee_id,employee_name,department,issued_by,issued_by_name,purpose,remarks,machine_name,idempotency_key,payload_fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,[outwardId,outwardNumber,employee.employee_id,employee.name,employee.department,userId(req),req.user?.username||req.user?.email||userId(req),purpose,remarks,machineName,idempotencyKey,fingerprint]);
  const savedLines=[];
  for(const line of lines){const item=lockedItems.get(line.itemCode);await c.query('UPDATE consumables_stock SET quantity=$2,updated_at=now() WHERE item_code=$1',[line.itemCode,item.after]);const saved=await c.query(`INSERT INTO consumables_outward_lines(id,outward_id,item_code,quantity,unit,description,balance_before,balance_after) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,item_code AS "itemCode",quantity,unit,description,balance_before AS "balanceBefore",balance_after AS "balanceAfter"`,[randomUUID(),outwardId,line.itemCode,line.quantity,item.unit||'Nos',item.description||line.itemCode,item.balance,item.after]);savedLines.push(saved.rows[0]);await c.query(`INSERT INTO consumables_stock_movements(id,movement_number,movement_type,item_code,quantity,balance_after,reference,employee_id,employee_name,department,machine_name,reason,actor_id,payload) VALUES($1,$2,'OUTWARD',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,[randomUUID(),`CSM-${randomUUID()}`,line.itemCode,line.quantity,item.after,outwardNumber,employee.employee_id,employee.name,employee.department,machineName,purpose,userId(req),JSON.stringify({outwardId,givenById:userId(req),givenByName:req.user?.username||req.user?.email||userId(req)})]);}
  await c.query(`INSERT INTO consumables_audit(id,reference,action,actor_id,actor_name,department,before_values,after_values) VALUES($1,$2,'OUTWARD_POSTED',$3,$4,$5,$6::jsonb,$7::jsonb)`,[randomUUID(),outwardNumber,userId(req),req.user?.username||'',employee.department,JSON.stringify({lines:lines.map((line)=>({itemCode:line.itemCode,quantity:lockedItems.get(line.itemCode).balance}))}),JSON.stringify({employeeId:employee.employee_id,employeeName:employee.name,lines:savedLines})]);
  for(const line of lines)await reconcileConsumablesLowStock(c,req.user?.email||'System',line.itemCode);
  await c.query('COMMIT');res.status(201).json({record:{...doc.rows[0],lines:savedLines}});
 }catch(e){await c.query('ROLLBACK');fail(res,e);}finally{c.release();}
});
router.get('/my-pending-outward',async(req,res)=>{try{const employeeId=String(req.user?.employeeId||req.user?.employee_id||'');if(!employeeId)return res.status(403).json({error:'Employee identity is not linked to this account'});const r=await getPool().query("SELECT * FROM consumables_outward_documents WHERE employee_id=$1 AND acknowledgement_status='PENDING' ORDER BY issue_date DESC",[employeeId]);res.json({records:r.rows});}catch(e){fail(res,e)}});
router.post('/outward-documents/:id/acknowledge',async(req,res)=>{const c=await getPool().connect();try{const employeeId=String(req.user?.employeeId||req.user?.employee_id||'');if(!employeeId)return res.status(403).json({error:'Employee identity is not linked'});await c.query('BEGIN');const r=await c.query("UPDATE consumables_outward_documents SET acknowledgement_status='ACKNOWLEDGED',acknowledged_by=$2,acknowledged_at=now() WHERE id=$1 AND employee_id=$2 AND acknowledgement_status='PENDING' RETURNING *",[req.params.id,employeeId]);if(!r.rowCount)throw Object.assign(new Error('Issue not found or employee is not authorized to acknowledge'),{status:403});await c.query(`INSERT INTO consumables_audit(id,reference,action,actor_id,actor_name,department,after_values) VALUES($1,$2,'OUTWARD_ACKNOWLEDGED',$3,$4,$5,$6::jsonb)`,[randomUUID(),r.rows[0].outward_number,userId(req),req.user?.username||'',req.user?.department||'',JSON.stringify({employeeId})]);await c.query('COMMIT');res.json({record:r.rows[0]});}catch(e){await c.query('ROLLBACK');fail(res,e)}finally{c.release()}});
router.get('/outward-reports/:kind',guard('reports.view'),async(req,res)=>{try{const group={employee:'employee_id,employee_name',department:'department',machine:'machine_name',item:'l.item_code,l.description',date:'d.issue_date',pending:'d.acknowledgement_status'}[req.params.kind];if(!group)return res.status(404).json({error:'Unknown report'});const r=await getPool().query(`SELECT ${group},SUM(l.quantity)::numeric quantity,COUNT(DISTINCT d.id)::int documents FROM consumables_outward_documents d JOIN consumables_outward_lines l ON l.outward_id=d.id WHERE ($1::date IS NULL OR d.issue_date >= $1) AND ($2::date IS NULL OR d.issue_date <= $2) GROUP BY ${group} ORDER BY 1`,[req.query.from||null,req.query.to||null]);res.json({records:r.rows})}catch(e){fail(res,e)}});
router.get('/material-requests',(req,res,next)=>can(req,'inventory.view')||can(req,'material_request.create')?next():res.status(403).json({error:'Consumables request read access denied'}),async(req,res)=>{try{const r=await getPool().query("SELECT * FROM store_material_requests WHERE store_type='CONSUMABLES' ORDER BY created_at DESC LIMIT 500");res.json({records:r.rows})}catch(e){fail(res,e)}});
router.post('/material-requests',guard('material_request.create'),async(req,res)=>{const c=await getPool().connect();try{const b=req.body||{},items=Array.isArray(b.items)?b.items:[],employeeId=String(b.employeeId||req.user?.employeeId||''),purpose=String(b.purpose||'').trim(),key=String(b.idempotencyKey||'');if(!employeeId||!purpose||!items.length||!key)throw Object.assign(new Error('Requesting employee, purpose, item lines and idempotency key are required'),{status:400});const normalized=items.map(x=>{const quantity=Number(x.quantity??x.requiredQty);return {itemCode:String(x.itemCode||x.materialId||''),quantity,requestedQty:quantity,approvedQty:0,issuedQty:0}});if(normalized.some(x=>!x.itemCode||!Number.isFinite(x.quantity)||x.quantity<=0||Math.abs(x.quantity*10000-Math.round(x.quantity*10000))>1e-7)||new Set(normalized.map(x=>x.itemCode.toLowerCase())).size!==normalized.length)throw Object.assign(new Error('Request lines must have unique item codes and positive quantities up to four decimals'),{status:400});normalized.sort((a,b)=>a.itemCode.localeCompare(b.itemCode));await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`consumables-mr:${key}`]);const old=await c.query('SELECT * FROM store_material_requests WHERE idempotency_key=$1 FOR UPDATE',[key]);if(old.rowCount){const expected=createHash('sha256').update(JSON.stringify({employeeId,items:normalized,purpose})).digest('hex');if(old.rows[0].payload_fingerprint!==expected)throw Object.assign(new Error('Idempotency key payload mismatch'),{status:409});await c.query('COMMIT');return res.json({record:old.rows[0],duplicate:true})}const emp=await c.query('SELECT employee_id,name,department FROM employees WHERE employee_id=$1 AND active=true AND deleted_at IS NULL FOR SHARE',[employeeId]);if(!emp.rowCount)throw Object.assign(new Error('Requesting employee must be active'),{status:400});for(const it of normalized){const master=await c.query('SELECT item_code FROM inventory_items WHERE item_code=$1 AND deleted_at IS NULL FOR SHARE',[it.itemCode]);if(!master.rowCount)throw Object.assign(new Error(`Consumables item ${it.itemCode} is not active in Item Master`),{status:404});await c.query('INSERT INTO consumables_stock(item_code) VALUES($1) ON CONFLICT DO NOTHING',[it.itemCode]);const s=await c.query('SELECT quantity,reserved_qty FROM consumables_stock WHERE item_code=$1 FOR UPDATE',[it.itemCode]);if(!s.rowCount||it.quantity>Number(s.rows[0].quantity)-Number(s.rows[0].reserved_qty))throw Object.assign(new Error(`Insufficient Consumables stock for ${it.itemCode}`),{status:409})}for(const it of normalized)await c.query('UPDATE consumables_stock SET reserved_qty=reserved_qty+$2,updated_at=now() WHERE item_code=$1',[it.itemCode,it.quantity]);const id=randomUUID(),number=`CMR-${Date.now()}-${randomUUID().slice(0,6)}`,payload={employeeId:emp.rows[0].employee_id,items:normalized,purpose};const fp=createHash('sha256').update(JSON.stringify(payload)).digest('hex');const row=(await c.query(`INSERT INTO store_material_requests(request_id,request_number,store_type,employee_id,employee_name,department,purpose,status,items,remarks,idempotency_key,payload_fingerprint,created_by) VALUES($1,$2,'CONSUMABLES',$3,$4,$5,$6,'SUBMITTED',$7::jsonb,$8,$9,$10,$11) RETURNING *`,[id,number,emp.rows[0].employee_id,emp.rows[0].name,emp.rows[0].department,purpose,JSON.stringify(normalized),String(b.remarks||''),key,fp,String(req.user?.email||userId(req))])).rows[0];await c.query(`INSERT INTO store_material_request_events(event_id,request_id,action,actor_id,details) VALUES($1,$2,'SUBMITTED',$3,$4::jsonb)`,[randomUUID(),id,userId(req),JSON.stringify(payload)]);await notifyEvent(c,req,{eventKey:`consumables-mr-submit:${id}`,targetDepartment:'Store Department',targetPermission:'material_request.approve',sourceDepartment:emp.rows[0].department||'Production Department',type:'consumables_material_request_submitted',category:'requests',severity:'warning',title:'Consumables request awaiting approval',message:`${number} from ${emp.rows[0].name} is awaiting Consumables Store approval.`,referenceId:number,documentType:'Consumables Material Request',documentNumber:number,action:'Approve or issue Consumables request',actionRequired:'Review and approve or reject the Consumables request',navigationPath:'/consumables-store/outward',metadata:{requestId:id,employeeId:emp.rows[0].employee_id,employeeName:emp.rows[0].name,department:emp.rows[0].department,purpose,itemCount:normalized.length}});for(const it of normalized)await reconcileConsumablesLowStock(c,req.user?.email||'System',it.itemCode);await c.query('COMMIT');res.status(201).json({record:row})}catch(e){await c.query('ROLLBACK');fail(res,e)}finally{c.release()}});
router.post('/material-requests/:requestId/:action',async(req,res)=>{
 const action=req.params.action,reason=String(req.body?.reason||'');
 const allowed=action==='cancel'?can(req,'material_request.create'):can(req,'material_issue.confirm');
 if(!allowed)return res.status(403).json({error:'Consumables request action is not permitted'});
 const c=await getPool().connect();
 try{
  if(!['approve','reject','cancel'].includes(action))throw Object.assign(new Error('Unknown request action'),{status:404});
  await c.query('BEGIN');
  const q=await c.query("SELECT * FROM store_material_requests WHERE request_id=$1 AND store_type='CONSUMABLES' FOR UPDATE",[req.params.requestId]);
  if(!q.rowCount)throw Object.assign(new Error('Consumables request not found'),{status:404});
  const r=q.rows[0];
  if(r.status!=='SUBMITTED')throw Object.assign(new Error(`Request is ${r.status}`),{status:409});
  if(action==='cancel'&&!admin(req.user)&&String(r.created_by).toLowerCase()!==String(req.user?.email||'').toLowerCase())throw Object.assign(new Error('Only the request creator may cancel this request'),{status:403});
  if(action==='approve'){
   const emp=await c.query('SELECT employee_id,name,department FROM employees WHERE employee_id=$1 AND active=true AND deleted_at IS NULL FOR SHARE',[r.employee_id]);
   if(!emp.rowCount)throw Object.assign(new Error('Requesting employee is no longer active'),{status:409});
   const id=randomUUID(),outNo=`CO-${Date.now()}-${randomUUID().slice(0,6)}`;
   await c.query(`INSERT INTO consumables_outward_documents(id,outward_number,employee_id,employee_name,department,issued_by,issued_by_name,purpose,remarks,idempotency_key,payload_fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[id,outNo,emp.rows[0].employee_id,emp.rows[0].name,emp.rows[0].department,userId(req),req.user?.username||req.user?.email||'',r.purpose,`Material Request ${r.request_number}`,`store-mr:${r.request_id}`,r.payload_fingerprint]);
   for(const it of r.items){
    const s=await c.query('SELECT quantity,reserved_qty FROM consumables_stock WHERE item_code=$1 FOR UPDATE',[it.itemCode]);
    if(!s.rowCount||Number(s.rows[0].quantity)<Number(it.quantity)||Number(s.rows[0].reserved_qty)<Number(it.quantity))throw Object.assign(new Error(`Reserved stock is no longer available for ${it.itemCode}`),{status:409});
    const item=await c.query('SELECT item_code,material_name,unit FROM inventory_items WHERE item_code=$1 AND deleted_at IS NULL',[it.itemCode]);
    if(!item.rowCount)throw Object.assign(new Error(`Consumables item ${it.itemCode} no longer exists`),{status:409});
    const before=Number(s.rows[0].quantity),after=before-Number(it.quantity);
    await c.query('UPDATE consumables_stock SET quantity=$2,reserved_qty=reserved_qty-$3,updated_at=now() WHERE item_code=$1',[it.itemCode,after,it.quantity]);
    await c.query('INSERT INTO consumables_outward_lines(id,outward_id,item_code,quantity,unit,description,balance_before,balance_after) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[randomUUID(),id,it.itemCode,it.quantity,item.rows[0].unit,item.rows[0].material_name,before,after]);
    await c.query(`INSERT INTO consumables_stock_movements(id,movement_number,movement_type,item_code,quantity,balance_after,reference,employee_id,employee_name,department,reason,actor_id) VALUES($1,$2,'OUTWARD',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[randomUUID(),`CSM-${randomUUID()}`,it.itemCode,it.quantity,after,outNo,emp.rows[0].employee_id,emp.rows[0].name,emp.rows[0].department,r.purpose,userId(req)]);
   }
   const issuedItems=r.items.map(item=>({...item,approvedQty:Number(item.quantity),issuedQty:Number(item.quantity),reservedQty:0}));await c.query("UPDATE store_material_requests SET status='ISSUED',items=$4::jsonb,approved_by=$2,approved_at=now(),issue_ref=$3,updated_at=now() WHERE request_id=$1",[r.request_id,userId(req),outNo,JSON.stringify(issuedItems)]);
   await c.query("INSERT INTO store_material_request_events(event_id,request_id,action,actor_id,details) VALUES($1,$2,'APPROVED_AND_ISSUED',$3,$4::jsonb)",[randomUUID(),r.request_id,userId(req),JSON.stringify({outwardNumber:outNo})]);
   await notifyEvent(c,req,{eventKey:`consumables-mr-issued:${r.request_id}`,targetDepartment:r.department||'Production Department',sourceDepartment:'Store Department',type:'consumables_material_request_issued',category:'transfers',severity:'info',title:'Consumables request issued',message:`${r.request_number} was approved and issued as ${outNo}.`,referenceId:r.request_number,documentType:'Consumables Material Request',documentNumber:r.request_number,action:'Receive Consumables issue',actionRequired:'Acknowledge receipt of issued Consumables',navigationPath:'/production/material-requests',metadata:{requestId:r.request_id,outwardNumber:outNo,employeeId:r.employee_id,employeeName:r.employee_name}});
  }else{
   for(const it of r.items)await c.query('UPDATE consumables_stock SET reserved_qty=GREATEST(0,reserved_qty-$2),updated_at=now() WHERE item_code=$1',[it.itemCode,it.quantity]);
   const status=action==='reject'?'REJECTED':'CANCELLED';
   await c.query('UPDATE store_material_requests SET status=$2,rejected_by=$3,rejected_at=now(),rejection_reason=$4,updated_at=now() WHERE request_id=$1',[r.request_id,status,userId(req),reason]);
   await c.query('INSERT INTO store_material_request_events(event_id,request_id,action,actor_id,reason) VALUES($1,$2,$3,$4,$5)',[randomUUID(),r.request_id,status,userId(req),reason]);
   await notifyEvent(c,req,{eventKey:`consumables-mr-${status.toLowerCase()}:${r.request_id}`,targetDepartment:r.department||'Production Department',sourceDepartment:'Store Department',type:`consumables_material_request_${status.toLowerCase()}`,category:'approvals',severity:action==='reject'?'danger':'neutral',title:`Consumables request ${status.toLowerCase()}`,message:`${r.request_number} was ${status.toLowerCase()}${reason?`: ${reason}`:''}.`,referenceId:r.request_number,documentType:'Consumables Material Request',documentNumber:r.request_number,action:action==='reject'?'Review rejection reason':'Request closed',actionRequired:action==='reject'?'Review and correct the rejected request':'',navigationPath:'/production/material-requests',metadata:{requestId:r.request_id,status,reason,employeeId:r.employee_id}});
  }
  for(const it of r.items)await reconcileConsumablesLowStock(c,req.user?.email||'System',it.itemCode);const out=await c.query('SELECT * FROM store_material_requests WHERE request_id=$1',[r.request_id]);
  await c.query('COMMIT');res.json({record:out.rows[0]});
 }catch(e){await c.query('ROLLBACK');fail(res,e)}finally{c.release()}
});router.post('/adjustments',guard('inventory.adjust'),async(req,res)=>movement(req,res,req.body?.direction==='OUT'?'ADJUSTMENT_OUT':'ADJUSTMENT_IN'));
async function movement(req,res,type){const c=await getPool().connect();try{const {itemCode,quantity,reference='',employeeId='',employeeName='',department='',machineName='',reason=''}=req.body||{};const n=Number(quantity);if(!itemCode||!Number.isFinite(n)||n<=0)throw Object.assign(new Error('Item and positive quantity are required'),{status:400});await c.query('BEGIN');await c.query('INSERT INTO consumables_stock(item_code) VALUES($1) ON CONFLICT DO NOTHING',[itemCode]);const s=await c.query('SELECT quantity,reserved_qty FROM consumables_stock WHERE item_code=$1 FOR UPDATE',[itemCode]);const before=Number(s.rows[0].quantity),isOut=type==='OUTWARD'||type==='ADJUSTMENT_OUT',after=isOut?before-n:before+n;if(after<Number(s.rows[0].reserved_qty||0))throw Object.assign(new Error('Adjustment would reduce Consumables stock below its reservations'),{status:409});await c.query('UPDATE consumables_stock SET quantity=$2,updated_at=now() WHERE item_code=$1',[itemCode,after]);const id=randomUUID(),number='CSM-'+Date.now();await c.query(`INSERT INTO consumables_stock_movements(id,movement_number,movement_type,item_code,quantity,balance_after,reference,employee_id,employee_name,department,machine_name,reason,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[id,number,type,itemCode,n,after,reference,employeeId,employeeName,department,machineName,reason,userId(req)]);await reconcileConsumablesLowStock(c,req.user?.email||'System',itemCode);await c.query('COMMIT');res.status(201).json({movementNumber:number,balance:after});}catch(e){await c.query('ROLLBACK');fail(res,e);}finally{c.release();}}
export default router;
