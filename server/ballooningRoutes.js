import { randomUUID, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from 'express';
import multer from 'multer';
import { getPool } from './database.js';
import { requireAdmin, auditSensitiveAction } from './auth.js';
import { findChangedContactValidationError } from '../shared/fieldValidation.js';
import { ballooningDrawingFileId, resolveLegacyDrawingPath, verifyDrawingContent } from './ballooningDrawingStorage.js';

const router = express.Router();
const storageDir = join(process.env.FILE_STORAGE_DIR || join(process.cwd(), 'storage'), 'drawings');
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: Number(process.env.MAX_DRAWING_BYTES || 50 * 1024 * 1024) }
});

const now = () => new Date().toISOString();
const notFound = (message) => Object.assign(new Error(message), { status: 404 });
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const json = (value) => (value && typeof value === 'object' ? value : {});
const projectView = (row) => ({ _id: row.id, ...json(row.data), createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() });
const drawingView = (row) => ({
    _id: row.id,
    projectId: row.project_id,
    fileName: row.file_name,
    drawingNo: row.drawing_no,
    filePath: `/api/ballooning/drawings/${encodeURIComponent(row.id)}/file`,
    pageCount: row.page_count,
    uploadedAt: row.uploaded_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
});
const readDrawingFile = async (drawing, client = getPool()) => {
    if (drawing.file_id) {
        const result = await client.query(
            'SELECT content,mime_type,size_bytes,checksum_sha256 FROM file_blobs WHERE id=$1 AND scope=$2',
            [drawing.file_id, 'ballooning-drawing']
        );
        if (!result.rowCount) throw notFound('Drawing file not found in PostgreSQL');
        verifyDrawingContent(result.rows[0].content, result.rows[0].size_bytes, result.rows[0].checksum_sha256);
        if (drawing.content_size_bytes != null && Number(drawing.content_size_bytes) !== Number(result.rows[0].size_bytes)) {
            throw Object.assign(new Error('Ballooning drawing metadata failed its stored size integrity check.'), { status: 409 });
        }
        if (drawing.content_sha256 && drawing.content_sha256 !== result.rows[0].checksum_sha256) {
            throw Object.assign(new Error('Ballooning drawing metadata failed its stored SHA-256 integrity check.'), { status: 409 });
        }
        return { content: result.rows[0].content, mimeType: result.rows[0].mime_type };
    }
    if (!drawing.storage_name) throw notFound('Drawing file not found');
    try {
        return { filePath: await resolveLegacyDrawingPath(storageDir, drawing.storage_name) };
    } catch (error) {
        if (error.code === 'ENOENT') throw notFound('Drawing file not found on disk');
        throw error;
    }
};
const readDrawingBytes = async (drawing, client = getPool()) => {
    const file = await readDrawingFile(drawing, client);
    return file.content || readFile(file.filePath);
};
const saveDrawingBlob = async (client, { drawingId, projectId, fileName, mimeType, drawingNo, content, uploadedBy }) => {
    const checksum = createHash('sha256').update(content).digest('hex');
    const fileId = ballooningDrawingFileId(drawingId);
    await client.query(
        `INSERT INTO file_blobs
          (id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by,created_at,updated_at)
         VALUES($1,$2,$3,$4,'ballooning-drawing',$5::jsonb,$6,$7,$8,now(),now())`,
        [fileId, fileName, mimeType || 'application/octet-stream', content.length,
            JSON.stringify({ projectId, drawingId, drawingNo }), content, checksum, uploadedBy || 'unknown']
    );
    return { fileId, checksum, sizeBytes: content.length };
};
const balloonView = (row) => ({ _id: row.id, projectId: row.project_id, ...json(row.data), number: row.number, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() });
const characteristicView = (row) => ({ _id: row.id, projectId: row.project_id, ...json(row.data), createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() });

const project = async(id, client = getPool()) => {
    const result = await client.query('SELECT * FROM ballooning_projects WHERE id = $1', [id]);
    if (!result.rowCount) throw notFound('Project not found');
    return result.rows[0];
};

router.get('/health', async(_req, res) => {
    const result = await getPool().query('SELECT 1 AS connected');
    res.json({ status: 'ok', database: result.rows[0].connected === 1 });
});

