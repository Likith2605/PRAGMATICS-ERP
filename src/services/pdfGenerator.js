import { jsPDF } from "jspdf";
import autoTableImport from "jspdf-autotable";
import html2canvas from "html2canvas";
import { normalizeRouteCard, formatDateDMY, formatDateTimeDMY } from "../utils/routeCard.js";
import { machineDisplay } from "../utils/storeService.js";
import { poAmountInWords } from "../utils/poTemplate.js";
import { CLAIM_DRAWBACK_LINE, usdAmountInWords } from "../utils/exportInvoiceService.js";
import { getPOByRef, getSalesOrderByRef, getQualityCheckForIndent } from "../utils/workflowService.js";
import { getReportCompanyProfile } from '../utils/reportData.js';
import { getCompanyLegalName, getCompanyLogoDataUri, NEUTRAL_LOGO_DATA_URI as logoUrl } from '../utils/companyBranding.js';
import { getCurrentUser } from '../utils/auth.js';
import { OFFICIAL_COMPANY_PROFILE } from '../constants/companyProfile.js';
import { ERP_REPORT_FOOTER } from '../constants/reportFooter.js';

const autoTable = typeof autoTableImport === 'function' ? autoTableImport : autoTableImport.default;

const getStandardDocumentCompany = () => {
  const profile = getReportCompanyProfile();
  const fields = Object.keys(OFFICIAL_COMPANY_PROFILE);
  return {
    ...OFFICIAL_COMPANY_PROFILE,
    ...profile,
    ...Object.fromEntries(fields.map((field) => [
      field,
      String(profile[field] ?? '').trim() ? profile[field] : OFFICIAL_COMPANY_PROFILE[field]
    ]))
  };
};

// Keep the product attribution in a consistent bottom-left position on every
// PDF emitted by this service. Stamp each page after document content is drawn.
const addVyavasthaFooter = (pdf) => {
  const pageCount = pdf.internal.getNumberOfPages();
  const pageHeight = pdf.internal.pageSize.getHeight();
  for (let page = 1; page <= pageCount; page += 1) {
    pdf.setPage(page);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7);
    pdf.setTextColor(71, 85, 105);
    pdf.text(ERP_REPORT_FOOTER, 10, pageHeight - 3);
  }
};

const addCustomerPOTablePages = (pdf, canvas, sheet) => {
  const table = sheet.querySelector('.doc-items-table');
  const tableRows = Array.from(table?.querySelectorAll('tr') || []);
  const tableHead = table?.querySelector('thead');
  if (!tableRows.length || !tableHead) return false;

  const sheetBounds = sheet.getBoundingClientRect();
  const scale = canvas.width / sheetBounds.width;
  const rowEnds = tableRows.map((row) => Math.min(
    canvas.height,
    Math.ceil((row.getBoundingClientRect().bottom - sheetBounds.top) * scale)
  ));
  const headBounds = tableHead.getBoundingClientRect();
  const headTop = Math.max(0, Math.floor((headBounds.top - sheetBounds.top) * scale));
  const headBottom = Math.min(canvas.height, Math.ceil((headBounds.bottom - sheetBounds.top) * scale));
  const repeatedHeadHeight = Math.max(1, headBottom - headTop);
  const pageWidth = pdf.internal.pageSize.getWidth();
  const usablePageHeight = pdf.internal.pageSize.getHeight() - 8;
  const pageCapacity = usablePageHeight * canvas.width / pageWidth;
  const segments = [];
  let start = 0;
  let rowIndex = 0;

  while (rowIndex < rowEnds.length) {
    const repeatedHeader = segments.length > 0;
    const contentCapacity = pageCapacity - (repeatedHeader ? repeatedHeadHeight : 0);
    const target = Math.min(canvas.height, start + contentCapacity);
    let endIndex = rowIndex;
    while (endIndex < rowEnds.length && rowEnds[endIndex] <= target) endIndex += 1;
    const splitTallRow = endIndex === rowIndex;
    if (splitTallRow) endIndex += 1;
    const end = splitTallRow ? target : Math.min(canvas.height, rowEnds[endIndex - 1]);
    segments.push({ start, end, repeatedHeader });
    start = end;
    if (!splitTallRow) rowIndex = endIndex;
  }

  const finalSegment = segments[segments.length - 1];
  const trailingHeight = canvas.height - finalSegment.end;
  const finalUsedHeight = finalSegment.end - finalSegment.start + (finalSegment.repeatedHeader ? repeatedHeadHeight : 0);
  if (finalUsedHeight + trailingHeight <= pageCapacity) {
    finalSegment.end = canvas.height;
  } else if (trailingHeight > 0) {
    segments.push({ start: finalSegment.end, end: canvas.height, repeatedHeader: false });
  }

  const addCrop = (top, bottom, y = 0) => {
    const cropHeight = Math.max(1, Math.ceil(bottom - top));
    const pageCanvas = document.createElement('canvas');
    pageCanvas.width = canvas.width;
    pageCanvas.height = cropHeight;
    const context = pageCanvas.getContext('2d');
    context.drawImage(canvas, 0, top, canvas.width, cropHeight, 0, 0, canvas.width, cropHeight);
    const heightMm = cropHeight * pageWidth / canvas.width;
    pdf.addImage(pageCanvas.toDataURL('image/png'), 'PNG', 0, y, pageWidth, heightMm);
    return heightMm;
  };

  segments.forEach((segment, index) => {
    if (index > 0) pdf.addPage();
    let y = 0;
    if (segment.repeatedHeader) y += addCrop(headTop, headBottom);
    addCrop(segment.start, segment.end, y);
  });
  return true;
};

export const generateQuotationPDF = async (payload, options = {}) => {
  const docElement = document.querySelector('.customer-po-print-sheet') || document.querySelector('.quotation-doc-sheet');
  
  if (!docElement) {
    alert("Could not find the document view on the screen to generate PDF.");
    return;
  }

  try {
    const canvas = await html2canvas(docElement, {
      scale: 2, 
      useCORS: true,
      logging: false,
      backgroundColor: "#ffffff",
      onclone: (clonedDocument) => {
        // The document sheet's bottom outline reads like an extra separator
        // beneath the footer in exported PDFs. Keep the preview styling intact.
        const clonedSheet = clonedDocument.querySelector('.quotation-doc-sheet');
        if (clonedSheet) clonedSheet.style.borderBottom = '0';
      }
    });

    const imgData = canvas.toDataURL('image/png');
    
    // A4 dimensions in mm
    const layout = payload.quotationDetails?.templateSnapshot?.layout || {};
    const orientation = layout.orientation === 'landscape' ? 'l' : 'p';
    const pageSize = ['A3', 'A4', 'Letter'].includes(layout.pageSize) ? layout.pageSize.toLowerCase() : 'a4';
    const pdf = new jsPDF(orientation, 'mm', pageSize);
    const pdfWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const pdfHeight = (canvas.height * pdfWidth) / canvas.width;

    const paginatedCustomerPO = docElement.classList.contains('customer-po-print-sheet')
      && addCustomerPOTablePages(pdf, canvas, docElement);
    if (!paginatedCustomerPO) {
      let heightLeft = pdfHeight;
      let position = 0;
      pdf.addImage(imgData, 'PNG', 0, position, pdfWidth, pdfHeight);
      heightLeft -= pageHeight;
      while (heightLeft > 0) {
        position = heightLeft - pdfHeight;
        pdf.addPage();
        pdf.addImage(imgData, 'PNG', 0, position, pdfWidth, pdfHeight);
        heightLeft -= pageHeight;
      }
    }

    addVyavasthaFooter(pdf);

    if (options.returnBase64) {
      const base64 = pdf.output('datauristring').split(',')[1];
      return base64;
    }

    if (options.print) {
      window.print();
    } else {
      pdf.save((payload.documentTitle || 'Document') + '.pdf');
    }
  } catch (error) {
    console.error("Error generating PDF via html2canvas:", error);
    alert("Error generating PDF. Check console for details.");
  }
};

const TRANSACTION_PDF_WIDTH_PX = ((210 - 20) / 25.4) * 96;
const TRANSACTION_PDF_CONTENT_HEIGHT_PX = ((297 - 22) / 25.4) * 96;

const createTransactionPDFPage = (source, header, table, summary, startIndex, includeSummary) => {
  const page = document.createElement('div');
  page.className = 'quotation-doc-sheet transaction-document transaction-document-export-page';
  if (source.classList.contains('customer-invoice-document')) {
    page.classList.add('customer-invoice-document', 'invoice-pdf-capture');
  }
  if (source.classList.contains('has-lot')) page.classList.add('has-lot');
  page.style.width = `${TRANSACTION_PDF_WIDTH_PX}px`;

  page.appendChild(header.cloneNode(true));

  const pageTable = table.cloneNode(false);
  const colgroup = table.querySelector('colgroup');
  const thead = table.querySelector('thead');
  const tfoot = table.querySelector('tfoot');
  if (colgroup) pageTable.appendChild(colgroup.cloneNode(true));
  if (startIndex < table.tBodies[0].rows.length && thead) pageTable.appendChild(thead.cloneNode(true));

  const tbody = document.createElement('tbody');
  pageTable.appendChild(tbody);
  if (includeSummary && tfoot) pageTable.appendChild(tfoot.cloneNode(true));
  if (startIndex < table.tBodies[0].rows.length || includeSummary) page.appendChild(pageTable);
  if (includeSummary) page.appendChild(summary.cloneNode(true));

  return { page, tbody, rows: Array.from(table.tBodies[0].rows) };
};

const fillTransactionPDFPage = (page, startIndex, maxHeight) => {
  let endIndex = startIndex;
  for (const row of page.rows.slice(startIndex)) {
    const clone = row.cloneNode(true);
    page.tbody.appendChild(clone);
    if (page.page.getBoundingClientRect().height > maxHeight) {
      page.tbody.removeChild(clone);
      break;
    }
    endIndex += 1;
  }
  return endIndex;
};

export const generateTransactionDocumentPDF = async ({ element, documentTitle }) => {
  if (!element) throw new Error('Could not find the Delivery Challan or Tax Invoice document to export.');

  const header = element.querySelector('.transaction-document-header');
  const table = element.querySelector('.transaction-document-table');
  const summary = element.querySelector('.transaction-document-summary');
  if (!header || !table || !summary || !table.tBodies[0]) {
    throw new Error('The transaction document is missing printable content.');
  }

  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.top = '0';
  host.style.left = '-10000px';
  host.style.width = `${TRANSACTION_PDF_WIDTH_PX}px`;
  host.style.zIndex = '-1';
  host.style.pointerEvents = 'none';
  host.style.backgroundColor = '#ffffff';
  document.body.appendChild(host);

  try {
    if (document.fonts?.ready) await document.fonts.ready;
    await Promise.all(Array.from(element.querySelectorAll('img')).map((image) => {
      if (image.complete) return Promise.resolve();
      return new Promise((resolve) => {
        image.addEventListener('load', resolve, { once: true });
        image.addEventListener('error', resolve, { once: true });
      });
    }));

    const rows = table.tBodies[0].rows;
    const pages = [];
    let nextRow = 0;
    do {
      const withSummary = createTransactionPDFPage(element, header, table, summary, nextRow, true);
      host.appendChild(withSummary.page);
      const summaryFits = withSummary.page.getBoundingClientRect().height <= TRANSACTION_PDF_CONTENT_HEIGHT_PX;
      if (summaryFits) {
        const endIndex = fillTransactionPDFPage(withSummary, nextRow, TRANSACTION_PDF_CONTENT_HEIGHT_PX);
        if (endIndex === rows.length) {
          pages.push(withSummary.page);
          nextRow = endIndex;
          break;
        }
      }
      withSummary.page.remove();

      const withoutSummary = createTransactionPDFPage(element, header, table, summary, nextRow, false);
      host.appendChild(withoutSummary.page);
      const endIndex = fillTransactionPDFPage(withoutSummary, nextRow, TRANSACTION_PDF_CONTENT_HEIGHT_PX);
      if (endIndex === nextRow) {
        withoutSummary.page.remove();
        if (nextRow === rows.length) {
          throw new Error('The totals and sign-off section is too large to fit on an A4 page.');
        }
        throw new Error('A document row is too large to fit on an A4 page.');
      }
      pages.push(withoutSummary.page);
      nextRow = endIndex;
    } while (nextRow < rows.length || pages.length === 0);

    if (nextRow < rows.length) {
      throw new Error('Could not paginate all document items.');
    }

    if (!pages.length || !pages[pages.length - 1].querySelector('.transaction-document-summary')) {
      const summaryPage = createTransactionPDFPage(element, header, table, summary, nextRow, true);
      host.appendChild(summaryPage.page);
      if (summaryPage.page.getBoundingClientRect().height > TRANSACTION_PDF_CONTENT_HEIGHT_PX) {
        summaryPage.page.remove();
        throw new Error('The totals and sign-off section is too large to fit on an A4 page.');
      }
      pages.push(summaryPage.page);
    }

    const pdf = new jsPDF('p', 'mm', 'a4');
    const pageHeight = pdf.internal.pageSize.getHeight();
    for (let index = 0; index < pages.length; index += 1) {
      if (index > 0) pdf.addPage();
      const canvas = await html2canvas(pages[index], {
        scale: 2,
        useCORS: true,
        logging: false,
        backgroundColor: '#ffffff',
        width: TRANSACTION_PDF_WIDTH_PX,
        windowWidth: TRANSACTION_PDF_WIDTH_PX
      });
      const imageHeight = (canvas.height * 190) / canvas.width;
      if (imageHeight > 275) throw new Error('The document page exceeds the printable A4 area.');
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.96), 'JPEG', 10, 10, 190, imageHeight);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7);
      pdf.setTextColor(71, 85, 105);
      pdf.text(ERP_REPORT_FOOTER, 10, pageHeight - 5);
      pdf.text(`Page ${index + 1} of ${pages.length}`, 200, pageHeight - 5, { align: 'right' });
    }

    const safeTitle = String(documentTitle || 'Transaction Document').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-');
    pdf.save(`${safeTitle}.pdf`);
  } finally {
    host.remove();
  }
};

/* ============================================================================
   JOB CARD PDF � landscape A4 engineering document
   ========================================================================== */

const loadImage = (url) =>
  new Promise((resolve) => {
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth || 120;
          canvas.height = img.naturalHeight || 48;
          canvas.getContext('2d').drawImage(img, 0, 0);
          resolve({
            dataUrl: canvas.toDataURL('image/png'),
            ratio: (img.naturalHeight || 48) / (img.naturalWidth || 120)
          });
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = url;
    } catch {
      resolve(null);
    }
  });

const drawStandardDocumentHeader = async (pdf, company, title, reference = '', moduleLabel = title, preparedBy = '') => {
  const M = 10;
  const W = pdf.internal.pageSize.getWidth();
  const generatedAt = new Date().toLocaleString('en-IN');
  const logo = await loadImage(company.logoUrl || getCompanyLogoDataUri() || logoUrl);
  const draw = () => {
    if (logo?.dataUrl) pdf.addImage(logo.dataUrl, 'PNG', M, 7, 22, 13);
    const textX = logo?.dataUrl ? M + 26 : M;
    pdf.setTextColor(30, 58, 95);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(12);
    pdf.text(String(company.companyName || getCompanyLegalName()), textX, 12);
    const details = [company.address, company.phone && `Phone: ${company.phone}`, company.email, company.website,
      company.gstin && `GSTIN: ${company.gstin}`, company.pan && `PAN: ${company.pan}`].filter(Boolean).join(' | ');
    let detailLines = [];
    if (details) {
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7.5);
      detailLines = pdf.splitTextToSize(details, W - textX - M);
      pdf.text(detailLines, textX, 16);
    }
    const ruleY = Math.max(25, 18 + detailLines.length * 3.2);
    pdf.setDrawColor(30, 58, 95);
    pdf.setLineWidth(0.5);
    pdf.line(M, ruleY, W - M, ruleY);
    pdf.setTextColor(71, 85, 105);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7.5);
    const meta = [`${moduleLabel} report`, `Generated ${generatedAt}`, preparedBy && `Prepared by ${preparedBy}`].filter(Boolean).join(' | ');
    pdf.text(pdf.splitTextToSize(meta, W - 2 * M), M, ruleY + 5);
    pdf.setTextColor(15, 23, 42);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(12);
    pdf.text(title, M, ruleY + 14);
    if (reference) {
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(8);
      pdf.text(pdf.splitTextToSize(reference, W - 2 * M), M, ruleY + 19);
    }
    return ruleY + (reference ? 27 : 22);
  };
  return { y: draw(), draw };
};

