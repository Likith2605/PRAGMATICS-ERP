import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const sensitiveFields = [
  'aadhaarNumber',
  'panNumber',
  'bankName',
  'accountNumber',
  'ifscCode',
  'pfNumber',
  'esiNumber'
];

const keyFromEnvironment = () => {
  const encoded = String(process.env.EMPLOYEE_PROFILE_ENCRYPTION_KEY || '').trim();
  const key = Buffer.from(encoded, 'base64');
  if (!encoded || key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    throw Object.assign(
      new Error('Employee sensitive-data encryption is not configured. Set EMPLOYEE_PROFILE_ENCRYPTION_KEY to a base64-encoded 32-byte key.'),
      { status: 503 }
    );
  }
  return key;
};

export const encryptEmployeeSensitiveData = (values) => {
  const data = Object.fromEntries(sensitiveFields.map((field) => [field, String(values?.[field] || '').trim()]));
  if (sensitiveFields.every((field) => !data[field])) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFromEnvironment(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ciphertext.toString('base64')}`;
};

export const decryptEmployeeSensitiveData = (value) => {
  if (!value) return Object.fromEntries(sensitiveFields.map((field) => [field, '']));
  const [version, encodedIv, encodedTag, encodedCiphertext] = String(value).split(':');
  if (version !== 'v1' || !encodedIv || !encodedTag || !encodedCiphertext) {
    throw new Error('Stored employee sensitive data has an unsupported encryption format.');
  }
  const decipher = createDecipheriv('aes-256-gcm', keyFromEnvironment(), Buffer.from(encodedIv, 'base64'));
  decipher.setAuthTag(Buffer.from(encodedTag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encodedCiphertext, 'base64')),
    decipher.final()
  ]).toString('utf8');
  const parsed = JSON.parse(plaintext);
  return Object.fromEntries(sensitiveFields.map((field) => [field, String(parsed[field] || '')]));
};
