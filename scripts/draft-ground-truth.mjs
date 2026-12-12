import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, createEnglishOcrWorker, getDocument, toOcrImage } from './lib/ballooningHeadless.mjs';
import { parseCalloutText, normalizeCallout } from '../src/utils/ballooning/calloutFormat.js';
import { runDetectionPipeline } from '../src/utils/ballooning/detectionPipeline.js';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const drawingsDir = resolve(process.argv[2] || join(repoRoot, 'drawings'));
const defaultFiles = [
  'NA91DR_ANGLE BLOCK SET_A17-.pdf',
  'NA91KH.pdf',
  'NA91KJ.pdf',
  'NA91CA # 2.pdf',
  'NA91KN.pdf',
  'NA91CD # 2.pdf'
];
const requestedFiles = process.argv[3]
  ? process.argv[3].split(';').map((file) => file.trim()).filter(Boolean)
  : defaultFiles;
if (requestedFiles.length === 0) {
  throw new Error('Provide at least one PDF filename.');
}
if (new Set(requestedFiles).size !== requestedFiles.length) {
  throw new Error('The drawing file list contains duplicates.');
}

const fixturesRoot = join(repoRoot, 'tests', 'fixtures', 'ballooning');
const previewScale = 2;
const slugify = (file) => basename(file, extname(file))
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '') || 'drawing';
const normalizeType = (type) => {
  const value = String(type || 'Dimension').toLowerCase();
  if (value.includes('diameter')) return 'Diameter';
  if (value.includes('radius')) return 'Radius';
  if (value.includes('thread')) return 'Thread';
  if (value.includes('angle')) return 'Angle';
  if (value.includes('fit')) return 'Fit';
  if (value.includes('gdt') || value.includes('geometric')) return 'GD&T';
  if (value.includes('surface')) return 'Surface Finish';
  return 'Dimension';
};

await mkdir(fixturesRoot, { recursive: true });
const ocrWorker = await createEnglishOcrWorker(repoRoot);
const manifest = [];
const usedIds = new Set();

try {
  for (const requestedFile of requestedFiles) {
    const sourcePath = resolve(drawingsDir, requestedFile);
    const sourceFile = relative(drawingsDir, sourcePath);
    const id = slugify(sourceFile);
    if (usedIds.has(id)) throw new Error(`Fixture name collision for ${requestedFile}: ${id}`);
    usedIds.add(id);

    const fixtureDirectory = join(fixturesRoot, id);
    await mkdir(fixtureDirectory, { recursive: true });
    await copyFile(sourcePath, join(fixtureDirectory, 'drawing.pdf'));

    const pdfTask = getDocument({
      data: new Uint8Array(await readFile(sourcePath)),
      verbosity: 0
    });
    let pdf;
    try {
      pdf = await pdfTask.promise;
      const dimensions = [];
      let previewCanvas = null;
      let previewPageDetections = [];

      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        const page = await pdf.getPage(pageNumber);
        const result = await runDetectionPipeline({
          pdfPage: page,
          displayScale: previewScale,
          backingRatio: 2,
          createCanvas,
          toOcrImage,
          ocrWorker,
          renderCache: { current: null },
          logger: {
            log() {},
            warn(...values) {
              console.warn(`${requestedFile} page ${pageNumber}:`, ...values);
            },
            error(...values) {
              console.error(`${requestedFile} page ${pageNumber}:`, ...values);
            }
          }
        });
        if (result.errorMessage) {
          throw new Error(`${requestedFile} page ${pageNumber}: ${result.errorMessage}`);
        }

        if (pageNumber === 1) {
          const viewport = page.getViewport({ scale: previewScale });
          previewCanvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
          await page.render({
            canvasContext: previewCanvas.getContext('2d'),
            viewport
          }).promise;
          previewPageDetections = result.detections || [];
        }

        for (const [index, detection] of (result.detections || []).entries()) {
          const text = String(detection.specification || detection.text || detection.value || '').trim();
          const parsed = parseCalloutText(text);
          const normalized = normalizeCallout({
            specification: text,
            value: text,
            type: detection.type
          }, { prefer: 'spec' });
          const evidence = result.detectionProvenance?.[index] || {};
          const box = {
            x: Number(detection.x || 0) / previewScale,
            y: Number(detection.y || 0) / previewScale,
            width: Number(detection.width || 0) / previewScale,
            height: Number(detection.height || 0) / previewScale
          };

          dimensions.push({
            id: `p${pageNumber}-d${dimensions.length + 1}`,
            text,
            type: normalizeType(normalized?.type || detection.type || parsed.type),
            nominal: Number.isFinite(parsed.nominalNum) ? parsed.nominalNum : null,
            upperTolerance: parsed.upperText || null,
            lowerTolerance: parsed.lowerText || null,
            page: pageNumber,
            bbox: box,
            source: evidence.source || 'unknown',
            ocrConfidence: evidence.ocrConfidence ?? null,
            rankingScore: detection.confidence != null && Number.isFinite(Number(detection.confidence))
              ? Number(detection.confidence)
              : null,
            status: 'pending'
          });
        }

        if (pageNumber === 1) {
          const context = previewCanvas.getContext('2d');
          previewPageDetections.forEach((detection, index) => {
            const x = Number(detection.x || 0);
            const y = Number(detection.y || 0);
            const width = Number(detection.width || 0);
            const height = Number(detection.height || 0);
            context.strokeStyle = '#e11d48';
            context.lineWidth = 2;
            context.strokeRect(x, y, width, height);
            context.fillStyle = '#e11d48';
            context.fillRect(x, Math.max(0, y - 22), 24, 21);
            context.fillStyle = '#ffffff';
            context.font = 'bold 15px sans-serif';
            context.fillText(String(index + 1), x + 7, Math.max(15, y - 7));
          });
        }
      }

      const draft = {
        schemaVersion: 1,
        reviewStatus: 'draft',
        drawing: { id, sourceFile, pageCount: pdf.numPages },
        previewPage: 1,
        previewScale,
        dimensions
      };
      await writeFile(
        join(fixtureDirectory, 'expected.draft.json'),
        JSON.stringify(draft, null, 2) + '\n',
        'utf8'
      );
      if (previewCanvas) {
        await writeFile(join(fixtureDirectory, 'preview.png'), previewCanvas.toBuffer('image/png'));
      }
      manifest.push({
        id,
        sourceFile,
        pageCount: pdf.numPages,
        dimensions: dimensions.length,
        previewPage: 1,
        previewScale
      });
      console.log(`${sourceFile}: ${pdf.numPages} page(s), ${dimensions.length} draft candidate(s)`);
    } finally {
      await pdfTask.destroy();
    }
  }
} finally {
  await ocrWorker.terminate();
}

await writeFile(join(fixturesRoot, 'index.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
await mkdir(join(repoRoot, 'docs'), { recursive: true });
await writeFile(
  join(repoRoot, 'docs', 'ground-truth-review.html'),
  await readFile(join(repoRoot, 'scripts', 'templates', 'ground-truth-review.html'), 'utf8'),
  'utf8'
);
console.log(`Created ${manifest.length} draft fixture(s) under ${fixturesRoot}`);
console.log(`Review page: ${join(repoRoot, 'docs', 'ground-truth-review.html')}`);
