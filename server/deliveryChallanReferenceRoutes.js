import express from 'express';
import { getPool } from './database.js';

const router = express.Router();

// Sales can track dispatch progress without receiving the full challan payload
// or access to the Store-owned Delivery Challan workflow.
router.get('/', async (_req, res) => {
  const result = await getPool().query(
    `SELECT dc_number,dc_date,sales_order_ref,customer_name,status,payload->'dcDetails'->>'projectId' AS project_id
       FROM delivery_challans
      WHERE deleted_at IS NULL
      ORDER BY dc_date DESC,dc_number DESC`
  );
  res.json({ records: result.rows.map((row) => ({
    reference: row.dc_number,
    date: String(row.dc_date).slice(0, 10),
    salesOrderRef: row.sales_order_ref || '',
    customer: row.customer_name,
    company: row.customer_name,
    projectId: row.project_id || '',
    status: row.status
  })) });
});

export default router;
