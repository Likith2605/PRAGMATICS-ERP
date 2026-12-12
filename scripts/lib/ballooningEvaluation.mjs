import { parseCalloutText } from '../../src/utils/ballooning/calloutFormat.js';
import { isDimensionPattern } from '../../src/utils/ballooning/detectionPipeline.js';

export const ERROR_CATEGORIES = [
  'OCR misread',
  'tolerance not merged',
  'stacked tolerance split',
  'GD&T missed',
  'not a dimension',
  'rotated/vertical text',
  'overlapped by lines',
  'duplicate',
  'wrong type',
  'other missed',
  'other false detection'
];

export const normalizeDimensionType = (type) => {
  const value = String(type || 'Dimension').toLowerCase().replace(/[^a-z&]/g, '');
  if (value.includes('gd&t') || value.includes('geometrictolerance')) return 'gdt';
  if (value.includes('surfacefinish')) return 'surfacefinish';
  if (value.includes('diameter')) return 'diameter';
  if (value.includes('radius')) return 'radius';
  if (value.includes('thread')) return 'thread';
  if (value.includes('angle')) return 'angle';
  if (value.includes('fit')) return 'fit';
  return 'dimension';
};

const numericValue = (value) => {
  if (value == null || String(value).trim() === '') return null;
  const number = Number(String(value).trim().replace(',', '.'));
  return Number.isFinite(number) ? number : null;
};
const toleranceValue = (value) => {
  const number = numericValue(value);
  return number == null ? null : Math.abs(number);
};

const normalizeForComparison = (item) => {
  const parsed = parseCalloutText(item.text || item.specification || item.value || '');
  return {
    ...item,
    type: normalizeDimensionType(item.type || parsed.type),
    nominal: item.nominal !== undefined
      ? numericValue(item.nominal)
      : Number.isFinite(parsed.nominalNum) ? parsed.nominalNum : null,
    upperTolerance: item.upperTolerance !== undefined
      ? toleranceValue(item.upperTolerance)
      : toleranceValue(parsed.upperText),
    lowerTolerance: item.lowerTolerance !== undefined
      ? toleranceValue(item.lowerTolerance)
      : toleranceValue(parsed.lowerText)
  };
};

export const intersectionOverUnion = (left = {}, right = {}) => {
  const leftX1 = Number(left.x || 0);
  const leftY1 = Number(left.y || 0);
  const leftX2 = leftX1 + Math.max(0, Number(left.width || 0));
  const leftY2 = leftY1 + Math.max(0, Number(left.height || 0));
  const rightX1 = Number(right.x || 0);
  const rightY1 = Number(right.y || 0);
  const rightX2 = rightX1 + Math.max(0, Number(right.width || 0));
  const rightY2 = rightY1 + Math.max(0, Number(right.height || 0));
  const width = Math.max(0, Math.min(leftX2, rightX2) - Math.max(leftX1, rightX1));
  const height = Math.max(0, Math.min(leftY2, rightY2) - Math.max(leftY1, rightY1));
  const intersection = width * height;
  const union = Math.max(0, Number(left.width || 0)) * Math.max(0, Number(left.height || 0)) +
    Math.max(0, Number(right.width || 0)) * Math.max(0, Number(right.height || 0)) -
    intersection;
  return union > 0 ? intersection / union : 0;
};

const valuesEqual = (left, right) => (
  left == null || right == null
    ? left == null && right == null
    : Math.abs(left - right) <= 1e-9
);

const isToleranceOnly = (text) => (
  /^(?:±|\+\/-|\+-|\+\s*-)?\s*0?\.\d{1,4}$/.test(String(text || '').trim())
);

