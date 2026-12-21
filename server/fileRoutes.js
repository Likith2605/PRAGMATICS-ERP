import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { requireAdmin, auditSensitiveAction } from './auth.js';
import { hasPermissionForRole } from './departmentAccess.js';
import { validateDrawingFileMetadata } from '../shared/drawingFileValidation.js';

/**
 * Central file storage API (Phase 1 of PG-first hardening).
 *
 * Stores binary attachments (project drawings, workflow documents) in the
 * `file_blobs` table so a database backup captures the complete ERP.
 * The `/content` endpoint streams the original bytes with their stored MIME.
 * The API is the authoritative copy; drawing operations do not use a
 * browser-side storage fallback.
 *
 * Payloads are base64 inside JSON to stay consistent with the existing
 * Express json pipeline; MAX_FILE_BYTES limits the decoded size.
 */

const router = express.Router();
const MAX_FILE_BYTES = Number(process.env.MAX_FILE_BYTES || 50 * 1024 * 1024);

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const notFound = (message) => Object.assign(new Error(message), { status: 404 });
const forbidden = (message) => Object.assign(new Error(message), { status: 403 });
const SHA256_RE = /^[a-f0-9]{64}$/i;
const FILE_READ_PERMISSIONS = ['sales.enquiry', 'job_card.view'];
const FILE_WRITE_PERMISSIONS = ['sales.enquiry', 'job_card.create'];
const PROCUREMENT_DOCUMENT_CATEGORIES = new Set([
    'original_vendor_quotation',
    'revised_vendor_quotation',
    'vendor_communication',
    'technical_specification',
    'rfq',
    'rejection',
    'price_comparison',
    'approval'
]);
const VYAVASTHA_MACHINERY_FILE_SCOPE = 'vyavastha-machinery-asset';
const CUSTOMER_PO_FILE_SCOPE = 'customer-po';

// Accepts URL-encoded ids (encodeURIComponent output may contain %XX).
const SAFE_ID = /^[A-Za-z0-9._:%-]{1,160}$/;

const normalizeMetadata = (metadata) => {
    if (typeof metadata === 'string') {
        try {
            metadata = JSON.parse(metadata);
        } catch {
            return {};
        }
    }
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
};

const drawingIdentityFromId = (id) => {
    const parts = String(id).split('::');
    if (parts.length !== 3 || parts[0] !== 'drawing') return null;
    try {
        return {
            projectId: decodeURIComponent(parts[1]),
            drawingNo: decodeURIComponent(parts[2])
        };
    } catch {
        return null;
    }
};

const validateId = (raw) => {
    const id = String(raw || '');
    if (!SAFE_ID.test(id)) throw badRequest('Invalid file id');
    return id;
};

const isAdministrator = (user) => user?.roleKey === 'admin' || user?.role === 'Administrator';
const hasQcManage = (user) => isAdministrator(user) ||
    hasPermissionForRole(user?.roleKey, 'production.qc.manage', user?.rolePermissions);
const isQualityCheckFile = (row) => row.scope === 'quality-report' ||
    (row.scope === 'workflow' && normalizeMetadata(row.metadata).qualityCheckUpload === true);
const authorizeQualityCheckFileRead = (req, row) => {
    if (!isQualityCheckFile(row) || isAdministrator(req.user) ||
        hasPermissionForRole(req.user?.roleKey, ['receipt.view', 'production.qc.view', 'production.qc.manage'], req.user?.rolePermissions)) return;
    throw forbidden('Requires receipt.view or Production Quality access to read this Quality Check file.');
};
const hasProcurementDocumentPermission = (req, permission) =>
    isAdministrator(req.user) ||
    hasPermissionForRole(req.user?.roleKey, `procurement.document.${permission}`, req.user?.rolePermissions);
