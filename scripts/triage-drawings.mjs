import { readdir, readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, createEnglishOcrWorker, getDocument, OPS, toOcrImage } from './lib/ballooningHeadless.mjs';
import { runDetectionPipeline } from '../src/utils/ballooning/detectionPipeline.js';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const reportPath = join(repoRoot, 'docs', 'drawing-triage.md');
const csvPath = join(repoRoot, 'docs', 'drawing-triage.csv');
const imagePaintOps = new Set([
  OPS.paintImageXObject,
  OPS.paintJpegXObject,
  OPS.paintInlineImageXObject
]);
const headers = [
  'source_folder',
  'file',
  'pages',
  'pages_processed',
  'max_pages_limit',
  'status',
  'text_layer',
  'looks_scanned',
  'text_item_count',
  'items_with_digits',
  'garbled_text',
  'detections_text_layer',
  'detections_ocr',
  'low_confidence',
  'ocr_confidence_count',
  'ocr_confidence_missing',
  'ocr_confidence_values',
  'ocr_candidate_confidence_count',
  'ocr_candidate_confidence_missing',
  'ocr_candidate_confidence_values',
  'low_confidence_ocr_candidates',
  'ocr_confidence_min',
  'ocr_confidence_median',
  'ocr_confidence_below_80',
  'ocr_confidence_below_80_percent',
  'ocr_confidence_below_60',
  'ocr_confidence_below_60_percent',
  'text_layer_zero_candidate_reason',
  'runtime_seconds',
  'warnings',
  'errors'
];

const parseArguments = (args) => {
  const positional = [];
  let resume = false;
  let maxPages = null;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--resume') {
      resume = true;
    } else if (argument === '--max-pages') {
      const value = Number(args[index + 1]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error('--max-pages requires a positive integer.');
      }
      maxPages = value;
      index += 1;
    } else if (argument.startsWith('--max-pages=')) {
      const value = Number(argument.slice('--max-pages='.length));
      if (!Number.isInteger(value) || value < 1) {
        throw new Error('--max-pages requires a positive integer.');
      }
      maxPages = value;
    } else if (argument.startsWith('--')) {
      throw new Error(`Unknown option: ${argument}`);
    } else {
      positional.push(argument);
    }
  }

  if (positional.length > 3) {
    throw new Error('Usage: node scripts/triage-drawings.mjs [folder] [workers] [semicolon-separated-files] [--resume] [--max-pages N]');
  }

  return { positional, resume, maxPages };
};

const { positional, resume, maxPages } = parseArguments(process.argv.slice(2));
const drawingsDir = resolve(positional[0] || join(repoRoot, 'drawings'));
const requestedWorkers = Number.parseInt(positional[1] || '3', 10);
if (!Number.isInteger(requestedWorkers) || requestedWorkers < 1) {
  throw new Error('Worker count must be a positive integer.');
}

const listPdfs = async (directory) => {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = [];

  for (const entry of entries) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      paths.push(...await listPdfs(entryPath));
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.pdf') {
      paths.push(entryPath);
    }
  }

  return paths.sort((left, right) => left.localeCompare(right));
};

const allPdfFiles = await listPdfs(drawingsDir);
if (allPdfFiles.length === 0) {
  throw new Error(`No PDF drawings found under ${drawingsDir}`);
}

const requestedFileNames = positional[2]
  ? positional[2].split(';').map((name) => name.trim()).filter(Boolean)
  : [];
let pdfFiles = allPdfFiles;
if (requestedFileNames.length > 0) {
  const requestedFileSet = new Set(requestedFileNames);
  if (requestedFileSet.size !== requestedFileNames.length) {
    throw new Error('The sample file list contains duplicate names.');
  }
  const requestedFiles = allPdfFiles.filter((filePath) =>
    requestedFileSet.has(relative(drawingsDir, filePath))
  );
  const foundFileNames = new Set(requestedFiles.map((filePath) =>
    relative(drawingsDir, filePath)
  ));
  const missingFileNames = requestedFileNames.filter((name) => !foundFileNames.has(name));
  if (missingFileNames.length > 0) {
    throw new Error(`Sample PDFs not found under ${drawingsDir}: ${missingFileNames.join(', ')}`);
  }
  pdfFiles = requestedFiles;
}