export const evaluateDrawing = ({
  expectedDimensions = [],
  excludedDimensions = [],
  detections = [],
  minimumBoxIou = 0.1
}) => {
  const expected = expectedDimensions.map(normalizeForComparison);
  const detected = detections.map(normalizeForComparison);
  const excluded = excludedDimensions.map(normalizeForComparison);
  const pairs = [];

  expected.forEach((expectedItem, expectedIndex) => {
    detected.forEach((detectedItem, detectedIndex) => {
      if (Number(expectedItem.page || 1) !== Number(detectedItem.page || 1)) return;
      const iou = intersectionOverUnion(expectedItem.bbox, detectedItem.bbox);
      if (iou >= minimumBoxIou) {
        pairs.push({ expectedIndex, detectedIndex, iou });
      }
    });
  });
  pairs.sort((left, right) => right.iou - left.iou);

  const matchedExpected = new Set();
  const matchedDetections = new Set();
  const matches = [];
  for (const pair of pairs) {
    if (matchedExpected.has(pair.expectedIndex) || matchedDetections.has(pair.detectedIndex)) continue;
    matchedExpected.add(pair.expectedIndex);
    matchedDetections.add(pair.detectedIndex);
    const expectedItem = expected[pair.expectedIndex];
    const detection = detected[pair.detectedIndex];
    const nominalCorrect = valuesEqual(expectedItem.nominal, detection.nominal);
    const tolerancesCorrect =
      valuesEqual(expectedItem.upperTolerance, detection.upperTolerance) &&
      valuesEqual(expectedItem.lowerTolerance, detection.lowerTolerance);
    const exactValuesCorrect = nominalCorrect && tolerancesCorrect;
    const classificationCorrect = expectedItem.type === detection.type;
    matches.push({
      expected: expectedItem,
      detection,
      iou: pair.iou,
      nominalCorrect,
      tolerancesCorrect,
      exactValuesCorrect,
      classificationCorrect
    });
  }

  const misses = expected
    .map((item, index) => ({ item, index }))
    .filter(({ index }) => !matchedExpected.has(index))
    .map(({ item }) => ({
      category: item.type === 'gdt' ? 'GD&T missed' : 'other missed',
      expected: item
    }));

  const falseDetections = detected
    .map((item, index) => ({ item, index }))
    .filter(({ index }) => !matchedDetections.has(index))
    .map(({ item }) => {
      const excludedMatch = excluded.find((excludedItem) =>
        Number(excludedItem.page || 1) === Number(item.page || 1) &&
        intersectionOverUnion(excludedItem.bbox, item.bbox) >= minimumBoxIou
      );
      const overlapsMatched = matches.some((match) =>
        Number(match.expected.page || 1) === Number(item.page || 1) &&
        intersectionOverUnion(match.expected.bbox, item.bbox) >= minimumBoxIou
      );
      const category = excludedMatch
        ? 'not a dimension'
        : overlapsMatched && isToleranceOnly(item.text)
          ? 'stacked tolerance split'
          : overlapsMatched
            ? 'duplicate'
            : !isDimensionPattern(item.text)
              ? 'not a dimension'
              : 'other false detection';
      return { category, detection: item };
    });

  const matchedErrors = [];
  for (const match of matches) {
    if (match.nominalCorrect && match.tolerancesCorrect && match.classificationCorrect) continue;
    const category = !match.nominalCorrect
      ? 'OCR misread'
      : !match.tolerancesCorrect
        ? 'tolerance not merged'
        : 'wrong type';
    matchedErrors.push({ category, ...match });
  }

  const categoryCounts = Object.fromEntries(ERROR_CATEGORIES.map((category) => [category, 0]));
  for (const error of [...misses, ...falseDetections, ...matchedErrors]) {
    categoryCounts[error.category] += 1;
  }
  const exactValuesCorrect = matches.filter((match) => match.exactValuesCorrect).length;
  const classificationsCorrect = matches.filter((match) => match.classificationCorrect).length;

  return {
    expectedCount: expected.length,
    detectionCount: detected.length,
    matchCount: matches.length,
    recall: expected.length ? matches.length / expected.length : null,
    precision: detected.length ? matches.length / detected.length : null,
    exactValuesCorrect,
    exactValueAccuracy: matches.length ? exactValuesCorrect / matches.length : null,
    classificationsCorrect,
    classificationAccuracy: matches.length ? classificationsCorrect / matches.length : null,
    matches,
    misses,
    falseDetections,
    matchedErrors,
    categoryCounts
  };
};