const authorizeProcurementDocumentRead = async (req, row) => {
    if (row.scope !== 'procurement') return;
    if (!hasProcurementDocumentPermission(req, 'view') ||
        (!isAdministrator(req.user) &&
            !hasPermissionForRole(req.user?.roleKey, 'purchase_request.view', req.user?.rolePermissions))) {
        throw forbidden('Requires procurement.document.view to access this procurement document.');
    }
    const linked = await getPool().query(
        `SELECT document.enquiry_number,document.quotation_number,
                enquiry.deleted_at AS enquiry_deleted_at,
                quotation.deleted_at AS quotation_deleted_at,
                quotation.enquiry_number AS quotation_enquiry_number
         FROM procurement_documents document
         LEFT JOIN vendor_enquiries enquiry ON enquiry.enquiry_number=document.enquiry_number
         LEFT JOIN vendor_quotations quotation ON quotation.quotation_number=document.quotation_number
         WHERE document.id=$1`,
        [row.id]
    );
    const document = linked.rows[0];
    if (!document ||
        (document.enquiry_number && document.enquiry_deleted_at) ||
        (document.quotation_number && document.quotation_deleted_at) ||
        (document.enquiry_number && document.quotation_enquiry_number &&
            document.enquiry_number !== document.quotation_enquiry_number)) {
        throw notFound('Procurement document is not linked to an accessible active record.');
    }
};

export const ensureDrawingReference = async(req, id, metadata, { allowAdminOrphan = false } = {}) => {
    const normalizedMetadata = normalizeMetadata(metadata);
    const idIdentity = drawingIdentityFromId(id);
    if (!idIdentity) throw notFound('Enquiry drawing not found');
    const metadataProjectId = String(normalizedMetadata.projectId || '').trim();
    const metadataDrawingNo = String(normalizedMetadata.drawingNo || '').trim();
    const projectId = metadataProjectId || idIdentity.projectId;
    const drawingNo = metadataDrawingNo || idIdentity.drawingNo;
    if (!projectId || !drawingNo ||
        projectId !== idIdentity.projectId || drawingNo !== idIdentity.drawingNo ||
        id !== `drawing::${encodeURIComponent(projectId)}::${encodeURIComponent(drawingNo)}`) {
        throw notFound('Enquiry drawing not found');
    }

    const administrator = isAdministrator(req.user);
    if (!administrator && !hasPermissionForRole(req.user?.roleKey, FILE_READ_PERMISSIONS, req.user?.rolePermissions)) {
        throw Object.assign(new Error('Your selected department role cannot access Enquiry drawings.'), { status: 403 });
    }
    if (administrator && allowAdminOrphan) return;
    if (!administrator && !hasPermissionForRole(req.user?.roleKey, FILE_WRITE_PERMISSIONS, req.user?.rolePermissions) &&
        req.method !== 'GET' && req.method !== 'HEAD') {
        throw Object.assign(new Error('Your selected department role cannot upload Enquiry drawings.'), { status: 403 });
    }

    const project = await getPool().query(
        "SELECT data FROM module_records WHERE storage_key='projectRequests' AND record_id=$1",
        [projectId]
    );
    const items = project.rows[0]?.data?.items;
    const linkedItem = Array.isArray(items)
        ? items.find((item) => String(item?.drawingNo || '').trim() === drawingNo)
        : null;
    if (!linkedItem) {
        throw notFound('This drawing is not linked to an active Enquiry.');
    }
    if (linkedItem.drawingFileId && String(linkedItem.drawingFileId) !== id) {
        throw notFound('This file is not the attachment linked to the Enquiry drawing.');
    }
};

const view = (row, { includeContent }) => {
    const base = {
        id: row.id,
        fileName: row.file_name,
        mimeType: row.mime_type,
        sizeBytes: Number(row.size_bytes),
        scope: row.scope,
        metadata: normalizeMetadata(row.metadata),
        checksumSha256: row.checksum_sha256 || null,
        uploadedBy: row.uploaded_by || null,
        createdAt: row.created_at?.toISOString?.() || row.created_at,
        updatedAt: row.updated_at?.toISOString?.() || row.updated_at
    };
    if (includeContent) {
        base.contentBase64 = Buffer.from(row.content).toString('base64');
    }
    return base;
};

// List file metadata (no content payloads) — health/inspection/backup checks.
router.get('/', requireAdmin, async(_req, res) => {
    const result = await getPool().query(
        'SELECT id, file_name, mime_type, size_bytes, scope, metadata, checksum_sha256, uploaded_by, created_at, updated_at FROM file_blobs ORDER BY updated_at DESC LIMIT 500'
    );
    res.json({ files: result.rows.map((row) => view(row, { includeContent: false })) });
});