const workerCount = Math.min(requestedWorkers, pdfFiles.length);
const csvCell = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
const yesNo = (value) => value ? 'yes' : 'no';
const toNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};
const median = (values) => {
  if (values.length === 0) return null;
  const middle = Math.floor(values.length / 2);
  return values.length % 2
    ? values[middle]
    : (values[middle - 1] + values[middle]) / 2;
};
const confidenceSummary = (values) => {
  const sorted = values.slice().sort((left, right) => left - right);
  const under80 = sorted.filter((value) => value < 80).length;
  const under60 = sorted.filter((value) => value < 60).length;
  return {
    count: sorted.length,
    min: sorted.length ? sorted[0] : null,
    median: median(sorted),
    under80,
    under80Percent: sorted.length ? (under80 / sorted.length) * 100 : null,
    under60,
    under60Percent: sorted.length ? (under60 / sorted.length) * 100 : null
  };
};
const parseCsv = (source) => {
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;
  const input = source.replace(/^\uFEFF/, '');

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ',') {
      record.push(field);
      field = '';
    } else if (character === '\n') {
      record.push(field.replace(/\r$/, ''));
      records.push(record);
      record = [];
      field = '';
    } else {
      field += character;
    }
  }

  if (field.length > 0 || record.length > 0) {
    record.push(field.replace(/\r$/, ''));
    records.push(record);
  }
  return records;
};
const formatSeconds = (seconds) => {
  if (!Number.isFinite(seconds)) return 'estimating';
  const total = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remaining = total % 60;
  return [hours, minutes, remaining].map((part) => String(part).padStart(2, '0')).join(':');
};
const formatStat = (count, percent) => (
  percent == null ? 'n/a' : `${count} (${percent.toFixed(1)}%)`
);

const makeRowFromCsv = (record, recordHeaders) => {
  const values = Object.fromEntries(recordHeaders.map((header, index) => [
    header,
    record[index] ?? ''
  ]));
  return {
    sourceFolder: values.source_folder,
    file: values.file,
    pages: toNumber(values.pages),
    pagesProcessed: toNumber(values.pages_processed),
    maxPagesLimit: values.max_pages_limit,
    status: values.status,
    textLayer: values.text_layer === 'yes',
    looksScanned: values.looks_scanned === 'yes',
    textItemCount: toNumber(values.text_item_count),
    itemsWithDigits: toNumber(values.items_with_digits),
    garbledText: values.garbled_text === 'yes',
    textLayerDetections: toNumber(values.detections_text_layer),
    ocrDetections: toNumber(values.detections_ocr),
    lowConfidence: toNumber(values.low_confidence),
    ocrConfidenceCount: toNumber(values.ocr_confidence_count),
    ocrConfidenceMissing: toNumber(values.ocr_confidence_missing),
    ocrConfidenceValues: values.ocr_confidence_values ? JSON.parse(values.ocr_confidence_values) : [],
    ocrCandidateConfidenceCount: toNumber(values.ocr_candidate_confidence_count),
    ocrCandidateConfidenceMissing: toNumber(values.ocr_candidate_confidence_missing),
    ocrCandidateConfidenceValues: values.ocr_candidate_confidence_values
      ? JSON.parse(values.ocr_candidate_confidence_values)
      : [],
    lowConfidenceOcrCandidates: toNumber(values.low_confidence_ocr_candidates),
    ocrConfidenceMin: values.ocr_confidence_min === '' ? null : toNumber(values.ocr_confidence_min),
    ocrConfidenceMedian: values.ocr_confidence_median === '' ? null : toNumber(values.ocr_confidence_median),
    ocrConfidenceBelow80: toNumber(values.ocr_confidence_below_80),
    ocrConfidenceBelow80Percent: values.ocr_confidence_below_80_percent === '' ? null : toNumber(values.ocr_confidence_below_80_percent),
    ocrConfidenceBelow60: toNumber(values.ocr_confidence_below_60),
    ocrConfidenceBelow60Percent: values.ocr_confidence_below_60_percent === '' ? null : toNumber(values.ocr_confidence_below_60_percent),
    textLayerZeroCandidateReason: values.text_layer_zero_candidate_reason,
    runtimeSeconds: toNumber(values.runtime_seconds),
    warnings: values.warnings ? values.warnings.split(' | ') : [],
    errors: values.errors ? values.errors.split(' | ') : []
  };
};

