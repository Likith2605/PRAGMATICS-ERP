const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const parseCsvText = (text) => {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '"') {
      if (quoted && source[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      row.push(field.trim());
      field = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && source[index + 1] === '\n') index += 1;
      row.push(field.trim());
      if (row.some((value) => value !== '') || field !== '') rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (quoted) throw Object.assign(new Error('CSV parsing error: unterminated quoted field.'), { status: 400 });
  row.push(field.trim());
  if (row.some((value) => value !== '') || field !== '') rows.push(row);
  if (!rows.length) throw Object.assign(new Error('The CSV file is empty.'), { status: 400 });

  const headers = rows.shift().map((header) => header.trim());
  if (headers.some((header) => !header)) throw Object.assign(new Error('Every CSV header must have a name.'), { status: 400 });
  const records = rows.map((values, index) => ({
    __rowNumber: index + 2,
    ...Object.fromEntries(headers.map((header, columnIndex) => [header, values[columnIndex] ?? '']))
  }));
  return { headers, records };
};

export const csvTemplate = (fields) => {
  const headers = fields.map((field) => field.name);
  const sample = fields.map((field) => {
    if (field.sample !== undefined) return field.sample;
    if (field.required) return field.label.replace(/\s+/g, '');
    return '';
  });
  return `${headers.join(',')}\n${sample.join(',')}\n`;
};

export const isValidEmail = (value) => !value || EMAIL_PATTERN.test(value);

