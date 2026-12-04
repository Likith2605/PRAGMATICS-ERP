# Customer Enquiry Drawing Attachment Fix

## Root cause

The binary file endpoint returned its persisted metadata in custom `X-File-*`
response headers. The frontend and Express server were served from different
origins during development, but the Express CORS configuration did not expose
those headers to browser JavaScript. As a result, `getFileContentWithMetadata`
could not read `X-File-Metadata` and rejected the otherwise successful
PostgreSQL read-back with “File response metadata is invalid.”

The binary response contract now explicitly provides and exposes the file ID,
encoded filename, MIME type, encoded JSON metadata, SHA-256 checksum, and byte
size. The client validates these values against the requested file ID and
actual response body size; drawing-level checks also verify enquiry identity,
supported file type, PDF markers, and checksum.

## Retry and attachment preservation

If an enquiry save succeeds but drawing upload or read-back fails, the form
stays available and retains its create idempotency token. Retrying therefore
reuses the existing PostgreSQL enquiry instead of creating a duplicate.
Drawing retries first verify the stored attachment. An identical valid file is
reused; different content cannot replace an existing valid drawing. Server
upserts also reject content changes and preserve existing drawing metadata and
bytes.

Drawing data remains PostgreSQL-backed. No browser storage fallback or schema
change was introduced.

## Files changed

- `server.js` — exposes the required file metadata headers through CORS.
- `server/fileRoutes.js` — returns encoded filename/MIME metadata and prevents
  replacement of existing drawing content.
- `shared/drawingFileValidation.js` — shared extension/MIME validation for
  enquiry drawings.
- `src/services/fileApi.js` — validates the complete binary response metadata
  contract.
- `src/utils/drawingStorage.js` — verifies stored drawings, reuses identical
  retries, and preserves valid content.
- `src/pages/AddProjectRequestPage.jsx` — validates selected drawing metadata
  before upload.
- `tests/enquiry-drawing-attachments.test.mjs` — tests upload, metadata
  validation, unsupported types, failures, retries, replacement protection,
  and retrieval.
- `tests/enquiries-api.test.mjs` — updates guarded PostgreSQL integration
  expectations for CORS headers, unsupported types, and no-overwrite behavior.

## Verification

- `node tests/enquiry-drawing-attachments.test.mjs` — passed.
- `node tests/enquiries-api.test.mjs` — passed: 77 checks against the guarded,
  isolated PostgreSQL test database. Its guard verified the configured test
  database identity before running writes; fixtures were cleaned up.
- `npm run build` — passed. Vite reported existing dynamic-import/chunk-size
  warnings unrelated to this change.
- Manual browser verification — not performed.
- LAN verification — excluded from scope; not performed.