router.get('/projects', async(_req, res) => {
    const result = await getPool().query('SELECT * FROM ballooning_projects ORDER BY created_at DESC');
    res.json(result.rows.map(projectView));
});

router.post('/projects', async(req, res) => {
    const body = json(req.body);
    const validationError = findChangedContactValidationError(body);
    if (validationError) throw badRequest(validationError);
    const id = randomUUID();
    const timestamp = now();
    const data = {...body, createdBy: body.createdBy || 'Admin' };
    if (data.unit == null) data.unit = 'mm';
    if (data.status == null) data.status = 'Draft';
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        const inserted = await client.query(
            'INSERT INTO ballooning_projects (id, data, created_at, updated_at) VALUES ($1, $2::jsonb, $3, $3) RETURNING *', [id, JSON.stringify(data), timestamp]
        );
        await client.query(
            'INSERT INTO ballooning_inspections (id, project_id, data, created_at, updated_at) VALUES ($1, $2, $3::jsonb, $4, $4)', [randomUUID(), id, JSON.stringify({ inspector: data.inspector, reviewer: data.reviewer, status: 'Draft', comments: '', approvedBy: '', approvedDate: null }), timestamp]
        );
        await client.query('COMMIT');
        res.status(201).json(projectView(inserted.rows[0]));
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
});

router.post('/projects/:id/duplicate', async(req, res) => {
    const source = await project(req.params.id);
    const client = await getPool().connect();
    const timestamp = now();
    const copyId = randomUUID();
    const drawingIds = new Map();
    const balloonIds = new Map();
    try {
        await client.query('BEGIN');
        const data = {...json(source.data), status: 'Draft' };
        await client.query('INSERT INTO ballooning_projects (id, data, created_at, updated_at) VALUES ($1, $2::jsonb, $3, $3)', [copyId, JSON.stringify(data), timestamp]);
        await client.query('INSERT INTO ballooning_inspections (id, project_id, data, created_at, updated_at) VALUES ($1, $2, $3::jsonb, $4, $4)', [randomUUID(), copyId, JSON.stringify({ status: 'Draft', comments: '', approvedBy: '', approvedDate: null }), timestamp]);

        const drawings = await client.query('SELECT * FROM ballooning_drawings WHERE project_id = $1 FOR SHARE', [source.id]);
        for (const drawing of drawings.rows) {
            const newId = randomUUID();
            drawingIds.set(drawing.id, newId);
            const content = await readDrawingBytes(drawing, client);
            const storedFile = await saveDrawingBlob(client, {
                drawingId: newId,
                projectId: copyId,
                fileName: drawing.file_name,
                mimeType: drawing.mime_type || 'application/octet-stream',
                drawingNo: drawing.drawing_no,
                content,
                uploadedBy: 'ballooning-project-duplicate'
            });
            await client.query(
                `INSERT INTO ballooning_drawings
                  (id,project_id,file_name,drawing_no,storage_name,page_count,uploaded_at,updated_at,
                   file_id,content_size_bytes,content_sha256,migrated_at)
                 VALUES($1,$2,$3,$4,NULL,$5,$6,$6,$7,$8,$9,$6)`,
                [newId, copyId, drawing.file_name, drawing.drawing_no, drawing.page_count, timestamp,
                    storedFile.fileId, storedFile.sizeBytes, storedFile.checksum]
            );
        }
        const balloons = await client.query('SELECT * FROM ballooning_balloons WHERE project_id = $1', [source.id]);
        for (const balloon of balloons.rows) {
            const newId = randomUUID();
            balloonIds.set(balloon.id, newId);
            await client.query('INSERT INTO ballooning_balloons (id, project_id, drawing_id, number, data, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)', [newId, copyId, drawingIds.get(balloon.drawing_id) || null, balloon.number, JSON.stringify(balloon.data), timestamp]);
        }
        const characteristics = await client.query('SELECT * FROM ballooning_characteristics WHERE project_id = $1', [source.id]);
        for (const item of characteristics.rows) {
            await client.query('INSERT INTO ballooning_characteristics (id, project_id, drawing_id, balloon_id, data, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)', [randomUUID(), copyId, drawingIds.get(item.drawing_id) || null, balloonIds.get(item.balloon_id) || null, JSON.stringify(item.data), timestamp]);
        }
        await client.query('COMMIT');
        res.status(201).json(projectView(await project(copyId)));
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
});

router.get('/projects/:id', async(req, res) => res.json(projectView(await project(req.params.id))));

router.put('/projects/:id', async(req, res) => {
    const current = await project(req.params.id);
    const validationError = findChangedContactValidationError(req.body, json(current.data));
    if (validationError) throw badRequest(validationError);
    const result = await getPool().query(
        'UPDATE ballooning_projects SET data = data || $2::jsonb, updated_at = $3 WHERE id = $1 RETURNING *', [req.params.id, JSON.stringify(json(req.body)), now()]
    );
    res.json(projectView(result.rows[0]));
});

router.delete('/projects/:id', requireAdmin, async(req, res) => {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) throw badRequest('A reason is required to delete a Ballooning project.');
    const current = await project(req.params.id);
    const related = await getPool().query('SELECT (SELECT count(*) FROM ballooning_approvals WHERE project_id=$1) AS approvals, (SELECT count(*) FROM ballooning_inspections WHERE project_id=$1) AS inspections, (SELECT count(*) FROM ballooning_balloons WHERE project_id=$1) AS balloons, (SELECT count(*) FROM ballooning_characteristics WHERE project_id=$1) AS characteristics, (SELECT count(*) FROM ballooning_drawings WHERE project_id=$1) AS drawings', [req.params.id]);
    if (Object.values(related.rows[0]).some((count) => Number(count) > 0) || !['Draft', 'New'].includes(String(current.data?.status || 'Draft'))) return res.status(409).json({ error: 'This Ballooning project has workflow or drawing history and cannot be permanently deleted.' });
    await getPool().query('DELETE FROM ballooning_projects WHERE id = $1', [req.params.id]);
    await auditSensitiveAction(req, { module: 'Ballooning', recordId: req.params.id, recordLabel: current.data?.projectId || current.data?.projectNumber || req.params.id, action: 'DELETE_PROJECT', reason, before: current.data });
    res.json({ success: true });
});

