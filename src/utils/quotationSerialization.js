const plainObject = (value) => {
  if (!value || Object.prototype.toString.call(value) !== '[object Object]') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const toSerializableValue = (value, seen) => {
  if (value == null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== 'object') return undefined;

  // DOM nodes, React events/elements, SDK snapshots and class instances are
  // runtime objects, not quotation data. Copy only arrays and plain records.
  if (typeof value.nodeType === 'number' || (!Array.isArray(value) && !plainObject(value))) return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);

  if (Array.isArray(value)) {
    const result = value.map((entry) => {
      const result = toSerializableValue(entry, seen);
      return result === undefined ? null : result;
    });
    seen.delete(value);
    return result;
  }

  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key.startsWith('__react') || key.startsWith('_react') || key === '$$typeof') continue;
    const safeEntry = toSerializableValue(entry, seen);
    if (safeEntry !== undefined) result[key] = safeEntry;
  }
  seen.delete(value);
  return result;
};

const dateOnly = (value) => {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  const text = String(value ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : text;
};

export const toSerializableQuotationPayload = (payload) => {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const safe = toSerializableValue(source, new WeakSet());
  if (!safe || typeof safe !== 'object' || Array.isArray(safe)) return {};
  if (safe.quotationDetails && typeof safe.quotationDetails === 'object') {
    safe.quotationDetails.quotationDate = dateOnly(source.quotationDetails?.quotationDate);
    safe.quotationDetails.rateDate = dateOnly(source.quotationDetails?.rateDate);
  }
  return safe;
};