const drawPurchaseIndentHeader = async (pdf, company, preparedBy = '') => {
  const M = 14;
  const W = pdf.internal.pageSize.getWidth();
  const generatedAt = new Date().toLocaleString('en-IN');
  const logo = await loadImage(company.logoUrl || getCompanyLogoDataUri() || logoUrl);
  const leftWidth = 82;
  const middleX = M + 89;
  const middleWidth = 66;
  const logoWidth = 25;
  const companyName = String(company.companyName || getCompanyLegalName() || '').trim();
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(12.5);
  const companyNameLines = companyName ? pdf.splitTextToSize(companyName, leftWidth) : [];
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(7.2);
  const addressLines = company.address ? pdf.splitTextToSize(String(company.address), leftWidth) : [];
  const leftDetails = [
    ...addressLines,
    company.gstin && `GSTIN: ${company.gstin}`,
    company.phone && `Phone: ${company.phone}`
  ].filter(Boolean);
  const middleDetails = [
    company.email && `Email: ${company.email}`,
    company.state && `State: ${company.state}`,
    company.website,
    company.pan && `PAN: ${company.pan}`
  ].filter(Boolean).flatMap((line) => pdf.splitTextToSize(String(line), middleWidth));
  const companyNameY = 6.5;
  const companyNameLineHeight = 5.2;
  const leftDetailsY = companyNameY + companyNameLines.length * companyNameLineHeight + 1.5;
  const middleDetailsY = 8;
  const detailsLineHeight = 3.1;
  const leftContentBottom = leftDetails.length
    ? leftDetailsY + (leftDetails.length - 1) * detailsLineHeight
    : companyNameY + Math.max(0, companyNameLines.length - 1) * companyNameLineHeight;
  const middleContentBottom = middleDetails.length
    ? middleDetailsY + (middleDetails.length - 1) * detailsLineHeight
    : 0;
  const boxHeight = Math.max(24, leftContentBottom, middleContentBottom) + 4;
  const titleY = 16;
  const boxY = 22;
  let contentY = boxY + boxHeight + 9.5;

  const draw = () => {
    pdf.setTextColor(0, 0, 0);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(16);
    pdf.text('PURCHASE INDENT', W / 2, titleY, { align: 'center' });

    pdf.setDrawColor(0, 0, 0);
    pdf.setLineWidth(0.35);
    pdf.rect(M, boxY, W - 2 * M, boxHeight, 'S');

    pdf.setTextColor(15, 23, 42);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(12.5);
    if (companyNameLines.length) pdf.text(companyNameLines, M + 3, boxY + companyNameY);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7.2);
    if (leftDetails.length) pdf.text(leftDetails, M + 3, boxY + leftDetailsY);
    if (middleDetails.length) pdf.text(middleDetails, middleX, boxY + middleDetailsY);

    if (logo?.dataUrl) {
      const maxHeight = Math.min(17, boxHeight - 6);
      const width = Math.min(logoWidth, maxHeight / logo.ratio);
      const height = width * logo.ratio;
      pdf.addImage(logo.dataUrl, 'PNG', W - M - logoWidth + (logoWidth - width) / 2,
        boxY + (boxHeight - height) / 2, width, height);
    }

    pdf.setTextColor(71, 85, 105);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7.2);
    const meta = ['Purchase Indent report', `Generated ${generatedAt}`, preparedBy && `Prepared by ${preparedBy}`]
      .filter(Boolean).join(' | ');
    const metaY = boxY + boxHeight + 4;
    pdf.text(pdf.splitTextToSize(meta, W - 2 * M), M, metaY);
    contentY = metaY + 5.5;
    return contentY;
  };

  return { get y() { return contentY; }, draw };
};

const addPurchaseIndentPageBorders = (pdf) => {
  const pageCount = pdf.internal.getNumberOfPages();
  const W = pdf.internal.pageSize.getWidth();
  const H = pdf.internal.pageSize.getHeight();
  for (let page = 1; page <= pageCount; page += 1) {
    pdf.setPage(page);
    pdf.setDrawColor(0, 0, 0);
    pdf.setLineWidth(0.35);
    pdf.rect(8, 6, W - 16, H - 12);
  }
};

const addStandardDocumentFooters = (pdf, companyName, documentName) => {
  const pages = pdf.internal.getNumberOfPages();
  const W = pdf.internal.pageSize.getWidth();
  const H = pdf.internal.pageSize.getHeight();
  for (let i = 1; i <= pages; i += 1) {
    pdf.setPage(i);
    pdf.setDrawColor(203, 213, 225);
    pdf.setLineWidth(0.25);
    pdf.line(14, H - 13, W - 14, H - 13);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7);
    pdf.setTextColor(71, 85, 105);
    pdf.text(`${companyName} · ${documentName}`, 14, H - 8);
    pdf.text(`Page ${i} of ${pages}`, W - 14, H - 8, { align: 'right' });
  }
};

/* ============================================================================
   RFQ (REQUEST FOR QUOTATION) PDF � letterhead RFQ shared with vendors
   ========================================================================== */

export const generateRFQPDF = async ({
  enquiryNumber = '',
  date = '',
  validUntil = '',
  prNumber = '',
  projectId = '',
  projectName = '',
  partName = '',
  jobCardNumber = '',
  vendor = {},
  items = [],
  remarks = '',
  requestedBy = ''
}) => {
  const company = getReportCompanyProfile();
  const cname = company.companyName || getCompanyLegalName();
  const caddr = company.address || '';
  const cphone = company.phone || '';
  const cemail = company.email || '';
  const cgstin = company.gstin || '';

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const W = pdf.internal.pageSize.getWidth();
  const H = pdf.internal.pageSize.getHeight();
  const M = 14;

  // Letterhead
  pdf.setTextColor(0, 0, 0);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(15);
  pdf.text(cname, W / 2, 15, { align: 'center' });

  let y = 20;
  if (caddr) {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8);
    const addrLines = pdf.splitTextToSize(caddr, W - 2 * M);
    pdf.text(addrLines, W / 2, y, { align: 'center' });
    y += addrLines.length * 3.6;
  }
  const contactLine = [`Ph: ${cphone}`, cemail && `Email: ${cemail}`, cgstin && `GSTIN: ${cgstin}`].filter(Boolean).join('  |  ');
  if (contactLine) {
    pdf.setFontSize(7.5);
    pdf.text(contactLine, W / 2, y, { align: 'center' });
    y += 4;
  }
  pdf.setLineWidth(0.5);
  pdf.line(M, y, W - M, y);
  y += 8;

  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(13);
  pdf.text('REQUEST FOR QUOTATION (RFQ)', W / 2, y, { align: 'center' });
  y += 9;

  // Vendor addressed to (left) + enquiry meta (right)
  pdf.setFontSize(9.5);
  pdf.text('To,', M, y);
  y += 5;
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(11);
  pdf.text(vendor.name || '-', M, y);
  y += 5;
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(8.5);
  if (vendor.contact) {
    pdf.text(`Attn: ${vendor.contact}`, M, y);
    y += 4;
  }
  const vContact = [`Ph: ${vendor.phone || '-'}`, vendor.email && `Email: ${vendor.email}`].filter(Boolean).join('   ');
  pdf.text(vContact, M, y);

  // Meta block right
  let my = y - (vendor.contact ? 9 : 4);
  const meta = [
    ['Enquiry No:', enquiryNumber || '-'],
    ['Date:', date || '-'],
    ['Valid Until:', validUntil || '-'],
    ['PR Ref:', prNumber || '-'],
    ['Project:', [projectId, projectName].filter(Boolean).join(' - ') || '-'],
    ['Part:', partName || '-']
  ];
  if (jobCardNumber) meta.push(['Job Card:', jobCardNumber]);
  pdf.setFontSize(8.5);
  meta.forEach(([label, value]) => {
    pdf.setFont('helvetica', 'bold');
    pdf.text(label, W - M - 42, my);
    pdf.setFont('helvetica', 'normal');
    pdf.text(String(value), W - M, my, { align: 'right' });
    my += 4.4;
  });

  y = Math.max(y + 8, my + 4);

  // Items table � Rate column blank, to be filled by vendor
  autoTable(pdf, {
    startY: y,
    head: [['Sl', 'Material', 'Specification', 'Qty', 'Unit', 'Rate (?)']],
    body: items.map((it, i) => [
      String(i + 1),
      it.materialName || it.materialId || '',
      it.specification || '-',
      String(it.shortageQty || it.requiredQty || 0),
      it.unit || '',
      ''
    ]),
    theme: 'grid',
    margin: { left: M, right: M, top: 10, bottom: 16 },
    styles: { font: 'helvetica', fontSize: 9, cellPadding: 2, lineColor: [0, 0, 0], lineWidth: 0.15, textColor: [0, 0, 0], valign: 'middle', overflow: 'linebreak' },
    headStyles: { fillColor: [241, 245, 249], textColor: [15, 23, 42], fontStyle: 'bold', halign: 'left' },
    columnStyles: { 0: { cellWidth: 12 }, 3: { cellWidth: 18, halign: 'right' }, 4: { cellWidth: 18 }, 5: { cellWidth: 28 } }
  });

  let ty = (pdf.lastAutoTable?.finalY || y) + 8;
  pdf.setFontSize(8.5);
  if (remarks) {
    pdf.setFont('helvetica', 'bold');
    pdf.text('Remarks:', M, ty);
    pdf.setFont('helvetica', 'normal');
    const remLines = pdf.splitTextToSize(remarks, W - 2 * M - 22);
    pdf.text(remLines, M + 22, ty);
    ty += remLines.length * 4 + 3;
  }

  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(8);
  const terms = [
    'Terms: 1) Please quote your best rate, delivery days and payment terms.',
    '2) Rates should state clearly whether GST & freight are included or extra.',
    '3) Quotation is valid only until the date mentioned above.',
    '4) Send your quotation to the Purchase Department by email / WhatsApp before the validity date.'
  ];
  terms.forEach((t) => {
    if (ty < H - 34) {
      pdf.text(t, M, ty);
      ty += 4;
    }
  });

  // Signature
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(9);
  pdf.text('For ' + cname, W - M, H - 34, { align: 'right' });
  if (requestedBy) pdf.text(`Prepared by: ${requestedBy}`, M, H - 27);

  pdf.setFontSize(7.5);
  pdf.text(cname, M, H - 6);
  pdf.text(`Generated on: ${new Date().toLocaleString('en-IN')}`, W - M, H - 6, { align: 'right' });

  addVyavasthaFooter(pdf);

  pdf.save(`RFQ-${enquiryNumber || 'Enquiry'}.pdf`);
};

/* ============================================================================
   PURCHASE REQUEST PDF — A4 request document with RFQ-style company header
   ========================================================================== */

const purchaseRequestText = (value, fallback = '-') => {
  const text = value === undefined || value === null ? '' : String(value).trim();
  return text || fallback;
};

// Standard PDF fonts cannot encode the rupee glyph or typographic punctuation
// reliably, so normalise them before writing to the document.
const purchaseRequestSafe = (value) => String(value ?? '')
  .replace(/\u20b9/g, 'INR')
  .replace(/[\u2013\u2014]/g, '-')
  .replace(/[\u2018\u2019]/g, "'")
  .replace(/[\u201c\u201d]/g, '"')
  .replace(/\u2026/g, '...')
  .replace(/\u00a0/g, ' ');