router.post('/projects/:id/drawing', upload.single('drawing'), async(req, res) => {
    await project(req.params.id);
    if (!req.file) throw badRequest('No file uploaded');
    const id = randomUUID();
    const timestamp = now();
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        const storedFile = await saveDrawingBlob(client, {
            drawingId: id,
            projectId: req.params.id,
            fileName: req.file.originalname || 'drawing.pdf',
            mimeType: req.file.mimetype,
            drawingNo: String(req.body.drawingNo || '').trim(),
            content: req.file.buffer,
            uploadedBy: req.user?.email || req.user?.username || 'unknown'
        });
        const result = await client.query(
            `INSERT INTO ballooning_drawings
              (id,project_id,file_name,drawing_no,storage_name,page_count,uploaded_at,updated_at,
               file_id,content_size_bytes,content_sha256,migrated_at)
             VALUES($1,$2,$3,$4,NULL,1,$5,$5,$6,$7,$8,$5) RETURNING *`,
            [id, req.params.id, req.file.originalname || 'drawing.pdf', String(req.body.drawingNo || '').trim(),
                timestamp, storedFile.fileId, storedFile.sizeBytes, storedFile.checksum]
        );
        await client.query('COMMIT');
        res.status(201).json(drawingView(result.rows[0]));
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
});

router.get('/projects/:id/drawings', async(req, res) => {
    await project(req.params.id);
    const result = await getPool().query('SELECT * FROM ballooning_drawings WHERE project_id = $1 ORDER BY uploaded_at DESC', [req.params.id]);
    res.json(result.rows.map(drawingView));
});

router.get('/projects/:id/drawing', async(req, res) => {
    await project(req.params.id);
    const result = await getPool().query('SELECT * FROM ballooning_drawings WHERE project_id = $1 ORDER BY uploaded_at DESC LIMIT 1', [req.params.id]);
    if (!result.rowCount) throw notFound('Drawing not found');
    res.json(drawingView(result.rows[0]));
});

router.put('/projects/:projectId/drawings/:drawingId', async(req, res) => {
    const result = await getPool().query('UPDATE ballooning_drawings SET file_name = COALESCE($3, file_name), drawing_no = COALESCE($4, drawing_no), updated_at = $5 WHERE id = $1 AND project_id = $2 RETURNING *', [req.params.drawingId, req.params.projectId, req.body.fileName, req.body.drawingNo, now()]);
    if (!result.rowCount) throw notFound('Drawing not found');
    res.json(drawingView(result.rows[0]));
});

