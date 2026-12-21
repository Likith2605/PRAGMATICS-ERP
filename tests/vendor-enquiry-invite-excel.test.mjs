import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import {
  buildVendorEnquiryInviteTemplateWorkbook,
  parseVendorEnquiryInviteWorkbook,
  vendorInviteColumns
} from '../src/utils/vendorEnquiryInviteExcel.js';

const items = [
  { sourceLineNumber: 1, materialCode: 'MAT-A', materialName: 'Steel Sheet', unit: 'Nos', requiredQty: 10, purchaseQty: 10 },
  { sourceLineNumber: 2, materialCode: 'MAT-B', materialName: 'Copper Wire', unit: 'Kg', requiredQty: 20, purchaseQty: 20 }
];
const columns = vendorInviteColumns(items);
assert.equal(columns[0], 'Vendor Name *');
assert.equal(columns.length, 6);
assert.match(columns[4], /Enquiry Quantity \[Line 1\]: Steel Sheet \(Nos\)/);
assert.match(columns[5], /Enquiry Quantity \[Line 2\]: Copper Wire \(Kg\)/);

const template = buildVendorEnquiryInviteTemplateWorkbook(items);
assert.deepEqual(template.getWorksheet('Vendor Data').getRow(1).values.slice(1), columns);
const buffer = await template.xlsx.writeBuffer();
const workbook = new ExcelJS.Workbook();
await workbook.xlsx.load(buffer);
const dataSheet = workbook.getWorksheet('Vendor Data');
dataSheet.addRow(['Alpha Metals', 'Asha Rao', 'alpha@example.test', '9876543210', 4, '']);
dataSheet.addRow(['Beta Alloys', 'Bala', 'beta@example.test', '9876543211', 6, 12]);
dataSheet.addRow(['Bad Quantity', 'C', 'bad@example.test', '9876543212', -3, '']);

const generated = await workbook.xlsx.writeBuffer();
const parsedWorkbook = XLSX.read(generated, { type: 'buffer', cellDates: false, formula: false });
const parsed = parseVendorEnquiryInviteWorkbook(parsedWorkbook, items);
assert.equal(parsed.total, 3);
assert.equal(parsed.valid, 2);
assert.equal(parsed.rows[0].data.name, 'Alpha Metals');
assert.deepEqual(parsed.rows[0].data.enquiryQuantities, { 1: '4', 2: '' });
assert.equal(parsed.rows[0].errors.length, 0);
assert.equal(parsed.rows[1].data.name, 'Beta Alloys');
assert.deepEqual(parsed.rows[1].data.enquiryQuantities, { 1: '6', 2: '12' });
assert.equal(parsed.rows[1].errors.length, 0);
assert.ok(parsed.rows[2].errors.some((error) => /positive number/.test(error)));

console.log('PASS Vendor Enquiry invite template columns and quantity-preserving parser');
