import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  buildSalesDashboardRecords,
  filterSalesDashboardRecords,
  getSalesDashboardActivities,
  getSalesDashboardPendingActions,
  getSalesDashboardSummary,
  getSalesDashboardStatuses
} from '../src/utils/salesDashboard.js';

const records = buildSalesDashboardRecords({
  enquiries: [
    { projectId: 'PE-2601-0001', customerName: 'Northwind Ltd', companyName: 'Northwind', requestedDate: '2026-01-03' }
  ],
  quotations: [
    { reference: 'QT-001', projectId: 'PE-2601-0001', company: 'Northwind', date: '2026-01-04', balanceStatus: 'Pending', total: '12,000.00', payload: { quotationDetails: { quotationNumber: 'QT-001', projectId: 'PE-2601-0001' } } }
  ],
  customerPOs: [
    { reference: 'PO-001', company: 'Northwind', date: '2026-01-05', status: 'Received', total: '10,000.00', payload: { poDetails: { customerPoNumber: 'PO-001', projectId: 'PE-2601-0001', customerPoDate: '2026-01-05' }, customerDetails: { companyName: 'Northwind' } } },
    { reference: 'PO-002', status: 'Accepted', payload: { poDetails: { customerPoNumber: 'PO-002' } } }
  ],
  salesOrders: [
    { reference: 'SO-001', company: 'Northwind', date: '2026-01-06', status: 'Ready for Dispatch', total: '10,000.00', payload: { soDetails: { soNumber: 'SO-001', projectId: 'PE-2601-0001', customerPoNumber: 'PO-001', quotationRef: 'QT-001' } } }
  ],
  deliveryChallans: [
    { reference: 'DC-001', company: 'Northwind', date: '2026-01-07', status: 'Dispatched', payload: { dcDetails: { dcNumber: 'DC-001', projectId: 'PE-2601-0001', dispatchDate: '2026-01-07' }, items: [{ itemName: 'Component', quantity: 2 }] } },
    { reference: 'DC-002', status: 'Dispatched', payload: { dcDetails: { dcNumber: 'DC-002' } } }
  ],
  customerInvoices: [
    { reference: 'INV-001', date: '2026-01-08', status: 'Pending', total: '5,000.00', payload: { invoiceDetails: { invoiceNumber: 'INV-001', dcRef: 'DC-002' } } }
  ]
});

const projectResults = filterSalesDashboardRecords(
  [...records.enquiries, ...records.quotations, ...records.customerPOs, ...records.salesOrders],
  { search: 'northwind', from: '2026-01-04', to: '2026-01-06' }
);
assert.deepEqual(projectResults.map((record) => record.reference), ['QT-001', 'PO-001', 'SO-001']);
assert.equal(filterSalesDashboardRecords(records.enquiries, { search: 'PE-2601-0001' }).length, 1);
assert.equal(filterSalesDashboardRecords(records.quotations, { status: 'pending' }).length, 1);
assert.equal(filterSalesDashboardRecords(records.quotations, { from: '2026-01-05' }).length, 0);

assert.deepEqual(getSalesDashboardSummary(records), {
  enquiries: 1,
  pendingQuotations: 1,
  customerPOs: 1,
  salesOrders: 1,
  pendingDispatch: 1,
  pendingInvoices: 1
});

const pending = getSalesDashboardPendingActions(records);
assert.deepEqual(pending.map((record) => record.reference).sort(), ['DC-001', 'PO-001', 'QT-001', 'SO-001']);
assert.equal(pending.find((record) => record.reference === 'DC-001').state.fromDeliveryChallan, true);
assert.deepEqual(getSalesDashboardActivities(records).map((record) => record.reference).slice(0, 3), ['INV-001', 'DC-001', 'SO-001']);
assert.deepEqual(getSalesDashboardStatuses(records), ['Accepted', 'Dispatched', 'Pending', 'Ready for Dispatch', 'Received']);

const dashboardSource = await readFile(new URL('../src/pages/SalesDashboardPage.jsx', import.meta.url), 'utf8');
for (const service of ['listEnquiries', 'listQuotations', 'getCustomerPurchaseOrders', 'listSalesOrders', 'listDeliveryChallanReferences', 'listCustomerInvoices']) {
  assert.ok(dashboardSource.includes(service), `${service} is used as the dashboard source`);
}
assert.doesNotMatch(dashboardSource, /localStorage|indexedDB/i, 'dashboard business data does not use browser storage');
for (const route of ['/project-request', '/quotation', '/customer-purchase-order', '/sales-order', '/store/regular/delivery-challans', '/customer-invoice']) {
  assert.ok(dashboardSource.includes(route), `${route} is an existing stage-record destination`);
}
assert.doesNotMatch(dashboardSource, /Quick Actions|sales-funnel/, 'Dashboard omits duplicate funnel and quick-action sections');

console.log('Sales dashboard PostgreSQL record mapping, filters, summary and pending actions passed.');
