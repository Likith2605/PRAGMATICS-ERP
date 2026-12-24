import React from 'react';
import './loading.css';
import TableSkeleton from './TableSkeleton.jsx';

/** Dashboard skeleton: KPI cards in the usual grid plus summary table blocks. */
export default function DashboardSkeleton({ kpis = 4, columns = 5, rows = 5, tables = 1, label = 'Loading' }) {
  return (
    <div className="erp-skeleton-dashboard" role="status" aria-label={label} aria-busy="true">
      <span className="erp-sr-only">{label}</span>
      <div className="erp-skeleton-kpis" aria-hidden="true">
        {Array.from({ length: kpis }).map((_, i) => (
          <div className="erp-skeleton-kpi" key={i}>
            <div className="erp-skeleton erp-skeleton--label" />
            <div className="erp-skeleton erp-skeleton--value" />
            <div className="erp-skeleton erp-skeleton--line" style={{ width: '62%' }} />
          </div>
        ))}
      </div>
      {Array.from({ length: tables }).map((_, i) => (
        <TableSkeleton key={i} columns={columns} rows={rows} />
      ))}
    </div>
  );
}
