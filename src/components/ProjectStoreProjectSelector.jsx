import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import { searchProjectStoreProjects } from '../utils/projectStoreProjectSearch.js';

export default function ProjectStoreProjectSelector({ projects = [], value = '', onChange, loading = false, error = '' }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef(null);
  const inputRef = useRef(null);
  const selected = projects.find((project) => project.project_id === value);

  useEffect(() => {
    const close = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const matches = useMemo(() => {
    if (selected && String(selected.project_id).trim().toLocaleLowerCase() === query.trim().toLocaleLowerCase()) return [];
    return searchProjectStoreProjects(projects, query).slice(0, 40);
  }, [projects, query, selected]);

  const select = (project) => {
    onChange(project.project_id);
    setQuery(project.project_id);
    setOpen(false);
    setActiveIndex(-1);
  };

  const clear = () => {
    onChange('');
    setQuery('');
    setActiveIndex(-1);
    setOpen(false);
    inputRef.current?.focus();
  };

  const onKeyDown = (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setOpen(true);
      setActiveIndex((current) => Math.min(current + 1, matches.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((current) => Math.max(current - 1, 0));
    } else if (event.key === 'Enter' && open && matches[activeIndex]) {
      event.preventDefault();
      select(matches[activeIndex]);
    } else if (event.key === 'Escape') setOpen(false);
  };

  return <div className="project-store-project-selector" ref={rootRef}>
    <div className="project-store-project-input-wrap">
      <input id="project-store-project-search" ref={inputRef} type="search" value={query} disabled={loading || Boolean(error)}
        placeholder="Search by project, customer or sales order" autoComplete="off" role="combobox"
        aria-label="Search Project" aria-expanded={open} aria-controls="project-store-project-options"
        aria-autocomplete="list" onFocus={() => { if (query.trim() && !selected) setOpen(true); }}
        onChange={(event) => {
          const next = event.target.value;
          setQuery(next);
          setOpen(Boolean(next.trim()));
          setActiveIndex(-1);
          if (value) onChange('');
        }} onKeyDown={onKeyDown} />
      <div className="project-store-project-actions">
        {query && <button type="button" aria-label="Clear project search" title="Clear search" onMouseDown={(event) => event.preventDefault()} onClick={clear}><X size={16} /></button>}
        <ChevronDown size={16} aria-hidden="true" />
      </div>
    </div>
    {open && <div className="project-store-project-options" id="project-store-project-options" role="listbox">
      {loading ? <div className="project-store-project-empty" role="status">Loading projects…</div>
        : error ? <div className="project-store-project-empty" role="alert">Projects could not be loaded. {error}</div>
          : matches.length ? matches.map((project, index) => <button type="button" role="option" aria-selected={index === activeIndex}
            className={index === activeIndex ? 'is-active' : ''} key={project.project_id}
            onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActiveIndex(index)} onClick={() => select(project)}>
            <strong><span>{project.project_id}</span>{index === activeIndex && <Check size={15} aria-hidden="true" />}</strong>
            <span>{project.project_name || 'Project name unavailable'}</span>
            <small>{[
              project.customer_name && `Customer: ${project.customer_name}`,
              project.sales_order_number && `Sales Order: ${project.sales_order_number}`
            ].filter(Boolean).join(' · ') || 'Customer and Sales Order unavailable'}</small>
          </button>)
            : <div className="project-store-project-empty" role="status">No matching project found.</div>}
    </div>}
  </div>;
}
