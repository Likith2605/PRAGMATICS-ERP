import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../../services/ballooningApi';
import { listSalesOrders } from '../../services/salesOrderApi';
import {
  applySalesOrderDrawingSelection,
  applySalesOrderProjectSelection,
  buildSalesOrderProjectOptions,
  findSalesOrderProjectOption,
  hasInspectionProjectForProjectId
} from '../../utils/salesOrderProjectOptions';
import { getDrawingInfo, openDrawing, drawingToFile } from '../../utils/drawingLookup';
import ButtonLoader from '../../components/loading/ButtonLoader.jsx';

export default function NewProject() {
  const navigate = useNavigate();
  const fileRef = useRef(null);

  const [projectOptions, setProjectOptions] = useState([]);
  const [projectLoading, setProjectLoading] = useState(true);
  const [projectLoadError, setProjectLoadError] = useState('');
  const [availableDrawingNumbers, setAvailableDrawingNumbers] = useState([]);

  const [form, setForm] = useState({
    projectId: '',
    drawingNumber: '',
    partName: '',
    customerName: '',
    revision: '',
    drawingDate: '',
    material: '',
    customerPO: '',
    remarks: ''
  });

  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  /* File the user picked on the upload field (an empty choice falls back to the
     drawing stored for the entered Project ID + Drawing No). */
  const [userFile, setUserFile] = useState('');

  /* Drawing PDF stored for the chosen Project ID + Drawing No. */
  const [projectDrawing, setProjectDrawing] = useState(null);

  useEffect(() => {
    const pid = form.projectId;
    const dwg = form.drawingNumber;
    if (!pid || !dwg) {
      setProjectDrawing(null);
      return undefined;
    }
    let alive = true;
    (async () => {
      let info = { found: false, drawingNo: dwg, fileName: '', dataUrl: '' };
      try {
        info = await getDrawingInfo(pid, dwg);
      } catch (error) {
        console.error('Drawing auto-fetch failed', error);
      }
      if (!alive) return;
      setProjectDrawing({
        found: info.found,
        drawingNo: info.drawingNo,
        fileName: info.fileName,
        file: info.found ? drawingToFile(info.dataUrl, info.fileName) : null
      });
    })();
    return () => {
      alive = false;
    };
  }, [form.projectId, form.drawingNumber]);

  useEffect(() => {
    let alive = true;
    (async () => {
      setProjectLoading(true);
      try {
        const options = buildSalesOrderProjectOptions(await listSalesOrders());
        if (!alive) return;
        setProjectOptions(options);
        setProjectLoadError('');
      } catch (error) {
        if (!alive) return;
        console.error('Unable to load Sales Order project IDs', error);
        setProjectOptions([]);
        setProjectLoadError('Could not load Sales Orders from PostgreSQL. Please retry.');
      } finally {
        if (alive) setProjectLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const set = (field) => (e) =>
    setForm((prev) => ({ ...prev, [field]: e.target.value }));

  const handleProjectIdChange = (e) => {
    const enteredProjectId = e.target.value;
    const option = findSalesOrderProjectOption(projectOptions, enteredProjectId);

    setAvailableDrawingNumbers(option?.drawingNumbers || []);
    setForm((prev) => applySalesOrderProjectSelection(prev, projectOptions, enteredProjectId));
  };

  const handleDrawingNumberChange = (e) => {
    const enteredDrawingNumber = e.target.value;
    setForm((prev) => applySalesOrderDrawingSelection(prev, projectOptions, enteredDrawingNumber));
  };

  const selectedOption = findSalesOrderProjectOption(projectOptions, form.projectId);

  const submit = async (e) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setMessage('');

    try {
      if (!String(form.projectId || '').trim()) {
        throw new Error('Enter a Project ID.');
      }

      const existingProjects = await api.get('/projects');
      if (hasInspectionProjectForProjectId(existingProjects, form.projectId)) {
        throw new Error(`An Inspection Project already exists for ${form.projectId}.`);
      }

      const project = await api.post('/projects', {
        ...form,
        createdBy: 'Admin User'
      });

      const file = fileRef.current?.files?.[0] || projectDrawing?.file || null;

      if (file) {
        const formData = new FormData();
        formData.append('drawing', file);
        formData.append('drawingNo', form.drawingNumber || '');
        await api.upload(`/projects/${project._id}/drawing`, formData);
      }

      setMessage(
        file && !fileRef.current?.files?.[0]
          ? 'Project saved — project drawing attached automatically'
          : 'Project saved'
      );

      navigate(`/ballooning/project/${project._id}`);
    } catch (error) {
      setMessage(error.message || 'Failed to save project');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-900">Create New Inspection Project</h1>
      </div>

      {message ? <div className="mb-4 rounded bg-slate-50 p-3 text-slate-700">{message}</div> : null}

      <form onSubmit={submit} className="grid gap-4 md:grid-cols-2">
        <label className="block">
          <span className="text-sm text-slate-600">Project ID *</span>
          <input
            required
            type="text"
            list="sales-order-project-ids"
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
            value={form.projectId}
            onChange={handleProjectIdChange}
            autoComplete="off"
            aria-describedby="project-id-help"
            placeholder="Select a Sales Order Project ID or type one manually"
          />
          <datalist id="sales-order-project-ids">
            {projectOptions.map((option) => (
              <option key={option.projectId} value={option.projectId} />
            ))}
          </datalist>
          {projectLoadError ? (
            <span className="mt-1 block text-xs text-red-700" role="alert">{projectLoadError}</span>
          ) : null}
          <span id="project-id-help" className="mt-1 block text-xs text-slate-600" role={projectOptions.length === 0 && !projectLoading ? 'status' : undefined}>
            {!projectLoading && projectOptions.length === 0
              ? 'No Sales Order Project IDs available'
              : 'Choose a Sales Order suggestion or type a Project ID manually.'}
          </span>
        </label>

        <label className="block">
          <span className="text-sm text-slate-600">Drawing No</span>
          <input
            type="text"
            list="sales-order-drawing-numbers"
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
            value={form.drawingNumber}
            onChange={handleDrawingNumberChange}
            disabled={!form.projectId}
            autoComplete="off"
            placeholder={selectedOption ? 'Select or type a Drawing Number' : 'Type a Drawing Number'}
          />
          <datalist id="sales-order-drawing-numbers">
            {availableDrawingNumbers.map((dn) => (
              <option key={dn} value={dn} />
            ))}
          </datalist>
          {selectedOption && form.drawingNumber ? (
            <div className="mt-1 flex items-center gap-2 text-xs">
              <button
                type="button"
                className="text-blue-700 underline"
                title="Open the drawing PDF stored for this Project ID and Drawing No"
                onClick={() => openDrawing(form.projectId, form.drawingNumber)}
              >
                ⧉ View project drawing
              </button>
              {projectDrawing && !projectDrawing.found && (
                <span className="text-slate-500">
                  No PDF stored — upload it on the drawing upload screen
                </span>
              )}
            </div>
          ) : null}
        </label>

        <label className="block">
          <span className="text-sm text-slate-600">Part Name</span>
          <input readOnly={Boolean(selectedOption)} className={`mt-1 w-full rounded-md border px-3 py-2 ${selectedOption ? 'border-slate-200 bg-slate-50' : 'border-slate-300'}`} value={form.partName} placeholder={selectedOption ? 'Auto-filled from Sales Order' : 'Enter manually'} />
        </label>

        <label className="block">
          <span className="text-sm text-slate-600">Customer</span>
          <input readOnly={Boolean(selectedOption)} className={`mt-1 w-full rounded-md border px-3 py-2 ${selectedOption ? 'border-slate-200 bg-slate-50' : 'border-slate-300'}`} value={form.customerName} placeholder={selectedOption ? 'Auto-filled from Sales Order' : 'Enter manually'} />
        </label>

        <label className="block">
          <span className="text-sm text-slate-600">Revision</span>
          <input className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" value={form.revision} onChange={set('revision')} />
        </label>

        <label className="block">
          <span className="text-sm text-slate-600">Drawing Rev Date</span>
          <input type="date" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" value={form.drawingDate} onChange={set('drawingDate')} />
        </label>

        <label className="block">
          <span className="text-sm text-slate-600">Material</span>
          <input readOnly={Boolean(selectedOption)} className={`mt-1 w-full rounded-md border px-3 py-2 ${selectedOption ? 'border-slate-200 bg-slate-50' : 'border-slate-300'}`} value={form.material} placeholder={selectedOption ? 'Auto-filled from Sales Order' : 'Enter manually'} />
        </label>

        <label className="block">
          <span className="text-sm text-slate-600">PO No</span>
          <input readOnly={Boolean(selectedOption)} className={`mt-1 w-full rounded-md border px-3 py-2 ${selectedOption ? 'border-slate-200 bg-slate-50' : 'border-slate-300'}`} value={form.customerPO} placeholder={selectedOption ? 'Auto-filled from linked Customer PO' : 'Enter manually'} />
        </label>

        <label className="md:col-span-2 block">
          <span className="text-sm text-slate-600">Notes</span>
          <textarea className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" rows="3" value={form.remarks} onChange={set('remarks')} />
        </label>

        <label className="md:col-span-2 block">
          <span className="text-sm text-slate-600">Drawing Image / PDF</span>
          <input
            ref={fileRef}
            type="file"
            accept=".pdf,application/pdf"
            className="mt-1 w-full text-sm"
            onChange={(e) => setUserFile(e.target.files?.[0]?.name || '')}
          />
          {projectDrawing?.found && !userFile && (
            <span className="mt-1 block text-xs text-slate-600">
              No file chosen → the project drawing{' '}
              <span className="font-medium">{projectDrawing.fileName}</span> is attached automatically.{' '}
              <button
                type="button"
                className="text-blue-700 underline"
                onClick={() => openDrawing(form.projectId, form.drawingNumber)}
              >
                View it
              </button>
            </span>
          )}
        </label>

        <div className="md:col-span-2 flex gap-3">
          <button type="button" className="rounded-lg border border-slate-300 px-4 py-2">Save Draft</button>
          <button type="submit" disabled={saving} className="rounded-lg bg-slate-900 px-4 py-2 text-white disabled:opacity-60">
            {(saving) && <ButtonLoader />}{(saving) && <ButtonLoader />}{saving ? 'Saving' : 'Continue'}
          </button>
        </div>
      </form>
    </div>
  );
}
