import assert from 'node:assert/strict';
import { evaluateDrawing } from '../scripts/lib/ballooningEvaluation.mjs';

const expected = [{
  id: 'expected-1',
  text: 'Ø10 ±0.05',
  type: 'Diameter',
  nominal: 10,
  upperTolerance: '0.05',
  lowerTolerance: '0.05',
  page: 1,
  bbox: { x: 10, y: 20, width: 30, height: 10 }
}];

const correct = {
  id: 'det-1',
  text: 'Ø10 ±0.05',
  type: 'Diameter',
  nominal: 10,
  upperTolerance: '0.05',
  lowerTolerance: '0.05',
  page: 1,
  bbox: { x: 10, y: 20, width: 30, height: 10 }
};

const withDuplicate = evaluateDrawing({
  expectedDimensions: expected,
  detections: [
    correct,
    { ...correct, id: 'det-2', text: 'Ø10', upperTolerance: null, lowerTolerance: null }
  ]
});
assert.equal(withDuplicate.recall, 1);
assert.equal(withDuplicate.precision, 0.5);
assert.equal(withDuplicate.exactValueAccuracy, 1);
assert.equal(withDuplicate.categoryCounts.duplicate, 1);

const missingTolerance = evaluateDrawing({
  expectedDimensions: expected,
  detections: [{ ...correct, text: 'Ø10', upperTolerance: null, lowerTolerance: null }]
});
assert.equal(missingTolerance.matchCount, 1);
assert.equal(missingTolerance.exactValueAccuracy, 0);
assert.equal(missingTolerance.classificationAccuracy, 1);
assert.equal(missingTolerance.categoryCounts['tolerance not merged'], 1);

const explicitlyExcluded = evaluateDrawing({
  expectedDimensions: [],
  excludedDimensions: [{
    text: 'PART NO 123',
    type: 'Dimension',
    page: 1,
    bbox: { x: 10, y: 20, width: 30, height: 10 }
  }],
  detections: [{
    text: '123',
    type: 'Dimension',
    page: 1,
    bbox: { x: 12, y: 21, width: 20, height: 8 }
  }]
});
assert.equal(explicitlyExcluded.precision, 0);
assert.equal(explicitlyExcluded.categoryCounts['not a dimension'], 1);

console.log('Ballooning evaluation metrics checks passed.');