// Admin-only, read-only inventory for files whose existing bytes have not yet
// received a persisted checksum. The candidate hash is never approved here.
router.get('/integrity/checksum-review/inventory', requireAdmin, async(req, res) => {
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, 500));
    const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
    const pool = getPool();
    const [count, rows] = await Promise.all([
        pool.query("SELECT count(*)::integer AS total FROM file_blobs WHERE checksum_sha256 IS NULL AND scope='drawing' AND (metadata ? 'projectId' OR id LIKE 'drawing::%')"),
        pool.query(
            `SELECT id,file_name,mime_type,size_bytes,scope,metadata,created_at,updated_at
             FROM file_blobs WHERE checksum_sha256 IS NULL AND scope='drawing'
               AND (metadata ? 'projectId' OR id LIKE 'drawing::%')
             ORDER BY id LIMIT $1 OFFSET $2`, [limit, offset]
        )
    ]);
    res.json({ total: count.rows[0].total, limit, offset, files: rows.rows.map((row) => view(row, { includeContent: false })) });
});

// Admin reviews the exact PostgreSQL bytes and identity; this endpoint is
// read-only and returns a candidate SHA-256 without changing the row.
router.get('/integrity/checksum-review/:id', requireAdmin, async(req, res) => {
    const id = validateId(req.params.id);
    const result = await getPool().query('SELECT * FROM file_blobs WHERE id=$1', [id]);
    if (!result.rowCount) throw notFound(`File '${id}' not found`);
    const row = result.rows[0];
    if (row.scope !== 'drawing' || (!normalizeMetadata(row.metadata).projectId && !id.startsWith('drawing::'))) throw notFound(`Enquiry drawing '${id}' not found`);
    if (row.checksum_sha256) return res.status(409).json({ error: 'This attachment already has a checksum.' });
    const candidateChecksumSha256 = createHash('sha256').update(row.content).digest('hex');
    res.json({ ...view(row, { includeContent: true }), candidateChecksumSha256 });
});

// Checksum approval requires the Admin to supply a hash calculated from a
// trusted original and explicitly confirm the comparison. Only checksum and
// verification/audit metadata are written; content and updated_at are intact.
router.post('/integrity/checksum-review/:id/verify', requireAdmin, async(req, res) => {
    const id = validateId(req.params.id);
    const expected = String(req.body?.trustedOriginalSha256 || '').trim().toLowerCase();
    const method = String(req.body?.verificationMethod || '').trim();
    const reference = String(req.body?.verificationReference || '').trim().slice(0, 500);
    if (req.body?.confirmed !== true) throw badRequest('Explicit Admin confirmation is required.');
    if (!SHA256_RE.test(expected)) throw badRequest('A valid SHA-256 from the trusted original is required.');
    if (method !== 'trusted_original_sha256') throw badRequest('Verification must use a SHA-256 calculated from a trusted original.');
    if (!reference) throw badRequest('Identify the trusted original used for comparison.');

    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        const current = await client.query(
            `SELECT id,file_name,size_bytes,checksum_sha256,content FROM file_blobs
             WHERE id=$1 AND scope='drawing' AND (metadata ? 'projectId' OR id LIKE 'drawing::%') FOR UPDATE`, [id]
        );
        if (!current.rowCount) throw notFound(`File '${id}' not found`);
        if (current.rows[0].checksum_sha256) throw Object.assign(new Error('Attachment already has a checksum; no backfill was performed.'), { status: 409 });
        const actual = createHash('sha256').update(current.rows[0].content).digest('hex');
        if (actual !== expected) throw Object.assign(new Error('Trusted-original hash does not match PostgreSQL attachment content; no backfill was performed.'), { status: 409 });

        const updated = await client.query(
            `UPDATE file_blobs SET checksum_sha256=$2 WHERE id=$1 AND checksum_sha256 IS NULL
             AND scope='drawing' AND (metadata ? 'projectId' OR id LIKE 'drawing::%') RETURNING id,checksum_sha256`, [id, actual]
        );
        if (!updated.rowCount) throw Object.assign(new Error('Attachment checksum changed during review; reload the inventory.'), { status: 409 });
        await client.query(
            `INSERT INTO file_checksum_verifications(file_id,content_checksum_sha256,verified_by,verified_by_email,verification_method,verification_reference)
             VALUES($1,$2,$3,$4,$5,$6)`,
            [id, actual, String(req.user.id), String(req.user.email), method, reference]
        );
        await client.query(
            `INSERT INTO erp_audit_log(user_id,email,role,module,record_id,record_label,action,reason,before_values,after_values)
             VALUES($1,$2,$3,'Files',$4,$5,'CHECKSUM_VERIFIED','Compared PostgreSQL attachment with trusted original',$6::jsonb,$7::jsonb)`,
            [String(req.user.id), String(req.user.email), String(req.user.role), id, current.rows[0].file_name,
                JSON.stringify({ checksumSha256: null, sizeBytes: Number(current.rows[0].size_bytes) }),
                JSON.stringify({ checksumSha256: actual, verificationMethod: method, verificationReference: reference })]
        );
        await client.query('COMMIT');
        res.json({ success: true, id, checksumSha256: actual, verifiedAt: new Date().toISOString() });
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
});

