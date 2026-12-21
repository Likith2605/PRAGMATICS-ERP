import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { saveDrawing, getDrawing } from '../src/utils/drawingStorage.js';
import { getFileContentWithMetadata } from '../src/services/fileApi.js';
import { validateDrawingFileMetadata } from '../shared/drawingFileValidation.js';
import { ensureDrawingReference } from '../server/fileRoutes.js';

const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
const pdfDataUrl = `data:application/pdf;base64,${pdfBytes.toString('base64')}`;
const files = new Map();
let putCount = 0;
let failNextPut = false;
let corruptNextReadMetadata = false;
let omitIntegrityHeaders = false;
let corruptNextChecksum = false;
const originalFetch = globalThis.fetch;
const originalFileReader = globalThis.FileReader;
const originalLocalStorage = globalThis.localStorage;

globalThis.localStorage = { getItem: () => null };
globalThis.FileReader = class {
  readAsDataURL(blob) {
    blob.arrayBuffer().then((buffer) => {
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(buffer).toString('base64')}`;
      this.onload?.();
    }, (error) => {
      this.error = error;
      this.onerror?.();
    });
  }
};

const encode = (value) => Buffer.from(value, 'utf8').toString('base64url');
const contentHeaders = (id, record) => {
  const headers = {
    'Content-Type': record.mimeType,
    'X-File-Id': id,
    'X-File-Name': encode(record.fileName),
    'X-File-Mime-Type': record.mimeType,
    'X-File-Metadata': encode(JSON.stringify(record.metadata))
  };
  if (!omitIntegrityHeaders) {
    headers['X-File-Checksum-Sha256'] = corruptNextChecksum ? 'invalid-checksum' : record.checksumSha256;
    headers['X-File-Size-Bytes'] = String(record.sizeBytes);
    corruptNextChecksum = false;
  }
  return headers;
};

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  const contentIndex = url.pathname.indexOf('/files/');
  const encoded = url.pathname.slice(contentIndex + '/files/'.length).replace(/\/content$/, '');
  const id = decodeURIComponent(encoded);
  if (options.method === 'PUT' || options.method === 'POST') {
    putCount += 1;
    if (failNextPut) {
      failNextPut = false;
      return Response.json({ error: 'simulated PostgreSQL upload failure' }, { status: 500 });
    }
    const body = JSON.parse(options.body);
    const typeError = validateDrawingFileMetadata(body.fileName, body.mimeType);
    if (typeError) return Response.json({ error: typeError }, { status: 400 });
    const bytes = Buffer.from(body.contentBase64, 'base64');
    const record = {
      id,
      fileName: body.fileName,
      mimeType: body.mimeType,
      sizeBytes: bytes.length,
      scope: body.scope,
      metadata: body.metadata,
      checksumSha256: createHash('sha256').update(bytes).digest('hex'),
      bytes
    };
    const existing = files.get(id);
    if (existing && existing.checksumSha256 !== record.checksumSha256) {
      return Response.json({ error: 'This existing drawing contains different valid content and cannot be replaced.' }, { status: 409 });
    }
    files.set(id, existing || record);
    const { bytes: _bytes, ...file } = files.get(id);
    return Response.json({ success: true, file });
  }

  const record = files.get(id);
  if (!record) return Response.json({ error: `File '${id}' not found` }, { status: 404 });
  const headers = contentHeaders(id, record);
  if (corruptNextReadMetadata) {
    corruptNextReadMetadata = false;
    headers['X-File-Metadata'] = 'not-valid-base64url';
  }
  return new Response(record.bytes, { status: 200, headers });
};

try {
  assert.equal(validateDrawingFileMetadata('assembly.dxf', 'application/octet-stream'), '', 'supported CAD drawing with generic browser MIME is allowed');
  assert.match(validateDrawingFileMetadata('payload.exe', 'application/octet-stream'), /Unsupported drawing file type/, 'unsupported extensions are rejected');
  assert.match(validateDrawingFileMetadata('drawing.pdf', 'text/plain'), /requires a supported MIME type/, 'supported extension with mismatched MIME is rejected');
  await ensureDrawingReference(
    { user: { roleKey: 'admin' }, method: 'GET' },
    'drawing::PE-NULL::DWG-1',
    null,
    { allowAdminOrphan: true }
  );
  await ensureDrawingReference(
    { user: { roleKey: 'admin' }, method: 'GET' },
    'drawing::PE-STRING::DWG-2',
    JSON.stringify({ projectId: 'PE-STRING', drawingNo: 'DWG-2' }),
    { allowAdminOrphan: true }
  );

  const upload = await saveDrawing('PE-ATTACH-1', 'DWG-001', pdfDataUrl, 'drawing.pdf');
  assert.equal(upload.id, 'drawing::PE-ATTACH-1::DWG-001');
  assert.equal(upload.fileName, 'drawing.pdf');
  assert.equal(upload.sizeBytes, pdfBytes.length);
  assert.equal(upload.checksumSha256, createHash('sha256').update(pdfBytes).digest('hex'));
  assert.equal(putCount, 1, 'valid drawing uploads once and passes metadata/read-back verification');

  const retrieved = await getDrawing('PE-ATTACH-1', 'DWG-001', upload.id);
  assert.equal(retrieved, pdfDataUrl, 'retrieval returns the original PostgreSQL-backed drawing bytes');

  const retryUrl = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4\nretry\n%%EOF\n').toString('base64');
  corruptNextReadMetadata = true;
  const retried = await saveDrawing('PE-ATTACH-2', 'DWG-002', retryUrl, 'retry.pdf');
  assert.equal(retried.id, 'drawing::PE-ATTACH-2::DWG-002');
  const putsAfterFirstSave = putCount;
  const secondRetry = await saveDrawing('PE-ATTACH-2', 'DWG-002', retryUrl, 'retry.pdf');
  assert.equal(secondRetry.id, retried.id);
  assert.equal(putCount, putsAfterFirstSave + 1, 'retry reaches the backend, which confirms the identical drawing without changing it');

  const preservedId = 'drawing::PE-ATTACH-2::DWG-002';
  const differentDrawing = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\nreplacement\n%%EOF\n').toString('base64')}`;
  await assert.rejects(
    saveDrawing('PE-ATTACH-2', 'DWG-002', differentDrawing, 'replacement.pdf'),
    /different valid content and cannot be replaced/,
    'a different drawing cannot overwrite the existing valid attachment'
  );
  assert.equal(putCount, putsAfterFirstSave + 2, 'attempted replacement is rejected by the backend duplicate checksum guard');
  assert.equal(files.get(preservedId).fileName, 'retry.pdf', 'existing attachment metadata remains intact');

  failNextPut = true;
  await assert.rejects(
    saveDrawing('PE-ATTACH-3', 'DWG-003', pdfDataUrl, 'failure.pdf'),
    /simulated PostgreSQL upload failure/,
    'upload failure is surfaced to the caller'
  );
  assert.equal(files.has('drawing::PE-ATTACH-3::DWG-003'), false, 'failed upload does not create an attachment');

  files.set('drawing::PE-INVALID::DWG-004', {
    id: 'drawing::PE-INVALID::DWG-004',
    fileName: 'invalid.pdf',
    mimeType: 'application/pdf',
    sizeBytes: pdfBytes.length,
    scope: 'drawing',
    metadata: { projectId: 'PE-INVALID', drawingNo: 'DWG-004' },
    checksumSha256: createHash('sha256').update(pdfBytes).digest('hex'),
    bytes: pdfBytes
  });
  const originalWarn = console.warn;
  let warningCount = 0;
  console.warn = () => { warningCount += 1; };
  try {
    corruptNextReadMetadata = true;
    const invalidMetadata = await getFileContentWithMetadata('drawing::PE-INVALID::DWG-004');
    assert.deepEqual(invalidMetadata.metadata, {}, 'invalid metadata falls back to an empty object');
    assert.equal(invalidMetadata.checksumSha256, createHash('sha256').update(pdfBytes).digest('hex'), 'valid checksum remains available with invalid metadata');
    assert.equal(invalidMetadata.sizeBytes, pdfBytes.length, 'valid size remains available with invalid metadata');
    assert.equal(warningCount, 1, 'invalid metadata emits one warning');

    omitIntegrityHeaders = true;
    corruptNextReadMetadata = true;
    const withoutOptionalHeaders = await getFileContentWithMetadata('drawing::PE-INVALID::DWG-004');
    assert.deepEqual(withoutOptionalHeaders.metadata, {});
    assert.equal(withoutOptionalHeaders.checksumSha256, '');
    assert.equal(withoutOptionalHeaders.sizeBytes, undefined);
    corruptNextReadMetadata = true;
    assert.equal(await getDrawing('PE-INVALID', 'DWG-004'), `data:application/pdf;base64,${pdfBytes.toString('base64')}`, 'drawing retrieval can validate identity from the deterministic file ID when metadata is missing');
    omitIntegrityHeaders = false;

    corruptNextChecksum = true;
    await assert.rejects(
      getFileContentWithMetadata('drawing::PE-INVALID::DWG-004'),
      /checksum header is invalid/,
      'a malformed checksum is rejected when the checksum header is present'
    );
    assert.equal(warningCount, 3, 'missing metadata emits one warning per response');
  } finally {
    console.warn = originalWarn;
    omitIntegrityHeaders = false;
  }

  const [fileRoutes, form, drawingStorage, enquiryPage, bomPage, fileViewer] = await Promise.all([
    readFile(new URL('../server/fileRoutes.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/pages/AddProjectRequestPage.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/utils/drawingStorage.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/pages/ProjectRequestPage.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/pages/BOMPage.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/utils/fileViewer.js', import.meta.url), 'utf8')
  ]);
  assert.ok(fileRoutes.includes("'X-File-Metadata':") && fileRoutes.includes("'X-File-Size-Bytes':"), 'binary endpoint supplies persisted response metadata');
  assert.ok(fileRoutes.includes('const normalizeMetadata') && fileRoutes.includes('drawingIdentityFromId'), 'server normalizes null or JSON-string metadata and verifies identity using the drawing file ID');
  assert.ok(fileRoutes.includes('validateDrawingFileMetadata(fileName, mimeType)'), 'server validates drawing types before storing');
  assert.ok(form.includes('validateDrawingFileMetadata(file.name, file.type)'), 'enquiry form reports unsupported drawing types before saving');
  assert.ok(form.includes('createEnquiry(project, { createToken, sequenceHint: 0 })'), 'retry submits the existing idempotency token rather than creating a duplicate enquiry');
  assert.ok(drawingStorage.includes('getFileContentWithMetadata(id)'), 'drawing save and retrieval verify PostgreSQL content');
  assert.ok(!drawingStorage.includes('indexedDB') && !drawingStorage.includes('localStorage'), 'drawing flow has no browser-storage fallback');
  assert.ok(enquiryPage.includes('src={previewDrawing.blobUrl}') && enquiryPage.includes('getBlobUrlFromDataUrl(url)'), 'Enquiry PDF modal renders the verified drawing through a blob URL');
  assert.ok(bomPage.includes('viewDrawingFile(dataUrl') && fileViewer.includes('URL.createObjectURL(blob)'), 'BOM PDF preview opens the verified drawing through a blob URL');
  console.log('Enquiry drawing attachment checks passed: metadata fallback, integrity headers, retry, retrieval, and PDF preview URLs.');
} finally {
  globalThis.fetch = originalFetch;
  globalThis.FileReader = originalFileReader;
  globalThis.localStorage = originalLocalStorage;
}
