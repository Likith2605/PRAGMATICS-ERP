import {getPool,closeDatabase} from '../server/database.js';
const marker='96E79406';
try{const p=getPool();for(const [label,sql,args] of [
 ['indent','select indent_number,status,purchase_type,payload from purchase_indents where indent_number like $1',['%'+marker+'%']],
 ['enquiry','select enquiry_number,indent_number,status,payload from vendor_enquiries where enquiry_number like $1',['%'+marker+'%']],
 ['quotation','select quotation_number,enquiry_number,status,active_revision_number,payload from vendor_quotations where quotation_number like $1',['%'+marker+'%']],
 ['revision','select quotation_number,revision_number,snapshot from vendor_quotation_revisions where quotation_number like $1',['%'+marker+'%']],
 ['po','select po_number,indent_number,quotation_number,status,payload from purchase_orders where po_number like $1',['%'+marker+'%']],
 ['inward','select * from consumables_inward_documents where po_number like $1',['%'+marker+'%']],
 ['line','select * from consumables_inward_lines where po_number like $1',['%'+marker+'%']],
 ['item','select item_code,material_name,current_qty from inventory_items where item_code like $1',['%'+marker+'%']],
 ['movement','select * from consumables_stock_movements where reference like $1',['%'+marker+'%']],
 ['audit','select * from consumables_audit where reference like $1',['%'+marker+'%']],
 ['stocks','select * from consumables_stock where item_code like $1',['%'+marker+'%']]
]){const r=await p.query(sql,args);console.log(label,JSON.stringify(r.rows));}
}finally{await closeDatabase()}
