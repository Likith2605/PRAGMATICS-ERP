import 'dotenv/config';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';

const url=process.env.DATABASE_URL;
const pool=new pg.Pool({connectionString:url});
const identity=await pool.query('SELECT current_database() AS name');
if(identity.rows[0]?.name!=='pragmatics1_test_db') throw Error('Refusing writes outside pragmatics1_test_db');
const db=await pool.connect();
const tag=randomUUID().slice(0,8).toUpperCase();
const employee=`OAT-${tag}`, other=`OAX-${tag}`, item=`OAI-${tag}`, machine=`OAM-${tag}`;
const port=35000+Math.floor(Math.random()*1000), base=`http://127.0.0.1:${port}`;
let server, adminToken;
const assert=(v,label)=>{if(!v)throw Error(`FAIL ${label}`);console.log(`PASS ${label}`)};
const call=async(path,method='GET',body=null,token=adminToken)=>{const r=await fetch(base+path,{method,headers:{Authorization:`Bearer ${token}`,'X-ERP-Department':token===adminToken?'Admin':'Production Department',...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:r.status,data:await r.json().catch(()=>({}))}};
try {
 await db.query('BEGIN');
 const employeeAssignments=JSON.stringify([{department:'Production Department',role:'Production Employee',roleKey:'production_employee'}]);
 const otherAssignments=JSON.stringify([{department:'Production Department',role:'Production Employee',roleKey:'production_employee'}]);
 await db.query(`INSERT INTO employees(id,employee_id,name,email,active,department,role,role_key,department_assignments,payload,created_by,updated_by) VALUES($1,$2,$3,$4,true,'Production Department','Production Employee','production_employee',$5::jsonb,'{}','test','test'),($6,$7,$8,$9,true,'Production Department','Production Employee','production_employee',$10::jsonb,'{}','test','test')`,[randomUUID(),employee,employee,employee+'@test.example',employeeAssignments,randomUUID(),other,other,other+'@test.example',otherAssignments]);
 await db.query(`INSERT INTO inventory_items(item_code,material_name,category,unit,current_qty,location,payload) VALUES($1,'Outward acceptance item','Consumables','Nos',0,'Regular Store','{}')`,[item]);
 await db.query('INSERT INTO consumables_stock(item_code,quantity) VALUES($1,30)',[item]);
 await db.query(`INSERT INTO machines(machine_id,name,status) VALUES($1,'Outward acceptance machine','Active')`,[machine]);
 const employeeToken=`emp-${tag}`,otherToken=`other-${tag}`;
 for(const [token,id] of [[employeeToken,employee],[otherToken,other]]) await db.query(`INSERT INTO erp_sessions(token_hash,user_id,email,display_name,role,role_key,department,employee_id,expires_at) VALUES($1,$2,$3,$2,'Production Employee','production_employee','Production Department',$2,now()+interval '1 hour')`,[createHash('sha256').update(token).digest('hex'),id,id+'@test.example']);
 await db.query('COMMIT');
 server=spawn(process.execPath,['server.js'],{env:{...process.env,ERP_TEST_MODE:'1',ERP_TEST_DATABASE_URL:url,ERP_TEST_DATABASE_NAME:'pragmatics1_test_db',PORT:String(port)},stdio:'ignore'});
 for(let i=0;i<80;i++){try{if((await fetch(base+'/api/health')).ok)break}catch{}await new Promise(r=>setTimeout(r,200));}
 const login=await fetch(base+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:process.env.ERP_ADMIN_EMAIL,password:process.env.ERP_ADMIN_PASSWORD,portal:'admin'})});const loginData=await login.json();adminToken=loginData.token;if(!adminToken)throw Error(`Admin test login failed: ${login.status} ${loginData.error||''}`);
 const before=Number((await db.query('SELECT quantity FROM consumables_stock WHERE item_code=$1',[item])).rows[0].quantity);
 const locBefore=(await db.query('SELECT location,quantity FROM inventory_location_balances WHERE item_code=$1 ORDER BY location',[item])).rows;
 const payload={employeeId:employee,itemCode:item,quantity:2,purpose:`OAT-${tag}-ISSUE`,machineName:machine,idempotencyKey:`OAT-${tag}-ACK`};
 // Test-only trigger fails at outward-line insertion after header/stock writes.
 const fn=`oat_fail_${tag.toLowerCase()}`,tr=`oat_fail_tr_${tag.toLowerCase()}`;
 await db.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.quantity=13 THEN RAISE EXCEPTION 'controlled acceptance rollback'; END IF; RETURN NEW; END $$`);
 await db.query(`CREATE TRIGGER ${tr} BEFORE INSERT ON consumables_outward_lines FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
 const failed=await call('/api/consumables/outward-documents','POST',{...payload,quantity:13,idempotencyKey:`OAT-${tag}-ROLLBACK`});assert(failed.status>=400,'controlled failure rejected');
 const rb=await db.query(`SELECT (SELECT count(*) FROM consumables_outward_documents WHERE purpose=$1) docs,(SELECT quantity FROM consumables_stock WHERE item_code=$2) qty,(SELECT count(*) FROM consumables_stock_movements WHERE item_code=$2) moves,(SELECT count(*) FROM consumables_audit WHERE reference LIKE $3) audits`,[`OAT-${tag}-ISSUE`,item,`%${tag}%`]);assert(Number(rb.rows[0].docs)===0&&Number(rb.rows[0].qty)===before&&Number(rb.rows[0].moves)===0&&Number(rb.rows[0].audits)===0,'transaction rollback leaves no partial writes');
 await db.query(`DROP TRIGGER ${tr} ON consumables_outward_lines`);await db.query(`DROP FUNCTION ${fn}()`);
 const issued=await call('/api/consumables/outward-documents','POST',payload);assert(issued.status===201,'ack fixture issue created');const doc=issued.data.record;
 const reports={};for(const k of ['employee','department','machine','item','date','pending']){const r=await call(`/api/consumables/outward-reports/${k}`);assert(r.status===200,`${k} report responds`);reports[k]=r.data.records;const total=(r.data.records||[]).reduce((sum,x)=>sum+Number(x.quantity||0),0);const dbTotal=Number((await db.query('SELECT coalesce(sum(l.quantity),0)::numeric n FROM consumables_outward_lines l WHERE l.outward_id=$1',[doc.id])).rows[0].n);assert(total===dbTotal,`${k} report total matches database`);}
 const pending=await call('/api/consumables/my-pending-outward','GET',null,employeeToken);console.log('PENDING_RESPONSE',JSON.stringify({status:pending.status,data:pending.data,docId:doc.id,employee}));assert(pending.status===200&&pending.data.records.some(x=>x.id===doc.id),'employee sees pending issue');
 const denied=await call(`/api/consumables/outward-documents/${doc.id}/acknowledge`,'POST',{},otherToken);assert(denied.status===403,'unrelated employee rejected');
 const stockBeforeAck=Number((await db.query('SELECT quantity FROM consumables_stock WHERE item_code=$1',[item])).rows[0].quantity);
 const ack=await call(`/api/consumables/outward-documents/${doc.id}/acknowledge`,'POST',{},employeeToken);assert(ack.status===200&&ack.data.record.acknowledgement_status==='ACKNOWLEDGED','employee acknowledges issue');
 const ackAgain=await call(`/api/consumables/outward-documents/${doc.id}/acknowledge`,'POST',{},employeeToken);assert(ackAgain.status===403,'duplicate acknowledgement rejected');
 const stockAfterAck=Number((await db.query('SELECT quantity FROM consumables_stock WHERE item_code=$1',[item])).rows[0].quantity);assert(stockBeforeAck===stockAfterAck,'acknowledgement leaves stock unchanged');
 const audit=await db.query(`SELECT count(*)::int n FROM consumables_audit WHERE reference=$1 AND action='OUTWARD_ACKNOWLEDGED'`,[doc.outward_number]);assert(audit.rows[0].n===1,'ack audit exists');
 for(const k of ['employee','department','machine','item','date','pending']){const r=await call(`/api/consumables/outward-reports/${k}`);assert(r.status===200,`${k} report responds`);}
 const qc=await db.query('SELECT count(*)::int n FROM incoming_quality_check_items WHERE material_code=$1',[item]);const locAfter=(await db.query('SELECT location,quantity FROM inventory_location_balances WHERE item_code=$1 ORDER BY location',[item])).rows;assert(qc.rows[0].n===0,'no QC record for outward item');assert(JSON.stringify(locBefore)===JSON.stringify(locAfter),'Regular/Project location balances unchanged');
 console.log(JSON.stringify({tag,employee,other,item,machine,outward:doc.outward_number,consumablesBefore:before,consumablesAfter:stockAfterAck,locationBalancesBefore:locBefore,locationBalancesAfter:locAfter,qc:qc.rows[0].n,reports},null,2));
} finally {
 if(server){server.kill();await new Promise(r=>server.once('exit',r)).catch(()=>{});}
 await db.query('BEGIN');
 await db.query('DELETE FROM consumables_stock_movements WHERE item_code=$1',[item]);
 await db.query('DELETE FROM consumables_audit WHERE reference IN(SELECT outward_number FROM consumables_outward_documents WHERE purpose LIKE $1)',[`%${tag}%`]);
 await db.query('DELETE FROM consumables_outward_lines WHERE outward_id IN(SELECT id FROM consumables_outward_documents WHERE purpose LIKE $1)',[`%${tag}%`]);
 await db.query('DELETE FROM consumables_outward_documents WHERE purpose LIKE $1',[`%${tag}%`]);
 await db.query('DELETE FROM erp_sessions WHERE user_id=ANY($1::text[])',[[employee,other]]);
 await db.query('DELETE FROM consumables_stock WHERE item_code=$1',[item]);await db.query('DELETE FROM machines WHERE machine_id=$1',[machine]);await db.query('DELETE FROM inventory_items WHERE item_code=$1',[item]);await db.query('DELETE FROM employees WHERE employee_id=ANY($1::text[])',[[employee,other]]);
 await db.query('COMMIT');
 const remaining=await db.query(`SELECT (SELECT count(*) FROM employees WHERE employee_id=ANY($1::text[])) employees,(SELECT count(*) FROM inventory_items WHERE item_code=$2) items,(SELECT count(*) FROM consumables_outward_documents WHERE purpose LIKE $3) docs`,[[employee,other],item,`%${tag}%`]);console.log('CLEANUP_CHECK',JSON.stringify(remaining.rows[0]));
 db.release();await pool.end();
}