router.delete('/projects/:projectId/drawings/:drawingId', requireAdmin, async(req, res) => {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) throw badRequest('A reason is required to delete a drawing.');
    const prior = await getPool().query('SELECT * FROM ballooning_drawings WHERE id=$1 AND project_id=$2', [req.params.drawingId, req.params.projectId]);
    if (!prior.rowCount) throw notFound('Drawing not found');
    const deps = await getPool().query('SELECT (SELECT count(*) FROM ballooning_balloons WHERE drawing_id=$1) AS balloons, (SELECT count(*) FROM ballooning_characteristics WHERE drawing_id=$1) AS characteristics', [req.params.drawingId]);
    if (Object.values(deps.rows[0]).some((count) => Number(count) > 0)) return res.status(409).json({ error: 'This drawing has balloon or characteristic records and cannot be deleted.' });
    const client = await getPool().connect();
    let result;
    try {
        await client.query('BEGIN');
        result = await client.query('DELETE FROM ballooning_drawings WHERE id = $1 AND project_id = $2 RETURNING id,file_id', [req.params.drawingId, req.params.projectId]);
        if (!result.rowCount) throw notFound('Drawing not found');
        if (result.rows[0].file_id) await client.query('DELETE FROM file_blobs WHERE id=$1', [result.rows[0].file_id]);
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
    await auditSensitiveAction(req, { module: 'Ballooning', recordId: req.params.drawingId, recordLabel: prior.rows[0].drawing_no || prior.rows[0].file_name, action: 'DELETE_DRAWING', reason, before: { drawingNo: prior.rows[0].drawing_no, fileName: prior.rows[0].file_name } });
    res.json({ success: true });
});

router.get('/drawings/:id/file', async(req, res, next) => {
    const result = await getPool().query('SELECT * FROM ballooning_drawings WHERE id = $1', [req.params.id]);
    if (!result.rowCount) throw notFound('Drawing not found');
    const drawing = result.rows[0];
    const file = await readDrawingFile(drawing);
    const contentType = /\.pdf$/i.test(drawing.file_name)
        ? 'application/pdf'
        : (file.mimeType || 'application/octet-stream');
    const safeFileName = String(drawing.file_name || 'drawing')
        .replace(/[^\x20-\x7E]|["\\]/g, '_');
    res.set({
        'Content-Type': contentType,
        'Content-Disposition': `inline; filename="${safeFileName}"`,
        'X-Content-Type-Options': 'nosniff'
    });
    if (file.content) {
        res.set('Content-Length', String(file.content.length));
        return res.end(file.content);
    }
    const stream = createReadStream(file.filePath);
    stream.on('error', (error) => {
        if (res.headersSent) {
            res.destroy(error);
        } else if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'Drawing file not found on disk' });
        } else {
            next(error);
        }
    });
    return stream.pipe(res);
});

router.get('/projects/:id/balloons', async(req, res) => {
    await project(req.params.id);
    const params = [req.params.id];
    let sql = 'SELECT * FROM ballooning_balloons WHERE project_id = $1';
    if (req.query.drawingId) { params.push(req.query.drawingId);
        sql += ' AND drawing_id = $2'; }
    sql += ' ORDER BY number';
    const result = await getPool().query(sql, params);
    res.json(result.rows.map(balloonView));
});

