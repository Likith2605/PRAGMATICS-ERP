import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import pg from 'pg';

const run = `CAR-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomUUID().slice(0, 6).toUpperCase()}`;
const dbUrl = process.env.DATABASE_URL;
if (!dbUrl || decodeURIComponent(new URL(dbUrl).pathname.slice(1)) !== 'pragmatics1_test_db') throw new Error('Refusing to test outside pragmatics1_test_db');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP admin login credentials are not configured');
const pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
const client = await pool.connect();
const fixtureItems = [
  { suffix: 'ADJ', stock: 8, min: 10, moq: 4 },
  { suffix: 'ABOVE', stock: 12, min: 10, moq: 5 },
  { suffix: 'AT', stock: 10, min: 10, moq: 4 },
  { suffix: 'SHORT', stock: 3, min: 10, moq: 2 },
  { suffix: 'MOQ', stock: 3, min: 10, moq: 12 },
  { suffix: 'DELETED', stock: 0, min: 10, moq: 3 }
].map(x => ({ ...x, code: `${run}-${x.suffix}` }));
const itemCodes = fixtureItems.map(x => x.code);
const requestIds = [];
const procurement = { indentNumber: '', enquiryNumber: '', quotationNumber: '', poNumber: '', inwardNumbers: [] };
const extraRequestIds = [];
const triggerName = `test_${run.toLowerCase().replace(/[^a-z0-9]/g, '_')}_rollback`;
const fnName = `${triggerName}_fn`;
let child;
let token = '';
let fixtureCommitted = false;
const results = [];
const record = (name, passed, detail = '') => { results.push({ name, status: passed ? 'PASS' : 'FAIL', detail }); console.log(`${passed ? 'PASS' : 'FAIL'} | ${name}${detail ? ` | ${detail}` : ''}`); };
const check = async (name, fn) => { try { const detail = await fn(); record(name, true, detail || ''); return true; } catch (e) { record(name, false, e.message); return false; } };
const nextPort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
const port = await nextPort();
const base = `http://127.0.0.1:${port}`;
const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const api = async (path, options = {}, auth = token) => {
  const response = await fetch(`${base}${path}`, { ...options, headers: { ...(auth ? { authorization: `Bearer ${auth}`, 'x-erp-department': 'Admin' } : {}), ...(options.headers || {}) } });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const adjust = (itemCode, quantity, direction, reason, idempotencyKey, auth = token) => api('/api/consumables/adjustments', json('POST', { itemCode, quantity, direction, reason, idempotencyKey }), auth);
const alertList = async () => { const r = await api('/api/consumables/reorder-alerts'); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.records || []; };
const getQty = async code => Number((await pool.query('select quantity from consumables_stock where item_code=$1', [code])).rows[0]?.quantity ?? 0);
const snapshot = async code => {
  const c = await pool.query('select quantity from consumables_stock where item_code=$1', [code]);
  const s = await pool.query("select location,quantity from inventory_location_balances where item_code=$1 and lower(location) in ('regular store','project store','consumables store') order by location", [code]);
  return { consumables: Number(c.rows[0]?.quantity ?? 0), locations: Object.fromEntries(s.rows.map(x => [x.location, Number(x.quantity)])) };
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

try {
  const db = await client.query('select current_database() db');
  assert.equal(db.rows[0].db, 'pragmatics1_test_db');
  const versions = await client.query("select version from schema_migrations where version in ('106_inventory_store_restructuring','107_consumables_procurement_linkage','108_consumables_inward_idempotency','109_consumables_inward_idempotency_fingerprint','110_consumables_outward_documents')");
  assert.equal(versions.rowCount, 5, 'expected existing inventory migrations are applied');
  await client.query('BEGIN');
  for (const x of fixtureItems) {
    await client.query(`insert into inventory_items(item_code,material_name,category,unit,current_qty,reorder_level,min_order_qty,location,payload,deleted_at) values($1,$2,'Acceptance test','ea',0,$3,$4,'Regular Store',$5::jsonb,$6)`, [x.code, `${run} ${x.suffix}`, x.min, x.moq, JSON.stringify({ acceptanceRun: run }), x.suffix === 'DELETED' ? new Date() : null]);
    await client.query('insert into consumables_stock(item_code,quantity,minimum_quantity) values($1,$2,$3)', [x.code, x.stock, x.min]);
    await client.query('insert into inventory_location_balances(item_code,location,quantity) values($1,$2,$3),($1,$4,$5),($1,$6,$7)', [x.code,'Consumables Store',x.stock,'Regular Store',17,'Project Store',23]);
  }
  await client.query('COMMIT'); fixtureCommitted = true;

  const serverEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: dbUrl, ERP_TEST_DATABASE_NAME: 'pragmatics1_test_db', PORT: String(port), QC_PULL_ENABLED: '0' };
  delete serverEnv.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env: serverEnv, stdio: ['ignore','pipe','pipe'] });
  let logs = '';
  child.stdout.on('data', b => { logs += b.toString(); }); child.stderr.on('data', b => { logs += b.toString(); });
  let ready = false;
  for (let i=0;i<100;i++) { try { const h=await fetch(`${base}/api/health`); if(h.ok && (await h.json()).ready){ready=true;break;} } catch {} await sleep(200); }
  assert.ok(ready, `test API server did not start: ${logs.slice(-1200)}`);
  const login=await api('/api/auth/login',json('POST',{email:process.env.ERP_ADMIN_EMAIL,password:process.env.ERP_ADMIN_PASSWORD,portal:'admin'}),'');
  assert.equal(login.status,200,`Admin login failed: ${JSON.stringify(login.body)} ${logs.slice(-800)}`); token=login.body.token;
  const authUser=await api('/api/auth/me'); assert.equal(authUser.status,200); assert.equal(authUser.body.user?.roleKey,'admin');

  const adjItem=fixtureItems[0].code;
  const initial=await snapshot(adjItem);
  await check('Authorized adjustment increase',async()=>{const r=await adjust(adjItem,3,'IN',`${run} increase`,`${run}-INC`);assert.equal(r.status,201,JSON.stringify(r.body));assert.equal(r.body.balance,11);return `8→11; movement ${r.body.movementNumber}`;});
  await check('Authorized adjustment decrease',async()=>{const r=await adjust(adjItem,2,'OUT',`${run} decrease`,`${run}-DEC`);assert.equal(r.status,201,JSON.stringify(r.body));assert.equal(r.body.balance,9);return '11→9';});
  await check('Unauthorized adjustment denied',async()=>{const r=await adjust(adjItem,1,'IN',`${run} unauthorized`,`${run}-UNAUTH`,'');assert.ok([401,403].includes(r.status),`${r.status} ${JSON.stringify(r.body)}`);assert.equal(await getQty(adjItem),9);return `HTTP ${r.status}; no stock change`;});
  await check('Missing reason rejected',async()=>{const r=await adjust(adjItem,1,'IN','',`${run}-NOREASON`);assert.equal(r.status,400,JSON.stringify(r.body));assert.equal(await getQty(adjItem),9);return 'HTTP 400; no writes';});
  await check('Invalid item rejected',async()=>{const r=await adjust(`${run}-MISSING`,1,'IN',`${run} invalid item`,`${run}-BADITEM`);assert.equal(r.status,404,JSON.stringify(r.body));return 'HTTP 404';});
  await check('Negative resulting stock rejected',async()=>{const r=await adjust(adjItem,10,'OUT',`${run} overdraw`,`${run}-OVERDRAW`);assert.equal(r.status,409,JSON.stringify(r.body));assert.equal(await getQty(adjItem),9);return 'HTTP 409; balance remains 9';});
  await check('Zero, negative and invalid quantities rejected',async()=>{for(const q of [0,-1,'bad']){const r=await adjust(adjItem,q,'IN',`${run} invalid qty`,`${run}-Q-${String(q)}`);assert.equal(r.status,400,`${q}: HTTP ${r.status} ${JSON.stringify(r.body)}`);}assert.equal(await getQty(adjItem),9);return '0, -1 and nonnumeric rejected; balance unchanged';});
  let idempotentMove='';
  await check('Same key and payload is idempotent',async()=>{const key=`${run}-IDEMP`;const a=await adjust(adjItem,1,'IN',`${run} duplicate`,key);const b=await adjust(adjItem,1,'IN',`${run} duplicate`,key);assert.equal(a.status,201);assert.equal(b.status,200);assert.equal(b.body.duplicate,true);assert.equal(b.body.movementNumber,a.body.movementNumber);idempotentMove=a.body.movementNumber;assert.equal(await getQty(adjItem),10);const count=await pool.query('select count(*)::int n from consumables_stock_movements where movement_number=$1',[idempotentMove]);assert.equal(count.rows[0].n,1);return `${idempotentMove}; one movement; stock 9→10`;});
  await check('Same key with different payload rejected',async()=>{const r=await adjust(adjItem,2,'IN',`${run} altered`,`${run}-IDEMP`);assert.equal(r.status,409);assert.equal(await getQty(adjItem),10);return 'HTTP 409; no second movement';});
  await check('Adjustment movement and audit fields reconcile',async()=>{const q=await pool.query(`select m.movement_number,m.quantity,m.reason,m.actor_id,m.balance_after,a.before_values,a.after_values,a.actor_id audit_actor from consumables_stock_movements m left join consumables_audit a on a.reference=m.movement_number where m.movement_number=$1`,[idempotentMove]);assert.equal(q.rowCount,1);const x=q.rows[0];assert.ok(x.audit_actor);assert.equal(Number(x.quantity),1);assert.equal(Number(x.before_values?.quantity),9);assert.equal(Number(x.after_values?.quantity),10);assert.equal(x.reason,`${run} duplicate`);assert.equal(Number(x.after_values?.adjustmentQuantity),1,'audit stores adjustment quantity');assert.equal(x.after_values?.reason,`${run} duplicate`,'audit stores reason');return `audit actor ${x.audit_actor}; before 9, delta +1, after 10; movement reason present`;});
  await check('Concurrent adjustments cannot overdraw stock',async()=>{const key=`${run}-CONC`;const rs=await Promise.all([adjust(adjItem,6,'OUT',`${run} concurrent A`,`${key}-A`),adjust(adjItem,6,'OUT',`${run} concurrent B`,`${key}-B`)]);assert.equal(rs.filter(x=>x.status===201).length,1,JSON.stringify(rs));assert.equal(rs.filter(x=>x.status===409).length,1,JSON.stringify(rs));assert.equal(await getQty(adjItem),4);const q=await pool.query(`select count(*)::int n from consumables_stock_movements where item_code=$1 and reason like $2`,[adjItem,`${run} concurrent%`]);assert.equal(q.rows[0].n,1);return `one issue succeeded, one rejected; final 10→4; concurrent movements ${q.rows[0].n}`;});

  const rollbackItem=fixtureItems[1].code;
  await check('Transaction failure rolls back every adjustment write',async()=>{
    const before=await getQty(rollbackItem);
    await pool.query(`create function ${fnName}() returns trigger language plpgsql as $$ begin if NEW.item_code = '${rollbackItem}' and NEW.reason = '${run} forced rollback' then raise exception 'controlled acceptance rollback'; end if; return NEW; end $$`);
    await pool.query(`create trigger ${triggerName} before insert on consumables_stock_movements for each row execute function ${fnName}()`);
    const r=await adjust(rollbackItem,2,'IN',`${run} forced rollback`,`${run}-ROLLBACK`);assert.equal(r.status,500,JSON.stringify(r.body));
    const after=await getQty(rollbackItem);const rows=await pool.query(`select (select count(*) from consumables_stock_movements where item_code=$1 and reason=$2)::int movements,(select count(*) from consumables_audit where reference like $3)::int audits`,[rollbackItem,`${run} forced rollback`,`${run}%`]);assert.equal(after,before);assert.equal(rows.rows[0].movements,0);assert.equal(rows.rows[0].audits,0);return `balance ${before} unchanged; movement/audit 0`;
  });

  await check('Regular and Project balances remain unchanged',async()=>{const end=await snapshot(adjItem);assert.equal(initial.locations['Regular Store'],17);assert.equal(initial.locations['Project Store'],23);assert.equal(end.locations['Regular Store'],17);assert.equal(end.locations['Project Store'],23);return `Regular 17→17; Project 23→23; Consumables authoritative ${initial.consumables}→${end.consumables}`;});

  await check('Reorder above, at and below minimum; configured formula and MOQ',async()=>{
    const alerts=await alertList();const by=Object.fromEntries(alerts.map(x=>[x.item_code,x]));
    assert.ok(!by[fixtureItems[1].code], 'above minimum must not alert');
    assert.equal(Number(by[fixtureItems[2].code]?.available),10);assert.equal(Number(by[fixtureItems[2].code]?.suggested),4);
    assert.equal(Number(by[fixtureItems[3].code]?.available),3);assert.equal(Number(by[fixtureItems[3].code]?.suggested),7);
    assert.equal(Number(by[fixtureItems[4].code]?.suggested),12);
    assert.ok(!by[fixtureItems[5].code], 'deleted item must not alert');
    return `above 12/10 absent; at 10/10 suggested max(4,0)=4; below 3/10 suggested max(2,7)=7; MOQ case max(12,7)=12; deleted excluded`;
  });
  await check('Inward, outward and adjustment each refresh live reorder alerts',async()=>{
    const code=adjItem;
    let r=await api('/api/consumables/inward',json('POST',{itemCode:code,quantity:7,reason:`${run} alert inward`}));assert.equal(r.status,201,JSON.stringify(r.body));assert.ok(!(await alertList()).some(x=>x.item_code===code),'inward above threshold clears alert');
    r=await api('/api/consumables/outward',json('POST',{itemCode:code,quantity:2,reason:`${run} alert outward`}));assert.equal(r.status,201,JSON.stringify(r.body));assert.ok((await alertList()).some(x=>x.item_code===code),'outward below threshold restores alert');
    r=await adjust(code,1,'IN',`${run} alert adjustment`,`${run}-ALERT-ADJ`);assert.equal(r.status,201,JSON.stringify(r.body));assert.ok((await alertList()).some(x=>x.item_code===code),'adjustment at minimum is still an alert');
    return 'IN 4→11 clears; OUT 11→9 alerts; adjustment 9→10 remains at threshold';
  });
  await check('Open purchase request detection and outstanding procurement handling',async()=>{
    const code=fixtureItems[3].code;let alerts=await alertList();const before=alerts.find(x=>x.item_code===code);assert.equal(Number(before.suggested),7,'no open request suggests shortage 7');
    const created=await api('/api/consumables/requests',json('POST',{sourceType:'REORDER_ALERT',purpose:`${run} reorder`,items:[{itemCode:code,quantity:7,unit:'ea'}]}));assert.equal(created.status,201,JSON.stringify(created.body));const id=created.body.record.id;requestIds.push(id);const number=created.body.record.request_number;const requestLineId=created.body.itemIds[0];
    alerts=await alertList();const after=alerts.find(x=>x.item_code===code);assert.equal(Number(after.open_request_count),1);assert.equal(Number(after.open_requested_quantity),7);assert.equal(Number(after.suggested),0,'request covers shortage; no duplicate recommendation');
    await pool.query(`update consumables_purchase_requests set status='APPROVED' where id=$1`,[id]);alerts=await alertList();const approved=alerts.find(x=>x.item_code===code);assert.equal(Number(approved.approved_unindented_quantity),7,'approved unconverted request is exposed separately');assert.equal(Number(approved.suggested),0);
    const seq=await api('/api/procurement/sequences/purchaseIndent/next');assert.equal(seq.status,200,JSON.stringify(seq.body));procurement.indentNumber=seq.body.number;
    const indentPayload={indentNumber:procurement.indentNumber,purchaseType:'CONSUMABLES',sourceType:'consumablesPurchaseRequest',sourceConsumablesRequestId:id,status:'Draft',adminApprovedAt:new Date().toISOString(),items:[{itemCode:code,materialCode:code,materialName:`${run} SHORT`,unit:'ea',purchaseQty:4,consumablesRequestItemId:requestLineId}]};
    const indent=await api('/api/procurement/purchaseIndent',json('POST',{data:indentPayload,createToken:`${run}-INDENT-TOKEN`}));assert.equal(indent.status,201,JSON.stringify(indent.body));
    alerts=await alertList();let stage=alerts.find(x=>x.item_code===code);assert.equal(Number(stage.open_requested_quantity),3);assert.equal(Number(stage.indent_outstanding_quantity),4);assert.equal(Number(stage.po_outstanding_quantity),0);assert.equal(Number(stage.procurement_outstanding_quantity),7,'request remainder plus unpurchased indent equals original request');

    procurement.poNumber=`PO-${run}`;
    const poLineId=`${run}-PO-LINE-1`;const poPayload={poDetails:{purchaseType:'CONSUMABLES',poNumber:procurement.poNumber,indentRef:procurement.indentNumber},vendorDetails:{vendorName:`${run} Vendor`},items:[{id:poLineId,itemCode:code,itemName:`${run} SHORT`,quantity:2,unit:'ea',unitPrice:3}]};
    const f=await pool.connect();try{await f.query('BEGIN');await f.query(`insert into purchase_orders(po_number,quotation_number,indent_number,pr_number,vendor_name,status,payload,create_token,created_by,updated_by) values($1,NULL,$2,'',$3,'Ordered',$4::jsonb,$5,'acceptance-test','acceptance-test')`,[procurement.poNumber,procurement.indentNumber,`${run} Vendor`,JSON.stringify(poPayload),`${run}-PO-TOKEN`]);await f.query('COMMIT');}catch(e){await f.query('ROLLBACK');throw e;}finally{f.release();}
    alerts=await alertList();stage=alerts.find(x=>x.item_code===code);assert.equal(Number(stage.open_requested_quantity),3);assert.equal(Number(stage.indent_outstanding_quantity),2);assert.equal(Number(stage.po_outstanding_quantity),2);assert.equal(Number(stage.procurement_outstanding_quantity),7,'partial PO quantity is split between indent not ordered and PO not received');
    await pool.query(`update purchase_orders set status='CANCELLED' where po_number=$1`,[procurement.poNumber]);alerts=await alertList();stage=alerts.find(x=>x.item_code===code);assert.equal(Number(stage.po_outstanding_quantity),0,'cancelled PO contributes no ordered outstanding quantity');assert.equal(Number(stage.indent_outstanding_quantity),4,'cancelled PO quantity returns to unpurchased Indent');assert.equal(Number(stage.procurement_outstanding_quantity),7);await pool.query(`update purchase_orders set status='Ordered' where po_number=$1`,[procurement.poNumber]);
    const firstInward=await api('/api/consumables/inward/post',json('POST',{poNumber:procurement.poNumber,vendorName:`${run} Vendor`,invoiceNumber:`${run}-INV-1`,receivedByName:'Acceptance Receiver',lines:[{lineIndex:0,quantity:1}],idempotencyKey:`${run}-INWARD-1`}));assert.equal(firstInward.status,201,JSON.stringify(firstInward.body));procurement.inwardNumbers.push(firstInward.body.record.inward_number);
    alerts=await alertList();stage=alerts.find(x=>x.item_code===code);assert.equal(Number(stage.po_outstanding_quantity),1);assert.equal(Number(stage.procurement_outstanding_quantity),6);assert.equal(await getQty(code),4,'partial receipt increased stock by exactly one');
    const secondInward=await api('/api/consumables/inward/post',json('POST',{poNumber:procurement.poNumber,vendorName:`${run} Vendor`,invoiceNumber:`${run}-INV-2`,receivedByName:'Acceptance Receiver',lines:[{lineIndex:0,quantity:1}],idempotencyKey:`${run}-INWARD-2`}));assert.equal(secondInward.status,201,JSON.stringify(secondInward.body));procurement.inwardNumbers.push(secondInward.body.record.inward_number);
    alerts=await alertList();stage=alerts.find(x=>x.item_code===code);assert.equal(Number(stage.po_outstanding_quantity),0);assert.equal(Number(stage.procurement_outstanding_quantity),5);assert.equal(await getQty(code),5,'fully received PO no longer contributes outstanding quantity');
    const receiptDb=await pool.query(`select sum(l.received_qty)::numeric received,count(*)::int lines from consumables_inward_lines l join consumables_inward_documents d on d.id=l.inward_id where l.po_number=$1 and d.posted=true`,[procurement.poNumber]);assert.equal(Number(receiptDb.rows[0].received),2);assert.equal(receiptDb.rows[0].lines,2);
    const dup=await api('/api/consumables/requests',json('POST',{sourceType:'REORDER_ALERT',purpose:`${run} duplicate`,items:[{itemCode:code,quantity:7,unit:'ea'}]}));assert.equal(dup.status,409,JSON.stringify(dup.body));
    const rows=await pool.query(`select count(*)::int n from consumables_purchase_requests where purpose like $1`,[`${run}%`]);assert.equal(rows.rows[0].n,1);
    return `request ${number}→Indent ${procurement.indentNumber} (4/7)→PO ${procurement.poNumber} (2/4)→receipts 1+1; PO outstanding 2→1→0; procurement outstanding 7→6→5; stock 3→4→5; duplicate HTTP 409`;
  });

  await check('Multiple open requests suppress a duplicate recommendation; rejected/cancelled requests are excluded',async()=>{
    const code=fixtureItems[2].code;const make=async(purpose)=>{const r=await api('/api/consumables/requests',json('POST',{sourceType:'DEPARTMENT_REQUEST',purpose,items:[{itemCode:code,quantity:1,unit:'ea'}]}));assert.equal(r.status,201,JSON.stringify(r.body));requestIds.push(r.body.record.id);return r.body.record.id;};
    const a=await make(`${run} request A`),b=await make(`${run} request B`);let row=(await alertList()).find(x=>x.item_code===code);assert.equal(Number(row.open_request_count),2);assert.equal(Number(row.open_requested_quantity),2);assert.equal(Number(row.suggested),0,'two open requests cover the at-minimum reorder demand');
    await pool.query(`update consumables_purchase_requests set status=case when id=$1 then 'REJECTED' else 'CANCELLED' end where id=any($2::text[])`,[a,[a,b]]);row=(await alertList()).find(x=>x.item_code===code);assert.equal(Number(row.open_request_count),0);assert.equal(Number(row.open_requested_quantity),0);assert.equal(Number(row.suggested),4,'terminal requests no longer cover reorder demand');
    return 'two active requests counted; rejected/cancelled requests excluded; suggestion restored to MOQ 4';
  });

  await check('Concurrent reorder request creation is serialized',async()=>{const code=fixtureItems[0].code;const body={sourceType:'REORDER_ALERT',purpose:`${run} concurrent reorder`,items:[{itemCode:code,quantity:4,unit:'ea'}]};const rs=await Promise.all([api('/api/consumables/requests',json('POST',body)),api('/api/consumables/requests',json('POST',body))]);assert.equal(rs.filter(x=>x.status===201).length,1,JSON.stringify(rs.map(x=>x.body)));assert.equal(rs.filter(x=>x.status===409).length,1,JSON.stringify(rs.map(x=>x.body)));const q=await pool.query(`select id,count(*) over()::int n from consumables_purchase_requests where purpose=$1`,[body.purpose]);assert.equal(q.rowCount,1);requestIds.push(q.rows[0].id);return 'two simultaneous requests produced one row; second received HTTP 409';});

  const invBefore=await snapshot(adjItem);
  const qcBefore=await pool.query(`select to_regclass('public.quality_inspections') inspections,to_regclass('public.quality_check_queue') queue`);
  console.log(`EVIDENCE ${JSON.stringify({run,items:fixtureItems.map(({code,stock,min,moq})=>({code,stock,min,moq})),storeSnapshotBefore:initial,storeSnapshotAfter:invBefore,qcTables:qcBefore.rows[0]})}`);
} finally {
  if (child) { child.kill(); await Promise.race([new Promise(resolve => child.once('exit',resolve)), sleep(3000)]); }
  try { await client.query(`drop trigger if exists ${triggerName} on consumables_stock_movements`); } catch {}
  try { await client.query(`drop function if exists ${fnName}()`); } catch {}
  if (fixtureCommitted) {
    await client.query('BEGIN');
    if(procurement.poNumber){
      const inwardDocs=await client.query('select id,inward_number from consumables_inward_documents where po_number=$1',[procurement.poNumber]);
      const inwardIds=inwardDocs.rows.map(x=>x.id),inwardNos=inwardDocs.rows.map(x=>x.inward_number);
      if(inwardIds.length)await client.query('delete from consumables_inward_lines where inward_id=any($1::text[])',[inwardIds]);
      if(inwardNos.length){await client.query('delete from consumables_audit where reference=any($1::text[])',[inwardNos]);await client.query('delete from consumables_stock_movements where reference=any($1::text[])',[inwardNos]);}
      if(inwardIds.length)await client.query('delete from consumables_inward_documents where id=any($1::text[])',[inwardIds]);
      await client.query('delete from purchase_orders where po_number=$1',[procurement.poNumber]);
      if(procurement.quotationNumber)await client.query('delete from vendor_quotations where quotation_number=$1',[procurement.quotationNumber]);
      if(procurement.enquiryNumber)await client.query('delete from vendor_enquiries where enquiry_number=$1',[procurement.enquiryNumber]);
      await client.query('delete from purchase_indent_items where indent_number=$1',[procurement.indentNumber]);
      await client.query('delete from procurement_record_audit where entity_type=$1 and record_id=$2',['purchaseIndent',procurement.indentNumber]);
      await client.query('delete from purchase_indents where indent_number=$1',[procurement.indentNumber]);
    }
    const movements=await client.query('select movement_number from consumables_stock_movements where item_code=any($1::text[]) and reason like $2',[itemCodes,`${run}%`]);
    const movementNumbers=movements.rows.map(x=>x.movement_number);
    if(movementNumbers.length) await client.query('delete from consumables_audit where reference=any($1::text[])',[movementNumbers]);
    await client.query('delete from consumables_stock_movements where item_code=any($1::text[]) and reason like $2',[itemCodes,`${run}%`]);
    const reqRows=await client.query(`select id,request_number from consumables_purchase_requests where purpose like $1`,[`${run}%`]);
    const runRequestIds=reqRows.rows.map(x=>x.id);
    const requestNumbers=reqRows.rows.map(x=>x.request_number);
    if(requestNumbers.length)await client.query('delete from consumables_audit where reference=any($1::text[])',[requestNumbers]);
    if(runRequestIds.length) await client.query('delete from consumables_purchase_request_items where request_id=any($1::text[])',[runRequestIds]);
    if(runRequestIds.length) await client.query('delete from consumables_purchase_requests where id=any($1::text[])',[runRequestIds]);
    await client.query('delete from consumables_stock where item_code=any($1::text[])',[itemCodes]);
    await client.query('delete from inventory_location_balances where item_code=any($1::text[])',[itemCodes]);
    await client.query('delete from inventory_items where item_code=any($1::text[])',[itemCodes]);
    await client.query('COMMIT');
    const verify=await client.query(`select (select count(*) from inventory_items where item_code=any($1::text[]))::int items,(select count(*) from consumables_stock_movements where item_code=any($1::text[]))::int movements,(select count(*) from consumables_audit where reference like $2)::int audit,(select count(*) from consumables_purchase_requests where purpose like $3)::int requests,(select count(*) from consumables_stock where item_code=any($1::text[]))::int stock,(select count(*) from purchase_indents where indent_number=$4)::int indents,(select count(*) from purchase_orders where po_number=$5)::int purchase_orders,(select count(*) from consumables_inward_documents where po_number=$5)::int inwards`,[itemCodes,`${run}%`,`${run}%`,procurement.indentNumber||`${run}-NONE`,procurement.poNumber||`${run}-NONE`]);
    console.log(`CLEANUP ${JSON.stringify({run,verified:verify.rows[0]})}`);
  }
  client.release(); await pool.end();
}
console.log(`RESULT ${JSON.stringify({run,passed:results.filter(x=>x.status==='PASS').length,failed:results.filter(x=>x.status==='FAIL').length,results})}`);
if (results.some(x=>x.status==='FAIL')) process.exitCode=1;
