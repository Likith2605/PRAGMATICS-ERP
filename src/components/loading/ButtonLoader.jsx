import React from 'react';
import './loading.css';

/** Small inline spinner for Save/Submit/Approve/etc. buttons. Pair with disabled={busy}. */
export default function ButtonLoader({ dark = false }) {
  return <span className={`erp-button-spinner${dark ? ' erp-button-spinner--dark' : ''}`} aria-hidden="true" />;
}
