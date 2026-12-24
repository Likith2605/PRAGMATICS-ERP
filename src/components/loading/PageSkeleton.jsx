import React from 'react';
import './loading.css';

/** Skeleton matching a standard ERP page: header, form fields and a table block. */
export default function PageSkeleton({ fields = 4, showTable = true, label = 'Loading' }) {
  return (
    <div className="erp-skeleton-page" role="status" aria-label={label} aria-busy="true">
      <span className="erp-sr-only">{label}</span>
      <div className="erp-skeleton-header" aria-hidden="true">
        <div className="erp-skeleton erp-skeleton--title" />
        <div className="erp-skeleton erp-skeleton--subtitle" />
      </div>
      {fields > 0 && (
        <div className="erp-skeleton-form-grid" aria-hidden="true">
          {Array.from({ length: fields }).map((_, i) => (
            <div className="erp-skeleton-field" key={i}>
              <div className="erp-skeleton erp-skeleton--line" style={{ width: '45%' }} />
              <div className="erp-skeleton erp-skeleton--input" style={{ height: 36 }} />
            </div>
          ))}
        </div>
      )}
      {showTable && <div className="erp-skeleton erp-skeleton--block" aria-hidden="true" />}
    </div>
  );
}
