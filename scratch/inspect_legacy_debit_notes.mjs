import { getPool, closeDatabase } from '../server/database.js';

const result = await getPool().query(
  `SELECT record_id, data->>'debitNoteNumber' AS number, data->>'status' AS status
     FROM module_records
    WHERE storage_key='debitNotes'
    ORDER BY record_id
    LIMIT 30`
);
console.log(result.rows);
const duplicates = await getPool().query(
  `SELECT data->>'debitNoteNumber' AS number, count(*) AS total
     FROM module_records
    WHERE storage_key='debitNotes'
    GROUP BY 1 HAVING count(*) > 1`
);
console.log('duplicates', duplicates.rows);
await closeDatabase();
