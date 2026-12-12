import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, createEnglishOcrWorker, getDocument, toOcrImage } from './lib/ballooningHeadless.mjs';
import { runDetectionPipeline } from '../src/utils/ballooning/detectionPipeline.js';
import {
  ERROR_CATEGORIES,
  evaluateDrawing
} from './lib/ballooningEvaluation.mjs';
import { parseCalloutText } from '../src/utils/ballooning/calloutFormat.js';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const defaultFixtureRoot = join(repoRoot, 'tests', 'fixtures', 'ballooning');
const defaultOutput = join(repoRoot, 'docs', 'ballooning-detection-baseline.md');
const args = process.argv.slice(2);
let fixtureRoot = defaultFixtureRoot;
let outputPath = defaultOutput;
let allowDraft = false;

for (let index = 0; index < args.length; index += 1) {
  const argument = args[index];
  if (argument === '--allow-draft') {
    allowDraft = true;
  } else if (argument === '--fixtures' || argument === '--output') {
    const value = args[index + 1];
    if (!value) throw new Error(`${argument} requires a path.`);
    if (argument === '--fixtures') fixtureRoot = resolve(value);
    else outputPath = resolve(value);
    index += 1;
  } else {
    throw new Error(`Unknown option: ${argument}`);
  }
}

const fixtureEntries = await readdir(fixtureRoot, { withFileTypes: true });
const fixtureDirectories = fixtureEntries
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(fixtureRoot, entry.name))
  .sort((left, right) => left.localeCompare(right));
if (fixtureDirectories.length === 0) {
  throw new Error(`No fixture directories found under ${fixtureRoot}`);
}

const formatPercent = (value) => value == null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
const formatNumber = (value) => value == null ? 'n/a' : Number(value).toFixed(2);
const formatBox = (box) => {
  const values = ['x', 'y', 'width', 'height'].map((key) => Number(box?.[key] || 0).toFixed(1));
  return `[${values.join(', ')}]`;
};
const markdownCell = (value) => String(value ?? '')
  .replaceAll('|', '\\|')
  .replaceAll('\n', ' ');
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const readExpected = async (fixtureDirectory) => {
  try {
    return {
      expected: await readJson(join(fixtureDirectory, 'expected.json')),
      expectedSource: 'expected.json',
      reviewed: true
    };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!allowDraft) {
      throw new Error(`Missing ${join(fixtureDirectory, 'expected.json')}; review the draft or pass --allow-draft.`);
    }
    return {
      expected: await readJson(join(fixtureDirectory, 'expected.draft.json')),
      expectedSource: 'expected.draft.json',
      reviewed: false
    };
  }
};

const ocrWorker = await createEnglishOcrWorker(repoRoot);
const drawingResults = [];

try {
  for (const fixtureDirectory of fixtureDirectories) {
    const drawingId = basename(fixtureDirectory);
    const { expected, expectedSource, reviewed } = await readExpected(fixtureDirectory);
    const pdfTask = getDocument({
      data: new Uint8Array(await readFile(join(fixtureDirectory, 'drawing.pdf'))),
      verbosity: 0
    });
    const startedAt = performance.now();
    const detections = [];
    let pdf;

    try {
      pdf = await pdfTask.promise;
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        const page = await pdf.getPage(pageNumber);
        const result = await runDetectionPipeline({
          pdfPage: page,
          displayScale: 2,
          backingRatio: 2,
          createCanvas,
          toOcrImage,
          ocrWorker,
          renderCache: { current: null },
          logger: {
            log() {},
            warn(...values) {
              console.warn(`${drawingId} page ${pageNumber}:`, ...values);
            },
            error(...values) {
              console.error(`${drawingId} page ${pageNumber}:`, ...values);
            }
          }
        });
        if (result.errorMessage) {
          throw new Error(`${drawingId} page ${pageNumber}: ${result.errorMessage}`);
        }

        for (const [index, item] of (result.detections || []).entries()) {
          const text = String(item.specification || item.text || item.value || '').trim();
          const parsed = parseCalloutText(text);
          const evidence = result.detectionProvenance?.[index] || {};
          detections.push({
            id: `det-${pageNumber}-${detections.length + 1}`,
            page: pageNumber,
            text,
            type: item.type || parsed.type,
            nominal: Number.isFinite(parsed.nominalNum) ? parsed.nominalNum : null,
            upperTolerance: parsed.upperText || null,
            lowerTolerance: parsed.lowerText || null,
            bbox: {
              x: Number(item.x || 0) / 2,
              y: Number(item.y || 0) / 2,
              width: Number(item.width || 0) / 2,
              height: Number(item.height || 0) / 2
            },
            source: evidence.source || 'unknown',
            ocrConfidence: evidence.ocrConfidence ?? null
          });
        }
      }
    } finally {
      await pdfTask.destroy();
    }

    const evaluation = evaluateDrawing({
      expectedDimensions: expected.dimensions || [],
      excludedDimensions: expected.excluded || [],
      detections
    });
    drawingResults.push({
      drawingId,
      sourceFile: expected.drawing?.sourceFile || drawingId,
      expectedSource,
      reviewed,
      pageCount: pdf.numPages,
      runtimeSeconds: (performance.now() - startedAt) / 1000,
      detections,
      evaluation
    });
    console.log(
      `${drawingId}: ${evaluation.matchCount}/${evaluation.expectedCount} expected found, ` +
      `${detections.length} detected, ${drawingResults.at(-1).runtimeSeconds.toFixed(2)}s`
    );
  }
} finally {
  await ocrWorker.terminate();
}