router.post('/projects/:id/balloons', async(req, res) => {
    await project(req.params.id);
    const body = json(req.body);
    const number = Number(body.number);
    if (!Number.isInteger(number) || number < 1) throw badRequest('Balloon number must be a positive integer.');
    const id = randomUUID();
    const timestamp = now();
    const data = {...body };
    delete data.number;
    delete data.projectId;
    const characteristicData = body.characteristic == null ? null : json(body.characteristic);
    delete data.characteristic;
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        const insertedBalloon = await client.query(
            'INSERT INTO ballooning_balloons (id, project_id, drawing_id, number, data, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6) RETURNING *',
            [id, req.params.id, body.drawingId || null, number, JSON.stringify({...data, status: body.status || 'Draft' }), timestamp]
        );
        let characteristic = null;
        if (characteristicData) {
            const characteristicId = randomUUID();
            const values = {...characteristicData, drawingId: body.drawingId || null, balloonId: id, number};
            delete values.projectId;
            const insertedCharacteristic = await client.query(
                'INSERT INTO ballooning_characteristics (id, project_id, drawing_id, balloon_id, data, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6) RETURNING *',
                [characteristicId, req.params.id, body.drawingId || null, id, JSON.stringify({status: 'NOT INSPECTED', ...values}), timestamp]
            );
            characteristic = characteristicView(insertedCharacteristic.rows[0]);
        }
        await client.query('COMMIT');
        res.status(201).json({
            ...balloonView(insertedBalloon.rows[0]),
            ...(characteristic ? { characteristic } : {})
        });
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
});

router.put('/balloons/:id', async(req, res) => {
    const old = await getPool().query('SELECT * FROM ballooning_balloons WHERE id = $1', [req.params.id]);
    if (!old.rowCount) throw notFound('Balloon not found');
    const body = json(req.body);
    const data = {...json(old.rows[0].data), ...body };
    delete data.number;
    delete data.projectId;
    const result = await getPool().query('UPDATE ballooning_balloons SET number = COALESCE($2, number), drawing_id = COALESCE($3, drawing_id), data = $4::jsonb, updated_at = $5 WHERE id = $1 RETURNING *', [req.params.id, body.number, body.drawingId, JSON.stringify(data), now()]);
    res.json(balloonView(result.rows[0]));
});

router.delete('/balloons/:id', requireAdmin, async(req, res) => {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) throw badRequest('A reason is required to delete a balloon.');
    const client = await getPool().connect();
    let deletedBalloon;
    let deletedCharacteristics;
    try {
        await client.query('BEGIN');
        const prior = await client.query('SELECT * FROM ballooning_balloons WHERE id=$1 FOR UPDATE', [req.params.id]);
        if (!prior.rowCount) throw notFound('Balloon not found');
        const characteristics = await client.query(
            'SELECT * FROM ballooning_characteristics WHERE balloon_id=$1 FOR UPDATE',
            [req.params.id]
        );
        const hasInspectionHistory = characteristics.rows.some(({ data }) => {
            const values = json(data);
            return Boolean(
                String(values.actualValue || '').trim() ||
                String(values.remarks || '').trim() ||
                String(values.inspectionDate || '').trim() ||
                String(values.inspector || '').trim() ||
                String(values.approvedBy || '').trim() ||
                (values.result && values.result !== 'NOT INSPECTED') ||
                (values.status && !['NOT INSPECTED', 'Draft', 'Verified', 'Needs verification'].includes(values.status))
            );
        });
        if (hasInspectionHistory) {
            throw Object.assign(new Error('This balloon has inspection history and cannot be deleted.'), { status: 409 });
        }
        deletedCharacteristics = characteristics.rows;
        if (deletedCharacteristics.length) {
            await client.query('DELETE FROM ballooning_characteristics WHERE balloon_id=$1', [req.params.id]);
        }
        const result = await client.query('DELETE FROM ballooning_balloons WHERE id = $1 RETURNING *', [req.params.id]);
        deletedBalloon = result.rows[0];
        const remaining = await client.query(
            `SELECT id FROM ballooning_balloons
             WHERE project_id=$1 AND drawing_id IS NOT DISTINCT FROM $2
             ORDER BY number,created_at,id`,
            [deletedBalloon.project_id, deletedBalloon.drawing_id]
        );
        for (let index = 0; index < remaining.rows.length; index += 1) {
            const newNumber = index + 1;
            const balloonId = remaining.rows[index].id;
            await client.query(
                'UPDATE ballooning_balloons SET number=$2,updated_at=$3 WHERE id=$1',
                [balloonId, newNumber, now()]
            );
            await client.query(
                `UPDATE ballooning_characteristics
                 SET data=jsonb_set(data,'{number}',to_jsonb($2::integer),true),updated_at=$3
                 WHERE balloon_id=$1`,
                [balloonId, newNumber, now()]
            );
        }
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
    await auditSensitiveAction(req, {
        module: 'Ballooning',
        recordId: req.params.id,
        recordLabel: String(deletedBalloon.number),
        action: 'DELETE_BALLOON',
        reason,
        before: {
            balloon: deletedBalloon.data,
            characteristics: deletedCharacteristics.map((item) => ({ id: item.id, data: item.data }))
        }
    });
    res.json({ success: true, balloon: balloonView(deletedBalloon) });
});

