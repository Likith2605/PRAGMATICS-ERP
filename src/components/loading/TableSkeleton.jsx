import React from 'react';
import './loading.css';

/** Table-row skeletons for use inside an existing <tbody>. */
export function TableSkeletonRows({ columns = 5, rows = 6 }) {
  const colCount = Math.max(1, Number(columns) || 1);
  return (
    <>
      {Array.from({ length: rows }).map((_, r) => (
        <tr key={r} aria-hidden="true">
          {Array.from({ length: colCount }).map((__, c) => (
            <td key={c} className="erp-table-skeleton-cell">
              <span className="erp-skeleton erp-skeleton--cell" style={{ display: 'block' }} />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

/** Standalone table skeleton matching a list/table page. */
export default function TableSkeleton({ columns = 5, rows = 6, label = 'Loading' }) {
  return (
    <div role="status" aria-label={label} aria-busy="true">
      <span className="erp-sr-only">{label}</span>
      <div className="erp-skeleton-table-wrap" aria-hidden="true">
        <table className="erp-skeleton-table">
          <tbody><TableSkeletonRows columns={columns} rows={rows} /></tbody>
        </table>
      </div>
    </div>
  );
}
