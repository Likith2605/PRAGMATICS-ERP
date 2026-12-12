import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SKILL_ASSESSMENT_RATINGS } from '../shared/skillAssessmentRatings.js';

const page = await readFile(new URL('../src/pages/VyavasthaModulePage.jsx', import.meta.url), 'utf8');
const profileForm = await readFile(new URL('../src/components/EmployeeProfileForm.jsx', import.meta.url), 'utf8');
const styles = await readFile(new URL('../src/pages/vyavastha-skill-matrix.css', import.meta.url), 'utf8');

assert.match(page, /const SKILL_CATEGORIES = \['General Skills', 'Operational Skills'\]/);
assert.deepEqual(SKILL_ASSESSMENT_RATINGS, [
  'N/A',
  'A (Excellent)',
  'B (Good)',
  'C (Average)',
  'D (Below Average)',
  'E (Poor)',
  'F (Fail)'
]);
assert.match(page, /import \{ LEGACY_SKILL_ASSESSMENT_RATINGS, SKILL_ASSESSMENT_RATINGS \} from '\.\.\/\.\.\/shared\/skillAssessmentRatings\.js'/);
assert.match(page, /const emptySkillRatings = \(\) => Object\.fromEntries\(SKILL_FIELDS\.map\(\(\[key\]\) => \[key, 'N\/A'\]\)\)/);
assert.match(profileForm, /import \{ SKILL_ASSESSMENT_RATINGS \} from '\.\.\/\.\.\/shared\/skillAssessmentRatings\.js'/);
assert.match(profileForm, /isoKnowledge: 'N\/A'/);
assert.match(profileForm, /computerSkills: 'N\/A'/);
assert.match(profileForm, /productKnowledge: 'N\/A'/);
assert.match(profileForm, /qualityActivity: 'N\/A'/);
for (const label of ['ISO Knowledge', 'Computer Skills', 'Product Knowledge', 'Quality Activity']) {
  assert.ok(page.includes(label));
  assert.ok(profileForm.includes(label));
}
assert.match(page, /placeholder="Enter year \(e\.g\., 2024\)"/);
assert.match(page, /Add Another Year Assessment/);
assert.match(page, /Save Skill Matrix/);
assert.match(page, /window\.print\(\)/);
assert.match(page, /navigate\('\/vyavastha\/it-assets'\)/);
assert.match(page, /skillsByCategory:\s*\{\s*\.\.\.assessment\.skillsByCategory/);
assert.match(page, /window\.confirm\(`Remove the/);
assert.match(styles, /grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/);
assert.match(styles, /@media \(max-width: 900px\)/);
assert.match(styles, /@media print/);

console.log('Vyavastha Skill Matrix dynamic assessment UI checks passed.');
