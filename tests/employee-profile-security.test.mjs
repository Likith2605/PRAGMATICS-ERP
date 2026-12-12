import assert from 'node:assert/strict';
import { decryptEmployeeSensitiveData, encryptEmployeeSensitiveData } from '../server/employeeProfileSecurity.js';

const originalKey = process.env.EMPLOYEE_PROFILE_ENCRYPTION_KEY;
try {
  delete process.env.EMPLOYEE_PROFILE_ENCRYPTION_KEY;
  assert.equal(encryptEmployeeSensitiveData({}), '', 'empty sensitive data does not require an encryption key');
  assert.throws(
    () => encryptEmployeeSensitiveData({ aadhaarNumber: '123456789012' }),
    (error) => error.status === 503,
    'sensitive data fails closed when the key is not configured'
  );

  process.env.EMPLOYEE_PROFILE_ENCRYPTION_KEY = Buffer.from('employee-profile-test-key-32-bytes!').subarray(0, 32).toString('base64');
  const plaintext = { aadhaarNumber: '123456789012', panNumber: 'ABCDE1234F', accountNumber: '1234567890' };
  const encrypted = encryptEmployeeSensitiveData(plaintext);
  assert.match(encrypted, /^v1:/);
  assert.equal(encrypted.includes(plaintext.aadhaarNumber), false, 'ciphertext does not contain the Aadhaar number');
  assert.equal(encrypted.includes(plaintext.panNumber), false, 'ciphertext does not contain the PAN');
  assert.deepEqual(decryptEmployeeSensitiveData(encrypted), {
    aadhaarNumber: plaintext.aadhaarNumber,
    panNumber: plaintext.panNumber,
    bankName: '',
    accountNumber: plaintext.accountNumber,
    ifscCode: '',
    pfNumber: '',
    esiNumber: ''
  });
  const pieces = encrypted.split(':');
  pieces[3] = `${pieces[3].slice(0, -2)}AA`;
  assert.throws(() => decryptEmployeeSensitiveData(pieces.join(':')), 'tampered sensitive data is rejected');
} finally {
  if (originalKey === undefined) delete process.env.EMPLOYEE_PROFILE_ENCRYPTION_KEY;
  else process.env.EMPLOYEE_PROFILE_ENCRYPTION_KEY = originalKey;
}

console.log('Employee profile encryption checks passed.');