router.get('/procurement', async(req, res) => {
    if (!hasProcurementDocumentPermission(req, 'view') ||
        (!isAdministrator(req.user) &&
            !hasPermissionForRole(req.user?.roleKey, 'purchase_request.view', req.user?.rolePermissions))) {
        throw forbidden('Requires procurement.document.view to access procurement documents.');
    }
    const enquiryNumber = String(req.query.enquiryNumber || '').trim();
    const quotationNumber = String(req.query.quotationNumber || '').trim();
    if (!enquiryNumber && !quotationNumber) throw badRequest('A Vendor Enquiry or Vendor Quotation reference is required.');
    const result = await getPool().query(
        `SELECT document.id,document.enquiry_number,document.quotation_number,
                document.revision_number,document.category,document.uploaded_by,
                document.uploaded_at,file.file_name,file.mime_type,file.size_bytes
         FROM procurement_documents document
         JOIN file_blobs file ON file.id=document.id AND file.scope='procurement'
         LEFT JOIN vendor_enquiries enquiry ON enquiry.enquiry_number=document.enquiry_number
         LEFT JOIN vendor_quotations quotation ON quotation.quotation_number=document.quotation_number
         WHERE ($1='' OR document.enquiry_number=$1)
           AND ($2='' OR document.quotation_number=$2)
           AND (document.enquiry_number IS NULL OR enquiry.deleted_at IS NULL)
           AND (document.quotation_number IS NULL OR quotation.deleted_at IS NULL)
         ORDER BY document.uploaded_at DESC`,
        [enquiryNumber, quotationNumber]
    );
    res.json({
        documents: result.rows.map((row) => ({
            id: row.id,
            enquiryNumber: row.enquiry_number,
            quotationNumber: row.quotation_number,
            revisionNumber: row.revision_number == null ? null : Number(row.revision_number),
            category: row.category,
            fileName: row.file_name,
            mimeType: row.mime_type,
            sizeBytes: Number(row.size_bytes),
            uploadedBy: row.uploaded_by,
            uploadedAt: row.uploaded_at?.toISOString?.() || row.uploaded_at
        }))
    });
});

