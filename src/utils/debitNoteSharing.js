const firstValue = (...values) => values.find((value) => String(value ?? '').trim()) ?? '';
const normalize = (value) => String(value ?? '').trim().toLowerCase();

export const findDebitNoteVendorMaster = (vendors, note) => {
  if (!Array.isArray(vendors)) return null;

  const vendorIds = [
    note?.vendorId,
    note?.vendorMasterId,
    note?.vendorCode,
    note?.vendorDetails?.id,
    note?.vendorDetails?.vendorId,
    note?.vendorDetails?.vendorCode
  ].map((value) => String(value ?? '').trim()).filter(Boolean);

  if (vendorIds.length) {
    const matchById = vendors.find((vendor) => [
      vendor?.id,
      vendor?.vendorId,
      vendor?.vendorCode,
      vendor?.vendor_code,
      vendor?.seq
    ].some((value) => vendorIds.includes(String(value ?? '').trim())));
    if (matchById) return matchById;
  }

  const vendorNames = [
    note?.vendor,
    note?.vendorName,
    note?.vendorDetails?.name,
    note?.vendorDetails?.companyName
  ].map(normalize).filter(Boolean);
  return vendors.find((vendor) =>
    vendorNames.includes(normalize(firstValue(vendor?.name, vendor?.companyName)))
  ) || null;
};

const shareDetails = (note, vendor) => {
  const vendorName = firstValue(vendor?.name, vendor?.companyName, note?.vendor, note?.vendorName);
  const debitNoteNumber = String(note?.debitNoteNumber ?? '').trim();
  if (!vendorName) throw new Error('Vendor name is missing from Vendor Master.');
  if (!debitNoteNumber) throw new Error('Debit Note number is unavailable.');

  const details = [
    `Purchase Order: ${firstValue(note?.poNumber, '—')}`,
    `Supplier Invoice: ${firstValue(note?.invoiceNumber, '—')}`,
    `Debit Amount: ₹${(Number(note?.grandTotal) || 0).toFixed(2)}`
  ].join('\n');

  return {
    vendorName,
    debitNoteNumber,
    details,
    message: `Dear ${vendorName},\n\nPlease find the Debit Note ${debitNoteNumber} issued by Pragmatic Engineers.\n\n${details}\n\nKindly review the Debit Note.\n\nRegards,\nPurchase Department\nPragmatic Engineers.`
  };
};

export const buildDebitNoteWhatsAppUrl = (note, vendor) => {
  const phone = String(firstValue(
    vendor?.phone,
    vendor?.mobile,
    vendor?.mobileNumber,
    vendor?.mobile_number,
    vendor?.phoneNumber
  )).trim();
  const digits = phone.replace(/\D/g, '');
  if (!digits || digits.length < 8 || digits.length > 15) {
    throw new Error('A valid vendor mobile number is required in Vendor Master before sharing via WhatsApp.');
  }

  const { message } = shareDetails(note, vendor);
  // The Vendor Master API stores local Indian mobile numbers as ten digits.
  const whatsappNumber = digits.length === 10 ? `91${digits}` : digits;
  return `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(message)}`;
};

export const buildDebitNoteEmailUrl = (note, vendor) => {
  const email = String(firstValue(vendor?.email, vendor?.vendorEmail)).trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('A valid vendor email address is required in Vendor Master before sharing by email.');
  }

  const { debitNoteNumber, message } = shareDetails(note, vendor);
  const subject = `Debit Note ${debitNoteNumber} - Pragmatic Engineers`;
  return `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`;
};
