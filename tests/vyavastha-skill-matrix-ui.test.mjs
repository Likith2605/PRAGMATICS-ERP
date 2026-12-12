import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const page = await readFile(new URL('../src/pages/VyavasthaModulePage.jsx', import.meta.url), 'utf8');
const styles = await readFile(new URL('../src/pages/vyavastha-skill-matrix.css', import.meta.url), 'utf8');

assert.match(page, /const SKILL_CATEGORIES = \['General Skills', 'Operational Skills'\]/);
assert.match(page, /const SKILL_RATINGS = \['', 'Not Assessed', 'Basic', 'Intermediate', 'Advanced', 'Expert'\]/);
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