const purchaseRequestMoney = (value) => {
  if (value === undefined || value === null || value === '') return '-';
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '-';
  return amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const purchaseRequestItemStatus = (item, requestStatus) => {
  if (item && item.status) return item.status;
  if (requestStatus === 'Approved' || requestStatus === 'Rejected') return requestStatus;
  return 'Pending Approval';
};

const purchaseRequestOverallStatus = (record) => {
  const items = Array.isArray(record.items) ? record.items : [];
  if (!items.length) return record.status || 'Pending Approval';
  const statuses = items.map((item) => purchaseRequestItemStatus(item, record.status));
  if (statuses.every((status) => status === 'Approved')) return 'Approved';
  if (statuses.every((status) => status === 'Rejected')) return 'Rejected';
  if (statuses.some((status) => status === 'Approved' || status === 'Rejected' || status === 'Partially Approved')) {
    return 'Partially Approved';
  }
  return record.status || 'Pending Approval';
};

const purchaseRequestUnit = (item) => purchaseRequestText(
  item?.unit || item?.unitName || item?.unit_name || item?.uom || item?.unitOfMeasure,
  'Nos'
);

export const generatePurchaseRequestPDF = async (input, options = {}) => {
  const records = (Array.isArray(input) ? input : [input]).filter(Boolean);
  if (!records.length) throw new Error('Select at least one Purchase Request to print.');

  const company = getStandardDocumentCompany();
  const companyName = company.companyName || getCompanyLegalName() || '';
  const logoSource = getCompanyLogoDataUri() || company.logoDataUrl || company.logoUrl || '';
  const logo = logoSource ? await loadImage(logoSource) : null;

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const W = pdf.internal.pageSize.getWidth();
  const H = pdf.internal.pageSize.getHeight();
  const M = 9;
  const contentW = W - M * 2;
  const pageRanges = [];
  const continuationDrawn = new Set();

  const itemHeaders = [
    'SL No.', 'Part Number', 'Description', 'Quantity', 'Material', 'Unit',
    'Unit Price (INR)', 'Total Price (INR)', 'Remarks', 'Status',
    'Approved Quantity', 'Rejected Quantity'
  ];
  const itemWidths = [7, 15, 31, 12, 20, 10, 16, 19, 19, 15, 14, 14];
  const itemAlign = ['center', 'left', 'left', 'right', 'left', 'center', 'right', 'right', 'left', 'center', 'center', 'center'];

  records.forEach((record, recordIndex) => {
    if (recordIndex > 0) pdf.addPage();
    const startPage = pdf.internal.getNumberOfPages();

    const drawContinuationHeader = () => {
      const pageNumber = pdf.internal.getCurrentPageInfo().pageNumber;
      if (pageNumber - startPage + 1 <= 1 || continuationDrawn.has(pageNumber)) return;
      continuationDrawn.add(pageNumber);
      pdf.setTextColor(0, 0, 0);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(7.5);
      pdf.text(`PURCHASE REQUEST  |  PR No: ${purchaseRequestSafe(purchaseRequestText(record.prNumber))}  (continued)`, M, 9);
      pdf.setDrawColor(0, 0, 0);
      pdf.setLineWidth(0.2);
      pdf.line(M, 11.5, W - M, 11.5);
    };

    pdf.setTextColor(0, 0, 0);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(14.5);
    pdf.text('PURCHASE REQUEST', W / 2, 13, { align: 'center' });

    /* ---- RFQ-style company header box ---- */
    const boxY = 18;
    const leftX = M + 3;
    const middleX = M + contentW * 0.58;
    const leftMaxW = middleX - leftX - 4;
    const middleMaxW = W - M - 3 - 26 - middleX - 2;
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7.2);
    const addressLines = company.address
      ? pdf.splitTextToSize(purchaseRequestSafe(company.address), leftMaxW)
      : [];
    const middleLines = [];
    if (company.email) {
      middleLines.push(...pdf.splitTextToSize(purchaseRequestSafe(`Email: ${company.email}`), middleMaxW));
    }
    if (company.state) middleLines.push(purchaseRequestSafe(`State: ${company.state}`));

    const gstinText = company.gstin ? purchaseRequestSafe(`GSTIN: ${company.gstin}`) : '';
    const phoneText = company.phone ? purchaseRequestSafe(`Phone: ${company.phone}`) : '';
    const leftBottom = boxY + 6.2 + 4.2 + addressLines.length * 3.1
      + (gstinText ? 3.3 : 0) + (phoneText ? 3.3 : 0) + 2;
    const middleBottom = boxY + 10.4 + middleLines.length * 3.1 + 2;

    const maxLogoW = 24;
    const maxLogoH = 15;
    let logoW = 0;
    let logoH = 0;
    if (logo?.dataUrl) {
      logoW = Math.min(maxLogoW, maxLogoH / Math.max(logo.ratio || 1, 0.01));
      logoH = logoW * (logo.ratio || 1);
    }
    const boxH = Math.max(24, leftBottom - boxY, middleBottom - boxY, logo ? logoH + 6 : 0);

    pdf.setDrawColor(0, 0, 0);
    pdf.setLineWidth(0.35);
    pdf.rect(M, boxY, contentW, boxH);

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(11.5);
    pdf.text(purchaseRequestSafe(companyName), leftX, boxY + 6.2);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7.2);
    let leftY = boxY + 10.4;
    addressLines.forEach((line) => {
      pdf.text(line, leftX, leftY);
      leftY += 3.1;
    });
    if (gstinText) {
      pdf.text(gstinText, leftX, leftY);
      leftY += 3.3;
    }
    if (phoneText) pdf.text(phoneText, leftX, leftY);

    let middleY = boxY + 10.4;
    middleLines.forEach((line) => {
      pdf.text(line, middleX, middleY);
      middleY += 3.1;
    });

    if (logo?.dataUrl) {
      const logoX = W - M - 3 - logoW;
      const logoY = boxY + (boxH - logoH) / 2;
      pdf.addImage(logo.dataUrl, 'PNG', logoX, logoY, logoW, logoH);
    }

    /* ---- Bordered request information ---- */
    const requesterName = record.requester?.name || record.requestedBy || '-';
    const requesterId = record.requester?.employeeId || record.requestedByEmployeeId || '-';
    const requestDate = formatDateDMY(record.requestDate || record.createdAt) || '-';
    const overallStatus = purchaseRequestOverallStatus(record);
    const infoY = boxY + boxH + 3.2;
    const leftW = contentW * 0.56;
    const rightW = contentW - leftW;
    const rowH = 6.4;
    const infoRowsLeft = [
      ['Vendor', record.vendorName],
      ['Department', record.department || record.requester?.department],
      ['Requested By', requesterName],
      ['Employee ID', requesterId]
    ];
    const infoRowsRight = [
      ['PR Number', record.prNumber, true],
      ['Request Date', requestDate],
      ['Overall Status', overallStatus]
    ];
    const infoH = Math.max(infoRowsLeft.length, infoRowsRight.length) * rowH;

    pdf.setDrawColor(0, 0, 0);
    pdf.setLineWidth(0.3);
    pdf.rect(M, infoY, contentW, infoH);
    pdf.line(M + leftW, infoY, M + leftW, infoY + infoH);

    const drawInfoRow = (x, y, label, value, valueX, maxW, prominent = false) => {
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(6.6);
      pdf.setTextColor(0, 0, 0);
      pdf.text(`${label}:`, x, y);
      pdf.setFont('helvetica', prominent ? 'bold' : 'normal');
      const fitted = fitLine(pdf, purchaseRequestSafe(purchaseRequestText(value)), maxW, prominent ? 9.4 : 7.6, prominent ? 6.4 : 5.4);
      pdf.text(fitted.text, valueX, y);
    };

    infoRowsLeft.forEach(([label, value], index) => {
      const baseline = infoY + index * rowH + 4.2;
      drawInfoRow(M + 2.5, baseline, label, value, M + 26, leftW - 29, false);
    });
    infoRowsRight.forEach(([label, value, prominent], index) => {
      const baseline = infoY + index * rowH + 4.2;
      drawInfoRow(M + leftW + 2.5, baseline, label, value, M + leftW + 29, rightW - 32, Boolean(prominent));
    });

    /* ---- Item table ---- */
    const items = Array.isArray(record.items) ? record.items : [];
    const itemRows = items.length
      ? items.map((item, index) => {
          const quantity = item.quantity;
          const unitPrice = item.unitPrice;
          const total = item.totalPrice !== undefined && item.totalPrice !== null
            ? item.totalPrice
            : Number(quantity || 0) * Number(unitPrice || 0);
          const status = purchaseRequestItemStatus(item, record.status);
          const approvedQty = item.approvedQty !== undefined && item.approvedQty !== null ? item.approvedQty : '-';
          const rejectedQty = item.rejectedQty !== undefined && item.rejectedQty !== null ? item.rejectedQty : '-';
          return [
            String(item.lineNumber || index + 1),
            purchaseRequestSafe(purchaseRequestText(item.partNumber)),
            purchaseRequestSafe(purchaseRequestText(item.description)),
            purchaseRequestSafe(purchaseRequestText(quantity)),
            purchaseRequestSafe(purchaseRequestText(item.materialName)),
            purchaseRequestSafe(purchaseRequestUnit(item)),
            purchaseRequestMoney(unitPrice),
            purchaseRequestMoney(total),
            purchaseRequestSafe(purchaseRequestText(item.remarks)),
            purchaseRequestSafe(status),
            purchaseRequestSafe(purchaseRequestText(approvedQty)),
            purchaseRequestSafe(purchaseRequestText(rejectedQty))
          ];
        })
      : [['-', '-', 'No items recorded.', '-', '-', '-', '-', '-', '-', '-', '-', '-']];

    const tableStartY = infoY + infoH + 4;
    autoTable(pdf, {
      startY: tableStartY,
      head: [itemHeaders],
      body: itemRows,
      theme: 'grid',
      margin: { left: M, right: M, top: 18, bottom: 16 },
      showHead: 'everyPage',
      rowPageBreak: 'avoid',
      styles: {
        font: 'helvetica',
        fontSize: 6.4,
        cellPadding: 1.2,
        lineColor: [0, 0, 0],
        lineWidth: 0.15,
        textColor: [0, 0, 0],
        valign: 'middle',
        overflow: 'linebreak'
      },
      headStyles: {
        fillColor: [219, 234, 254],
        textColor: [0, 0, 0],
        fontStyle: 'bold',
        fontSize: 6.2,
        valign: 'middle',
        minCellHeight: 8.5
      },
      columnStyles: itemWidths.reduce((acc, width, index) => {
        acc[index] = { cellWidth: width };
        return acc;
      }, {}),
      didParseCell: (data) => {
        data.cell.styles.halign = itemAlign[data.column.index] || 'left';
        if (data.section === 'head') data.cell.styles.valign = 'middle';
      },
      didDrawPage: () => drawContinuationHeader()
    });

    let cursorY = (pdf.lastAutoTable?.finalY || tableStartY) + 4.5;

    const addSectionTable = ({
      head,
      body,
      columnStyles = {},
      headAlign = ['left'],
      bodyAlign = ['left'],
      title = ''
    }) => {
      if (cursorY > H - (title ? 34 : 28)) {
        pdf.addPage();
        cursorY = 20;
      }
      if (title) {
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(8);
        pdf.setTextColor(0, 0, 0);
        pdf.text(purchaseRequestSafe(title), M, cursorY + 2.2);
        cursorY += 3.6;
      }
      autoTable(pdf, {
        startY: cursorY,
        head,
        body,
        theme: 'grid',
        margin: { left: M, right: M, top: 18, bottom: 16 },
        showHead: 'everyPage',
        rowPageBreak: 'avoid',
        styles: {
          font: 'helvetica',
          fontSize: 7.2,
          cellPadding: 1.8,
          lineColor: [0, 0, 0],
          lineWidth: 0.15,
          textColor: [0, 0, 0],
          valign: 'top',
          overflow: 'linebreak'
        },
        headStyles: {
          fillColor: [241, 245, 249],
          textColor: [0, 0, 0],
          fontStyle: 'bold',
          fontSize: 7.2,
          valign: 'middle'
        },
        columnStyles,
        didParseCell: (data) => {
          if (data.section === 'head') {
            data.cell.styles.halign = headAlign[data.column.index] || 'left';
          } else {
            data.cell.styles.halign = bodyAlign[data.column.index] || 'left';
          }
        },
        didDrawPage: () => drawContinuationHeader()
      });
      cursorY = (pdf.lastAutoTable?.finalY || cursorY) + 4.5;
    };

    const remarks = String(record.remarks || '').trim();
    if (remarks) {
      addSectionTable({
        head: [['Purchase Request Remarks']],
        body: [[purchaseRequestSafe(remarks)]]
      });
    }

    const notes = String(record.notes || '').trim();
    if (notes) {
      addSectionTable({
        head: [['Notes']],
        body: [[purchaseRequestSafe(notes)]]
      });
    }

    const additionalLines = [];
    if (String(record.rejectionReason || '').trim()) {
      additionalLines.push(`Rejection Reason: ${String(record.rejectionReason).trim()}`);
    }
    if (Array.isArray(record.customFields)) {
      record.customFields.forEach((field) => {
        const name = String(field?.name || '').trim();
        if (!name) return;
        const value = String(field?.value ?? '').trim();
        additionalLines.push(`${name}: ${value || '-'}`);
      });
    }
    if (Array.isArray(record.attachments) && record.attachments.length) {
      const names = record.attachments
        .map((attachment) => String(attachment?.fileName || attachment?.name || '').trim())
        .filter(Boolean);
      if (names.length) additionalLines.push(`Attachments: ${names.join(', ')}`);
    }
    if (additionalLines.length) {
      addSectionTable({
        head: [['Additional Information']],
        body: additionalLines.map((line) => [purchaseRequestSafe(line)])
      });
    }

    const history = Array.isArray(record.approvalHistory) ? record.approvalHistory : [];
    const approvalRows = [];
    items.forEach((item, index) => {
      const lineNumber = item.lineNumber || index + 1;
      const matchingHistory = history.filter((entry) => (
        (entry?.itemId && item.id && entry.itemId === item.id)
        || (!entry?.itemId && Number(entry?.lineNumber) === Number(lineNumber))
      ));
      const latest = matchingHistory.length ? matchingHistory[matchingHistory.length - 1] : null;
      const resolvedStatus = purchaseRequestItemStatus(item, record.status);
      const itemStatus = item.status || latest?.status || resolvedStatus;
      const approvedQty = item.approvedQty ?? latest?.approvedQty;
      const rejectedQty = item.rejectedQty ?? latest?.rejectedQty;
      const reason = item.decisionReason || item.reason || latest?.reason || '';
      const decisionNotes = item.decisionNotes || item.notes || latest?.notes || '';
      const decidedBy = item.decidedBy || item.approvedBy || item.rejectedBy
        || latest?.decidedBy || latest?.actor || '';
      const decidedAt = item.decidedAt || item.approvedAt || item.rejectedAt
        || latest?.decidedAt || latest?.createdAt || '';
      const explicitDecision = Boolean(
        (item.status && item.status !== 'Pending Approval')
        || item.decisionReason || item.reason || item.decidedBy || item.decidedAt
        || item.approvedBy || item.rejectedBy || item.approvedAt || item.rejectedAt
        || (item.approvedQty !== undefined && item.approvedQty !== null)
        || (item.rejectedQty !== undefined && item.rejectedQty !== null)
        || latest
      );
      if (!explicitDecision && resolvedStatus === 'Pending Approval') return;
      if (itemStatus === 'Pending Approval' && !explicitDecision) return;
      const reasonNotes = [
        reason ? `Reason: ${reason}` : '',
        decisionNotes ? `Notes: ${decisionNotes}` : ''
      ].filter(Boolean).join('\n') || '-';
      const recorded = [
        decidedBy ? `By: ${decidedBy}` : '',
        decidedAt ? `Date: ${formatDateTimeDMY(decidedAt)}` : ''
      ].filter(Boolean).join('\n') || '-';
      approvalRows.push([
        purchaseRequestSafe(`${lineNumber}. ${purchaseRequestText(item.partNumber)}${item.materialName ? ` - ${item.materialName}` : ''}`),
        purchaseRequestSafe(itemStatus),
        approvedQty !== undefined && approvedQty !== null ? purchaseRequestSafe(approvedQty) : '-',
        rejectedQty !== undefined && rejectedQty !== null ? purchaseRequestSafe(rejectedQty) : '-',
        purchaseRequestSafe(reasonNotes),
        purchaseRequestSafe(recorded)
      ]);
    });

    if (approvalRows.length) {
      addSectionTable({
        title: 'Approval / Rejection Details',
        head: [['Item', 'Status', 'Approved Qty', 'Rejected Qty', 'Reason / Notes', 'Recorded By & Date']],
        body: approvalRows,
        columnStyles: {
          0: { cellWidth: 36 },
          1: { cellWidth: 20 },
          2: { cellWidth: 18 },
          3: { cellWidth: 18 },
          4: { cellWidth: 56 },
          5: { cellWidth: 44 }
        },
        headAlign: ['left', 'left', 'center', 'center', 'left', 'left'],
        bodyAlign: ['left', 'left', 'center', 'center', 'left', 'left']
      });
    }

    pageRanges.push({ startPage, endPage: pdf.internal.getNumberOfPages() });
  });

  /* ---- Exact attribution and page numbering on every page of each document ---- */
  for (const { startPage, endPage } of pageRanges) {
    const pageCount = endPage - startPage + 1;
    for (let page = startPage; page <= endPage; page += 1) {
      pdf.setPage(page);
      const localPage = page - startPage + 1;
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7);
      pdf.setTextColor(0, 0, 0);
      pdf.text(ERP_REPORT_FOOTER, M, H - 5);
      pdf.text(`Page ${localPage} of ${pageCount}`, W - M, H - 5, { align: 'right' });
    }
  }

  if (options.print || options.autoPrint) pdf.autoPrint();
  const pdfBlob = pdf.output('blob');
  if (options.blob) return pdfBlob;
  if (options.returnBase64) return pdf.output('datauristring').split(',')[1];

  const fileName = records.length === 1
    ? `PurchaseRequest-${String(records[0].prNumber || 'Request').replace(/[\\/:*?"<>|]+/g, '-')}.pdf`
    : `PurchaseRequests-${records.length}.pdf`;
  const pdfUrl = URL.createObjectURL(pdfBlob);
  if (options.print) {
    const printWindow = window.open(pdfUrl, '_blank');
    if (!printWindow) window.location.href = pdfUrl;
    window.setTimeout(() => URL.revokeObjectURL(pdfUrl), 60000);
    return;
  }

  const link = document.createElement('a');
  link.href = pdfUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(pdfUrl), 60000);
};

/* ============================================================================
   GENERIC REGISTER / REPORT PDF � any ERP report (AP, AR, sales, purchase, etc.)
   ========================================================================== */

/** Split `availWidth` between columns based on measured header/body content.
 *  Every column is at least as wide as its longest single word (so text never
 *  breaks mid-word) and the leftover space is shared in proportion to how much
 *  content each column actually holds. The returned widths always sum to
 *  `availWidth`, which keeps the table flush against both margins. */
const measureColumnWidths = (pdf, {
  headers,
  bodyRows = [],
  footerRow = [],
  availWidth,
  fontSize = 8.5,
  headerFontSize = 8.5,
  pad = 3.6
}) => {
  const count = headers.length;
  if (!count || availWidth <= 0) return [];
  const sample = bodyRows.slice(0, 60);
  const desired = [];
  const minimums = [];

  for (let i = 0; i < count; i += 1) {
    const header = String(headers[i] ?? '');
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(headerFontSize);
    let widest = pdf.getTextWidth(header);
    let longestWord = header.split(/\s+/).filter(Boolean)
      .reduce((max, word) => Math.max(max, pdf.getTextWidth(word)), 0);

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(fontSize);
    const values = sample.map((row) => String(row[i] ?? '')).filter(Boolean);
    const footerText = String(footerRow[i] ?? '');
    if (footerText) values.push(footerText);
    for (const value of values) {
      widest = Math.max(widest, Math.min(pdf.getTextWidth(value), availWidth * 0.4));
      longestWord = Math.max(longestWord, value.split(/\s+/).filter(Boolean)
        .reduce((max, word) => Math.max(max, pdf.getTextWidth(word)), 0));
    }

    desired.push(Math.max(widest + pad, 9));
    // Never size a column below its longest single word unless the words
    // genuinely cannot fit side by side (scaled down below in that case).
    minimums.push(longestWord + pad);
  }

  const minTotal = minimums.reduce((sum, width) => sum + width, 0);
  const scale = minTotal > availWidth ? availWidth / minTotal : 1;
  const mins = minimums.map((width) => width * scale);
  const widths = [...mins];
  let remaining = availWidth - mins.reduce((sum, width) => sum + width, 0);
  for (let pass = 0; pass < 8 && remaining > 0.01; pass += 1) {
    const headroom = desired.map((value, i) => Math.max(0, value - widths[i]));
    const totalHeadroom = headroom.reduce((sum, value) => sum + value, 0);
    if (totalHeadroom <= 0.01) break;
    const shareWidth = Math.min(remaining, totalHeadroom);
    headroom.forEach((value, i) => { widths[i] += (shareWidth * value) / totalHeadroom; });
    remaining -= shareWidth;
  }
  if (remaining > 0.01) {
    widths.forEach((width, i) => { widths[i] = width + remaining / count; });
  }
  const drift = availWidth - widths.reduce((sum, width) => sum + width, 0);
  const widestIndex = widths.indexOf(Math.max(...widths));
  widths[widestIndex] += drift;
  return widths;
};