router.post('/procurement', async(req, res) => {
    if (!hasProcurementDocumentPermission(req, 'upload') ||
        (!isAdministrator(req.user) &&
            !hasPermissionForRole(req.user?.roleKey, 'purchase_request.view', req.user?.rolePermissions))) {
        throw forbidden('Requires procurement.document.upload to upload procurement documents.');
    }
    const body = req.body || {};
    const fileName = String(body.fileName || '').trim().slice(0, 300);
    const mimeType = String(body.mimeType || 'application/octet-stream').trim().toLowerCase().slice(0, 150);
    const enquiryNumber = String(body.enquiryNumber || '').trim() || null;
    const quotationNumber = String(body.quotationNumber || '').trim() || null;
    const category = String(body.category || '').trim();
    const requestedRevision = body.revisionNumber == null || body.revisionNumber === ''
        ? null
        : Number(body.revisionNumber);
    const encoded = String(body.contentBase64 || '').replace(/\s+/g, '');
    if (!fileName || (!enquiryNumber && !quotationNumber)) {
        throw badRequest('A file name and Vendor Enquiry or Vendor Quotation reference are required.');
    }
    if (!PROCUREMENT_DOCUMENT_CATEGORIES.has(category)) throw badRequest('A valid procurement document category is required.');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0 || !encoded) {
        throw badRequest('A valid base64 document is required.');
    }
    if (requestedRevision !== null && (!Number.isInteger(requestedRevision) || requestedRevision < 0 || !quotationNumber)) {
        throw badRequest('Revision number must be a non-negative integer linked to a Vendor Quotation.');
    }
    const content = Buffer.from(encoded, 'base64');
    if (!content.length || content.length > MAX_FILE_BYTES) {
        throw Object.assign(new Error(`Document must be between 1 and ${MAX_FILE_BYTES} bytes.`), { status: 413 });
    }
    if (mimeType === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf')) {
        const header = content.subarray(0, Math.min(content.length, 1024)).indexOf(Buffer.from('%PDF-'));
        const eof = content.subarray(Math.max(0, content.length - 1024)).indexOf(Buffer.from('%%EOF'));
        if (mimeType !== 'application/pdf' || header < 0 || eof < 0) {
            throw badRequest('PDF attachments must have application/pdf MIME type and valid PDF signature markers.');
        }
    }
    const id = randomUUID();
    const uploadedBy = String(req.user?.username || req.user?.email || req.user?.id || 'unknown').slice(0, 160);
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        let revisionNumber = requestedRevision;
        if (enquiryNumber) {
            const enquiry = await client.query(
                'SELECT enquiry_number FROM vendor_enquiries WHERE enquiry_number=$1 AND deleted_at IS NULL FOR SHARE',
                [enquiryNumber]
            );
            if (!enquiry.rowCount) throw notFound('Active Vendor Enquiry not found.');
        }
        if (quotationNumber) {
            const quotation = await client.query(
                'SELECT quotation_number,enquiry_number,active_revision_number FROM vendor_quotations WHERE quotation_number=$1 AND deleted_at IS NULL FOR SHARE',
                [quotationNumber]
            );
            if (!quotation.rowCount) throw notFound('Active Vendor Quotation not found.');
            if (enquiryNumber && quotation.rows[0].enquiry_number !== enquiryNumber) {
                throw badRequest('Vendor Quotation does not belong to the supplied Vendor Enquiry.');
            }
            if (revisionNumber === null && Number(quotation.rows[0].active_revision_number) > 0) {
                revisionNumber = Number(quotation.rows[0].active_revision_number);
            }
        }
        const metadata = {
            procurementDocument: true,
            enquiryNumber,
            quotationNumber,
            revisionNumber,
            category
        };
        await client.query(
            `INSERT INTO file_blobs
               (id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by,created_at,updated_at)
             VALUES($1,$2,$3,$4,'procurement',$5::jsonb,$6::bytea,$7,$8,now(),now())`,
            [id, fileName, mimeType, content.length, JSON.stringify(metadata), content,
                createHash('sha256').update(content).digest('hex'), uploadedBy]
        );
        await client.query(
            `INSERT INTO procurement_documents
               (id,enquiry_number,quotation_number,revision_number,category,uploaded_by)
             VALUES($1,$2,$3,$4,$5,$6)`,
            [id, enquiryNumber, quotationNumber, revisionNumber, category, uploadedBy]
        );
        await client.query(
            `INSERT INTO erp_audit_log(user_id,email,role,module,record_id,record_label,action,reason,after_values)
             VALUES($1,$2,$3,'Procurement Documents',$4,$5,'UPLOAD','Procurement document uploaded',$6::jsonb)`,
            [String(req.user?.id || ''), String(req.user?.email || ''), String(req.user?.role || ''),
                id, fileName, JSON.stringify(metadata)]
        );
        await client.query('COMMIT');
        res.status(201).json({
            document: {
                id, enquiryNumber, quotationNumber, revisionNumber, category,
                fileName, mimeType, sizeBytes: content.length, uploadedBy,
                uploadedAt: new Date().toISOString()
            }
        });
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
});