const rows = new Array(pdfFiles.length);
if (resume) {
  try {
    const csvRecords = parseCsv(await readFile(csvPath, 'utf8'));
    const existingHeaders = csvRecords.shift() || [];
    if (!headers.every((header) => existingHeaders.includes(header))) {
      throw new Error('The existing triage CSV uses an older schema; rerun once without --resume to start a new checkpoint.');
    }
    const oldRows = csvRecords.map((record) => makeRowFromCsv(record, existingHeaders));
    const rowsByFile = new Map(oldRows.map((row) => [row.file, row]));
    for (let index = 0; index < pdfFiles.length; index += 1) {
      const file = relative(drawingsDir, pdfFiles[index]);
      const prior = rowsByFile.get(file);
      if (
        prior &&
        prior.sourceFolder === drawingsDir &&
        prior.maxPagesLimit === (maxPages == null ? '' : String(maxPages)) &&
        prior.status === 'complete' &&
        prior.pagesProcessed >= Math.min(prior.pages, maxPages ?? prior.pages)
      ) {
        rows[index] = prior;
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

const workers = await Promise.all(Array.from({ length: workerCount }, () =>
  createEnglishOcrWorker(repoRoot)
));
let runStatus = 'in progress';
let completedFiles = rows.filter(Boolean).length;
let freshCompletedFiles = 0;
const runStartedAt = performance.now();

const getReasonForZeroTextCandidates = (row) => {
  if (row.textLayerDetections > 0) return 'n/a';
  if (row.garbledText) return 'garbled';
  if (row.textItemCount > 0) return 'no dimension-like text';
  return 'other';
};

const createCsv = () => {
  const records = [headers.map(csvCell).join(',')];
  for (const row of rows.filter(Boolean)) {
    const values = [
      row.sourceFolder,
      row.file,
      row.pages,
      row.pagesProcessed,
      row.maxPagesLimit,
      row.status,
      yesNo(row.textLayer),
      yesNo(row.looksScanned),
      row.textItemCount,
      row.itemsWithDigits,
      yesNo(row.garbledText),
      row.textLayerDetections,
      row.ocrDetections,
      row.lowConfidence,
      row.ocrConfidenceCount,
      row.ocrConfidenceMissing,
      JSON.stringify(row.ocrConfidenceValues),
      row.ocrCandidateConfidenceCount,
      row.ocrCandidateConfidenceMissing,
      JSON.stringify(row.ocrCandidateConfidenceValues),
      row.lowConfidenceOcrCandidates,
      row.ocrConfidenceMin ?? '',
      row.ocrConfidenceMedian ?? '',
      row.ocrConfidenceBelow80,
      row.ocrConfidenceBelow80Percent ?? '',
      row.ocrConfidenceBelow60,
      row.ocrConfidenceBelow60Percent ?? '',
      row.textLayerZeroCandidateReason,
      row.runtimeSeconds,
      row.warnings.join(' | '),
      row.errors.join(' | ')
    ];
    records.push(values.map(csvCell).join(','));
  }
  return records.join('\r\n') + '\r\n';
};

const createMarkdown = () => {
  const completedRows = rows.filter(Boolean);
  const markdownRows = completedRows.map((row) => [
    row.file,
    row.pages,
    row.pagesProcessed,
    yesNo(row.textLayer),
    yesNo(row.looksScanned),
    row.textItemCount,
    row.itemsWithDigits,
    yesNo(row.garbledText),
    row.textLayerDetections,
    row.ocrDetections,
    formatStat(row.lowConfidence, row.ocrConfidenceBelow80Percent),
    row.ocrConfidenceMin == null ? 'n/a' : row.ocrConfidenceMin.toFixed(1),
    row.ocrConfidenceMedian == null ? 'n/a' : row.ocrConfidenceMedian.toFixed(1),
    formatStat(row.ocrConfidenceBelow80, row.ocrConfidenceBelow80Percent),
    formatStat(row.ocrConfidenceBelow60, row.ocrConfidenceBelow60Percent),
    row.ocrConfidenceMissing,
    row.textLayerZeroCandidateReason,
    row.runtimeSeconds.toFixed(2),
    row.warnings.length ? row.warnings.join('; ') : '-',
    row.errors.length ? row.errors.join('; ') : '-',
    row.status
  ]);
  const pagesTotal = completedRows.reduce((sum, row) => sum + row.pages, 0);
  const pagesProcessed = completedRows.reduce((sum, row) => sum + row.pagesProcessed, 0);
  const candidateCount = (field) => completedRows.reduce((sum, row) => sum + row[field], 0);
  const allConfidences = completedRows.flatMap((row) => row.ocrConfidenceValues || []);
  const overallConfidence = confidenceSummary(allConfidences);
  const allCandidateConfidences = completedRows.flatMap((row) => row.ocrCandidateConfidenceValues || []);
  const overallCandidateConfidence = confidenceSummary(allCandidateConfidences);
  const missingConfidence = candidateCount('ocrConfidenceMissing');
  const statusLine = runStatus === 'in progress'
    ? `in progress (${completedRows.length}/${pdfFiles.length} PDFs checkpointed)`
    : runStatus;

  return [
    '# Drawing triage',
    '',
    `Source folder: \`${drawingsDir}\``,
    `PDF files scanned: ${completedRows.length} of ${pdfFiles.length} selected (${allPdfFiles.length} found in folder)`,
    `Run status: ${statusLine}`,
    `Parallel OCR workers: ${workerCount}`,
    `Maximum pages per PDF: ${maxPages ?? 'none'}`,
    '',
    'OCR candidate counts use the unchanged detector and count regex-classified OCR candidates before final cross-source deduplication. Final-detection confidence uses raw Tesseract confidence carried through a sidecar provenance list; the previous metric compared the post-classification ranking score and returned zero because source metadata was dropped during grouping. A separate raw-candidate distribution is reported below. <80 is the low-confidence threshold.',
    '',
    '“Looks scanned” is a conservative signal: at least one processed page has an image-paint operator and no selectable text items. It does not claim that every image-only page is a scan.',
    '',
    'Text item counts include non-empty PDF text items in processed pages. The zero-candidate reason describes why the PDF text layer contributed no dimension-like candidates; “other” includes pages with no text layer.',
    '',
    '| File | Pages (PDF) | Pages processed | Text layer | Looks scanned | Text items | Items with digits | Garbled text | Text detections | OCR candidates | Low confidence (<80) | OCR confidence min | median | <80 | <60 | Missing OCR confidence | Zero-candidate reason | Runtime (s) | Warnings | Errors | Status |',
    '|---|---:|---:|:---:|:---:|---:|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---|---|---|',
    ...markdownRows.map((row) => `| ${row.map((cell) => String(cell).replaceAll('|', '\\|').replaceAll('\n', ' ')).join(' | ')} |`),
    '',
    `Totals for checkpointed PDFs: ${pagesProcessed} of ${pagesTotal} pages processed; ` +
    `${candidateCount('textLayerDetections')} text-layer candidates; ` +
    `${candidateCount('ocrDetections')} OCR candidates; ` +
    `${candidateCount('lowConfidence')} of ${overallConfidence.count} final OCR detections below 80; ` +
    `${completedRows.reduce((sum, row) => sum + row.runtimeSeconds, 0).toFixed(2)} seconds of per-PDF runtime.`,
    `Final OCR detection confidence: n=${overallConfidence.count}, min=${overallConfidence.min == null ? 'n/a' : overallConfidence.min.toFixed(1)}, median=${overallConfidence.median == null ? 'n/a' : overallConfidence.median.toFixed(1)}, below 80=${formatStat(overallConfidence.under80, overallConfidence.under80Percent)}, below 60=${formatStat(overallConfidence.under60, overallConfidence.under60Percent)}, missing=${missingConfidence}.`,
    `Raw OCR candidate confidence: n=${overallCandidateConfidence.count}, min=${overallCandidateConfidence.min == null ? 'n/a' : overallCandidateConfidence.min.toFixed(1)}, median=${overallCandidateConfidence.median == null ? 'n/a' : overallCandidateConfidence.median.toFixed(1)}, below 80=${formatStat(overallCandidateConfidence.under80, overallCandidateConfidence.under80Percent)}, below 60=${formatStat(overallCandidateConfidence.under60, overallCandidateConfidence.under60Percent)}, missing=${candidateCount('ocrCandidateConfidenceMissing')}.`,
    ''
  ].join('\n');
};

const writeAtomically = async (path, contents) => {
  const temporaryPath = `${path}.tmp`;
  await writeFile(temporaryPath, contents, 'utf8');
  await rename(temporaryPath, path);
};

const persistReports = async () => {
  await mkdir(join(repoRoot, 'docs'), { recursive: true });
  await writeAtomically(csvPath, createCsv());
  await writeAtomically(reportPath, createMarkdown());
};

const formatProgress = (row) => {
  const remaining = pdfFiles.length - completedFiles;
  const elapsed = (performance.now() - runStartedAt) / 1000;
  const completedRows = rows.filter(Boolean);
  const knownAverage = completedRows.length
    ? completedRows.reduce((sum, item) => sum + item.runtimeSeconds, 0) / completedRows.length
    : null;
  const average = freshCompletedFiles > 0
    ? elapsed / freshCompletedFiles
    : knownAverage;
  const eta = remaining === 0
    ? 0
    : average == null
      ? NaN
      : average * remaining;
  return `${completedFiles}/${pdfFiles.length} ${row.file}: ` +
    `${row.pagesProcessed}/${row.pages} page(s), ${row.textLayerDetections} text, ` +
    `${row.ocrDetections} OCR, ${row.runtimeSeconds}s; ETA ${formatSeconds(eta)}`;
};

const triagePdf = async (filePath, worker) => {
  const startedAt = performance.now();
  const row = {
    sourceFolder: drawingsDir,
    file: relative(drawingsDir, filePath) || basename(filePath),
    pages: 0,
    pagesProcessed: 0,
    maxPagesLimit: maxPages == null ? '' : String(maxPages),
    status: 'incomplete',
    textLayer: false,
    looksScanned: false,
    textItemCount: 0,
    itemsWithDigits: 0,
    garbledText: false,
    textLayerDetections: 0,
    ocrDetections: 0,
    lowConfidence: 0,
    ocrConfidenceCount: 0,
    ocrConfidenceMissing: 0,
    ocrConfidenceValues: [],
    ocrCandidateConfidenceCount: 0,
    ocrCandidateConfidenceMissing: 0,
    ocrCandidateConfidenceValues: [],
    lowConfidenceOcrCandidates: 0,
    ocrConfidenceMin: null,
    ocrConfidenceMedian: null,
    ocrConfidenceBelow80: 0,
    ocrConfidenceBelow80Percent: null,
    ocrConfidenceBelow60: 0,
    ocrConfidenceBelow60Percent: null,
    textLayerZeroCandidateReason: 'other',
    runtimeSeconds: 0,
    warnings: [],
    errors: []
  };
  let loadingTask;

  try {
    const data = new Uint8Array(await readFile(filePath));
    loadingTask = getDocument({ data, verbosity: 0 });
    const pdf = await loadingTask.promise;
    row.pages = pdf.numPages;
    const pagesToProcess = Math.min(pdf.numPages, maxPages ?? pdf.numPages);

    for (let pageNumber = 1; pageNumber <= pagesToProcess; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);

      try {
        const operatorList = await page.getOperatorList();
        const hasImagePaint = operatorList.fnArray.some((operator) =>
          imagePaintOps.has(operator)
        );
        const result = await runDetectionPipeline({
          pdfPage: page,
          displayScale: 2,
          backingRatio: 2,
          createCanvas,
          toOcrImage,
          ocrWorker: worker,
          renderCache: { current: null },
          logger: {
            log() {},
            warn(...values) {
              row.warnings.push(`page ${pageNumber}: ${values.map(String).join(' ')}`);
            },
            error(...values) {
              row.warnings.push(`page ${pageNumber}: ${values.map(String).join(' ')}`);
            }
          }
        });

        row.pagesProcessed += 1;
        row.textLayer ||= result.textLayerItemCount > 0;
        row.looksScanned ||= result.textLayerItemCount === 0 && hasImagePaint;
        row.textItemCount += result.textLayerItemCount || 0;
        row.itemsWithDigits += result.textLayerDigitItemCount || 0;
        row.garbledText ||= Boolean(result.isGarbledPDF);
        row.textLayerDetections += result.textLayerCandidateCount || 0;
        row.ocrDetections += result.ocrCandidateCount || 0;
        row.lowConfidence += result.lowConfidenceCount || 0;
        row.ocrConfidenceMissing += result.detectionConfidenceMissingCount || 0;
        row.ocrConfidenceValues.push(...(result.detectionConfidenceValues || []));
        row.lowConfidenceOcrCandidates += result.ocrCandidateLowConfidenceCount || 0;
        row.ocrCandidateConfidenceMissing += result.ocrCandidateMissingConfidenceCount || 0;
        row.ocrCandidateConfidenceValues.push(...(result.ocrCandidateConfidenceValues || []));

        if (result.errorMessage) {
          throw new Error(result.errorMessage);
        }
      } catch (error) {
        row.errors.push(`page ${pageNumber}: ${error.message}`);
      }
    }
  } catch (error) {
    row.errors.push(error.message);
  } finally {
    if (loadingTask) {
      try {
        await loadingTask.destroy();
      } catch (error) {
        row.errors.push(`PDF cleanup: ${error.message}`);
      }
    }
  }

  const confidence = confidenceSummary(row.ocrConfidenceValues);
  const candidateConfidence = confidenceSummary(row.ocrCandidateConfidenceValues);
  row.ocrConfidenceCount = confidence.count;
  row.ocrCandidateConfidenceCount = candidateConfidence.count;
  row.ocrConfidenceMin = confidence.min;
  row.ocrConfidenceMedian = confidence.median;
  row.ocrConfidenceBelow80 = confidence.under80;
  row.ocrConfidenceBelow80Percent = confidence.under80Percent;
  row.ocrConfidenceBelow60 = confidence.under60;
  row.ocrConfidenceBelow60Percent = confidence.under60Percent;
  row.textLayerZeroCandidateReason = getReasonForZeroTextCandidates(row);
  row.runtimeSeconds = Number(((performance.now() - startedAt) / 1000).toFixed(2));
  row.status = row.errors.length === 0 ? 'complete' : 'incomplete';
  return row;
};

let nextFileIndex = 0;
let persistQueue = Promise.resolve();
const queuePersist = () => {
  persistQueue = persistQueue.then(persistReports);
  return persistQueue;
};

try {
  await persistReports();
  if (completedFiles > 0) {
    const restoredRows = rows.filter(Boolean);
    const averageRuntime = restoredRows.reduce((sum, row) => sum + row.runtimeSeconds, 0) / restoredRows.length;
    const remaining = pdfFiles.length - completedFiles;
    console.log(`${completedFiles}/${pdfFiles.length} PDF(s) restored from checkpoints; ` +
      `ETA ${formatSeconds(remaining === 0 ? 0 : averageRuntime * remaining / workerCount)}`);
  }
  await Promise.all(workers.map(async (worker) => {
    while (true) {
      const index = nextFileIndex;
      nextFileIndex += 1;
      if (index >= pdfFiles.length) return;

      if (rows[index]) {
        continue;
      }

      rows[index] = await triagePdf(pdfFiles[index], worker);
      completedFiles += 1;
      freshCompletedFiles += 1;
      console.log(formatProgress(rows[index]));
      await queuePersist();
    }
  }));
  runStatus = rows.every((row) => row && row.status === 'complete')
    ? 'complete'
    : 'completed with errors';
} finally {
  await Promise.all(workers.map((worker) => worker.terminate()));
  await persistQueue;
}

await persistReports();
console.log(`\n${createMarkdown()}`);
console.log(`\nWrote ${reportPath}`);
console.log(`Wrote ${csvPath}`);
if (rows.some((row) => row && row.errors.length > 0)) {
  process.exitCode = 1;
}