export const generateRegisterPDF = async ({
  title = 'Report',
  subTitle = '',
  period = '',
  companyName = getCompanyLegalName(),
  company = {},
  logoUrl = '',
  filters = [],
  generatedBy = 'User',
  showPreparedBy = true,
  showReportMeta = true,
  footerText = ERP_REPORT_FOOTER,
  showPageNumber = true,
  titleAlign = 'left',
  reportModule = 'Reports',
  columns = [],
  rows = [],
  footer = [],
  summaryTables = [],
  filename = 'Report',
  landscape,
  options = {}
}) => {
  try {
    // Wide registers (more than 8 columns) render unreadably in portrait A4,
    // so they switch to landscape unless the caller forces an orientation.
    const useLandscape = landscape === true || (landscape !== false && columns.length > 8);
    const pdf = new jsPDF({ orientation: useLandscape ? 'landscape' : 'portrait', unit: 'mm', format: 'a4' });
    const W = pdf.internal.pageSize.getWidth();
    const H = pdf.internal.pageSize.getHeight();
    const M = 10;
    const contentW = W - M * 2;

    // Standard PDF fonts cannot encode '₹' - jsPDF maps it to a stray glyph
    // and letter-spaces the rest of the run, so spell the currency out.
    const currencySafe = (value) => (typeof value === 'string' ? value.replace(/₹/g, 'INR') : value);
    title = currencySafe(title);
    subTitle = currencySafe(subTitle);
    period = currencySafe(period);
    filters = filters.map(currencySafe);
    columns = columns.map((column) => ({ ...column, header: currencySafe(column.header) }));
    rows = rows.map((row) => row.map(currencySafe));
    footer = footer.map(currencySafe);

    const profile = { companyName, ...company };
    const logoSource = getCompanyLogoDataUri() || profile.logoDataUrl || logoUrl || profile.logoUrl;
    let logoData = null;
    if (logoSource && /^data:image\//i.test(logoSource)) {
      logoData = logoSource;
    } else if (logoSource) {
      try {
        const response = await fetch(logoSource);
        if (response.ok) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          let binary = '';
          bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
          logoData = `data:image/png;base64,${btoa(binary)}`;
        }
      } catch { /* Report export remains available when a logo cannot be loaded. */ }
    }

    // Keep the reporting date/period on its own centered line above every report
    // table; non-date context and other metadata remain left aligned beneath it.
    const isDatePeriod = /^\s*(?:period|report date|date|as of)\s*:/i.test(period);
    const periodContext = period && !isDatePeriod ? period : '';
    const now = new Date();
    const generatedDate = `Report date: ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const centeredDateText = isDatePeriod ? period : generatedDate;
    const metaText = showReportMeta
      ? [reportModule, periodContext, ...filters, showPreparedBy && generatedBy ? `Prepared by: ${generatedBy}` : ''].filter(Boolean).join(' | ')
      : periodContext;
    const subLineHeight = 3.4;   // 8pt helvetica line height in mm
    const metaLineHeight = 3.2;  // 7.5pt helvetica line height in mm
    const subLines = subTitle ? pdf.splitTextToSize(subTitle, contentW).length : 0;
    const metaLines = metaText ? pdf.splitTextToSize(metaText, contentW).length : 0;
    const dateLines = centeredDateText ? pdf.splitTextToSize(centeredDateText, contentW).length : 0;
    const dateY = subLines ? 36 + subLines * subLineHeight + 1.5 : 36;
    const metaY = dateLines ? dateY + dateLines * metaLineHeight + 1.5 : dateY;
    const tableY = Math.max(42, (metaLines ? metaY + metaLines * metaLineHeight + 4
      : dateLines ? dateY + dateLines * metaLineHeight + 4
        : subLines ? 36 + subLines * subLineHeight + 4 : 42));

    const drawHeader = (pageNumber) => {
      if (logoData) pdf.addImage(logoData, 'PNG', M, 7, 22, 13);
      const textX = logoData ? M + 26 : M;
      pdf.setTextColor(30, 58, 95);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(12);
      pdf.text(profile.companyName || getCompanyLegalName(), textX, 12);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7.5);
      const details = [profile.address, profile.phone && `Phone: ${profile.phone}`, profile.email, profile.website,
        profile.gstin && `GSTIN: ${profile.gstin}`, profile.pan && `PAN: ${profile.pan}`].filter(Boolean).join(' | ');
      const detailLines = pdf.splitTextToSize(details || 'Company details not configured', W - textX - M);
      pdf.text(detailLines.slice(0, 2), textX, 16);
      pdf.setDrawColor(30, 58, 95);
      pdf.setLineWidth(0.5);
      pdf.line(M, 24, W - M, 24);
      pdf.setTextColor(0, 0, 0);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(12);
      pdf.text(title, titleAlign === 'center' ? W / 2 : M, 31, { align: titleAlign === 'center' ? 'center' : 'left' });
      if (subTitle) {
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(8);
        pdf.text(pdf.splitTextToSize(subTitle, contentW), M, 36);
      }
      if (centeredDateText) {
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(7.5);
        pdf.text(pdf.splitTextToSize(centeredDateText, contentW), W / 2, dateY, { align: 'center' });
      }
      if (metaText) {
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(7.5);
        pdf.text(pdf.splitTextToSize(metaText, contentW), M, metaY);
      }
    };

    pdf.setFillColor(255, 255, 255);
    pdf.setTextColor(0, 0, 0);

    // Measure content and allocate the page width so no column is squeezed
    // into mid-word breaks (callers may still pin explicit widths).
    const explicitWidths = columns.map((column) => (Number(column.width) > 0 ? Number(column.width) : 0));
    const fixedTotal = explicitWidths.reduce((sum, width) => sum + width, 0);
    const flexibleIndexes = columns.map((_, index) => index).filter((index) => !explicitWidths[index]);
    const flexibleWidth = Math.max(contentW - fixedTotal, flexibleIndexes.length * 9);
    const measuredWidths = measureColumnWidths(pdf, {
      headers: flexibleIndexes.map((index) => columns[index].header),
      bodyRows: rows.map((row) => flexibleIndexes.map((index) => row[index])),
      footerRow: flexibleIndexes.map((index) => footer[index]),
      availWidth: flexibleWidth
    });
    const columnWidths = explicitWidths.slice();
    flexibleIndexes.forEach((columnIndex, position) => {
      columnWidths[columnIndex] = measuredWidths[position] || flexibleWidth / Math.max(flexibleIndexes.length, 1);
    });

    autoTable(pdf, {
      startY: tableY,
      head: [columns.map((c) => c.header)],
      body: rows,
      foot: footer.length ? [footer] : undefined,
      theme: 'grid',
      margin: { left: M, right: M, top: tableY, bottom: 16 },
      rowPageBreak: 'avoid',
      styles: {
        font: 'helvetica',
        fontSize: 8.5,
        cellPadding: 1.6,
        lineColor: [0, 0, 0],
        lineWidth: 0.15,
        textColor: [0, 0, 0],
        valign: 'middle',
        overflow: 'linebreak'
      },
      headStyles: {
        fillColor: [209, 213, 219],
        textColor: [15, 23, 42],
        fontStyle: 'bold',
        fontSize: 8.5,
        halign: 'center',
        minCellHeight: 7
      },
      footStyles: {
        fillColor: [226, 232, 240],
        textColor: [15, 23, 42],
        fontStyle: 'bold',
        fontSize: 8.5,
        minCellHeight: 7
      },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      columnStyles: columns.reduce((acc, c, i) => {
        acc[i] = { halign: c.align || 'left', cellWidth: columnWidths[i] || 'auto', valign: 'middle' };
        return acc;
      }, {}),
      didParseCell: (data) => {
        const column = columns[data.column.index];
        if (data.section === 'head') {
          data.cell.styles.halign = 'center';
        } else if (column?.align) {
          // columnStyles only reach body cells, so totals need it here too.
          data.cell.styles.halign = column.align;
        }
        if (data.section !== 'body' && columnWidths[data.column.index]) {
          data.cell.styles.cellWidth = columnWidths[data.column.index];
        }
      },
      showHead: 'everyPage',
      showFoot: 'everyPage',
      didDrawPage: (data) => {
        drawHeader(data.pageNumber);
      }
    });

    for (const summary of summaryTables) {
      if (!summary?.columns?.length || !summary.rows?.length) continue;
      let summaryY = (pdf.lastAutoTable?.finalY || tableY) + 8;
      // Push overflowing summaries to a fresh page instead of cramming them
      // against the bottom edge (the title used to be orphaned that way).
      if (summaryY > H - 45) {
        pdf.addPage();
        summaryY = tableY;
      }
      const summaryBody = summary.rows.map((row) => summary.columns.map((column) => currencySafe(String(row[column.key] ?? ''))));
      const summaryWidths = measureColumnWidths(pdf, {
        headers: summary.columns.map((column) => currencySafe(column.header ?? column.label)),
        bodyRows: summaryBody,
        availWidth: contentW,
        fontSize: 8,
        pad: 3.4
      });
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(10);
      pdf.text(currencySafe(summary.title) || 'Filtered Summary', M, summaryY);
      autoTable(pdf, {
        startY: summaryY + 3,
        head: [summary.columns.map((column) => currencySafe(column.header ?? column.label))],
        body: summaryBody,
        theme: 'grid',
        margin: { left: M, right: M, top: tableY, bottom: 16 },
        rowPageBreak: 'avoid',
        styles: {
          font: 'helvetica',
          fontSize: 8,
          cellPadding: 1.5,
          lineColor: [0, 0, 0],
          lineWidth: 0.15,
          textColor: [0, 0, 0],
          valign: 'middle',
          overflow: 'linebreak'
        },
        headStyles: {
          fillColor: [209, 213, 219],
          textColor: [15, 23, 42],
          fontStyle: 'bold',
          halign: 'center',
          minCellHeight: 6.5
        },
        alternateRowStyles: { fillColor: [248, 250, 252] },
        columnStyles: summary.columns.reduce((acc, column, index) => {
          acc[index] = { cellWidth: summaryWidths[index] || 'auto', halign: 'left' };
          return acc;
        }, {}),
        didParseCell: (data) => {
          if (data.section !== 'body' && summaryWidths[data.column.index]) {
            data.cell.styles.cellWidth = summaryWidths[data.column.index];
          }
        },
        didDrawPage: (data) => drawHeader(data.pageNumber)
      });
    }

    const pages = pdf.internal.getNumberOfPages();
    for (let i = 1; i <= pages; i += 1) {
      pdf.setPage(i);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7.5);
      pdf.setTextColor(71, 85, 105);
      pdf.text(footerText, M, H - 6);
      if (showPageNumber) pdf.text(`Page ${i} of ${pages}`, W - M, H - 6, { align: 'right' });
    }

    if (options.returnBase64) {
      return pdf.output('datauristring').split(',')[1];
    }
    if (options.print) {
      pdf.autoPrint();
      window.open(pdf.output('bloburl'), '_blank');
      return;
    }
    pdf.save(filename + '.pdf');
  } catch (error) {
    console.error('Error generating report PDF:', error);
    alert('Error generating report PDF. Check console for details.');
  }
};

export const generateRouteCardPDF = async (jc, options = {}) => {
  try {
    const data = normalizeRouteCard(jc);
    const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    const W = pdf.internal.pageSize.getWidth();
    const H = pdf.internal.pageSize.getHeight();
    const M = 7;
    const contentW = W - M * 2;
    const BLACK = [0, 0, 0];

    const setPen = (w = 0.2) => {
      pdf.setDrawColor(...BLACK);
      pdf.setLineWidth(w);
    };
    const print = (txt) => {
      if (txt === null || txt === undefined || txt === '') return '-';
      return String(txt);
    };

    let y = M;

    const headerH = 30;
    const logoW = 44;
    const logo = await loadImage(getCompanyLogoDataUri() || logoUrl);

    setPen(0.4);
    pdf.rect(M, y, contentW, headerH, 'S');
    const logoColW = contentW * 0.2;
    const infoColW = contentW * 0.26;
    pdf.line(M + logoColW, y, M + logoColW, y + headerH);
    pdf.line(M + contentW - infoColW, y, M + contentW - infoColW, y + headerH);

    if (logo && logo.dataUrl) {
      const logoH = Math.min(headerH - 6, logoW * logo.ratio);
      const logoX = M + (logoColW - logoW) / 2;
      const logoY = y + (headerH - logoH) / 2;
      try {
        pdf.addImage(logo.dataUrl, 'PNG', logoX, logoY, logoW, logoH);
      } catch {
        void 0;
      }
    }

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(22);
    const title = 'JOB CARD';
    const titleW = pdf.getTextWidth(title);
    pdf.text(title, M + logoColW + (contentW - logoColW - infoColW) / 2 - titleW / 2, y + headerH / 2 + 4);

    const infoX = M + contentW - infoColW;
    const labelX = infoX + 4;
    const valueRight = M + contentW - 4;
    const headerRows = [
      ['Doc No:', print(data.docNo)],
      ['Rev No:', print(data.revNo)],
      ['Date:', formatDateDMY(data.docDate) || '-']
    ];
    headerRows.forEach(([label, value], index) => {
      const rowY = y + 8 + index * 7;
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(9.5);
      pdf.text(label, labelX, rowY);

      // Keep values right-aligned within the information panel. Long legacy
      // document numbers are reduced to fit the available value column.
      const valueX = labelX + 22;
      const maxValueWidth = valueRight - valueX;
      let valueFontSize = 9.5;
      pdf.setFont('helvetica', 'normal');
      while (valueFontSize > 6.5 && pdf.getTextWidth(value) > maxValueWidth) {
        valueFontSize -= 0.5;
        pdf.setFontSize(valueFontSize);
      }
      pdf.text(value, valueRight, rowY, { align: 'right' });
    });

    y += headerH;

    const drawInfoRow = (cells) => {
      const cellH = 12;
      const cellW = contentW / cells.length;
      cells.forEach((cell, i) => {
        const cx = M + i * cellW;
        setPen(0.25);
        pdf.rect(cx, y, cellW, cellH, 'S');
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(7.8);
        pdf.text(cell.label, cx + 2, y + 4.4);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(10);
        pdf.text(print(cell.value), cx + 2, y + 9.8);
      });
      y += cellH;
    };

    drawInfoRow([
      { label: 'PO NO', value: data.poNo },
      { label: 'PART NAME', value: data.partName },
      { label: 'DRAWING REV', value: data.drawingRev },
      { label: 'CUSTOMER', value: data.customer }
    ]);

    drawInfoRow([
      { label: 'INV NO', value: data.invNo },
      { label: 'PART NUMBER', value: data.partNumber },
      { label: 'LOT QTY', value: data.lotQty },
      { label: 'MATERIAL', value: data.material }
    ]);

    const certH = 9;
    setPen(0.25);
    pdf.rect(M, y, contentW, certH, 'S');
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(8.4);
    const certLabel = 'MATERIAL TEST CERTIFICATE NO- ';
    pdf.text(certLabel, M + 2, y + 5.6);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(10);
    const labelW = pdf.getTextWidth(certLabel);
    pdf.text(print(data.materialCertNo), M + 2 + labelW, y + 5.6);
    y += certH + 2;

    const body = (data.processes || []).map((p) => [
      print(p.process),
      print(machineDisplay(p.machineId || p.machineName || p.machineNo)),
      print(p.inputQty),
      print(p.outputQty),
      print(p.reworkQty),
      print(p.rejectQty),
      print(formatDateTimeDMY(p.startTime)),
      print(formatDateTimeDMY(p.endTime)),
      print(p.operator),
      print(p.status || 'Pending')
    ]);
    if (body.length === 0) body.push(new Array(10).fill('-'));

    autoTable(pdf, {
      startY: y,
      head: [[
        'Process', 'Machine Name', 'Input QTY', 'Output QTY', 'Rework QTY',
        'Reject QTY', 'Start Date & Time', 'End Date & Time', 'Operator / Inspector', 'Status'
      ]],
      body,
      theme: 'grid',
      margin: { left: M, right: M, top: M, bottom: 10 },
      styles: {
        font: 'helvetica',
        fontSize: 9,
        cellPadding: 1.5,
        lineColor: BLACK,
        lineWidth: 0.18,
        textColor: BLACK,
        halign: 'center',
        valign: 'middle',
        overflow: 'linebreak'
      },
      headStyles: {
        fillColor: [255, 255, 255],
        textColor: BLACK,
        fontStyle: 'bold',
        fontSize: 8.6,
        halign: 'center',
        lineColor: BLACK,
        lineWidth: 0.25,
        minCellHeight: 9
      },
      bodyStyles: {
        fillColor: [255, 255, 255],
        lineColor: BLACK,
        lineWidth: 0.18,
        minCellHeight: 7.5
      },
      columnStyles: {
        0: { cellWidth: 44, halign: 'left' },
        1: { cellWidth: 26 },
        2: { cellWidth: 23 },
        3: { cellWidth: 23 },
        4: { cellWidth: 23 },
        5: { cellWidth: 23 },
        6: { cellWidth: 27 },
        7: { cellWidth: 27 },
        8: { cellWidth: 44 },
        9: { cellWidth: 23 }
      },
      showHead: 'everyPage',
      rowPageBreak: 'avoid'
    });

    const pages = pdf.internal.getNumberOfPages();
    for (let i = 1; i <= pages; i += 1) {
      pdf.setPage(i);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7.5);
      pdf.text(`${getCompanyLegalName()} - Job Card`, M, H - 6);
      pdf.text(`Page ${i} of ${pages}`, W - M, H - 6, { align: 'right' });
    }

    addVyavasthaFooter(pdf);

    const docTitle = `RouteCard-${data.jobCardNumber || data.poNo || 'Document'}`;

    if (options.returnBase64) {
      return pdf.output('datauristring').split(',')[1];
    }

    if (options.print) {
      pdf.autoPrint();
      window.open(pdf.output('bloburl'), '_blank');
      return;
    }

    pdf.save(docTitle + '.pdf');
  } catch (error) {
    console.error('Error generating Job Card PDF:', error);
    alert('Error generating Job Card PDF. Check console for details.');
  }
};

/* ============================================================================
   DEBIT NOTE PDF — vendor credit claim for material rejected at Quality Check
   ========================================================================== */

const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(2) : '0.00';
};

export const generateDebitNotePDF = async (note, options = {}) => {
  try {
    const company = getStandardDocumentCompany();
    const cname = company.companyName || getCompanyLegalName();
    const caddr = company.address || '';
    const cphone = company.phone || '';
    const cemail = company.email || '';
    const cgstin = company.gstin || '';

    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const W = pdf.internal.pageSize.getWidth();
    const H = pdf.internal.pageSize.getHeight();
    const M = 14;

    /* ---- shared company header and document title ---- */
    const header = await drawStandardDocumentHeader(pdf, company, 'DEBIT NOTE',
      `${note.debitNoteNumber || 'Draft'}${note.debitNoteDate ? ` | ${note.debitNoteDate}` : ''}`,
      'Debit Note', note.createdBy || '');
    let y = header.y;

    /* ---- issue status ---- */
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    pdf.text(
      `Status: ${note.status || 'Draft'}${note.status === 'Draft' ? '  —  NOT YET ISSUED TO VENDOR' : ''}`,
      W / 2,
      y,
      { align: 'center' }
    );
    y += 7;

    /* ---- vendor (left) + document meta (right) ---- */
    pdf.setFontSize(9.5);
    pdf.text('To,', M, y);
    y += 5;
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(11);
    pdf.text(note.vendor || '-', M, y);
    y += 5;
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    if (note.vendorGstNumber) {
      pdf.text(`GSTIN: ${note.vendorGstNumber}`, M, y);
      y += 4;
    }
    if (note.vendorAddress) {
      const vLines = pdf.splitTextToSize(note.vendorAddress, 92);
      pdf.text(vLines, M, y);
      y += vLines.length * 4;
    }

    /* Draws a `label   value` row inside a fixed-width column block. The value
       font shrinks (and only then truncates) so a long value can never run
       into its own label, and values stay aligned down the column. */
    const kvRow = (x, rowY, w, label, value, opt = {}) => {
      const size = opt.size || 8.5;
      const labelW = opt.labelW || w * 0.46;
      const gap = 1.6;
      const valueW = w - labelW - gap;
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(size);
      pdf.text(String(label), x, rowY);
      let val = value === undefined || value === null || value === '' ? '-' : String(value);
      pdf.setFont('helvetica', 'normal');
      let s = size;
      while (s > 5 && pdf.getTextWidth(val) > valueW) s -= 0.25;
      if (pdf.getTextWidth(val) > valueW) {
        while (val.length > 1 && pdf.getTextWidth(`${val}...`) > valueW) val = val.slice(0, -1);
        val = `${val}...`;
      }
      pdf.setFontSize(s);
      if (opt.align === 'right') pdf.text(val, x + w, rowY, { align: 'right' });
      else pdf.text(val, x + labelW + gap, rowY);
      pdf.setFontSize(size);
    };

    const metaW = 66;
    const metaX = W - M - metaW;
    let my = y - 5;
    const meta = [
      ['Debit Note No:', note.debitNoteNumber],
      ['Debit Note Date:', note.debitNoteDate],
      ['Against Invoice:', note.invoiceNumber],
      ['Invoice Date:', note.invoiceDate],
      ['PO No:', note.poNumber],
      ['Receipt No:', note.receiptNumber],
      ['QC No:', note.qcNumber],
      ['Rejection Report:', note.rejectionNumber],
      ['Indent No:', note.indentNumber],
      ['SO No:', note.soNumber],
      ['Project:', note.projectId]
    ];
    meta.forEach(([label, value]) => {
      kvRow(metaX, my, metaW, label, value, { size: 8.5, labelW: 30 });
      my += 4.4;
    });

    y = Math.max(y + 6, my + 4);

    /* ---- reason block ---- */
    const reasonText = (note.qualityRemarks || note.remarks || '').trim();
    if (reasonText) {
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(9);
      pdf.text('Reason for debit:', M, y);
      pdf.setFont('helvetica', 'normal');
      const rLines = pdf.splitTextToSize(reasonText, W - 2 * M - 34);
      pdf.text(rLines, M + 34, y);
      y += rLines.length * 4 + 4;
    }

    /* ---- items table ---- */
    autoTable(pdf, {
      startY: y,
      head: [['Sl', 'Material / HSN', 'Rejected Qty', 'Debit Qty', 'Unit', 'Rate', 'Taxable Amt', 'GST', 'GST Amt', 'Total']],
      body: (note.items || []).map((it, i) => [
        String(i + 1),
        `${it.materialName || '-'}${it.hsnSac ? `\nHSN: ${it.hsnSac}` : ''}${it.reason ? `\nReason: ${it.reason}` : ''}`,
        Number(it.rejectedQty || 0).toFixed(3).replace(/\.000$/, ''),
        Number(it.debitQty || 0).toFixed(3).replace(/\.000$/, ''),
        it.unit || '',
        money(it.unitPrice),
        money(it.amount),
        `${Number(it.gstPercent || 0).toFixed(2).replace(/\.00$/, '')}%`,
        money(it.gstAmount),
        money(it.lineTotal)
      ]),
      theme: 'grid',
      margin: { left: M, right: M, top: 10, bottom: 18 },
      styles: {
        font: 'helvetica',
        fontSize: 7.6,
        cellPadding: 1.6,
        lineColor: [0, 0, 0],
        lineWidth: 0.15,
        textColor: [0, 0, 0],
        valign: 'middle',
        overflow: 'linebreak'
      },
      headStyles: { fillColor: [241, 245, 249], textColor: [15, 23, 42], fontStyle: 'bold', halign: 'center' },
      columnStyles: {
        0: { cellWidth: 9, halign: 'center' },
        1: { cellWidth: 34 },
        2: { halign: 'right' },
        3: { halign: 'right' },
        4: { cellWidth: 11, halign: 'center' },
        5: { halign: 'right' },
        6: { halign: 'right' },
        7: { halign: 'center' },
        8: { halign: 'right' },
        9: { halign: 'right' }
      },
      showHead: 'everyPage',
      rowPageBreak: 'avoid',
      margin: { left: M, right: M, top: 52, bottom: 18 },
      didDrawPage: ({ pageNumber }) => {
        if (pdf.internal.getCurrentPageInfo().pageNumber > 1) { header.draw(); return; }
        if (pageNumber > 1) {
          pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8); pdf.setTextColor(51, 65, 85);
          pdf.text(`${cname}  ·  DEBIT NOTE ${note.debitNoteNumber || ''}`, M, 12);
          pdf.setDrawColor(203, 213, 225); pdf.line(M, 16, W - M, 16);
        }
      }
    });

    /* ---- totals ---- */
    let ty = (pdf.lastAutoTable?.finalY || y) + 7;
    if (ty > H - 65) {
      pdf.addPage();
      header.draw();
      ty = 52;
    }
    const totalW = 62;
    const totalX = W - M - totalW;
    const totalRows = [
      ['Taxable Amount', money(note.subtotal)],
      ['CGST', money(note.cgst)],
      ['SGST', money(note.sgst)],
      ['Total GST', money(note.totalGST)]
    ];
    totalRows.forEach(([label, value]) => {
      kvRow(totalX, ty, totalW, label, value, { size: 8.5, labelW: 32, align: 'right' });
      ty += 4.4;
    });

    pdf.setDrawColor(0, 0, 0);
    pdf.setLineWidth(0.4);
    pdf.line(totalX, ty, W - M, ty);
    ty += 5;
    kvRow(totalX, ty, totalW, 'Total Debit Value', `INR ${money(note.grandTotal)}`, {
      size: 10, labelW: 32, align: 'right'
    });
    ty += 6;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    const words = pdf.splitTextToSize(note.amountInWords || '', W - 2 * M);
    pdf.text(words, M, ty);
    ty += words.length * 4 + 4;

    if (note.remarks) {
      pdf.setFont('helvetica', 'bold');
      pdf.text('Remarks:', M, ty);
      pdf.setFont('helvetica', 'normal');
      const remLines = pdf.splitTextToSize(note.remarks, W - 2 * M - 24);
      pdf.text(remLines, M + 24, ty);
      ty += remLines.length * 4 + 3;
    }

    const historyEntries = Array.isArray(note.history) ? note.history : [];
    if (historyEntries.length) {
      if (ty > H - 48) { pdf.addPage(); header.draw(); ty = 52; }
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(8.5);
      pdf.text('Approval / Activity History', M, ty);
      ty += 4;
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7.5);
      historyEntries.forEach((entry) => {
        const line = [entry.action, entry.name || entry.userName || entry.username, entry.at, entry.details].filter(Boolean).join(' · ');
        const lines = pdf.splitTextToSize(line, W - 2 * M);
        if (ty + lines.length * 3.5 > H - 22) { pdf.addPage(); header.draw(); ty = 52; }
        pdf.text(lines, M, ty);
        ty += lines.length * 3.5 + 1;
      });
    }

    /* ---- signature ---- */
    if (ty > H - 42) { pdf.addPage(); header.draw(); ty = 52; }
    const sigY = Math.max(ty + 6, H - 32);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(9);
    pdf.text(`For ${cname}`, W - M, sigY, { align: 'right' });
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    if (note.issuedBy) pdf.text(`Issued by: ${note.issuedBy}`, W - M, sigY + 10, { align: 'right' });
    if (note.adminApprovedBy || note.adminApprovedAt) {
      pdf.text(`Approved by: ${[note.adminApprovedBy, note.adminApprovedAt].filter(Boolean).join(' · ')}`, W - M, sigY + 15, { align: 'right' });
    }
    pdf.setFontSize(8);
    pdf.text(`Prepared by: ${note.createdBy || '-'}`, M, sigY + 6);
    pdf.text(`Generated on: ${new Date().toLocaleString('en-IN')}`, M, sigY + 10);

    /* ---- footer on every page ---- */
    addStandardDocumentFooters(pdf, cname, `Debit Note ${note.debitNoteNumber || ''}`);
    addVyavasthaFooter(pdf);

    if (options.returnBase64) {
      return pdf.output('datauristring').split(',')[1];
    }
    if (options.print) {
      pdf.autoPrint();
      window.open(pdf.output('bloburl'), '_blank');
      return;
    }

    pdf.save(`DebitNote-${note.debitNoteNumber || 'Draft'}.pdf`);
  } catch (error) {
    console.error('Error generating Debit Note PDF:', error);
    alert('Error generating Debit Note PDF. Check console for details.');
  }
};

const formatPurchaseIndentDateTime = (value) => {
  if (!value) return '';
  const formatted = formatDateTimeDMY(value);
  const isoMatch = formatted.match(/^(\d{2}-\d{2}-\d{4})\s+(\d{1,2}):(\d{2})$/);
  if (isoMatch) {
    const hour = Number(isoMatch[2]);
    return `${isoMatch[1]}, ${String(hour % 12 || 12).padStart(2, '0')}:${isoMatch[3]} ${hour >= 12 ? 'PM' : 'AM'}`;
  }
  const existingMatch = String(value).trim().match(
    /^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4}),?\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)$/i
  );
  if (!existingMatch) return formatted;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months.findIndex((name) => name.toLowerCase() === existingMatch[2].toLowerCase()) + 1;
  if (!month) return formatted;
  const date = `${String(existingMatch[1]).padStart(2, '0')}-${String(month).padStart(2, '0')}-${existingMatch[3]}`;
  const hour = Number(existingMatch[4]) % 12 || 12;
  return `${date}, ${String(hour).padStart(2, '0')}:${existingMatch[5]} ${existingMatch[6].toUpperCase()}`;
};

/** Purchase Indent document output; reads the supplied workflow record only. */
export const generatePurchaseIndentPDF = async (indent, options = {}) => {
  try {
    const company = getStandardDocumentCompany();
    const cname = company.companyName || getCompanyLegalName();
    const so = indent.soNumber ? getSalesOrderByRef(indent.soNumber) : null;
    const qc = getQualityCheckForIndent(indent.indentNumber);
    const customer = so?.payload?.customerDetails || {};
    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const W = pdf.internal.pageSize.getWidth();
    const H = pdf.internal.pageSize.getHeight();
    const M = 14;
    const header = await drawPurchaseIndentHeader(pdf, company, indent.createdBy || '');
    let y = header.y;

    const customerRows = [
      ['Customer Name', customer.companyName || customer.customerName],
      ['Complete Address', customer.address],
      ['State', customer.state],
      ['GSTIN', customer.gstin || customer.gstNumber],
      ['Contact Number', customer.phone || customer.contactNumber],
      ['Email', customer.email]
    ];
    const indentRows = [
      ['Indent Number', indent.indentNumber],
      ['Indent Date', formatDateDMY(indent.indentDate)],
      ['PR Reference', indent.requirementNumber],
      ['Sales Order Number', indent.soNumber],
      ['Required Date', formatDateDMY(indent.requiredDate)],
      ['Created By', [indent.createdBy, indent.createdByDept].filter(Boolean).join(' · ')],
      ['Submitted At', formatPurchaseIndentDateTime(indent.submittedAt)],
      ['Approval Status', indent.adminApprovedAt ? 'Approved' : (indent.status || 'Pending')]
    ];
    const panelGap = 3;
    const panelWidth = (W - 2 * M - panelGap) / 2;
    const panelPadding = 4;
    const panelHeaderHeight = 8;
    const panelTopPadding = 3.5;
    const panelBottomPadding = 3.5;
    const panelRowGap = 1.2;
    const panelLineHeight = 3.4;
    const panelFontSize = 7.3;
    const layoutPanelRows = (rows) => {
      const contentWidth = panelWidth - 2 * panelPadding;
      return rows.map(([label, value]) => {
        const labelText = `${label}:`;
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(panelFontSize);
        const labelWidth = pdf.getTextWidth(labelText);
        const valueWidth = contentWidth - labelWidth - 2;
        const displayValue = value !== undefined && value !== null && String(value).trim() ? String(value) : '-';
        const valueLines = pdf.splitTextToSize(displayValue, valueWidth);
        return {
          labelText,
          labelWidth,
          valueLines,
          height: Math.max(panelLineHeight, valueLines.length * panelLineHeight)
        };
      });
    };
    const customerLayout = layoutPanelRows(customerRows);
    const indentLayout = layoutPanelRows(indentRows);
    const panelBodyHeight = (rows) => rows.reduce((height, row) => height + row.height, 0) +
      Math.max(0, rows.length - 1) * panelRowGap;
    const panelHeight = panelHeaderHeight + panelTopPadding +
      Math.max(panelBodyHeight(customerLayout), panelBodyHeight(indentLayout)) + panelBottomPadding;
    if (y + panelHeight > H - 19) {
      pdf.addPage();
      y = header.y;
    }

    const drawDetailsPanel = (x, title, rows) => {
      pdf.setDrawColor(0, 0, 0);
      pdf.setLineWidth(0.35);
      pdf.rect(x, y, panelWidth, panelHeight);
      pdf.line(x, y + panelHeaderHeight, x + panelWidth, y + panelHeaderHeight);
      pdf.setTextColor(0, 0, 0);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(8.5);
      pdf.text(title, x + panelPadding, y + 5.3);

      let rowY = y + panelHeaderHeight + panelTopPadding + 2.5;
      rows.forEach(({ labelText, labelWidth, valueLines, height }) => {
        pdf.setTextColor(0, 0, 0);
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(panelFontSize);
        pdf.text(labelText, x + panelPadding, rowY);
        pdf.setFont('helvetica', 'normal');
        pdf.text(valueLines, x + panelPadding + labelWidth + 2, rowY);
        rowY += height + panelRowGap;
      });
    };
    drawDetailsPanel(M, 'Customer Details', customerLayout);
    drawDetailsPanel(M + panelWidth + panelGap, 'Indent Details', indentLayout);
    y += panelHeight + 6;

    if (qc?.items?.length) {
      if (y > H - 48) { pdf.addPage(); y = header.y; }
      autoTable(pdf, {
        startY: y, head: [['QC Material', 'UOM', 'Inspected Qty', 'Passed Qty', 'Rejected Qty', 'Result']],
        body: qc.items.map((line) => [line.materialName || line.materialCode || '', line.unit || '', line.receivedQty ?? '', line.acceptedQty ?? '', line.rejectedQty ?? '', line.result || '']),
        theme: 'grid', margin: { left: M, right: M, top: header.y, bottom: 18 },
        styles: { font: 'helvetica', fontSize: 7.5, cellPadding: 1.7, lineColor: [0, 0, 0], lineWidth: 0.25, textColor: [0, 0, 0], overflow: 'linebreak' },
        headStyles: { fillColor: [240, 243, 255], textColor: [0, 0, 0], lineColor: [0, 0, 0], fontStyle: 'bold', lineWidth: 0.25 },
        showHead: 'everyPage', rowPageBreak: 'avoid'
      });
      y = (pdf.lastAutoTable?.finalY || y) + 6;
    }

    if (y > H - 48) { pdf.addPage(); y = header.y; }
    const itemRows = (indent.items || []).map((item, index) => [
      String(index + 1), item.materialCode || '', item.materialName || '',
      [item.description, item.specification, item.drawingNo, item.remarks].filter(Boolean).join('\n'), item.unit || '',
      item.requiredQty ?? item.orderedQty ?? '', item.orderedQty ?? '', item.availableQty ?? '', item.purchaseQty ?? '',
      item.requiredDate || '', item.source || ''
    ]);
    autoTable(pdf, {
      startY: y, head: [['#', 'Code', 'Material', 'Description / Specification', 'UOM', 'Required', 'Ordered', 'Available', 'Purchase Qty', 'Required Date', 'Source']],
      body: itemRows,
      theme: 'grid', margin: { left: M, right: M, top: header.y, bottom: 18 },
      styles: { font: 'helvetica', fontSize: 6.8, cellPadding: 1.7, lineColor: [0, 0, 0], lineWidth: 0.25, textColor: [0, 0, 0], overflow: 'linebreak', valign: 'top' },
      headStyles: { fillColor: [240, 243, 255], textColor: [0, 0, 0], lineColor: [0, 0, 0], lineWidth: 0.25, fontStyle: 'bold', halign: 'center' },
      columnStyles: { 0: { cellWidth: 7, halign: 'center' }, 1: { cellWidth: 15 }, 2: { cellWidth: 23 }, 3: { cellWidth: 34 }, 4: { cellWidth: 9, halign: 'center' }, 5: { cellWidth: 14, halign: 'right' }, 6: { cellWidth: 13, halign: 'right' }, 7: { cellWidth: 16, halign: 'right' }, 8: { cellWidth: 15, halign: 'right' }, 9: { cellWidth: 17 }, 10: { cellWidth: 19 } },
      showHead: 'everyPage', rowPageBreak: 'avoid'
    });
    y = (pdf.lastAutoTable?.finalY || y) + 6;

    const textBlocks = [
      ['Reason / Remarks', indent.reason], ['Store Remarks', indent.storeRemarks], ['Purchase Remarks', indent.purchaseRemarks],
      ['QC Reference', indent.qcNumber || indent.qcStatus],
      ['QC Information', indent.qcRemarks]
    ].filter(([, value]) => value);
    if (textBlocks.length) {
      if (y > H - 45) { pdf.addPage(); y = header.y; }
      autoTable(pdf, {
        startY: y, body: textBlocks.map(([label, value]) => [label, String(value)]),
        theme: 'grid', margin: { left: M, right: M, top: header.y, bottom: 18 },
        styles: { font: 'helvetica', fontSize: 8, cellPadding: 2, lineColor: [0, 0, 0], lineWidth: 0.25, textColor: [0, 0, 0], overflow: 'linebreak', valign: 'top' },
        columnStyles: { 0: { cellWidth: 38, fontStyle: 'bold' } },
        rowPageBreak: 'avoid'
      });
      y = (pdf.lastAutoTable?.finalY || y) + 6;
    }

    if (y + 18 > H - 18) { pdf.addPage(); y = header.y; }
    const signatureY = y + 6;
    pdf.setDrawColor(0, 0, 0); pdf.setLineWidth(0.3);
    pdf.line(M, signatureY, M + 54, signatureY);
    pdf.line(W - M - 54, signatureY, W - M, signatureY);
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8);
    pdf.text('Prepared By', M, signatureY + 4);
    pdf.text('Approved By', W - M, signatureY + 4, { align: 'right' });
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(7.5);
    if (indent.createdBy) pdf.text(String(indent.createdBy), M, signatureY + 8);
    const approver = [indent.adminApprovedBy, formatPurchaseIndentDateTime(indent.adminApprovedAt)].filter(Boolean).join(' · ');
    if (approver) pdf.text(approver, W - M, signatureY + 8, { align: 'right' });
    for (let page = 1; page <= pdf.internal.getNumberOfPages(); page += 1) {
      pdf.setPage(page);
      header.draw();
    }
    addStandardDocumentFooters(pdf, cname, `Purchase Indent ${indent.indentNumber || ''}`);
    addVyavasthaFooter(pdf);
    addPurchaseIndentPageBorders(pdf);

    if (options.returnBase64) return pdf.output('datauristring').split(',')[1];
    if (options.preview) return pdf.output('bloburl');
    if (options.print) {
      pdf.autoPrint();
      window.open(pdf.output('bloburl'), '_blank');
      return;
    }
    pdf.save(`PurchaseIndent-${indent.indentNumber || 'Draft'}.pdf`);
  } catch (error) {
    console.error('Error generating Purchase Indent PDF:', error);
    if (typeof alert === 'function') alert('Error generating Purchase Indent PDF. Check console for details.');
  }
};

/* ============================================================================
   MATERIAL RECEIPT / TAX INVOICE PDF — configured company letterhead
   logo, supplier + receipt meta grid, materials table carrying the Batch / Lot
   and shelf-life columns, GST priced from the PO, amount in words, signature
   block and the page footer. Same house style as the Debit Note report.
   ========================================================================== */

export const generateMaterialReceiptPDF = async (receipt, options = {}) => {
  try {
    const company = getStandardDocumentCompany();
    const cname = company.companyName || getCompanyLegalName();

    const poPayload = getPOByRef(receipt?.poNumber)?.payload || {};
    const poItems = Array.isArray(poPayload.items) ? poPayload.items : [];
    const vendorDetails = poPayload.vendorDetails || {};
    const vendor = vendorDetails.companyName || receipt?.vendor || '-';
    const vendorGstin = vendorDetails.gstNumber || vendorDetails.gstin || '';

    const matchPoItem = (line) =>
      poItems.find(
        (i) =>
          (line.materialCode && String(i.itemCode || '').toLowerCase() === String(line.materialCode).toLowerCase()) ||
          (!line.materialCode && String(i.itemName || '').toLowerCase() === String(line.materialName || '').toLowerCase())
      ) || null;

    /* every receipt line, priced from the Purchase Order it was received against */
    const rows = (receipt?.items || []).map((l) => {
      const pi = matchPoItem(l);
      const rate = Number(pi?.unitPrice) || 0;
      const gstPct = Number(pi?.gst) || 0;
      const qty = Number(l.receivedQty) || 0;
      const taxable = qty * rate;
      const gstAmt = (taxable * gstPct) / 100;
      return { line: l, rate, gstPct, qty, taxable, gstAmt, total: taxable + gstAmt };
    });
    const subtotal = rows.reduce((a, r) => a + r.taxable, 0);
    const totalGST = rows.reduce((a, r) => a + r.gstAmt, 0);
    const grandTotal = subtotal + totalGST;

    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const W = pdf.internal.pageSize.getWidth();
    const H = pdf.internal.pageSize.getHeight();
    const M = 12;
    const usableWidth = W - 2 * M;
    const titleY = 15;
    const pageHeaderY = titleY + 8;
    const logo = await loadImage(company.logoUrl || getCompanyLogoDataUri() || logoUrl);
    const companyAddress = String(company.address || '').trim();
    const companyContact = [
      company.phone && `Phone: ${company.phone}`,
      company.email && `Email: ${company.email}`,
      company.gstin && `GSTIN: ${company.gstin}`
    ].filter(Boolean).join('  |  ');
    const companyTextWidth = usableWidth - 39;
    const companyNameLines = pdf.splitTextToSize(String(cname || ''), companyTextWidth);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7.1);
    const addressLines = companyAddress ? pdf.splitTextToSize(companyAddress, companyTextWidth) : [];
    const contactLines = companyContact ? pdf.splitTextToSize(companyContact, companyTextWidth) : [];
    const companyTextX = M + 5;
    const companyHeaderHeight = Math.max(
      32,
      7 + companyNameLines.length * 4.8 + addressLines.length * 3.1 + contactLines.length * 3.1 + 4
    );
    const contentTop = pageHeaderY + companyHeaderHeight;

    const drawPageHeader = () => {
      if (logo?.dataUrl) {
        const logoW = Math.min(28, (companyHeaderHeight - 8) / logo.ratio);
        const logoH = logoW * logo.ratio;
        pdf.addImage(
          logo.dataUrl,
          'PNG',
          M + usableWidth - 3 - logoW,
          pageHeaderY + (companyHeaderHeight - logoH) / 2,
          logoW,
          logoH
        );
      }

      pdf.setTextColor(0, 0, 0);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(13.5);
      pdf.text(companyNameLines, companyTextX, pageHeaderY + 7);
      let companyY = pageHeaderY + 7 + companyNameLines.length * 4.8;
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7.1);
      if (addressLines.length) {
        pdf.text(addressLines, companyTextX, companyY);
        companyY += addressLines.length * 3.1;
      }
      if (contactLines.length) pdf.text(contactLines, companyTextX, companyY + 0.3);

      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(16.5);
      pdf.text('TAX INVOICE / MATERIAL RECEIPT', W / 2, titleY, { align: 'center' });
    };

    const displayValue = (value) => {
      if (value === undefined || value === null || String(value).trim() === '') return '—';
      return String(value);
    };
    const qcRecord = options.qcRecord || {};
    const supplierAddress = vendorDetails.address || vendorDetails.billingAddress || receipt?.vendorAddress || '';
    const supplierRows = [
      ['Supplier / Vendor', vendor],
      ['Vendor GSTIN', vendorGstin],
      ...(supplierAddress ? [['Address', supplierAddress]] : []),
      ['Delivered By', receipt?.deliveredBy],
      ['Contact Number', receipt?.contactNumber],
      ['Transporter', receipt?.transporter]
    ];
    const receiptRows = [
      ['Receipt Number', receipt?.receiptNumber],
      ['Receipt Date', receipt?.receiptDate],
      ['Purchase Order Number', receipt?.poNumber],
      ['Vendor Invoice Number', receipt?.invoiceNumber],
      ['Invoice Date', receipt?.invoiceDate],
      ['DC Number', receipt?.dcNumber],
      ['DC Date', receipt?.dcDate],
      ['Vehicle Details', receipt?.vehicleNumber],
      ['Project ID', receipt?.projectId],
      ['Sales Order Number', receipt?.soNumber],
      ['Purchase Indent Number', receipt?.indentNumber],
      ['Quality Check Reference', receipt?.qcNumber],
      ['Quality Check Status', qcRecord.status || receipt?.qcStatus],
      ['Inventory Posted', receipt?.postedToInventory || receipt?.inventoryPosted ? 'Yes' : 'No'],
      ...(receipt?.isReplacement ? [['Replacement For', receipt.rejectionNumber || receipt.originalReceiptNumber]] : []),
      ...(receipt?.debitNoteNumber ? [['Debit Note Number', receipt.debitNoteNumber]] : [])
    ];

    const panelGap = 0;
    const panelWidth = (usableWidth - panelGap) / 2;
    const panelPadding = 3;
    const panelHeaderHeight = 8;
    const rowLineHeight = 3.3;
    const panelLabelWidth = 31;
    const layoutPanelRows = (entries) => entries.map(([label, value]) => {
      const labelText = `${label}:`;
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(7);
      const labelLines = pdf.splitTextToSize(labelText, panelLabelWidth);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7.5);
      const valueLines = pdf.splitTextToSize(
        displayValue(value),
        panelWidth - 2 * panelPadding - panelLabelWidth - 2
      );
      return {
        labelLines,
        valueLines,
        height: Math.max(labelLines.length, valueLines.length, 1) * rowLineHeight + 0.8
      };
    });
    const supplierLayout = layoutPanelRows(supplierRows);
    const receiptLayout = layoutPanelRows(receiptRows);
    const panelBodyHeight = (rows) => rows.reduce((height, row) => height + row.height, 0);
    const panelHeight = panelHeaderHeight + 3 +
      Math.max(panelBodyHeight(supplierLayout), panelBodyHeight(receiptLayout)) + 3;
    const panelTop = contentTop;
    const drawPanel = (x, title, rows) => {
      pdf.setDrawColor(0, 0, 0);
      pdf.setLineWidth(0.3);
      pdf.setFillColor(255, 255, 255);
      pdf.rect(x, panelTop, panelWidth, panelHeaderHeight, 'F');
      pdf.line(x, panelTop + panelHeaderHeight, x + panelWidth, panelTop + panelHeaderHeight);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(8.6);
      pdf.setTextColor(0, 0, 0);
      pdf.text(title, x + panelPadding, panelTop + 5.4);

      let rowY = panelTop + panelHeaderHeight + 3.3;
      rows.forEach(({ labelLines, valueLines, height }) => {
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(7);
        pdf.text(labelLines, x + panelPadding, rowY);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(7.5);
        pdf.text(valueLines, x + panelPadding + panelLabelWidth + 2, rowY);
        rowY += height;
      });
    };
    drawPanel(M, 'SUPPLIER / DELIVERY DETAILS', supplierLayout);
    drawPanel(M + panelWidth + panelGap, 'RECEIPT DETAILS', receiptLayout);
    const panelBottom = panelTop + panelHeight;

    const tableHead = [[
      'Sl', 'Material / Description', 'Unit', 'PO Qty', 'Received\nQty',
      'Batch\nNumber', 'Lot\nNumber', 'Manufacturing\nDate', 'Expiry\nDate', 'Rate',
      'Taxable\nAmount', 'Total'
    ]];
    autoTable(pdf, {
      startY: panelBottom,
      head: tableHead,
      tableWidth: usableWidth,
      body: rows.map((row, index) => {
        const poItem = matchPoItem(row.line);
        const description = row.line.description || row.line.materialDescription || poItem?.description || poItem?.specification;
        const materialCode = row.line.materialCode
          ? String(row.line.materialCode).replace(/(.{14})(?=.)/g, '$1\n')
          : '';
        const materialText = [
          materialCode && `Code: ${materialCode}`,
          row.line.materialName || '-',
          description,
          row.gstPct ? `GST ${row.gstPct}%` : ''
        ].filter(Boolean).join('\n');
        return [
          String(index + 1),
          materialText,
          row.line.unit || 'Nos',
          Number(row.line.orderedQty || poItem?.quantity || 0).toFixed(0),
          row.qty.toFixed(0),
          row.line.batchNumber || '—',
          row.line.lotNumber || '—',
          row.line.mfgDate || '—',
          row.line.expiryDate || '—',
          money(row.rate),
          money(row.taxable),
          money(row.total)
        ];
      }),
      theme: 'grid',
      margin: { left: M, right: M, top: contentTop, bottom: 18 },
      styles: { font: 'helvetica', fontSize: 7, cellPadding: 1.2, minCellWidth: 0, minReadableWidth: 2.5, lineColor: [0, 0, 0], lineWidth: 0.25, textColor: [0, 0, 0], overflow: 'linebreak', valign: 'top' },
      headStyles: { fillColor: [240, 243, 255], textColor: [0, 0, 0], lineColor: [0, 0, 0], fontStyle: 'bold', fontSize: 6.5, halign: 'center', valign: 'middle' },
      columnStyles: {
        0: { cellWidth: 6, halign: 'center' },
        1: { cellWidth: 42 },
        2: { cellWidth: 7, halign: 'center' },
        3: { cellWidth: 9, halign: 'right' },
        4: { cellWidth: 13, halign: 'right' },
        5: { cellWidth: 16 },
        6: { cellWidth: 14 },
        7: { cellWidth: 26 },
        8: { cellWidth: 16 },
        9: { cellWidth: 9, halign: 'right' },
        10: { cellWidth: 17, halign: 'right' },
        11: { cellWidth: 11, halign: 'right' }
      },
      showHead: 'everyPage',
      rowPageBreak: 'avoid'
    });

    const qcApprovedBy = qcRecord.approvedBy || qcRecord.adminApprovedBy || receipt?.qcApprovedBy || '';
    const qcApprovedAt = qcRecord.approvedAt || qcRecord.adminApprovedAt || receipt?.qcApprovedAt || '';
    const qcDetails = [
      (receipt?.qcNumber || qcRecord.qcNumber) && `Quality Check: ${receipt?.qcNumber || qcRecord.qcNumber}`,
      (qcRecord.status || receipt?.qcStatus) && `Status: ${qcRecord.status || receipt.qcStatus}`,
      (qcRecord.inspector || receipt?.inspector) && `Inspector: ${qcRecord.inspector || receipt.inspector}`,
      (qcRecord.inspectionDate || receipt?.inspectionDate) && `Inspection Date: ${qcRecord.inspectionDate || receipt.inspectionDate}`,
      qcApprovedBy && `Approved By: ${qcApprovedBy}`,
      qcApprovedAt && `Approved At: ${qcApprovedAt}`,
      `Inventory Posting: ${receipt?.postedToInventory || receipt?.inventoryPosted ? 'Posted' : 'Pending'}`
    ].filter(Boolean);

    const amountWords = poAmountInWords(grandTotal);
    const totalW = 74;
    const summaryGap = 0;
    const leftSummaryW = usableWidth - totalW - summaryGap;
    const summaryBoxPadding = 3;
    const summaryHeadingHeight = 7;
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8);
    const amountWordLines = pdf.splitTextToSize(amountWords, leftSummaryW - 2 * summaryBoxPadding);
    const qcTextLines = pdf.splitTextToSize(qcDetails.join('\n'), leftSummaryW - 2 * summaryBoxPadding);
    const amountWordsHeight = summaryHeadingHeight + Math.max(8, amountWordLines.length * 3.2 + 4);
    const qcInfoHeight = summaryHeadingHeight + Math.max(8, qcTextLines.length * 3.6 + 4);
    const totalRowHeight = 7;
    const totalHeight = totalRowHeight * 3;
    const leftSummaryHeight = amountWordsHeight + 3 + qcInfoHeight;
    const summaryHeight = Math.max(leftSummaryHeight, totalHeight);
    let summaryY = (pdf.lastAutoTable?.finalY || y) + 6;
    const signatureSpace = 27;
    if (summaryY + summaryHeight + 6 + signatureSpace > H - 18) {
      pdf.addPage();
      summaryY = contentTop;
    }

    const drawSummaryBox = (x, top, width, height, title, lines) => {
      pdf.setFillColor(255, 255, 255);
      pdf.rect(x, top, width, summaryHeadingHeight, 'F');
      pdf.setDrawColor(0, 0, 0);
      pdf.setLineWidth(0.3);
      pdf.rect(x, top, width, height);
      pdf.line(x, top + summaryHeadingHeight, x + width, top + summaryHeadingHeight);
      pdf.setTextColor(0, 0, 0);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(8.2);
      pdf.text(title, x + summaryBoxPadding, top + 4.8);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(8);
      pdf.text(lines, x + summaryBoxPadding, top + summaryHeadingHeight + 4.2);
    };

    drawSummaryBox(M, summaryY, leftSummaryW, amountWordsHeight, 'Amount In Words', amountWordLines);
    drawSummaryBox(
      M,
      summaryY + amountWordsHeight + 3,
      leftSummaryW,
      qcInfoHeight,
      'Quality Check Information',
      qcTextLines
    );

    const totalX = M + leftSummaryW + summaryGap;
    const totalRows = [
      ['Taxable Amount', money(subtotal)],
      ['Total GST', money(totalGST)],
      ['Total Invoice Value', `INR ${money(grandTotal)}`]
    ];
    pdf.setDrawColor(0, 0, 0);
    pdf.setLineWidth(0.25);
    pdf.setFillColor(255, 255, 255);
    pdf.rect(totalX, summaryY, totalW, totalHeight, 'F');
    pdf.setFillColor(226, 232, 240);
    pdf.rect(totalX, summaryY + totalRowHeight * 2, totalW, totalRowHeight, 'F');
    pdf.setDrawColor(15, 23, 42);
    pdf.setLineWidth(0.45);
    pdf.rect(totalX, summaryY, totalW, totalHeight);
    pdf.setDrawColor(203, 213, 225);
    pdf.setLineWidth(0.25);
    pdf.line(totalX, summaryY + totalRowHeight, totalX + totalW, summaryY + totalRowHeight);
    pdf.line(totalX, summaryY + totalRowHeight * 2, totalX + totalW, summaryY + totalRowHeight * 2);
    totalRows.forEach(([label, value], index) => {
      const rowY = summaryY + index * totalRowHeight;
      pdf.setTextColor(15, 23, 42);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(index === 2 ? 9 : 8.2);
      pdf.text(label, totalX + 3, rowY + 4.7);
      pdf.text(value, totalX + totalW - 3, rowY + 4.7, { align: 'right' });
    });

    const signatureY = summaryY + summaryHeight + 6;
    pdf.setDrawColor(0, 0, 0);
    pdf.setLineWidth(0.3);
    pdf.line(W - M - 58, signatureY + 13, W - M, signatureY + 13);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(8.8);
    pdf.setTextColor(0, 0, 0);
    pdf.text('For Pragmatic Engineers', W - M, signatureY + 5, { align: 'right' });
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.2);
    pdf.text('Store signature', W - M, signatureY + 18, { align: 'right' });

    const pageCount = pdf.internal.getNumberOfPages();
    for (let page = 1; page <= pageCount; page += 1) {
      pdf.setPage(page);
      drawPageHeader();
      if (page === 1) {
        pdf.setDrawColor(0, 0, 0);
        pdf.setLineWidth(0.35);
        pdf.rect(M, pageHeaderY, usableWidth, panelBottom - pageHeaderY);
        pdf.line(M, panelTop, W - M, panelTop);
        pdf.line(M + panelWidth, panelTop, M + panelWidth, panelBottom);
      }
      pdf.setDrawColor(203, 213, 225);
      pdf.setLineWidth(0.25);
      pdf.line(M, H - 13, W - M, H - 13);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7);
      pdf.setTextColor(71, 85, 105);
      pdf.text(`Page ${page} of ${pageCount}`, W - M, H - 8, { align: 'right' });
    }
    addVyavasthaFooter(pdf);

    if (options.returnBase64) {
      return pdf.output('datauristring').split(',')[1];
    }
    if (options.print) {
      pdf.autoPrint();
      window.open(pdf.output('bloburl'), '_blank');
      return;
    }

    pdf.save(`MaterialReceipt-${receipt?.receiptNumber || 'Draft'}.pdf`);
  } catch (error) {
    console.error('Error generating Material Receipt PDF:', error);
    if (typeof alert === 'function') alert('Error generating Material Receipt PDF. Check console for details.');
  }
};

export const generateQualityCheckReportPDF = async (qc, receipt = {}, options = {}) => {
  if (!qc?.qcNumber) throw new Error('A saved Quality Check number is required to generate this report.');
  const num = (value) => Number(value) || 0;
  const company = getReportCompanyProfile();
  const companyName = company.companyName || getCompanyLegalName();
  const address = company.address || '';
  const phone = company.phone || '';
  const email = company.email || '';
  const gstin = company.gstin || '';
  const user = getCurrentUser();
  const generatedBy = options.generatedBy || user.name || user.username || user.email || 'ERP user';
  const generatedAt = options.generatedAt || new Date().toLocaleString('en-IN');
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const W = pdf.internal.pageSize.getWidth();
  const H = pdf.internal.pageSize.getHeight();
  const M = 12;
  const logo = await loadImage(getCompanyLogoDataUri() || logoUrl);
  const drawHeader = () => {
    if (logo?.dataUrl) pdf.addImage(logo.dataUrl, 'PNG', M, 7, 24, 14);
    pdf.setTextColor(30, 58, 95);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(12);
    pdf.text(companyName, W / 2, 12, { align: 'center' });
    const companyInfo = [address, [phone, email, gstin].filter(Boolean).join(' | ')].filter(Boolean).join('\n');
    if (companyInfo) {
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(6.5);
      pdf.text(pdf.splitTextToSize(companyInfo, W - 82), W / 2, 16, { align: 'center' });
    }
    pdf.setDrawColor(148, 163, 184);
    pdf.line(M, 28, W - M, 28);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(10);
    pdf.setTextColor(15, 23, 42);
    pdf.text('Incoming Material Inspection Report', W / 2, 34, { align: 'center' });
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7.5);
    pdf.text(`QC No: ${qc.qcNumber}    Inspection Date: ${qc.inspectionDate || '—'}`, W / 2, 39, { align: 'center' });
  };
  const ensureSpace = (height) => {
    if (y + height > H - 19) {
      pdf.addPage();
      drawHeader();
      y = 45;
    }
  };
  const normalizedReceipt = receipt || {};
  const items = Array.isArray(qc.items) ? qc.items : [];
  const totalReceived = items.reduce((sum, item) => sum + num(item.receivedQty), 0);
  const totalAccepted = items.reduce((sum, item) => sum + num(item.acceptedQty), 0);
  const totalRejected = items.reduce((sum, item) => sum + num(item.rejectedQty), 0);
  const overallResult = qc.status === 'Rejected' || totalAccepted === 0
    ? 'Rejected'
    : qc.status === 'Partially Approved' || totalRejected > 0
      ? 'Partially Approved'
      : 'Approved';
  let y = 45;
  drawHeader();
  const metaRows = [
    ['PO', qc.poNumber || normalizedReceipt.poNumber || '—', 'Receipt', qc.receiptNumber || normalizedReceipt.receiptNumber || '—'],
    ['Sales Order', qc.soNumber || normalizedReceipt.soNumber || '—', 'Vendor', qc.vendor || normalizedReceipt.vendor || '—'],
    ['Invoice No.', qc.invoiceNumber || normalizedReceipt.invoiceNumber || '—', 'Invoice Date', qc.invoiceDate || normalizedReceipt.invoiceDate || '—'],
    ['Delivery Challan No.', qc.dcNumber || normalizedReceipt.dcNumber || '—', 'Delivered By', qc.deliveredBy || normalizedReceipt.deliveredBy || '—'],
    ['Contact', qc.contactNumber || normalizedReceipt.contactNumber || '—', 'Inspector', qc.inspector || '—']
  ];
  autoTable(pdf, {
    startY: y,
    body: metaRows,
    theme: 'grid',
    margin: { left: M, right: M, top: 43, bottom: 20 },
    styles: { font: 'helvetica', fontSize: 7, cellPadding: 1.8, lineColor: [203, 213, 225], lineWidth: 0.2, overflow: 'linebreak' },
    columnStyles: { 0: { cellWidth: 31, fontStyle: 'bold' }, 1: { cellWidth: 63 }, 2: { cellWidth: 31, fontStyle: 'bold' }, 3: { cellWidth: 61 } },
    didDrawPage: drawHeader
  });
  y = (pdf.lastAutoTable?.finalY || y) + 4;
  autoTable(pdf, {
    startY: y,
    head: [['SL', 'Material', 'Code', 'Batch / Lot', 'Unit', 'Received', 'Accepted', 'Rejected', 'Quality Parameters', 'Result', 'Rejection Reason']],
    body: items.map((item, index) => [
      String(index + 1),
      item.materialName || '—',
      item.materialCode || '—',
      [item.batchNumber, item.lotNumber].filter(Boolean).join(' / ') || '—',
      item.unit || '—',
      String(num(item.receivedQty)),
      String(num(item.acceptedQty)),
      String(num(item.rejectedQty)),
      item.parameters || '—',
      item.result || (num(item.rejectedQty) >= num(item.receivedQty) ? 'Rejected' : num(item.rejectedQty) > 0 ? 'Partially Accepted' : 'Accepted'),
      item.rejectionReason || '—'
    ]),
    theme: 'grid',
    margin: { left: M, right: M, top: 43, bottom: 20 },
    styles: { font: 'helvetica', fontSize: 5.6, cellPadding: 1.4, lineColor: [203, 213, 225], lineWidth: 0.15, overflow: 'linebreak', valign: 'top' },
    headStyles: { fillColor: [30, 41, 59], textColor: [255, 255, 255], fontStyle: 'bold', halign: 'center' },
    columnStyles: {
      0: { cellWidth: 7 }, 1: { cellWidth: 25 }, 2: { cellWidth: 17 }, 3: { cellWidth: 18 },
      4: { cellWidth: 10 }, 5: { cellWidth: 12 }, 6: { cellWidth: 12 }, 7: { cellWidth: 12 },
      8: { cellWidth: 27 }, 9: { cellWidth: 16 }, 10: { cellWidth: 30 }
    },
    rowPageBreak: 'avoid',
    didDrawPage: drawHeader
  });
  y = (pdf.lastAutoTable?.finalY || y) + 5;
  ensureSpace(21);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(8);
  pdf.setTextColor(15, 23, 42);
  pdf.text(`Totals — Received: ${totalReceived}   Accepted: ${totalAccepted}   Rejected: ${totalRejected}`, M, y);
  y += 6;
  pdf.text(`Overall Result: ${overallResult}`, M, y);
  pdf.setFont('helvetica', 'normal');
  pdf.text(`Inventory posted: ${(qc.postedToInventory || qc.inventoryPosted || normalizedReceipt.postedToInventory) ? 'Yes' : 'No'}`, W - M, y, { align: 'right' });
  y += 6;
  if (qc.remarks) {
    ensureSpace(12);
    pdf.setFont('helvetica', 'bold');
    pdf.text('Remarks:', M, y);
    pdf.setFont('helvetica', 'normal');
    const remarks = pdf.splitTextToSize(String(qc.remarks), W - 2 * M - 18);
    ensureSpace(Math.max(12, remarks.length * 3.5 + 6));
    pdf.text(remarks, M + 18, y);
    y += Math.max(5, remarks.length * 3.5) + 3;
  }
  ensureSpace(23);
  const signatureTop = y + 4;
  const signatureWidth = (W - 2 * M) / 3;
  ['Inspected by', 'Approved by', 'Store Incharge'].forEach((label, index) => {
    const x = M + index * signatureWidth;
    pdf.setDrawColor(100, 116, 139);
    pdf.line(x + 2, signatureTop + 10, x + signatureWidth - 5, signatureTop + 10);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(7);
    pdf.text(label, x + signatureWidth / 2, signatureTop + 14, { align: 'center' });
    const value = index === 0 ? qc.inspector : index === 1 ? qc.approvedBy || qc.approvedByName : '';
    if (value) {
      pdf.setFont('helvetica', 'normal');
      pdf.text(String(value), x + signatureWidth / 2, signatureTop + 7, { align: 'center' });
    }
  });
  y = signatureTop + 19;

  const images = Array.isArray(options.images) ? options.images.filter((image) => image?.dataUrl) : [];
  if (images.length) {
    if (y + 22 > H - 19) {
      pdf.addPage();
      drawHeader();
      y = 45;
    }
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(10);
    pdf.text('Annexure – Inspection Images', M, y);
    y += 6;
    for (const image of images) {
      const properties = pdf.getImageProperties(image.dataUrl);
      const maxWidth = W - 2 * M;
      const maxHeight = 100;
      const scale = Math.min(maxWidth / properties.width, maxHeight / properties.height);
      const width = properties.width * scale;
      const height = properties.height * scale;
      const caption = String(image.caption || image.name || 'Inspection image');
      const captionLines = pdf.splitTextToSize(caption, maxWidth);
      const requiredHeight = height + captionLines.length * 4 + 8;
      if (y + requiredHeight > H - 19) {
        pdf.addPage();
        drawHeader();
        y = 45;
      }
      pdf.addImage(image.dataUrl, properties.fileType || 'PNG', M + (maxWidth - width) / 2, y, width, height);
      y += height + 4;
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(8);
      pdf.text(captionLines, M, y);
      y += captionLines.length * 4 + 4;
    }
  }

  const pageCount = pdf.internal.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    pdf.setPage(page);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7);
    pdf.setTextColor(71, 85, 105);
    pdf.text(`Generated by ${generatedBy} · ${generatedAt}`, M, H - 8);
    pdf.text(`Page ${page} of ${pageCount}`, W - M, H - 8, { align: 'right' });
  }
  addVyavasthaFooter(pdf);
  if (options.download) pdf.save(`Incoming-Material-QC-${qc.qcNumber}.pdf`);
  return pdf.output('blob');
};

/* ============================================================================
   PURCHASE ORDER PDF — "PO to Supplier" reference format
   Red serif title above the frame, GSTIN strip + centred navy company block,
   TO vendor | PO details (P.O No / Date, Your Ref, Ship To) row, salutation +
   intro, materials table with dark-red header, Terms | totals grid, amount in
   words, signature block and the reference footer.
   ========================================================================== */

const poMoney = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0.00';
  const neg = n < 0;
  const parts = Math.abs(n).toFixed(2).split('.');
  return `${neg ? '-' : ''}${parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${parts[1]}`;
};

/** shrink a single line until it fits maxW — returns the text + font size */
const fitLine = (pdf, value, maxW, size, min = 5.2) => {
  let text = value === undefined || value === null || value === '' ? '-' : String(value);
  let s = size;
  pdf.setFontSize(s);
  while (s > min && pdf.getTextWidth(text) > maxW) {
    s -= 0.25;
    pdf.setFontSize(s);
  }
  if (pdf.getTextWidth(text) > maxW) {
    while (text.length > 1 && pdf.getTextWidth(`${text}...`) > maxW) text = text.slice(0, -1);
    text = `${text}...`;
  }
  return { text, size: s };
};

export const generatePurchaseOrderPDF = async (payload, options = {}) => {
  const element = options.element || document.querySelector('.quotation-doc-sheet[data-po-number]');
  if (!element) throw new Error('Open the Purchase Order preview before generating its PDF.');
  if (document.fonts?.ready) await document.fonts.ready;

  const images = Array.from(element.querySelectorAll('img'));
  await Promise.all(images.map((image) => {
    if (image.complete) {
      if (image.naturalWidth === 0) throw new Error('A Purchase Order image could not be loaded.');
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      image.addEventListener('load', resolve, { once: true });
      image.addEventListener('error', () => reject(new Error('A Purchase Order image could not be loaded.')), { once: true });
    });
  }));

  const canvas = await html2canvas(element, {
    scale: 2,
    useCORS: true,
    logging: false,
    backgroundColor: '#ffffff'
  });
  if (!canvas.width || !canvas.height) throw new Error('The Purchase Order preview is empty.');

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const sourcePageHeight = pageHeight * canvas.width / pageWidth;
  const elementBounds = element.getBoundingClientRect();
  const canvasScaleY = canvas.height / Math.max(1, elementBounds.height);
  const safeBreaks = Array.from(element.querySelectorAll(
    'tr, .doc-term-item, .doc-full-box, .doc-bottom-split, .doc-company-box, .doc-split-box'
  )).map((node) => {
    const bounds = node.getBoundingClientRect();
    return Math.round((bounds.bottom - elementBounds.top) * canvasScaleY);
  }).filter((offset) => offset > 0 && offset < canvas.height).sort((a, b) => a - b);

  const segments = [];
  let segmentStart = 0;
  while (segmentStart < canvas.height) {
    const idealEnd = Math.min(canvas.height, segmentStart + sourcePageHeight);
    let segmentEnd = idealEnd;
    if (idealEnd < canvas.height) {
      const earliestSafeEnd = segmentStart + sourcePageHeight * 0.65;
      const safeEnd = safeBreaks.filter((offset) => offset >= earliestSafeEnd && offset <= idealEnd && offset > segmentStart).pop();
      if (safeEnd) segmentEnd = safeEnd;
    }
    if (segmentEnd <= segmentStart) throw new Error('The Purchase Order could not be paginated.');
    segments.push({ start: segmentStart, height: segmentEnd - segmentStart });
    segmentStart = segmentEnd;
  }

  for (let index = 0; index < segments.length; index += 1) {
    if (index > 0) pdf.addPage();
    const segment = segments[index];
    const pageCanvas = document.createElement('canvas');
    pageCanvas.width = canvas.width;
    pageCanvas.height = segment.height;
    const context = pageCanvas.getContext('2d');
    if (!context) throw new Error('Could not prepare the Purchase Order PDF page.');
    context.drawImage(canvas, 0, segment.start, canvas.width, segment.height, 0, 0, canvas.width, segment.height);
    const imageHeight = segment.height * pageWidth / canvas.width;
    pdf.addImage(pageCanvas.toDataURL('image/png'), 'PNG', 0, 0, pageWidth, imageHeight);
  }

  if (options.print) pdf.autoPrint();
  const pdfBlob = pdf.output('blob');
  if (options.blob) return pdfBlob;
  if (options.returnBase64) return pdf.output('datauristring').split(',')[1];

  const safeName = String(payload?.poDetails?.poNumber || 'Draft').replace(/[\\/:*?"<>|]+/g, '-');
  const fileName = 'PurchaseOrder-' + safeName + '.pdf';
  const pdfUrl = URL.createObjectURL(pdfBlob);
  if (options.print) {
    const printWindow = window.open(pdfUrl, '_blank');
    if (!printWindow) window.location.href = pdfUrl;
    window.setTimeout(() => URL.revokeObjectURL(pdfUrl), 60000);
    return;
  }

  const link = document.createElement('a');
  link.href = pdfUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(pdfUrl), 60000);
};

/* ============================================================================
   EXPORT INVOICE PDF — "Invoice cum Packing List" reference format
   Exporter | invoice meta + exporter ref header, Buyer | Ship To + country of
   origin row, logistics grid, customs table (no row rules), Rule 96A band,
   weights, amount chargeable + MEIS claim, bank, declaration, signature.
   ========================================================================== */

export const generateExportInvoicePDF = async (inv, options = {}) => {
  try {
    const profile = inv?.exportProfile || {};
    const company = inv?.companyDetails || {};
    const bank = inv?.bankDetails || {};
    const logistics = inv?.logistics || {};
    const buyer = inv?.buyer || {};
    const items = Array.isArray(inv?.items) ? inv.items : [];
    const cname = company.companyName || getCompanyLegalName();
    const currency = String(inv?.currency || inv?.totals?.currency || 'USD').toUpperCase();
    const totalAmount = inv?.totals?.grandTotal ?? inv?.totals?.amountUSD ?? 0;
    const words = inv?.amountInWords || usdAmountInWords(totalAmount);

    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const W = pdf.internal.pageSize.getWidth();
    const H = pdf.internal.pageSize.getHeight();

    const FL = 7;
    const FT = 19;
    const FR = 203;
    const FB = H - 6.4; /* 290.6 */
    const XV = 107.2; /* exporter | right block */
    const XV2 = 155.9; /* invoice meta | exporter ref */
    /* table columns: marks | packages | description | qty | rate | amount */
    const COLS = [FL, 30.4, 53.7, 133.5, 157.5, 178.2, FR];
    const DESC_L = COLS[2];
    const DESC_R = COLS[3];
    const QTY_X = COLS[4];
    const AMT_X = COLS[5];

    const setF = (style, size, color = [0, 0, 0], family = 'helvetica') => {
      pdf.setFont(family, style);
      pdf.setFontSize(size);
      pdf.setTextColor(color[0], color[1], color[2]);
    };
    const hline = (x1, x2, yy, lw = 0.3) => {
      pdf.setDrawColor(0, 0, 0);
      pdf.setLineWidth(lw);
      pdf.line(x1, yy, x2, yy);
    };
    const vline = (x, y1, y2, lw = 0.3) => {
      pdf.setDrawColor(0, 0, 0);
      pdf.setLineWidth(lw);
      pdf.line(x, y1, x, y2);
    };
    const kv = (label, value, x, colonX, valX, yy, size, maxW, bold = false) => {
      setF('normal', size);
      pdf.text(label, x, yy);
      pdf.text(':', colonX, yy);
      setF(bold ? 'bold' : 'normal', size);
      const fit = fitLine(pdf, value, maxW, size);
      pdf.setFontSize(fit.size);
      pdf.text(fit.text, valX, yy);
    };

    const finish = () => {
      const pages = pdf.internal.getNumberOfPages();
      for (let i = 1; i <= pages; i += 1) {
        pdf.setPage(i);
        pdf.setDrawColor(0, 0, 0);
        pdf.setLineWidth(0.5);
        pdf.rect(7, 19, W - 14, H - 6.4 - 19, 'S');
        if (pages > 1) {
          pdf.setFont('helvetica', 'normal');
          pdf.setFontSize(7);
          pdf.setTextColor(0, 0, 0);
          pdf.text(`Page ${i} of ${pages}`, FR, FB + 3.4, { align: 'right' });
        }
      }
      addVyavasthaFooter(pdf);
      if (options.returnBase64) return pdf.output('datauristring').split(',')[1];
      if (options.print) {
        pdf.autoPrint();
        window.open(pdf.output('bloburl'), '_blank');
        return undefined;
      }
      const safeName = String(inv?.invoiceNumber || 'Draft').replace(/[\\/:*?"<>|]+/g, '-');
      pdf.save(`ExportInvoice-${safeName}.pdf`);
      return undefined;
    };

    /* ------------------------------- title ------------------------------- */
    setF('bold', 9.9);
    pdf.text('INVOICE CUM PACKING LIST', W / 2, 14.9, { align: 'center' });
    if (inv?.status === 'Draft') {
      setF('normal', 7);
      pdf.text('DRAFT — NOT YET ISSUED', W / 2, 17.6, { align: 'center' });
    }

    /* ============ row 1: exporter | invoice meta | exporter ref ========== */
    setF('normal', 7.6);
    pdf.text('Exporter', FL + 1.2, FT + 2.9);
    setF('bold', 8.6);
    pdf.text(':', FL + 18.0, FT + 2.9);
    setF('bold', 10.6);
    const expName = fitLine(pdf, cname, XV - (FL + 21.5) - 3, 10.6);
    pdf.setFontSize(expName.size);
    pdf.text(expName.text, FL + 21.5, FT + 3.4);

    setF('normal', 6.8);
    let ey = FT + 7.5;
    const expAddr = company.address ? pdf.splitTextToSize(String(company.address), XV - FL - 5) : [];
    expAddr.forEach((l) => {
      pdf.text(l, FL + 1.2, ey);
      ey += 3.94;
    });
    if (company.email) {
      pdf.text(`E-mail: ${company.email}`, FL + 1.2, ey);
      ey += 3.94;
    }
    const expContactY = Math.max(FT + 21.9, ey + 1.8);
    pdf.text(
      `Contact Person :  ${profile.contactPerson || '-'}, Contact No : ${profile.contactNo || '-'}`,
      FL + 1.0,
      expContactY
    );
    const y1 = Math.max(FT + 31.15, expContactY + 3.0);

    const r1Div = FT + 8.7;
    const r1Mid = FT + 25.6;

    /* invoice meta cell */
    const metaX = XV + 1.0;
    setF('bold', 6.8);
    pdf.text('Invoice No. & Date', metaX, FT + 2.4);
    setF('bold', 7.6);
    const invFit = fitLine(pdf, `${inv?.invoiceNumber || '-'} / ${inv?.invoiceDate || '-'}`, XV2 - metaX - 2, 7.6);
    pdf.setFontSize(invFit.size);
    pdf.text(invFit.text, XV + 4.0, FT + 7.5);

    setF('normal', 6.8);
    pdf.text("Buyer's Order No. & Date", metaX, FT + 14.3);
    setF('normal', 8.9);
    const orderFit = fitLine(pdf, inv?.buyersOrderNo || '-', XV2 - (XV + 4.0) - 2, 8.9);
    pdf.setFontSize(orderFit.size);
    pdf.text(orderFit.text, XV + 4.0, FT + 18.5);
    setF('normal', 7.7);
    const orderDateFit = fitLine(pdf, inv?.buyersOrderDate || '-', XV2 - (XV + 4.0) - 2, 7.7);
    pdf.setFontSize(orderDateFit.size);
    pdf.text(orderDateFit.text, XV + 4.0, FT + 24.5);

    /* exporter ref cell */
    setF('normal', 6.8);
    pdf.text('Exporter Ref.', XV2 + 5.5, FT + 2.2);
    const iecFit = fitLine(pdf, `IEC NO.: ${profile.iecNumber || '-'}`, FR - (XV2 + 4.25) - 2, 6.8);
    pdf.setFontSize(iecFit.size);
    pdf.text(iecFit.text, XV2 + 4.25, FT + 7.1);
    kv('GST No', company.gstin || '-', XV2 + 0.9, 167.0, 169.7, FT + 12.6, 6.8, FR - 172.7);
    kv('PAN No', company.pan || '-', XV2 + 0.9, 167.0, 169.7, FT + 19.0, 6.8, FR - 172.7);
    const lutFit = fitLine(pdf, `LUT NO : ${profile.lutNumber || '-'}`, FR - (XV2 + 0.6) - 2, 6.8);
    pdf.setFontSize(lutFit.size);
    pdf.text(lutFit.text, XV2 + 0.6, FT + 24.4);

    /* other reference strip */
    setF('normal', 8.6, [0, 0, 0], 'times');
    pdf.text('Other reference(s):', XV + 1.0, r1Mid + 4.0);
    setF('bold', 8.6, [0, 0, 0], 'times');
    const refFit = fitLine(pdf, logistics.otherReferences || '-', FR - (XV + 30.4) - 2, 8.6);
    pdf.setFontSize(refFit.size);
    pdf.text(refFit.text, XV + 30.4, r1Mid + 4.0);

    hline(XV, XV2, r1Div, 0.3);
    hline(XV, FR, r1Mid, 0.3);
    vline(XV2, FT, r1Mid, 0.3);
    hline(FL, FR, y1, 0.35);

    /* ============= row 2: Buyer (Bill To) | Ship To + country ============= */
    const bTop = y1;
    setF('bold', 7.6);
    pdf.text('Buyer (Bill To) :', FL + 1.0, bTop + 3.75);
    setF('bold', 7.6);
    const bName = fitLine(pdf, buyer.name || '-', XV - FL - 3.5, 7.6);
    pdf.setFontSize(bName.size);
    pdf.text(bName.text, FL + 1.0, bTop + 9.05);
    setF('bold', 6.8);
    let by = bTop + 15.05;
    const bAddr = buyer.address ? pdf.splitTextToSize(String(buyer.address), XV - FL - 3.5) : [];
    bAddr.forEach((l) => {
      pdf.text(l, FL + 1.0, by);
      by += 3.97;
    });
    const bContactY = Math.max(bTop + 30.85, by + 1.9);
    kv('Contact Person', buyer.contactPerson || '-', FL + 1.0, FL + 23.8, FL + 25.9, bContactY, 6.8, XV - (FL + 25.9) - 3);
    const bContactNoY = bContactY + 4.4;
    kv('Contact No', buyer.contactNo || '-', FL + 1.0, FL + 23.8, FL + 25.9, bContactNoY, 6.8, XV - (FL + 25.9) - 3);

    setF('bold', 7.6);
    pdf.text('Ship To :', XV + 1.0, bTop + 4.45);
    setF('bold', 6.8);
    let sy = bTop + 10.25;
    const shipTo = String(inv?.shipToAddress || '').trim();
    const shipAddr = shipTo ? pdf.splitTextToSize(shipTo, FR - XV - 3) : ['-'];
    shipAddr.forEach((l) => {
      pdf.text(l, XV + 1.0, sy);
      sy += 3.97;
    });
    const divY = Math.max(bTop + 25.75, sy + 1.0);
    const r2 = Math.max(bTop + 36.35, divY + 10.7, bContactNoY + 1.0);
    hline(XV, FR, divY, 0.3);
    const midX = 154.8;
    vline(midX, divY, r2, 0.3);
    setF('normal', 6.8);
    pdf.text('Country of origin of goods', XV + (midX - XV) / 2, divY + 3.8, { align: 'center' });
    pdf.text('Country of final destination', midX + (FR - midX) / 2, divY + 3.8, { align: 'center' });
    setF('bold', 7.6);
    const originFit = fitLine(pdf, inv?.countryOfOrigin || '-', midX - XV - 4, 7.6);
    pdf.setFontSize(originFit.size);
    pdf.text(originFit.text, XV + (midX - XV) / 2, divY + 9.0, { align: 'center' });
    const destFit = fitLine(pdf, inv?.countryOfDestination || '-', FR - midX - 4, 7.6);
    pdf.setFontSize(destFit.size);
    pdf.text(destFit.text, midX + (FR - midX) / 2, divY + 9.0, { align: 'center' });
    hline(FL, FR, r2, 0.35);

    /* ==================== row 3: logistics grid =========================== */
    const r3 = r2 + 30;
    /* continuous exporter | right-block divider down to the table (target x=107.2) */
    vline(XV, FT, r3, 0.3);
    const l1 = r2 + 10.32;
    const l2 = r2 + 19.84;
    hline(FL, FR, l1, 0.3);
    hline(FL, FR, l2, 0.3);
    const L2X = 52.1;
    vline(L2X, r2, r3, 0.3);

    const leftCells = [
      ['Pre-Carriage by', logistics.preCarriage, r2 + 3.7, r2 + 9.2],
      ['Place of Receipt by pre-carrier', logistics.placeOfReceipt, r2 + 3.7, r2 + 9.2],
      ['Vessel / Flight No.', logistics.vesselFlight, r2 + 13.5, r2 + 19.0],
      ['Port of Loading', logistics.portOfLoading, r2 + 13.5, r2 + 19.0],
      ['Port of Discharge', logistics.portOfDischarge, r2 + 22.9, r2 + 28.7],
      ['Final Destination', logistics.finalDestination, r2 + 22.9, r2 + 28.7]
    ];
    leftCells.forEach(([label, value, ly, vy], i) => {
      const x = i % 2 === 0 ? FL + 1.2 : L2X + 1.0;
      const w = (i % 2 === 0 ? L2X : XV) - x - 2;
      setF('normal', 6.8);
      pdf.text(label, x, ly);
      setF('bold', 7.6);
      const fit = fitLine(pdf, value || '-', w, 7.6);
      pdf.setFontSize(fit.size);
      pdf.text(fit.text, x + 0.7, vy);
    });

    const rLabel = 'Terms of Delivery :';
    setF('bold', 7.6);
    pdf.text(rLabel, XV + 1.0, r2 + 6.3);
    let rValX = XV + 1.0 + pdf.getTextWidth(rLabel) + 2.5;
    setF('bold', 6.8);
    const tFit = fitLine(pdf, inv?.termsOfDelivery || '-', FR - rValX - 2, 6.8);
    pdf.setFontSize(tFit.size);
    pdf.text(tFit.text, rValX, r2 + 6.3);
    const pLabel = 'Payment Terms  :';
    setF('bold', 7.6);
    pdf.text(pLabel, XV + 1.0, r2 + 15.5);
    rValX = XV + 1.0 + pdf.getTextWidth(pLabel) + 2.5;
    setF('bold', 6.8);
    const pFit = fitLine(pdf, inv?.paymentTerms || '-', FR - rValX - 2, 6.8);
    pdf.setFontSize(pFit.size);
    pdf.text(pFit.text, rValX, r2 + 15.5);
    setF('normal', 7.6);
    const claimFit = fitLine(pdf, CLAIM_DRAWBACK_LINE, FR - XV - 3, 7.6);
    pdf.setFontSize(claimFit.size);
    pdf.text(claimFit.text, XV + 1.0, r2 + 25.3);

    /* ========================= customs table ============================= */
    const T3 = r3;
    const HEAD_H = 12.6;
    const headBottom = T3 + HEAD_H;
    hline(FL, FR, T3, 0.35);
    hline(FL, FR, headBottom, 0.35);

    const headerCells = [
      ['Marks &', 'Numbers.', 'Container no.'],
      ['No. & Kind', 'of Packages'],
      ['Description of Goods'],
      ['Total', 'Quantity'],
      ['RATE', currency],
      ['AMOUNT', currency]
    ];
    setF('bold', 6.8);
    headerCells.forEach((lines, ci) => {
      const cx = (COLS[ci] + COLS[ci + 1]) / 2;
      let hy = T3 + 3.4;
      lines.forEach((l) => {
        pdf.text(l, cx, hy, { align: 'center' });
        hy += 3.97;
      });
    });

    let byy = headBottom + 4.1;
    items.forEach((it, i) => {
      const descLines = pdf.splitTextToSize(String(it.description || '-'), DESC_R - (DESC_L + 7.94) - 1.5);
      const rowCount = Math.max(descLines.length, 1);
      setF('normal', 6.8);
      pdf.text(String(i + 1), (COLS[0] + COLS[1]) / 2, byy, { align: 'center' });
      const pkgFit = fitLine(pdf, it.packages || '-', COLS[2] - COLS[1] - 3, 6.8);
      pdf.setFontSize(pkgFit.size);
      pdf.text(pkgFit.text, (COLS[1] + COLS[2]) / 2, byy, { align: 'center' });
      const qty = Number(it.quantity) || 0;
      const qtyFit = fitLine(pdf, `${qty}${it.unit ? ` ${it.unit}` : ''}`, COLS[4] - COLS[3] - 3, 6.8);
      pdf.setFontSize(qtyFit.size);
      pdf.text(qtyFit.text, (COLS[3] + COLS[4]) / 2, byy, { align: 'center' });
      setF('normal', 6.8);
      pdf.text(poMoney(it.rate), (COLS[4] + COLS[5]) / 2, byy, { align: 'center' });
      pdf.text(poMoney(it.amount), (COLS[5] + COLS[6]) / 2, byy, { align: 'center' });
      /* description with the "n )" item prefix and hanging indent */
      setF('normal', 7.6);
      const num = String(i + 1);
      pdf.text(num, DESC_L + 2.35, byy);
      pdf.text(')', DESC_L + 2.35 + pdf.getTextWidth(num) + 1.0, byy);
      descLines.forEach((l, li) => pdf.text(l, DESC_L + 7.94, byy + li * 4.5));
      byy += Math.max(rowCount, 1) * 4.5;
    });

    const bottomH = 54.5;
    const availEnd = Math.min(T3 + 119.3, FB - bottomH);
    const needBreak = byy + 1.5 > availEnd;
    const bodyEnd = needBreak ? byy + 1.5 : availEnd;
    hline(FL, DESC_R, bodyEnd, 0.3);
    vline(COLS[1], T3, bodyEnd, 0.3);
    vline(COLS[2], T3, bodyEnd, 0.3);
    vline(DESC_R, T3, needBreak ? bodyEnd : FB, 0.35);
    vline(QTY_X, T3, needBreak ? bodyEnd : bodyEnd + 16.05, 0.3);
    vline(AMT_X, T3, needBreak ? bodyEnd : bodyEnd + 21.95, 0.3);

    /* ============ lower block: Rule 96A, weights, totals ================= */
    const drawBottom = (top) => {
      const h1 = top + 10.49;
      const y3 = top + 16.05;
      const rA = y3 + 18.08;
      const rB = y3 + 27.43;
      const rR = y3 + 5.9;

      hline(FL, DESC_R, h1, 0.3);
      hline(FL, FR, y3, 0.35);
      hline(FL, DESC_R, rA, 0.3);
      hline(FL, DESC_R, rB, 0.3);
      hline(AMT_X, FR, rR, 0.3);
      vline(DESC_R, top, FB, 0.35);
      vline(QTY_X, top, y3, 0.3);
      vline(AMT_X, top, rR, 0.3);

      /* Rule 96A export undertaking */
      setF('normal', 6.8);
      pdf.text('SUPPLY MEANT FOR EXPORT UNDER BOND OR LETTER OF UNDERTAKING WITHOUT', FL + 1.7, top + 4.5);
      pdf.text('PAYMENT OF IGST AS PER RULE 96A OF CGST RULES,2017. ARN-DT : 07-09-2019', FL + 1.7, top + 8.5);

      /* weights */
      setF('normal', 6.8);
      pdf.text('NET WEIGHT :', FL + 1.6, top + 14.4);
      pdf.text(inv?.netWeight || '-', FL + 23.1, top + 14.4);
      pdf.text('GROSS WEIGHT :', FL + 63.5, top + 14.4);
      pdf.text(inv?.grossWeight || '-', FL + 88.3, top + 14.4);

      /* amount chargeable + MEIS claim */
      setF('bold', 8.6, [0, 0, 0], 'times');
      pdf.text('Amount Chargeable :', FL + 1.4, y3 + 4.1);
      setF('normal', 6.8, [0, 0, 0], 'times');
      pdf.text('(in Words / currency)', FL + 1.4, y3 + 8.3);
      setF('bold', 8.6, [0, 0, 0], 'times');
      const wordsFit = fitLine(pdf, `${currency} ${words}`, DESC_R - 43.8 - 2, 8.6, 6.2);
      pdf.setFontSize(wordsFit.size);
      pdf.text(wordsFit.text, 43.8, y3 + 4.2);
      setF('bold', 8.6, [0, 0, 0], 'times');
      pdf.text('We intend to claim rewards under Merchandise Exports from India Scheme', FL + 1.4, y3 + 13.3);
      pdf.text('(MEIS) and Duty Drawback Scheme and RODTEP', FL + 1.4, y3 + 17.3);

      /* bank */
      setF('bold', 7.7, [0, 0, 0], 'times');
      pdf.text(`Bank Name : ${bank.bankName || '-'}. Branch : ${bank.branch || '-'}.`, FL + 1.4, y3 + 21.8);
      pdf.text(`A/c No  : ${bank.accountNumber || '-'}. SWIFT Code : ${bank.swiftCode || '-'}`, FL + 1.4, y3 + 25.5);
      if (inv?.exchangeRate && inv?.conversionDate) {
        setF('normal', 6.8, [0, 0, 0], 'times');
        pdf.text(`Exchange rate: 1 ${currency} = ${inv.exchangeRate} INR. Conversion date: ${inv.conversionDate}`, FL + 1.4, y3 + 28.7);
      }

      /* declaration */
      setF('bold', 6.8, [0, 0, 0], 'times');
      pdf.text('Declaration :', FL + 1.4, y3 + 29.9);
      setF('normal', 6.0);
      pdf.splitTextToSize(String(inv?.declaration || ''), DESC_R - FL - 3.5).forEach((l, li) => {
        pdf.text(l, FL + 1.4, y3 + 34.1 + li * 3.5);
      });

      /* total value + signature */
      setF('normal', 7.6);
      pdf.text(`Total Amount (${currency})`, AMT_X - 0.5, y3 + 4.3, { align: 'right' });
      setF('bold', 8.6, [0, 0, 0], 'times');
      pdf.text(poMoney(totalAmount), FR - 4.3, y3 + 4.2, { align: 'right' });
      setF('bold', 9.1);
      const nameW = pdf.getTextWidth(cname);
      pdf.text(cname, FR - 1.5, FB - 11.5, { align: 'right' });
      const forW = pdf.getTextWidth('For');
      pdf.text('For', FR - 1.5 - nameW - 8 - forW, FB - 11.5);
      return true;
    };

    if (needBreak) {
      pdf.addPage();
      hline(FL, DESC_R, FT + 5, 0.35);
      drawBottom(FT + 5);
    } else {
      drawBottom(bodyEnd);
    }

    return finish();
  } catch (error) {
    console.error('Error generating Export Invoice PDF:', error);
    alert('Error generating Export Invoice PDF. Check console for details.');
    return undefined;
  }
};