router.get('/procurement/:id/content', async(req, res) => {
    const id = validateId(req.params.id);
    const result = await getPool().query('SELECT * FROM file_blobs WHERE id=$1 AND scope=$2', [id, 'procurement']);
    if (!result.rowCount) throw notFound('Procurement document not found.');
    const row = result.rows[0];
    await authorizeProcurementDocumentRead(req, row);
    const content = Buffer.from(row.content);
    if (content.length !== Number(row.size_bytes)) {
        throw Object.assign(new Error(`Stored file '${id}' failed its size integrity check.`), { status: 409 });
    }
    const contentChecksum = createHash('sha256').update(content).digest('hex');
    if (row.checksum_sha256 && String(row.checksum_sha256).toLowerCase() !== contentChecksum) {
        throw Object.assign(new Error(`Stored file '${id}' failed its SHA-256 integrity check.`), { status: 409 });
    }
    const fileName = String(row.file_name || 'document');
    const safeFileName = fileName.replace(/[^\x20-\x7e]|["\\;]/g, '_');
    res.set({
        'Content-Type': String(row.mime_type || 'application/octet-stream').replace(/[\r\n]/g, ''),
        'Content-Length': String(content.length),
        'Content-Disposition': `${String(row.mime_type).toLowerCase() === 'application/pdf' ? 'inline' : 'attachment'}; filename="${safeFileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'Cache-Control': 'private, no-store',
        'X-File-Id': row.id,
        'X-File-Name': Buffer.from(fileName, 'utf8').toString('base64url'),
        'X-File-Mime-Type': String(row.mime_type || 'application/octet-stream').replace(/[\r\n]/g, ''),
        'X-File-Size-Bytes': String(content.length)
    });
    res.send(content);
});

router.get('/:id/content', async(req, res) => {
    const id = validateId(req.params.id);
    const result = await getPool().query('SELECT * FROM file_blobs WHERE id=$1', [id]);
    if (!result.rowCount) throw notFound(`File '${id}' not found`);
    const row = result.rows[0];
    if (row.scope === VYAVASTHA_MACHINERY_FILE_SCOPE) throw notFound(`File '${id}' not found`);
    if (row.scope === 'hr-employee') throw notFound(`File '${id}' not found`);
    if (row.scope === CUSTOMER_PO_FILE_SCOPE) throw notFound(`File '${id}' not found`);
    await authorizeProcurementDocumentRead(req, row);
    authorizeQualityCheckFileRead(req, row);
    if (row.scope === 'drawing') {
        await ensureDrawingReference(req, id, row.metadata, { allowAdminOrphan: true });
    }

    const content = Buffer.from(row.content);
    if (content.length !== Number(row.size_bytes)) {
        throw Object.assign(new Error(`Stored file '${id}' failed its size integrity check.`), { status: 409 });
    }
    const contentChecksum = createHash('sha256').update(content).digest('hex');
    if (row.checksum_sha256 && String(row.checksum_sha256).toLowerCase() !== contentChecksum) {
        throw Object.assign(new Error(`Stored file '${id}' failed its SHA-256 integrity check.`), { status: 409 });
    }
    const fileName = String(row.file_name || 'document');
    const asciiFileName = fileName.replace(/[^\x20-\x7e]|["\\;]/g, '_');
    const inline = String(row.mime_type || '').toLowerCase() === 'application/pdf';
    res.set({
        'Content-Type': String(row.mime_type || 'application/octet-stream').replace(/[\r\n]/g, ''),
        'Content-Length': String(content.length),
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'Cache-Control': 'private, no-store',
        'X-File-Id': row.id,
        'X-File-Name': Buffer.from(fileName, 'utf8').toString('base64url'),
        'X-File-Mime-Type': String(row.mime_type || 'application/octet-stream').replace(/[\r\n]/g, ''),
        'X-File-Metadata': Buffer.from(JSON.stringify(normalizeMetadata(row.metadata))).toString('base64url'),
        'X-File-Checksum-Sha256': contentChecksum,
        'X-File-Size-Bytes': String(content.length)
    });
    res.send(content);
});

router.get('/:id', async(req, res) => {
    const id = validateId(req.params.id);
    const result = await getPool().query('SELECT * FROM file_blobs WHERE id = $1', [id]);
    if (!result.rowCount) throw notFound(`File '${id}' not found`);
    const row = result.rows[0];
    if (row.scope === VYAVASTHA_MACHINERY_FILE_SCOPE) throw notFound(`File '${id}' not found`);
    if (row.scope === 'hr-employee') throw notFound(`File '${id}' not found`);
    if (row.scope === CUSTOMER_PO_FILE_SCOPE) throw notFound(`File '${id}' not found`);
    await authorizeProcurementDocumentRead(req, row);
    authorizeQualityCheckFileRead(req, row);
    if (row.scope === 'drawing') {
        await ensureDrawingReference(req, id, row.metadata, { allowAdminOrphan: true });
    }
    res.json(view(row, { includeContent: true }));
});

const upsert = async(req, res) => {
    const id = validateId(req.params.id);
    const body = req.body || {};
    const contentBase64 = body.contentBase64;
    if (typeof contentBase64 !== 'string' || contentBase64.length === 0) {
        throw badRequest('contentBase64 (string) is required');
    }
    // Decode here: `::bytea` would otherwise store the ASCII base64 *text*.
    const content = Buffer.from(contentBase64.replace(/\s+/g, ''), 'base64');
    const bytes = content.length;
    if (bytes > MAX_FILE_BYTES) {
        throw Object.assign(new Error(`File exceeds the ${MAX_FILE_BYTES} byte limit`), { status: 413 });
    }
    const fileName = String(body.fileName || 'document').slice(0, 300);
    const mimeType = String(body.mimeType || 'application/octet-stream').slice(0, 150);
    const scope = String(body.scope || 'generic').slice(0, 60);
    if (scope === VYAVASTHA_MACHINERY_FILE_SCOPE) {
        throw forbidden('Machinery asset attachments must be uploaded through their asset record.');
    }
    if (scope === 'hr-employee') {
        throw forbidden('Use the HR employee document endpoint to upload employee documents.');
    }
    if (scope === CUSTOMER_PO_FILE_SCOPE) {
        throw forbidden('Use the Customer PO document endpoint to upload Customer PO attachments.');
    }
    if (scope === 'procurement') {
        throw forbidden('Use the procurement document upload endpoint to create procurement attachments.');
    }
    const existing = await getPool().query('SELECT scope FROM file_blobs WHERE id=$1', [id]);
    if (existing.rows[0]?.scope === 'hr-employee') {
        throw forbidden('Employee documents can only be changed through the HR employee document endpoint.');
    }
    if (existing.rows[0]?.scope === CUSTOMER_PO_FILE_SCOPE) {
        throw forbidden('Customer PO documents can only be changed through their Customer PO record.');
    }
    if (existing.rows[0]?.scope === VYAVASTHA_MACHINERY_FILE_SCOPE) {
        throw forbidden('Machinery asset attachments can only be changed through their asset record.');
    }
    if (existing.rows[0]?.scope === 'procurement') {
        throw forbidden('Procurement documents are immutable; upload a new document instead.');
    }
    const fileMetadata = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};
    const isQualityCheckUpload = scope === 'quality-report' ||
        (scope === 'workflow' && fileMetadata.qualityCheckUpload === true);
    if (isQualityCheckUpload && !hasQcManage(req.user)) {
        throw forbidden('Requires production.qc.manage to upload Quality Check files.');
    }
    if (scope === 'quality-report' && mimeType.toLowerCase() !== 'application/pdf') {
        throw badRequest('Quality Check reports must be uploaded as PDF files.');
    }
    if (scope === 'workflow' && fileMetadata.qualityCheckUpload === true) {
        if (bytes > 10 * 1024 * 1024) {
            throw Object.assign(new Error('Quality Check attachments cannot exceed 10 MB.'), { status: 413 });
        }
        const allowedMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
        if (!allowedMimeTypes.has(mimeType.toLowerCase())) {
            throw badRequest('Quality Check attachments must be JPG, PNG, WEBP, or PDF files.');
        }
        const validImageSignature = mimeType.toLowerCase() === 'image/jpeg'
            ? content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff
            : mimeType.toLowerCase() === 'image/png'
                ? content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
                : mimeType.toLowerCase() === 'image/webp'
                    ? content.toString('ascii', 0, 4) === 'RIFF' && content.toString('ascii', 8, 12) === 'WEBP'
                    : true;
        if (!validImageSignature) throw badRequest('Quality Check image content does not match its declared file type.');
    }
    if (scope === 'workflow' && !(/^(application\/pdf|image\/)/i.test(mimeType))) {
        throw badRequest('Workflow attachments must be PDF or image files.');
    }
    if (scope === 'drawing') {
        const drawingFileError = validateDrawingFileMetadata(fileName, mimeType);
        if (drawingFileError) throw badRequest(drawingFileError);
    }
    if (mimeType.toLowerCase() === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf')) {
        const header = content.subarray(0, Math.min(content.length, 1024)).indexOf(Buffer.from('%PDF-'));
        const eof = content.subarray(Math.max(0, content.length - 1024)).indexOf(Buffer.from('%%EOF'));
        if (mimeType.toLowerCase() !== 'application/pdf' || header < 0 || eof < 0) {
            throw badRequest('PDF attachments must have application/pdf MIME type and valid PDF signature markers.');
        }
    }
    if (scope === 'drawing') await ensureDrawingReference(req, id, fileMetadata);
    const metadata = JSON.stringify(fileMetadata);
    const checksum = createHash('sha256').update(content).digest('hex');
    const uploadedBy = String(req.user?.username || req.user?.email || req.user?.id || 'unknown').slice(0, 160);

    const result = await getPool().query(
        `INSERT INTO file_blobs (id, file_name, mime_type, size_bytes, scope, metadata, content, checksum_sha256, uploaded_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::bytea, $8, $9, now(), now())
         ON CONFLICT (id) DO UPDATE SET
           file_name = CASE WHEN file_blobs.scope = 'drawing' THEN file_blobs.file_name ELSE EXCLUDED.file_name END,
           mime_type = CASE WHEN file_blobs.scope = 'drawing' THEN file_blobs.mime_type ELSE EXCLUDED.mime_type END,
           size_bytes = CASE WHEN file_blobs.scope = 'drawing' THEN file_blobs.size_bytes ELSE EXCLUDED.size_bytes END,
           scope = CASE WHEN file_blobs.scope = 'drawing' THEN file_blobs.scope ELSE EXCLUDED.scope END,
           metadata = CASE WHEN file_blobs.scope = 'drawing' THEN file_blobs.metadata ELSE EXCLUDED.metadata END,
           content = CASE WHEN file_blobs.scope = 'drawing' THEN file_blobs.content ELSE EXCLUDED.content END,
           checksum_sha256 = CASE WHEN file_blobs.scope = 'drawing' THEN file_blobs.checksum_sha256 ELSE EXCLUDED.checksum_sha256 END,
           uploaded_by = CASE WHEN file_blobs.scope = 'drawing' THEN file_blobs.uploaded_by ELSE EXCLUDED.uploaded_by END,
           updated_at = CASE WHEN file_blobs.scope = 'drawing' THEN file_blobs.updated_at ELSE now() END
         WHERE (file_blobs.checksum_sha256 IS NOT NULL
            OR NOT (file_blobs.scope='drawing' AND (file_blobs.metadata ? 'projectId' OR file_blobs.id LIKE 'drawing::%')))
           AND (file_blobs.scope <> 'drawing' OR file_blobs.checksum_sha256 = EXCLUDED.checksum_sha256)
         RETURNING id, file_name, mime_type, size_bytes, scope, metadata, checksum_sha256, uploaded_by, created_at, updated_at`,
        [id, fileName, mimeType, bytes, scope, metadata, content, checksum, uploadedBy]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'This existing drawing has no verified checksum or contains different valid content and cannot be replaced.' });
    res.json({ success: true, file: view(result.rows[0], { includeContent: false }) });
};

router.put('/:id', upsert);
router.post('/:id', upsert);

router.delete('/:id', requireAdmin, async(req, res) => {
    const id = validateId(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (!reason) throw badRequest('A reason is required to delete a stored file.');
    const prior = await getPool().query('SELECT file_name,scope FROM file_blobs WHERE id=$1', [id]);
    if (!prior.rowCount) return res.json({ success: true, deleted: false });
    if (prior.rows[0].scope === 'hr-employee') {
        throw forbidden('Employee documents can only be deleted through the HR employee document endpoint.');
    }
    if (prior.rows[0].scope === VYAVASTHA_MACHINERY_FILE_SCOPE) {
        throw forbidden('Machinery asset attachments can only be deleted through their asset record.');
    }
    if (prior.rows[0].scope === CUSTOMER_PO_FILE_SCOPE) {
        throw forbidden('Customer PO attachments can only be removed through their Customer PO record.');
    }
    const references = await getPool().query(
        `SELECT EXISTS(SELECT 1 FROM module_records WHERE data::text LIKE $1) AS referenced`, [`%${id}%`]
    );
    if (references.rows[0].referenced) return res.status(409).json({ error: 'This file is referenced by an ERP record and cannot be deleted.' });
    const result = await getPool().query('DELETE FROM file_blobs WHERE id = $1 RETURNING id', [id]);
    await auditSensitiveAction(req, { module: 'Files', recordId: id, recordLabel: prior.rows[0].file_name, action: 'DELETE', reason, before: prior.rows[0] });
    res.json({ success: true, deleted: result.rowCount > 0 });
});

export default router;
export { router };