const totals = drawingResults.reduce((sum, row) => {
  const result = row.evaluation;
  sum.expected += result.expectedCount;
  sum.detected += result.detectionCount;
  sum.matches += result.matchCount;
  sum.exact += result.exactValuesCorrect;
  sum.classified += result.classificationsCorrect;
  return sum;
}, { expected: 0, detected: 0, matches: 0, exact: 0, classified: 0 });
const overallRecall = totals.expected ? totals.matches / totals.expected : null;
const overallPrecision = totals.detected ? totals.matches / totals.detected : null;
const overallExact = totals.matches ? totals.exact / totals.matches : null;
const overallClassification = totals.matches ? totals.classified / totals.matches : null;
const categoryTotals = Object.fromEntries(ERROR_CATEGORIES.map((category) => [category, 0]));
for (const row of drawingResults) {
  for (const [category, count] of Object.entries(row.evaluation.categoryCounts)) {
    categoryTotals[category] += count;
  }
}
const rankedCategories = Object.entries(categoryTotals)
  .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
const provisional = drawingResults.some((row) => !row.reviewed);
const tableRows = drawingResults.map((row) => {
  const result = row.evaluation;
  return [
    row.drawingId,
    row.expectedSource,
    result.expectedCount,
    result.detectionCount,
    result.matchCount,
    formatPercent(result.recall),
    formatPercent(result.precision),
    `${result.exactValuesCorrect}/${result.matchCount} (${formatPercent(result.exactValueAccuracy)})`,
    `${result.classificationsCorrect}/${result.matchCount} (${formatPercent(result.classificationAccuracy)})`,
    row.runtimeSeconds.toFixed(2)
  ];
});

const expectedMisses = drawingResults.flatMap((row) =>
  row.evaluation.misses.map((miss) => ({
    drawingId: row.drawingId,
    category: miss.category,
    item: miss.expected
  }))
);
const falseDetections = drawingResults.flatMap((row) =>
  row.evaluation.falseDetections.map((falsePositive) => ({
    drawingId: row.drawingId,
    category: falsePositive.category,
    item: falsePositive.detection
  }))
);
const matchedErrors = drawingResults.flatMap((row) =>
  row.evaluation.matchedErrors.map((error) => ({
    drawingId: row.drawingId,
    category: error.category,
    expected: error.expected,
    detection: error.detection
  }))
);
const errorList = (items, selectItem) => items.length
  ? items.map((entry) => {
    const item = selectItem(entry);
    return `- ${entry.drawingId}, page ${item.page}: \`${item.text || '(blank)'}\` — ${entry.category}; bbox ${formatBox(item.bbox)}.`;
  })
  : ['- None.'];

const markdown = [
  provisional ? '# Provisional ballooning detection baseline' : '# Ballooning detection baseline',
  '',
  provisional
    ? '**Provisional only:** one or more fixtures use `expected.draft.json`, whose labels were generated by this detector. These measurements are not independent accuracy evidence. Review and save `expected.json`, then rerun the evaluator for a valid baseline.'
    : 'All evaluated drawings use reviewed `expected.json` labels.',
  '',
  `Fixtures: ${drawingResults.length}; expected dimensions: ${totals.expected}; detections: ${totals.detected}; spatial matches: ${totals.matches}.`,
  'Matching uses one-to-one page-and-bbox IoU >= 0.10. Recall is matched / expected; precision is spatially matched / detected. Exact-value accuracy compares nominal and both tolerance magnitudes among matches; classification accuracy compares type among matches.',
  '',
  '| Drawing | Labels | Expected | Detected | Matched | Recall | Precision | Exact values | Classification | Runtime (s) |',
  '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...tableRows.map((row) => `| ${row.map(markdownCell).join(' | ')} |`),
  '',
  '## Overall',
  '',
  `- Recall: ${totals.matches}/${totals.expected} (${formatPercent(overallRecall)})`,
  `- Precision: ${totals.matches}/${totals.detected} (${formatPercent(overallPrecision)})`,
  `- Exact-value accuracy: ${totals.exact}/${totals.matches} (${formatPercent(overallExact)})`,
  `- Classification accuracy: ${totals.classified}/${totals.matches} (${formatPercent(overallClassification)})`,
  `- Runtime: ${drawingResults.reduce((sum, row) => sum + row.runtimeSeconds, 0).toFixed(2)} seconds`,
  '',
  '## Ranked error categories',
  '',
  '| Rank | Category | Count |',
  '|---:|---|---:|',
  ...rankedCategories.map(([category, count], index) => `| ${index + 1} | ${category} | ${count} |`),
  '',
  'Rotated/vertical text and overlap by lines are not inferred from detector output alone; those categories remain zero until visual review provides evidence.',
  '',
  '## Misses',
  '',
  ...errorList(expectedMisses, (entry) => entry.item),
  '',
  '## False detections',
  '',
  ...errorList(falseDetections, (entry) => entry.item),
  '',
  '## Matched value/type errors',
  '',
  ...matchedErrors.map((entry) =>
    `- ${entry.drawingId}, page ${entry.detection.page}: ${entry.category}; expected \`${entry.expected.text}\` (${entry.expected.type}) bbox ${formatBox(entry.expected.bbox)}, detected \`${entry.detection.text}\` (${entry.detection.type}) bbox ${formatBox(entry.detection.bbox)}.`
  ),
  ...(matchedErrors.length ? [] : ['- None.']),
  ''
].join('\n');

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, markdown, 'utf8');
console.log(`\n${markdown}`);
console.log(`\nWrote ${outputPath}`);
