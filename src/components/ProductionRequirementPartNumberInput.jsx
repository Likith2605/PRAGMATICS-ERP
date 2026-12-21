import { useEffect, useRef, useState } from 'react';
import { searchProductionRequirementItems } from '../services/productionApi.js';

const ProductionRequirementPartNumberInput = ({ value, onChange, onSelect }) => {
  const [query, setQuery] = useState(value || '');
  const [matches, setMatches] = useState([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [error, setError] = useState('');
  const [panelPosition, setPanelPosition] = useState(null);
  const wrapperRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => setQuery(value || ''), [value]);

  useEffect(() => {
    const search = String(query || '').trim();
    if (!open || search.length < 1) {
      setMatches([]);
      setError('');
      return undefined;
    }

    let activeRequest = true;
    const timer = window.setTimeout(() => {
      searchProductionRequirementItems(search)
        .then((records) => {
          if (!activeRequest) return;
          setMatches(records);
          setError('');
          setActive(0);
        })
        .catch((requestError) => {
          if (!activeRequest) return;
          setMatches([]);
          setError(requestError.message || 'Inventory search failed.');
        });
    }, 180);

    return () => {
      activeRequest = false;
      window.clearTimeout(timer);
    };
  }, [open, query]);

  useEffect(() => {
    if (!open) return undefined;
    const positionPanel = () => {
      const rect = inputRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(Math.max(rect.width, 300), window.innerWidth - 16);
      const left = Math.min(Math.max(rect.left, 8), window.innerWidth - width - 8);
      const roomBelow = window.innerHeight - rect.bottom;
      const flip = roomBelow < 250 && rect.top > roomBelow;
      setPanelPosition({
        left,
        width,
        top: flip ? undefined : rect.bottom + 4,
        bottom: flip ? window.innerHeight - rect.top + 4 : undefined
      });
    };
    positionPanel();
    window.addEventListener('scroll', positionPanel, true);
    window.addEventListener('resize', positionPanel);
    return () => {
      window.removeEventListener('scroll', positionPanel, true);
      window.removeEventListener('resize', positionPanel);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setPanelPosition(null);
      return undefined;
    }
    const closeOutside = (event) => {
      if (!wrapperRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    return () => document.removeEventListener('mousedown', closeOutside);
  }, [open]);

  const choose = (item) => {
    const itemPartNo = item.itemPartNo || item.partNumber || item.itemCode;
    onSelect({
      itemPartNo,
      itemCode: item.itemCode,
      inventoryItemId: item.itemId || item.id || item.itemCode,
      itemId: item.itemId || item.id || item.itemCode
    });
    setQuery(itemPartNo);
    setOpen(false);
  };

  const onKeyDown = (event) => {
    if (event.key === 'ArrowDown' && open && matches.length) {
      event.preventDefault();
      setActive((current) => Math.min(current + 1, matches.length - 1));
    } else if (event.key === 'ArrowUp' && open && matches.length) {
      event.preventDefault();
      setActive((current) => Math.max(current - 1, 0));
    } else if (event.key === 'Enter' && open && matches[active]) {
      event.preventDefault();
      choose(matches[active]);
    } else if (event.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div ref={wrapperRef} style={{ position: 'relative' }}>
      <input
        ref={inputRef}
        type="text"
        className="action-select form-input"
        value={query}
        placeholder="Search or enter item / part no."
        autoComplete="off"
        aria-label="Item / Part No."
        aria-autocomplete="list"
        aria-expanded={open && matches.length > 0}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        onChange={(event) => {
          const next = event.target.value;
          setQuery(next);
          setOpen(true);
          onChange(next);
        }}
      />
      {open && (matches.length > 0 || error) && (
        <div
          role="listbox"
          className="material-select-panel"
          style={{
            position: 'fixed',
            top: panelPosition?.top,
            bottom: panelPosition?.bottom,
            left: panelPosition?.left,
            width: panelPosition?.width,
            maxHeight: '240px',
            overflowY: 'auto',
            background: '#fff',
            border: '1px solid #cbd5e1',
            borderRadius: '8px',
            boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.15)',
            zIndex: 1000,
            padding: '4px'
          }}
        >
          {error ? (
            <div className="muted-text" style={{ padding: '8px' }} role="alert">{error}</div>
          ) : matches.map((item, index) => (
            <button
              key={item.itemCode}
              type="button"
              role="option"
              aria-selected={index === active}
              className="material-select-option"
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(item)}
              style={{
                display: 'block',
                width: '100%',
                padding: '8px 10px',
                textAlign: 'left',
                border: 0,
                borderRadius: '6px',
                cursor: 'pointer',
                background: index === active ? '#eff6ff' : '#fff'
              }}
            >
              <strong>{item.itemPartNo || item.partNumber || item.itemCode}</strong>
              <span className="muted-text"> · {item.itemName}</span>
              {item.partNumber && item.partNumber !== item.itemCode && (
                <small className="muted-text" style={{ display: 'block' }}>Part No.: {item.partNumber}</small>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export default ProductionRequirementPartNumberInput;
