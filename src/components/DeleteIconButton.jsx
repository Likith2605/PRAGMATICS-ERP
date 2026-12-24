import React, { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import './delete-icon-button.css';

/**
 * Shared destructive-action button: compact red trash icon with tooltip and
 * accessible label. Pass through normal button props (onClick, disabled,
 * className, style, type). Use `label` for a specific accessible name
 * (defaults to "Delete", or an aria-label passed by the caller), and
 * `busy` to show the small button spinner instead of the icon.
 */
export default function DeleteIconButton({
  label,
  busy = false,
  className = '',
  title,
  type = 'button',
  disabled,
  onClick,
  'aria-label': ariaLabel,
  ...props
}) {
  const accessibleLabel = label || ariaLabel || 'Delete';
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);

  const handleClick = async (event) => {
    if (busy || disabled || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    try {
      await onClick?.(event);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  return (
    <button
      {...props}
      onClick={handleClick}
      type={type}
      className={`erp-delete-icon-btn${className ? ` ${className}` : ''}`}
      title={title || accessibleLabel}
      aria-label={accessibleLabel}
      disabled={busy || disabled || pending}
    >
      {busy || pending ? (
        <span className="erp-button-spinner erp-button-spinner--dark" aria-hidden="true" />
      ) : (
        <Trash2 size={15} aria-hidden="true" />
      )}
    </button>
  );
}
