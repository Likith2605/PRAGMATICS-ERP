import React, { useEffect, useRef, useState } from 'react';
import { downloadElementAsPdf } from '../utils/consumablesPrint.js';
import ButtonLoader from './loading/ButtonLoader.jsx';

const ConsumablesDocumentModal = ({
  title,
  fileName = 'consumables-document.pdf',
  autoAction = '',
  onActionDone,
  onClose,
  children
}) => {
  const sheetRef = useRef(null);
  const handledActionRef = useRef('');
  const [busyAction, setBusyAction] = useState('');
  const [modalError, setModalError] = useState('');

  const runDownload = async () => {
    if (busyAction) return;
    setModalError('');
    setBusyAction('download');
    try {
      await downloadElementAsPdf(sheetRef.current, fileName);
    } catch (downloadError) {
      setModalError(downloadError.message || 'Unable to download the document.');
    } finally {
      setBusyAction('');
    }
  };

  const runPrint = () => {
    setModalError('');
    window.print();
  };

  useEffect(() => {
    if (!['print', 'download'].includes(autoAction)) return undefined;
    if (handledActionRef.current === autoAction) return undefined;
    handledActionRef.current = autoAction;
    const timer = setTimeout(() => {
      if (autoAction === 'print') runPrint();
      else void runDownload();
      onActionDone?.();
    }, 220);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoAction]);

  return (
    <div
      className="template-modal-backdrop consumables-doc-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <div className="consumables-doc-modal" role="dialog" aria-modal="true" aria-label={title || 'Document preview'}>
        <div className="consumables-doc-modal-head no-print">
          <div>
            <h3>{title || 'Document Preview'}</h3>
            <p>Preview the document, print it, or download a PDF copy.</p>
          </div>
          <div className="consumables-doc-modal-actions">
            <button type="button" className="button-secondary button-small" onClick={runPrint}>
              Print
            </button>
            <button
              type="button"
              className="button-secondary button-small"
              disabled={busyAction === 'download'}
              onClick={() => void runDownload()}
            >
              {(busyAction === 'download') && <ButtonLoader dark />}{busyAction === 'download' ? 'Downloading' : 'Download PDF'}
            </button>
            <button type="button" className="button-primary button-small" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        {modalError && <p className="form-error no-print" role="alert">{modalError}</p>}
        <div className="consumables-doc-modal-body">
          <div ref={sheetRef} id="consumables-print-sheet" className="consumables-print-sheet">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
};

export default ConsumablesDocumentModal;