router.get('/projects/:id/characteristics', async(req, res) => {
    await project(req.params.id);
    const params = [req.params.id];
    let sql = 'SELECT * FROM ballooning_characteristics WHERE project_id = $1';
    if (req.query.drawingId) { params.push(req.query.drawingId);
        sql += ' AND drawing_id = $2'; }
    const result = await getPool().query(`${sql} ORDER BY created_at`, params);
    res.json(result.rows.map(characteristicView));
});

router.post('/projects/:id/characteristics', async(req, res) => {
    await project(req.params.id);
    const body = json(req.body);
    const id = randomUUID();
    const timestamp = now();
    const data = { status: 'NOT INSPECTED', ...body };
    delete data.projectId;
    const result = await getPool().query('INSERT INTO ballooning_characteristics (id, project_id, drawing_id, balloon_id, data, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6) RETURNING *', [id, req.params.id, body.drawingId || null, body.balloonId || null, JSON.stringify(data), timestamp]);
    res.status(201).json(characteristicView(result.rows[0]));
});

router.put('/characteristics/:id', async(req, res) => {
    const body = json(req.body);
    if (body.number !== undefined && (!Number.isInteger(Number(body.number)) || Number(body.number) < 1)) {
        throw badRequest('Balloon number must be a positive integer.');
    }
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        const old = await client.query('SELECT * FROM ballooning_characteristics WHERE id = $1 FOR UPDATE', [req.params.id]);
        if (!old.rowCount) throw notFound('Characteristic not found');
        const result = await client.query(
            'UPDATE ballooning_characteristics SET data = data || $2::jsonb, updated_at = $3 WHERE id = $1 RETURNING *',
            [req.params.id, JSON.stringify(body), now()]
        );
        if (body.number !== undefined && old.rows[0].balloon_id) {
            const updated = await client.query(
                'UPDATE ballooning_balloons SET number = $2, updated_at = $3 WHERE id = $1 RETURNING id',
                [old.rows[0].balloon_id, Number(body.number), now()]
            );
            if (!updated.rowCount) throw notFound('Linked balloon not found');
        }
        await client.query('COMMIT');
        res.json(characteristicView(result.rows[0]));
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
});

router.delete('/characteristics/:id', requireAdmin, async(req, res) => { const reason = String(req.body?.reason || '').trim(); if (!reason) throw badRequest('A reason is required to delete a characteristic.'); const prior = await getPool().query('SELECT data FROM ballooning_characteristics WHERE id=$1', [req.params.id]); if (!prior.rowCount) throw notFound('Characteristic not found'); const result = await getPool().query('DELETE FROM ballooning_characteristics WHERE id = $1 RETURNING id', [req.params.id]); if (!result.rowCount) throw notFound('Characteristic not found'); await auditSensitiveAction(req, { module: 'Ballooning', recordId: req.params.id, action: 'DELETE_CHARACTERISTIC', reason, before: prior.rows[0].data });
    res.json({ success: true }); });

router.post('/projects/:id/approval', async(req, res) => {
    await project(req.params.id);
    const body = json(req.body);
    const timestamp = now();
    const status = body.status || 'Submitted for Review';
    const result = await getPool().query('INSERT INTO ballooning_approvals (id, project_id, data, created_at) VALUES ($1, $2, $3::jsonb, $4) RETURNING *', [randomUUID(), req.params.id, JSON.stringify({...body, status }), timestamp]);
    await getPool().query('UPDATE ballooning_projects SET data = data || $2::jsonb, updated_at = $3 WHERE id = $1', [req.params.id, JSON.stringify({ status: body.status || 'Under Review' }), timestamp]);
    res.status(201).json({ _id: result.rows[0].id, projectId: result.rows[0].project_id, ...json(result.rows[0].data), createdAt: result.rows[0].created_at.toISOString() });
});

router.post('/projects/:id/export', async(req, res) => { await project(req.params.id);
    res.json({ success: true, message: 'Export placeholder ready' }); });

export default router;
