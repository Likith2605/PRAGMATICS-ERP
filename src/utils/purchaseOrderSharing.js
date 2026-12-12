const normalize = (value) => String(value || '').trim().toLowerCase();

export const findPurchaseOrderVendor = (vendorDetails, vendorMasterList) => {
  const vendor = vendorDetails || {};
  const records = Array.isArray(vendorMasterList) ? vendorMasterList : [];
  const vendorCode = normalize(vendor.vendorCode);
  if (vendorCode) {
    const byCode = records.find((record) => {
      const code = record.vendorCode || record.code || (record.seq ? `V-${String(record.seq).padStart(3, '0')}` : '');
      return normalize(code) === vendorCode;
    });
    if (byCode) return byCode;
  }

  const vendorId = normalize(vendor.vendorId);
  if (vendorId) {
    const byId = records.find((record) =>
      [record.id, record.seq].some((id) => normalize(id) === vendorId)
    );
    if (byId) return byId;
  }

  const names = [vendor.vendorName, vendor.companyName].map(normalize).filter(Boolean);
  return records.find((record) => names.includes(normalize(record.name || record.companyName))) || null;
};

export const normalizeWhatsAppPhone = (value) => {
  const phone = String(value || '').trim();
  if (!phone || !/^\+?[\d\s().-]+$/.test(phone)) return '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length >= 11 && digits.length <= 15 && digits[0] !== '0') return digits;
  return '';
};

export const isValidShareEmail = (value) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());

export const getPurchaseOrderShareMessage = (vendorName, poNumber, channel) => {
  const name = String(vendorName || 'Vendor').trim() || 'Vendor';
  const number = String(poNumber || '').trim() || 'N/A';
  if (channel === 'email') {
    return `Dear ${name},\n\nPlease find attached Purchase Order ${number} issued by Pragmatic Engineers.\n\nKindly review the Purchase Order and acknowledge receipt.\n\nRegards,\nPurchase Department\nPragmatic Engineers.`;
  }
  return `Dear ${name},\n\nPlease find the Purchase Order ${number} from Pragmatic Engineers.\n\nKindly review the Purchase Order and confirm receipt.\n\nRegards,\nPurchase Department\nPragmatic Engineers.`;
};
