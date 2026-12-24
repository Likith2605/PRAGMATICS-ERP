import React from 'react';
import TableSkeleton from './loading/TableSkeleton.jsx';

const ReportLoadState = ({ loading, error, onRetry }) => {
  if (loading) return <TableSkeleton columns={6} rows={8} />;
  if (error) return (
    <div role="alert" className="form-error">
      Report data could not be loaded: {error}
      {onRetry && <> <button type="button" className="button-secondary button-small" onClick={onRetry}>Retry</button></>}
    </div>
  );
  return null;
};

export default ReportLoadState;
