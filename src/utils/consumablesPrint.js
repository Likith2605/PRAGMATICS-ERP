export const parseAttachments = (value) => {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === 'object');
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item === 'object') : [];
    } catch {
      return [];
    }
  }
  return [];
};

export const formatConsumablesDate = (value) => {
  if (!value) return '—';
  const text = String(value);
  const dateOnly = text.slice(0, 10);
  const match = dateOnly.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) return `${match[3]}-${match[2]}-${match[1]}`;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? text : parsed.toLocaleDateString();
};

export const formatConsumablesQty = (value) => {
  const number = Number(value);
  return Number.isFinite(number)
    ? number.toLocaleString(undefined, { maximumFractionDigits: 4 })
    : String(value ?? '—');
};

export const downloadElementAsPdf = async (element, fileName) => {
  if (!element) throw new Error('The printable document is not available to download.');
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import('html2canvas'), import('jspdf')]);
  const canvas = await html2canvas(element, {
    scale: 2,
    useCORS: true,
    logging: false,
    backgroundColor: '#ffffff'
  });
  const pdf = new jsPDF('p', 'mm', 'a4');
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const imageHeight = (canvas.height * pageWidth) / canvas.width;
  const imgData = canvas.toDataURL('image/png');
  let heightLeft = imageHeight;
  let position = 0;
  pdf.addImage(imgData, 'PNG', 0, position, pageWidth, imageHeight);
  heightLeft -= pageHeight;
  while (heightLeft > 0) {
    position = heightLeft - imageHeight;
    pdf.addPage();
    pdf.addImage(imgData, 'PNG', 0, position, pageWidth, imageHeight);
    heightLeft -= pageHeight;
  }
  pdf.save(fileName || 'consumables-document.pdf');
};
