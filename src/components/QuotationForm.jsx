import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FileText } from 'lucide-react';
import * as XLSX from 'xlsx';
import { calculateGSTAmount, calculateLineAmount, calculateTotals } from '../utils/calculations.js';
import { CURRENCIES, amountInWords as wordsFor, convertToINR, getCurrency, isForeignCurrency, money } from '../utils/currency.js';
import { generateQuotationPDF } from '../services/pdfGenerator.js';
import QuotationPreview from './QuotationPreview.jsx';
import { getTemplateColumns, getTemplateConfig } from '../utils/quotationTemplates.js';
import QuantityPricingEntryTable from './QuantityPricingEntryTable.jsx';
import QuotationTemplateManager from './QuotationTemplateManager.jsx';
import { getCompanyLegalName, getCompanyProfile } from '../utils/companyBranding.js';
import { getNextSequentialNumber } from '../utils/sequenceGenerator.js';
import ProjectIdAutocomplete from './ProjectIdAutocomplete.jsx';
import SearchableSelect from './SearchableSelect.jsx';
import { isAdmin } from '../utils/auth.js';
import { getBOMs } from '../utils/storeService.js';
import AddableSelect from './AddableSelect.jsx';
import { DEFAULT_UNITS } from '../utils/addableMasters.js';
import { listInventoryItemLookup } from '../services/inventoryApi.js';
import { createQuotation, listQuotationTemplates, reserveNextQuotationNumber, updateQuotation, updateQuotationTemplate } from '../services/quotationApi.js';
import { EMPTY_CUSTOMER_DETAILS, normalizeCustomerDetails } from '../utils/customerDetails.js';
import { normalizeQuotationItems } from '../utils/quotationItems.js';
import { mapQuotationExcelRows, QUOTATION_EXCEL_COLUMNS } from '../utils/quotationExcelImport.js';
import { validateQuantityTiers } from '../utils/quotationPricing.js';
import { toSerializableQuotationPayload } from '../utils/quotationSerialization.js';
import CountryCodePhoneInput from './CountryCodePhoneInput.jsx';
import { formatCustomerPhone } from '../../shared/customerPhone.js';
import ButtonLoader from './loading/ButtonLoader.jsx';
import DeleteIconButton from './DeleteIconButton.jsx';

const emptyItem = {
  partNumber: '',
  itemName: '',
  hsnSac: '',
  quantity: '',
  unit: 'Nos',
  unitPrice: '',
  gst: '18',
  tierPrices: {}
};

const OPTIONAL_QUOTATION_ITEM_FIELDS = new Set(['itemName', 'quantity', 'unitPrice']);

const growTextarea = (el) => {
  if (!el || typeof el.scrollHeight !== 'number') return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
};

const DEFAULT_TERMS_TEMPLATES = [
  {
    id: 'template-1',
    number: 1,
    name: 'Template 1',
    content:
      'Payment terms: 50% advance along with purchase order, balance against delivery.\n' +
      'Prices are ex-works and exclusive of GST.\n' +
      'Delivery timeline: 2-3 weeks from receipt of technically and commercially clear PO.\n' +
      'Quotation validity: 30 days from the date of issue.'
  },
  {
    id: 'template-2',
    number: 2,
    name: 'Template 2',
    content:
      'Payment: 100% against proforma invoice prior to dispatch.\n' +
      'Taxes: GST extra as applicable at the time of invoicing.\n' +
      'Freight & insurance: Borne by customer on actual basis.\n' +
      'Warranty: 12 months standard manufacturing warranty from dispatch date.'
  },
  {
    id: 'template-3',
    number: 3,
    name: 'Template 3',
    content:
      'Payment terms: Net 30 days from invoice date.\n' +
      'Transit insurance: To be arranged by buyer.\n' +
      'Delivery: Ex-factory basis.\n' +
      'Dispute resolution subject to the mutually agreed jurisdiction.'
  }
];

const TERMS_TEMPLATES_KEY = 'termsAndConditionsTemplates';

const loadTermsTemplates = () => {
  try {
    const stored = localStorage.getItem(TERMS_TEMPLATES_KEY);
    if (!stored) {
      localStorage.setItem(TERMS_TEMPLATES_KEY, JSON.stringify(DEFAULT_TERMS_TEMPLATES));
      return DEFAULT_TERMS_TEMPLATES;
    }
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_TERMS_TEMPLATES;
  } catch {
    return DEFAULT_TERMS_TEMPLATES;
  }
};

const QuotationForm = ({ initialData = null, onCancel = null }) => {
  const [isTemplateMenuOpen, setIsTemplateMenuOpen] = useState(false);
  const [hoveredTemplateId, setHoveredTemplateId] = useState('');
  const [isAddTemplateOpen, setIsAddTemplateOpen] = useState(false);
  const [newTemplateName, setNewTemplateName] = useState('');
  const [newTemplateContent, setNewTemplateContent] = useState('');
  const [templateLoading, setTemplateLoading] = useState(true);
  const [templateLoadError, setTemplateLoadError] = useState('');
  const [templateManagerOpen, setTemplateManagerOpen] = useState(false);
  const [companyDetails, setCompanyDetails] = useState(() => {
    const profile = getCompanyProfile();
    return initialData?.companyDetails || {
      companyName: getCompanyLegalName(),
      phone: profile.phone || '',
      email: profile.email || '',
      gstin: profile.gstin || '',
      state: profile.state || '',
      address: profile.address || '',
      bankName: profile.bankName || profile.bankDetails?.bankName || '',
      accountNumber: profile.accountNumber || profile.bankDetails?.accountNumber || '',
      ifscCode: profile.ifscCode || profile.bankDetails?.ifscCode || '',
      branch: profile.branch || profile.bankDetails?.branch || ''
    };
  });

  const [customerDetails, setCustomerDetails] = useState(() =>
    normalizeCustomerDetails(initialData?.customerDetails, EMPTY_CUSTOMER_DETAILS)
  );

  const [quotationDetails, setQuotationDetails] = useState(() => ({
    quotationTemplate: initialData?.quotationDetails?.quotationTemplate || '',
    templateVersion: initialData?.quotationDetails?.templateVersion || 0,
    templateSnapshot: initialData?.quotationDetails?.templateSnapshot || null,
    quotationNumber: initialData?.quotationDetails?.quotationNumber || '',
    quotationDate: initialData?.quotationDetails?.quotationDate || initialData?.quotationDetails?.date || new Date().toISOString().slice(0, 10),
    validUntil: initialData?.quotationDetails?.validUntil || '',
    projectId: initialData?.quotationDetails?.projectId || '',
    bomId: initialData?.quotationDetails?.bomId || '',
    placeOfSupply: initialData?.quotationDetails?.placeOfSupply || '',
    termsAndConditions: initialData?.quotationDetails?.termsAndConditions || '',
    discount: initialData?.quotationDetails?.discount || '',
    currency: initialData?.quotationDetails?.currency || 'INR',
    exchangeRate: initialData?.quotationDetails?.exchangeRate ?? '',
    rateDate: initialData?.quotationDetails?.rateDate || '',
    taxMode: initialData?.quotationDetails?.taxMode || 'intra',
    notes: initialData?.quotationDetails?.notes || ''
  }));
  const [lockedCustomerFields, setLockedCustomerFields] = useState({});
  const [isTemplateConfirmed, setIsTemplateConfirmed] = useState(
    Boolean(initialData?.quotationDetails?.quotationTemplate)
  );
  const [templateConfirmModal, setTemplateConfirmModal] = useState(null);

  const handleSelectTemplate = (template) => {
    setTemplateConfirmModal(template);
  };

  const handleConfirmTemplate = (template) => {
    setQuotationDetails((prev) => ({
      ...prev,
      quotationTemplate: template.id,
      templateVersion: template.version,
      templateSnapshot: template.config,
      termsAndConditions: prev.termsAndConditions || template.config?.termsAndConditions || ''
    }));
    setIsTemplateConfirmed(true);
    setTemplateConfirmModal(null);
  };

  const [quotationTemplates, setQuotationTemplates] = useState([]);
  const selectableQuotationTemplates = quotationTemplates.filter((template) => template.active);
  const selectedTemplateRecord = quotationTemplates.find((template) => template.id === quotationDetails.quotationTemplate);
  const templateConfig = getTemplateConfig(
    quotationDetails.templateSnapshot || selectedTemplateRecord,
    quotationTemplates
  );
  const isQuantityBasedTemplate = templateConfig?.templateType === 'quantity_based';

  useEffect(() => {
    let active = true;
    setTemplateLoading(true);
    listQuotationTemplates()
      .then((templates) => {
        if (!active) return;
        setQuotationTemplates(templates);
        setTemplateLoadError('');
      })
      .catch((error) => {
        if (active) setTemplateLoadError(`Could not load quotation templates from PostgreSQL: ${error.message}`);
      })
      .finally(() => {
        if (active) setTemplateLoading(false);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
      if (quotationDetails.templateSnapshot || !selectedTemplateRecord?.config) return;
      setQuotationDetails((current) => current.templateSnapshot ? current : {
        ...current,
        templateVersion: selectedTemplateRecord.version,
        templateSnapshot: selectedTemplateRecord.config
      });
  }, [quotationDetails.templateSnapshot, selectedTemplateRecord]);

  const [items, setItems] = useState(() => (initialData?.items && initialData.items.length > 0
    ? normalizeQuotationItems(initialData.items, initialData.quotationDetails?.quotationTemplate)
    : [{ ...emptyItem }]));
  const [quotationExcelPreview, setQuotationExcelPreview] = useState(null);
  const [quotationExcelMessage, setQuotationExcelMessage] = useState('');
  const [quotationMachineEquipmentItems, setQuotationMachineEquipmentItems] = useState([]);
  const [quotationMachineItemsLoading, setQuotationMachineItemsLoading] = useState(false);
  const [quotationMachineItemsError, setQuotationMachineItemsError] = useState('');
  const [quotationMachineItemsReload, setQuotationMachineItemsReload] = useState(0);

  useEffect(() => {
    if (initialData) {
      if (initialData.companyDetails) setCompanyDetails(initialData.companyDetails);
      if (initialData.customerDetails) {
        setCustomerDetails((previous) => normalizeCustomerDetails(initialData.customerDetails, previous));
      }
      if (initialData.quotationDetails) {
        setQuotationDetails({
          ...initialData.quotationDetails,
          quotationNumber: initialData.quotationDetails.quotationNumber || '',
          quotationDate: initialData.quotationDetails.quotationDate || initialData.quotationDetails.date || new Date().toISOString().slice(0, 10),
          validUntil: initialData.quotationDetails.validUntil || '',
          currency: initialData.quotationDetails.currency || 'INR',
          exchangeRate: initialData.quotationDetails.exchangeRate ?? '',
          rateDate: initialData.quotationDetails.rateDate || '',
          taxMode: initialData.quotationDetails.taxMode || 'intra'
        });
        const bomId = initialData.quotationDetails.bomId || '';
        if (bomId) {
          setSelectedBomId(bomId);
          const allBOMs = getBOMs();
          const projId = initialData.quotationDetails.projectId || '';
          if (projId) {
            setAvailableBOMs(allBOMs.filter((b) => b.projectId === projId));
          }
        }
      }
      if (initialData.items && initialData.items.length > 0) {
        setItems(normalizeQuotationItems(initialData.items, initialData.quotationDetails?.quotationTemplate));
      }
      if (initialData.fromProjectRequest && initialData.quotationDetails?.projectId) {
        handleProjectLookup(initialData.quotationDetails.projectId, {
          customerDetails: initialData.customerDetails || {},
          items: initialData.enquiryDetails?.items || initialData.items || []
        });
      }
    }
  }, [initialData]);

  const [projectAutoLinkMsg, setProjectAutoLinkMsg] = useState('');
  const [selectedBomId, setSelectedBomId] = useState(initialData?.quotationDetails?.bomId || '');
  const [availableBOMs, setAvailableBOMs] = useState([]);

  useEffect(() => {
    if (quotationDetails.quotationTemplate !== 'machine_equipment' && !isQuantityBasedTemplate) return undefined;
    let active = true;
    setQuotationMachineItemsLoading(true);
    setQuotationMachineItemsError('');
    listInventoryItemLookup()
      .then((records) => { if (active) setQuotationMachineEquipmentItems(records); })
      .catch((error) => {
        if (active) setQuotationMachineItemsError(error.message || 'Inventory Item Master could not be loaded.');
      })
      .finally(() => { if (active) setQuotationMachineItemsLoading(false); });
    return () => { active = false; };
  }, [quotationDetails.quotationTemplate, isQuantityBasedTemplate, quotationMachineItemsReload]);

  const quotationMachineItemOptions = useMemo(() => quotationMachineEquipmentItems.map((item) => ({
    value: String(item.itemCode),
    label: `${item.itemCode} — ${item.itemName}`,
    hint: [item.description, item.category, item.specification].filter(Boolean).join(' · ')
  })), [quotationMachineEquipmentItems]);

  const handleTemplateSaved = (savedTemplate) => {
    setQuotationTemplates((current) => [
      savedTemplate,
      ...current.filter((template) => template.id !== savedTemplate.id)
    ]);
  };

  const persistQuantityTiers = async (quantityTiers) => {
    const currentTemplate = quotationTemplates.find((template) => template.id === quotationDetails.quotationTemplate);
    const baseSnapshot = quotationDetails.templateSnapshot || selectedTemplateRecord?.config || currentTemplate?.config;
    if (!baseSnapshot) throw new Error('The active quotation template was not loaded.');
    const snapshot = { ...baseSnapshot, quantityTiers };
    setQuotationDetails((current) => ({
      ...current,
      templateSnapshot: snapshot
    }));
    return snapshot;
  };

  const handleAddQuantityTier = async (updatedTiers) => {
    const validation = validateQuantityTiers(updatedTiers);
    if (validation) throw new Error(validation);
    await persistQuantityTiers(updatedTiers);
  };

  const handleRemoveQuantityTier = async (tier, updatedTiers) => {
    const validation = validateQuantityTiers(updatedTiers);
    if (validation) throw new Error(validation);
    await persistQuantityTiers(updatedTiers);
    setItems((current) => current.map((item) => {
      const tierPrices = { ...(item.tierPrices || {}) };
      delete tierPrices[tier.id];
      return { ...item, tierPrices };
    }));
  };

  const handleUpdateQuantityTier = async (_tier, updatedTiers) => {
    const validation = validateQuantityTiers(updatedTiers);
    if (validation) throw new Error(validation);
    await persistQuantityTiers(updatedTiers);
  };

  const handleProjectLookup = (pid, directData) => {
    setQuotationDetails((prev) => ({ ...prev, projectId: pid }));
    setSelectedBomId('');
    if (!pid || !pid.trim()) {
      setProjectAutoLinkMsg('');
      setLockedCustomerFields({});
      setAvailableBOMs([]);
      return;
    }

    const data = directData;
    const allBOMs = getBOMs();
    const projectBOMs = allBOMs.filter((b) => b.projectId === pid);
    setAvailableBOMs(projectBOMs);

    if (data && (data.customerDetails?.customerName || data.customerDetails?.companyName || (data.items && data.items.length > 0))) {
      if (data.customerDetails) {
        const sourceCustomerDetails = normalizeCustomerDetails(data.customerDetails);
        setCustomerDetails((prev) => ({
          ...prev,
          customerName: sourceCustomerDetails.customerName || prev.customerName,
          companyName: sourceCustomerDetails.companyName || prev.companyName,
          address: sourceCustomerDetails.address || prev.address,
          contactNumber: sourceCustomerDetails.contactNumber || prev.contactNumber,
          countryCode: sourceCustomerDetails.countryCode || prev.countryCode,
          nationalNumber: sourceCustomerDetails.nationalNumber || prev.nationalNumber,
          countryIso: sourceCustomerDetails.countryIso || prev.countryIso,
          email: sourceCustomerDetails.email || prev.email,
          gstNumber: sourceCustomerDetails.gstNumber || prev.gstNumber,
          state: sourceCustomerDetails.state || prev.state
        }));
        setLockedCustomerFields({
          customerName: Boolean(sourceCustomerDetails.customerName?.trim()),
          companyName: Boolean(sourceCustomerDetails.companyName?.trim()),
          address: Boolean(sourceCustomerDetails.address?.trim()),
          contactNumber: Boolean(sourceCustomerDetails.contactNumber?.trim()),
          email: Boolean(sourceCustomerDetails.email?.trim()),
          gstNumber: Boolean(sourceCustomerDetails.gstNumber?.trim()),
          state: Boolean(sourceCustomerDetails.state?.trim())
        });
      }

      if (data.items && data.items.length > 0) {
        const isBlank = items.length === 1 && !items[0].itemName.trim();
        if (isBlank) {
          const mappedItems = data.items.map((projItem) => {
            const qItem = {
              itemCode: projItem.itemCode || '',
              itemName: projItem.itemName || '',
              hsnSac: '',
              materialSpec: projItem.materialSpec || '',
              quantity: projItem.quantity || '',
              unit: projItem.unit || 'Nos',
              unitPrice: 0,
              gst: '18',
              notes: projItem.notes || ''
            };
            qItem.partNumber = projItem.partNumber || projItem.drawingNo || '';
            if (projItem.drawingFileId) qItem.drawingFileId = projItem.drawingFileId;
            if (projItem.drawingFileName) qItem.drawingFileName = projItem.drawingFileName;
            return qItem;
          });
          setItems(mappedItems);
        }
      }

      const bomMsg = projectBOMs.length > 0
        ? `✓ Linked to Project: ${pid} (${data.customerDetails?.companyName || data.customerDetails?.customerName || 'Matched'}) — ${projectBOMs.length} item list(s) available`
        : `✓ Linked to Project: ${pid} (${data.customerDetails?.companyName || data.customerDetails?.customerName || 'Matched'}) — No item list available`;
      setProjectAutoLinkMsg(bomMsg);
    } else {
      setProjectAutoLinkMsg('');
    }
  };

  const handleProjectIdChange = (projectId) => {
    const previousProjectId = String(quotationDetails.projectId || '').trim().toUpperCase();
    const nextProjectId = String(projectId || '').trim().toUpperCase();
    if (previousProjectId !== nextProjectId && Object.values(lockedCustomerFields).some(Boolean)) {
      setCustomerDetails((previous) => {
        const next = { ...previous };
        Object.entries(lockedCustomerFields).forEach(([field, isProjectLinked]) => {
          if (isProjectLinked) next[field] = '';
        });
        return next;
      });
      setLockedCustomerFields({});
      setProjectAutoLinkMsg('');
      setSelectedBomId('');
      setAvailableBOMs([]);
    }
    setQuotationDetails((previous) => ({ ...previous, projectId }));
  };
  

  const handleBOMSelect = (bomId) => {
    if (!bomId) {
      setSelectedBomId('');
      return;
    }
    const bom = availableBOMs.find((b) => b.id === bomId);
    if (!bom) return;
    setSelectedBomId(bomId);
    if (bom.remarks && bom.remarks.trim()) {
      setQuotationDetails((prev) => ({ ...prev, notes: bom.remarks }));
    }
    const bomItems = bom.items.map((bomItem) => {
      return {
        itemName: bomItem.materialName || bomItem.materialId || '',
        hsnSac: bomItem.hsnSac || '',
        quantity: bomItem.requiredQty || '',
        unit: bomItem.unit || 'Nos',
        unitPrice: bomItem.unitPrice || '',
        gst: '18',
        partNumber: bomItem.partNumber || bom.drawingNumber || '',
        bomMaterialId: bomItem.materialId || '',
        bomGrade: bomItem.grade || '',
        bomSpec: bomItem.spec || '',
        bomSize: bomItem.sizeDimensions || ''
      };
    });
    if (bomItems.length > 0) {
      setItems(bomItems);
    }
  };


  const [termsTemplates, setTermsTemplates] = useState(loadTermsTemplates);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [termsMessage, setTermsMessage] = useState('');
  const [errors, setErrors] = useState({
    customerName: '',
    projectId: '',
    itemsError: '',
    exchangeRate: '',
    items: []
  });

  const handleCompanyChange = (event) => {
    const { name, value } = event.target;
    setCompanyDetails((prev) => ({
      ...prev,
      [name]: value
    }));
  };

  const handleCustomerChange = (event) => {
    const { name, value } = event.target;
    setCustomerDetails((prev) => ({
      ...prev,
      [name]: value
    }));
  };

  const normalizeTermsLines = (text) => {
    return String(text)
      .split(/\r?\n/)
      .map((line, index) => {
        const content = line.replace(/^\s*\d+\.\s*/, '');
        return `${index + 1}. ${content}`;
      })
      .join('\n');
  };

  const handleQuotationChange = (event) => {
    const { name, value } = event.target;
    if ((name === 'exchangeRate' || name === 'currency') && errors.exchangeRate) {
      setErrors((prev) => ({ ...prev, exchangeRate: '' }));
    }
    setQuotationDetails((prev) => ({
      ...prev,
      [name]: name === 'termsAndConditions' ? normalizeTermsLines(value) : value
    }));
  };

  const handleTermsKeyDown = (event) => {
    if (event.key !== 'Enter') {
      return;
    }

    event.preventDefault();
    const textarea = event.target;
    const { selectionStart, selectionEnd, value } = textarea;
    const before = value.slice(0, selectionStart);
    const after = value.slice(selectionEnd);
    const lineNumber = before.split(/\r?\n/).length + 1;
    const newValue = `${before}\n${lineNumber}. ${after}`;

    setQuotationDetails((prev) => ({
      ...prev,
      termsAndConditions: newValue
    }));

    window.requestAnimationFrame(() => {
      const cursorPos = selectionStart + String(`\n${lineNumber}. `).length;
      textarea.setSelectionRange(cursorPos, cursorPos);
    });
  };

  const applyTermsTemplate = (template) => {
    if (!template) return;

    setSelectedTemplateId(template.id);
    setQuotationDetails((prev) => ({
      ...prev,
      termsAndConditions: normalizeTermsLines(template.content)
    }));
    setTermsMessage(`${template.name || `Template ${template.number}`} applied.`);
    setIsTemplateMenuOpen(false);
    setHoveredTemplateId('');
  };

  const getNextTemplateNumber = (templates) => {
    if (!templates || templates.length === 0) return 1;
    const numbers = templates.map((t) => {
      const match = (t.name || '').match(/Template\s*(\d+)/i);
      return match ? parseInt(match[1], 10) : (t.number || 0);
    });
    return Math.max(...numbers, 0) + 1;
  };

  const saveTermsTemplate = () => {
    const content = String(quotationDetails.termsAndConditions || '').trim();
    if (!content) {
      setTermsMessage('Enter conditions first, then save them as a template.');
      return;
    }

    const nextNumber = getNextTemplateNumber(termsTemplates);
    const newTemplate = {
      id: `template-${Date.now()}`,
      number: nextNumber,
      name: `Template ${nextNumber}`,
      content
    };

    const updated = [...termsTemplates, newTemplate];
    setTermsTemplates(updated);
    setSelectedTemplateId(newTemplate.id);
    localStorage.setItem(TERMS_TEMPLATES_KEY, JSON.stringify(updated));
    setTermsMessage(`${newTemplate.name} saved.`);
  };

  const handleAddTemplate = (event) => {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    const nextNumber = getNextTemplateNumber(termsTemplates);
    const name = (newTemplateName || `Template ${nextNumber}`).trim();
    const content = newTemplateContent.trim();

    if (!content) {
      alert('Please enter Terms & Conditions content.');
      return;
    }

    const newTemplate = {
      id: `template-${Date.now()}`,
      number: nextNumber,
      name,
      content: normalizeTermsLines(content)
    };
    const updated = [...termsTemplates, newTemplate];

    setTermsTemplates(updated);
    setSelectedTemplateId(newTemplate.id);
    setQuotationDetails((prev) => ({
      ...prev,
      termsAndConditions: normalizeTermsLines(content)
    }));
    localStorage.setItem(TERMS_TEMPLATES_KEY, JSON.stringify(updated));
    setNewTemplateName('');
    setNewTemplateContent('');
    setIsAddTemplateOpen(false);
    setIsTemplateMenuOpen(false);
    setTermsMessage(`${name} added and applied.`);
  };

  const deleteTermsTemplate = (id) => {
    const template = termsTemplates.find((item) => item.id === id);
    if (!template || !window.confirm(`Delete ${template.name || `Template ${template.number}`}?`)) {
      return;
    }

    const updated = termsTemplates.filter((item) => item.id !== id);
    setTermsTemplates(updated);
    if (selectedTemplateId === id) {
      setSelectedTemplateId('');
    }
    localStorage.setItem(TERMS_TEMPLATES_KEY, JSON.stringify(updated));
    setTermsMessage(`${template.name || `Template ${template.number}`} deleted.`);
  };

  const handleItemChange = (index, event) => {
    const { name, value } = event.target;
    setItems((prev) => {
      const next = [...prev];
      next[index] = {
        ...next[index],
        [name]: value
      };
      return next;
    });
  };

  const handleItemFieldChange = (index, field, value) => {
    setItems((prev) => {
      const next = [...prev];
      next[index] = {
        ...next[index],
        [field]: value
      };
      return next;
    });
  };

  const handleUnitChange = (index, value) => {
    setItems((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], unit: value };
      return next;
    });
  };

  const addItem = (item = { ...emptyItem }) => {
    setItems((prev) => [...prev, item]);
  };

  const selectQuantityInventoryItem = (index, itemCode) => {
    const selected = quotationMachineEquipmentItems.find((item) => String(item.itemCode) === String(itemCode));
    if (!selected) {
      setItems((previous) => {
        const next = [...previous];
        next[index] = {
          ...next[index],
          inventoryItemCode: '',
          partNumber: String(itemCode || '').trim(),
          inventoryItemId: null,
          inventoryItemSnapshot: null
        };
        return next;
      });
      return;
    }
    setItems((previous) => {
      const next = [...previous];
      next[index] = {
        ...next[index],
        inventoryItemCode: selected.itemCode,
        partNumber: selected.itemCode,
        itemName: selected.itemName || selected.description || next[index]?.itemName || '',
        unit: selected.unit || next[index]?.unit || 'Nos',
        hsnSac: selected.hsnSac || next[index]?.hsnSac || ''
      };
      return next;
    });
  };

  const handleQuotationExcelFileChange = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setQuotationExcelMessage('');
    setQuotationExcelPreview(null);
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true, raw: false });
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      if (!firstSheet) throw new Error('The workbook has no worksheet.');
      const rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: '', raw: false });
      const result = mapQuotationExcelRows(rows);
      if (result.message) {
        setQuotationExcelMessage(result.message);
        return;
      }
      setQuotationExcelPreview({ fileName: file.name, ...result });
    } catch (error) {
      setQuotationExcelMessage(`Could not read the quotation workbook: ${error.message}`);
    }
  };

  const handleDownloadQuotationExcelTemplate = () => {
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([QUOTATION_EXCEL_COLUMNS]);
    sheet['!cols'] = [22, 38, 14, 12, 12, 16, 12, 16].map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(workbook, sheet, 'Quotation Items');
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ['Quotation item import'],
      ['Item Description, Qty, and Price values may be left blank.'],
      ['Legacy Drawing No. and Drawing Number columns are imported as Item / Part No.'],
      ['Imported amounts are recalculated using the quotation quantity, price, discount, and tax rules.']
    ]), 'Instructions');
    XLSX.writeFile(workbook, 'quotation-items-import-template.xlsx');
  };

  const handleImportQuotationExcelItems = () => {
    if (!quotationExcelPreview || quotationExcelPreview.errors.length) return;
    setItems((current) => {
      const isBlank = current.length === 1 && !Object.entries(current[0] || {}).some(([field, value]) => {
        if ((field === 'unit' && value === 'Nos') || (field === 'gst' && String(value) === '18')) return false;
        if (Array.isArray(value)) return value.length > 0;
        return String(value ?? '').trim() !== '';
      });
      return [...(isBlank ? [] : current), ...quotationExcelPreview.items];
    });
    setQuotationExcelMessage(`${quotationExcelPreview.items.length} quotation item(s) added from ${quotationExcelPreview.fileName}.`);
    setQuotationExcelPreview(null);
  };

  const deleteItem = (index) => setItems((prev) => prev.filter((_, rowIndex) => rowIndex !== index));
  const removeItem = deleteItem;

  const addSubPart = (itemIndex) => {
    setItems((prev) => {
      const next = [...prev];
      const current = next[itemIndex] || {};
      const subParts = Array.isArray(current.subParts) ? current.subParts : [];
      next[itemIndex] = {
        ...current,
        subParts: [...subParts, { entryMode: 'inventory', inventoryItemCode: '', inventoryItemName: '', quantity: 1, unit: '' }]
      };
      return next;
    });
  };

  const setSubPartMode = (itemIndex, subIndex, entryMode) => {
    setItems((prev) => {
      const next = [...prev];
      const current = next[itemIndex] || {};
      const subParts = Array.isArray(current.subParts) ? [...current.subParts] : [];
      const existing = subParts[subIndex] || {};
      if (entryMode === 'manual') {
        subParts[subIndex] = {
          ...existing,
          entryMode,
          subPartName: existing.subPartName || existing.inventoryItemName || existing.description || '',
          partNumber: existing.partNumber || existing.inventoryItemCode || '',
          inventoryItemCode: '',
          inventoryItemName: '',
          inventoryItemId: null,
          inventoryItemSnapshot: null
        };
      } else {
        subParts[subIndex] = { ...existing, entryMode, inventoryItemCode: '', inventoryItemName: '', inventoryItemId: null, inventoryItemSnapshot: null };
      }
      next[itemIndex] = { ...current, subParts };
      return next;
    });
  };

  const updateSubPart = (itemIndex, subIndex, field, value) => {
    setItems((prev) => {
      const next = [...prev];
      const current = next[itemIndex] || {};
      const subParts = Array.isArray(current.subParts) ? [...current.subParts] : [];
      subParts[subIndex] = { ...subParts[subIndex], [field]: value };
      next[itemIndex] = { ...current, subParts };
      return next;
    });
  };

  const selectSubPartInventoryItem = (itemIndex, subIndex, itemCode) => {
    const selected = quotationMachineEquipmentItems.find((entry) => String(entry.itemCode) === String(itemCode));
    setItems((prev) => {
      const next = [...prev];
      const current = next[itemIndex] || {};
      const subParts = Array.isArray(current.subParts) ? [...current.subParts] : [];
      const existing = subParts[subIndex] || {};
      subParts[subIndex] = selected
        ? {
            ...existing,
            entryMode: 'inventory',
            inventoryItemId: selected.id || selected.inventoryItemId || null,
            inventoryItemCode: selected.itemCode,
            inventoryItemName: selected.itemName,
            description: selected.description || '',
            unit: selected.unit,
            hsnSac: selected.hsnSac,
            category: selected.category,
            specification: selected.specification,
            subPartName: selected.itemName,
            partNumber: selected.itemCode,
            inventoryItemSnapshot: {
              itemCode: selected.itemCode,
              itemName: selected.itemName,
              description: selected.description || '',
              unit: selected.unit,
              hsnSac: selected.hsnSac,
              category: selected.category,
              specification: selected.specification
            }
          }
        : {
            ...existing,
            inventoryItemId: null,
            inventoryItemCode: '',
            inventoryItemName: '',
            unit: '',
            hsnSac: '',
            category: '',
            specification: '',
            inventoryItemSnapshot: null
          };
      next[itemIndex] = { ...current, subParts };
      return next;
    });
  };

  const deleteSubPart = (itemIndex, subIndex) => {
    setItems((prev) => {
      const next = [...prev];
      const current = next[itemIndex] || {};
      const subParts = (Array.isArray(current.subParts) ? current.subParts : []).filter((_, i) => i !== subIndex);
      next[itemIndex] = { ...current, subParts };
      return next;
    });
  };

  const computedItems = useMemo(
    () => items.map((item) => {
        if (isQuantityBasedTemplate) {
          return {
            ...item,
            gst: templateConfig?.display?.tax === false ? '0' : (item.gst ?? String(templateConfig?.tax?.defaultGst ?? 18)),
            unit: item.unit || templateConfig?.units?.[0] || 'Nos',
            tierPrices: item.tierPrices || {}
          };
        }
        const quantity = Number(item.quantity) || 0;
        const unitPrice = Number(item.unitPrice) || 0;
        const gstPercent = Number(item.gst) || 0;
        const amount = calculateLineAmount(quantity, unitPrice);
        const gstAmount = calculateGSTAmount(amount, gstPercent);

        return {
          ...item,
          unit: item.unit || 'Nos',
          amount,
          gstAmount
        };
      }),
    [items, isQuantityBasedTemplate, templateConfig]
  );

  const currencyCode = quotationDetails.currency || 'INR';
  const activeCurrency = getCurrency(currencyCode);
  const taxMode = quotationDetails.taxMode || 'intra';

  const totals = useMemo(
    () => isQuantityBasedTemplate
      ? { subtotal: 0, discount: 0, taxableAmount: 0, totalGST: 0, cgst: 0, sgst: 0, igst: 0, taxMode, grandTotal: 0 }
      : calculateTotals(computedItems, quotationDetails.discount, taxMode),
    [computedItems, isQuantityBasedTemplate, quotationDetails.discount, taxMode]
  );
  const amountInWords = useMemo(() => wordsFor(totals.grandTotal, currencyCode), [totals.grandTotal, currencyCode]);
  const grandTotalINR = useMemo(
    () => convertToINR(totals.grandTotal, currencyCode, quotationDetails.exchangeRate),
    [totals.grandTotal, currencyCode, quotationDetails.exchangeRate]
  );

  const validate = () => {
    const nextErrors = {
      customerName: '',
      projectId: '',
      itemsError: '',
      exchangeRate: '',
      validUntil: '',
      items: []
    };

    if (isForeignCurrency(currencyCode) && !(Number(quotationDetails.exchangeRate) > 0)) {
      nextErrors.exchangeRate = `Exchange rate (1 ${currencyCode} to INR) is required for non-INR quotations.`;
    }

    if (!customerDetails.customerName.trim()) {
      nextErrors.customerName = 'Customer Name is required.';
    }

    if (!quotationDetails.projectId.trim()) {
      nextErrors.projectId = 'Project ID is required.';
    }

    if (!quotationDetails.quotationTemplate || !isTemplateConfirmed || !templateConfig) {
      nextErrors.quotationTemplate = templateLoadError || 'Please select and confirm a Quotation Template.';
    }

    if (quotationDetails.validUntil && quotationDetails.validUntil < quotationDetails.quotationDate) {
      nextErrors.validUntil = 'Valid Until cannot be earlier than the Quotation Date.';
    }

    if (!items.length) {
      nextErrors.itemsError = 'At least one item is required.';
    }

    const rowErrors = items.map((item, index) => {
      const row = {};
      if (isQuantityBasedTemplate) {
        for (const column of (templateConfig?.columns || []).filter((field) => field.required && !OPTIONAL_QUOTATION_ITEM_FIELDS.has(field.id) && !['amount', 'selectedTier'].includes(field.id))) {
          if (!String(item?.[column.id] ?? '').trim()) row[column.id] = `${column.label} is required.`;
        }
        for (const tier of (templateConfig?.quantityTiers || [])) {
          const price = item.tierPrices?.[tier.id];
          if (price === '' || price == null || !Number.isFinite(Number(price)) || Number(price) < 0) {
            row.tierPrices = `Enter a valid unit price for the ${tier.label} tier.`;
            break;
          }
        }
        if (templateConfig?.display?.tax !== false &&
            (!Number.isFinite(Number(item.gst)) || Number(item.gst) < 0 || Number(item.gst) > 100)) {
          row.gst = 'GST must be between 0 and 100.';
        }
      } else {
        for (const column of (templateConfig?.columns || []).filter((field) => field.required && !OPTIONAL_QUOTATION_ITEM_FIELDS.has(field.id) && field.id !== 'amount')) {
          if (!String(item?.[column.id] ?? '').trim()) row[column.id] = `${column.label} is required.`;
        }
      }
      if (quotationDetails.quotationTemplate === 'machine_equipment') {
        (Array.isArray(item.subParts) ? item.subParts : []).forEach((subPart, subIndex) => {
          const isManual = subPart.entryMode === 'manual' || subPart.isManual === true;
          if (isManual && !String(subPart.subPartName || '').trim()) row[`subPart-${subIndex}`] = `Sub Part ${subIndex + 1}: name is required.`;
          if (!isManual && !String(subPart.inventoryItemCode || '').trim()) row[`subPart-${subIndex}`] = `Sub Part ${subIndex + 1}: select an Inventory Item Master item.`;
          if (!(Number(subPart.quantity) > 0)) row[`subPart-${subIndex}-quantity`] = `Sub Part ${subIndex + 1}: quantity must be greater than zero.`;
        });
      }
      return row;
    });

    if (rowErrors.some((row) => Object.keys(row).length > 0)) {
      nextErrors.items = rowErrors;
      nextErrors.itemsError = nextErrors.itemsError || 'Please fix the highlighted item errors.';
    }

    setErrors(nextErrors);

    return !nextErrors.customerName && !nextErrors.projectId && !nextErrors.quotationTemplate && !nextErrors.itemsError && !nextErrors.exchangeRate && !nextErrors.validUntil;
  };

  const navigate = useNavigate();
  const [statusMessage, setStatusMessage] = useState('');
  const [pdfMessage, setPdfMessage] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const isSavingRef = useRef(false);
  const createToken = useRef(globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`);

  useEffect(() => {
    if (initialData?.quotationDetails?.quotationNumber) return;
    let active = true;
    reserveNextQuotationNumber()
      .then((quotationNumber) => { if (active) setQuotationDetails((current) => ({ ...current, quotationNumber })); })
      .catch((error) => { if (active) setStatusMessage(`Could not reserve a quotation number from PostgreSQL: ${error.message}`); });
    return () => { active = false; };
  }, [initialData?.quotationDetails?.quotationNumber]);

  const getQuotationPayload = () => toSerializableQuotationPayload({
    companyDetails: {
      ...companyDetails
    },
    customerDetails,
    quotationDetails: {
      ...quotationDetails,
      bomId: selectedBomId,
      templateVersion: quotationDetails.templateVersion || selectedTemplateRecord?.version || 0,
      templateSnapshot: quotationDetails.templateSnapshot || selectedTemplateRecord?.config || null
    },
    termsAndConditions: quotationDetails.termsAndConditions,
    items: computedItems,
    totals,
    amountInWords
  });

  const resetForm = () => {
    const confirmed = window.confirm('Clear all form fields and reset the quotation?');
    if (!confirmed) {
      return;
    }

    const profile = getCompanyProfile();
    setCompanyDetails({
      companyName: profile.companyName || getCompanyLegalName(),
      phone: profile.phone || '',
      email: profile.email || '',
      address: profile.address || '',
      gstin: profile.gstin || '',
      state: profile.state || ''
    });
    setCustomerDetails({
      customerName: '',
      companyName: '',
      address: '',
      contactNumber: '',
      email: '',
      gstNumber: '',
      state: ''
    });
    setQuotationDetails({
      quotationNumber: '',
      quotationDate: new Date().toISOString().slice(0, 10),
      validUntil: '',
      projectId: '',
      placeOfSupply: '',
      currency: 'INR',
      exchangeRate: '',
      rateDate: '',
      taxMode: 'intra',
      termsAndConditions: ''
    });
    setItems([{ ...emptyItem }]);
    setErrors({
      customerName: '',
      projectId: '',
      itemsError: '',
      exchangeRate: '',
      validUntil: '',
      items: []
    });
    setStatusMessage('Form reset completed.');
    reserveNextQuotationNumber().then((quotationNumber) => setQuotationDetails((current) => ({ ...current, quotationNumber })))
      .catch((error) => setStatusMessage(`Form reset, but PostgreSQL could not reserve a quotation number: ${error.message}`));
    setPdfMessage('');
  };

  const handlePrint = async () => {
    setPdfMessage('');
    const payload = getQuotationPayload();
    try {
      await generateQuotationPDF(payload, { print: true });
      setPdfMessage('Print dialog opened.');
    } catch (error) {
      console.error('PDF generation error:', error);
      setPdfMessage('Unable to open print preview. Please try again.');
    }
  };

  const handleDownloadPDF = async () => {
    setPdfMessage('');
    const payload = getQuotationPayload();
    try {
      await generateQuotationPDF(payload);
      setPdfMessage('PDF download started.');
    } catch (error) {
      console.error('PDF generation error:', error);
      setPdfMessage('Unable to generate PDF. Please try again.');
    }
  };

  const handlePreviewNavigation = () => {
    if (!validate()) {
      return;
    }

    const payload = getQuotationPayload();
    navigate('/quotation/preview', { state: { quotation: payload } });
  };
  const handleSubmit = async (event) => {
    event.preventDefault();
    if (isSavingRef.current || !validate()) return;

    const payload = getQuotationPayload();
    if (!payload.quotationDetails.quotationNumber) {
      setStatusMessage('Wait for PostgreSQL to reserve a quotation number before saving.');
      return;
    }
    isSavingRef.current = true;
    setIsSaving(true);
    setStatusMessage('Saving quotation to PostgreSQL');
    try {
      const saved = initialData?.recordVersion
        ? await updateQuotation(payload.quotationDetails.quotationNumber, payload, initialData.recordVersion)
        : await createQuotation(payload, createToken.current);
      const successMessage = 'Quotation saved in PostgreSQL.';
      setStatusMessage(successMessage);
      navigate(`/quotation/preview?quotationNumber=${encodeURIComponent(saved.record.reference)}`, {
        state: { quotation: saved.record.payload, successMessage }
      });
    } catch (error) {
      setStatusMessage(error.status === 409
        ? `Quotation was not saved because the server reports a conflict: ${error.message}`
        : `Quotation was not saved: ${error.message}`);
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  };

  return (
    <section className="quotation-form-card">
      <div className="form-header">
        <div>
          <h2>{initialData ? 'Edit Quotation' : 'Quotation Entry Form'}</h2>
          
        </div>
      </div>

      <form className="quotation-form" onSubmit={handleSubmit}>
        <div className="form-section">
          <div className="section-heading">
            <h3>Customer Details</h3>
          </div>

          <div className="section-grid">
            <div className="field-group">
              <label htmlFor="customerName">
                Customer Name <b>*</b>
              </label>
              <input
                id="customerName"
                name="customerName"
                type="text"
                value={customerDetails.customerName}
                onChange={handleCustomerChange}
                readOnly={!isAdmin() && lockedCustomerFields.customerName}
                style={{
                  background: !isAdmin() && lockedCustomerFields.customerName ? '#f1f5f9' : '#ffffff',
                  cursor: !isAdmin() && lockedCustomerFields.customerName ? 'not-allowed' : 'text'
                }}
              />
              {errors.customerName && <div className="field-hint error">{errors.customerName}</div>}
            </div>
            <div className="field-group">
              <label htmlFor="customerCompanyName">Company Name</label>
              <input
                id="customerCompanyName"
                name="companyName"
                type="text"
                value={customerDetails.companyName}
                onChange={handleCustomerChange}
                readOnly={!isAdmin() && lockedCustomerFields.companyName}
                style={{
                  background: !isAdmin() && lockedCustomerFields.companyName ? '#f1f5f9' : '#ffffff',
                  cursor: !isAdmin() && lockedCustomerFields.companyName ? 'not-allowed' : 'text'
                }}
              />
            </div>
            <div className="field-group">
              <label htmlFor="projectId">
                Project ID <b>*</b>
              </label>
              <ProjectIdAutocomplete
                value={quotationDetails.projectId}
                onChange={handleProjectIdChange}
                onSelectProject={(pid, fullData) => handleProjectLookup(pid, fullData)}
                placeholder="Search or select Project ID..."
                autoLinkMsg={projectAutoLinkMsg}
                source="customerEnquiries"
              />
              {errors.projectId && <div className="field-hint error">{errors.projectId}</div>}
            </div>
            <div className="field-group full-width">
              <label htmlFor="address">Address</label>
              <textarea
                id="address"
                name="address"
                rows="3"
                style={{
                  minHeight: '72px',
                  lineHeight: '1.45',
                  fontSize: '13.5px',
                  padding: '8px 12px',
                  resize: 'vertical',
                  width: '100%',
                  border: '1px solid #cbd5e1',
                  borderRadius: '6px',
                  fontFamily: 'inherit',
                  background: !isAdmin() && lockedCustomerFields.address ? '#f1f5f9' : '#ffffff',
                  cursor: !isAdmin() && lockedCustomerFields.address ? 'not-allowed' : 'text'
                }}
                value={customerDetails.address}
                onChange={handleCustomerChange}
                readOnly={!isAdmin() && lockedCustomerFields.address}
                placeholder="Complete company / plant delivery address"
              />
            </div>
            <div className="field-group">
              <label htmlFor="contactNumber">Contact Number</label>
              <CountryCodePhoneInput
                value={customerDetails}
                onChange={(phone) => setCustomerDetails((current) => ({ ...current, ...phone, contactNumber: formatCustomerPhone(phone) }))}
                disabled={!isAdmin() && lockedCustomerFields.contactNumber}
                idPrefix="quotation-customer-phone"
              />
            </div>
            <div className="field-group">
              <label htmlFor="customerEmail">Email</label>
              <input
                id="customerEmail"
                name="email"
                type="email"
                value={customerDetails.email}
                onChange={handleCustomerChange}
                readOnly={!isAdmin() && lockedCustomerFields.email}
                style={{
                  background: !isAdmin() && lockedCustomerFields.email ? '#f1f5f9' : '#ffffff',
                  cursor: !isAdmin() && lockedCustomerFields.email ? 'not-allowed' : 'text'
                }}
              />
            </div>
            <div className="field-group">
              <label htmlFor="gstNumber">GST Number</label>
              <input
                id="gstNumber"
                name="gstNumber"
                type="text"
                value={customerDetails.gstNumber}
                onChange={handleCustomerChange}
                readOnly={!isAdmin() && lockedCustomerFields.gstNumber}
                style={{
                  background: !isAdmin() && lockedCustomerFields.gstNumber ? '#f1f5f9' : '#ffffff',
                  cursor: !isAdmin() && lockedCustomerFields.gstNumber ? 'not-allowed' : 'text'
                }}
              />
            </div>
            <div className="field-group">
              <label htmlFor="customerState">State</label>
              <input
                id="customerState"
                name="state"
                type="text"
                value={customerDetails.state}
                onChange={handleCustomerChange}
                readOnly={!isAdmin() && lockedCustomerFields.state}
                style={{
                  background: !isAdmin() && lockedCustomerFields.state ? '#f1f5f9' : '#ffffff',
                  cursor: !isAdmin() && lockedCustomerFields.state ? 'not-allowed' : 'text'
                }}
              />
            </div>
          </div>
        </div>

        <div className="form-section">
          <div className="section-heading">
            <h3>Quotation Details</h3>
          </div>

          {/* Quotation Template Radio Button Selection */}
          <div
            style={{
              marginBottom: '20px',
              padding: '16px 20px',
              background: !isTemplateConfirmed ? '#fffbeb' : '#f8fafc',
              border: !isTemplateConfirmed ? '2px dashed #f59e0b' : '1px solid #e2e8f0',
              borderRadius: '10px'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
              <label style={{ fontSize: '13.5px', fontWeight: 'bold', color: '#0f172a', margin: 0 }}>
                Quotation Template <span style={{ color: '#dc2626' }}>*</span>
              </label>
              {isAdmin() && (
                <button
                  type="button"
                  onClick={() => setTemplateManagerOpen(true)}
                  style={{
                    fontSize: '12px',
                    color: '#2563eb',
                    background: '#eff6ff',
                    border: '1px solid #bfdbfe',
                    borderRadius: '6px',
                    padding: '4px 10px',
                    cursor: 'pointer',
                    fontWeight: '600'
                  }}
                >
                  Manage / Add New Template
                </button>
              )}
            </div>

            <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'center' }}>
              {selectableQuotationTemplates.map((t) => {
                const isSelected = quotationDetails.quotationTemplate === t.id && isTemplateConfirmed;
                return (
                  <label
                    key={t.id}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '9px',
                      padding: '9px 18px',
                      borderRadius: '8px',
                      border: isSelected ? '2px solid #2563eb' : '1px solid #cbd5e1',
                      background: isSelected ? '#eff6ff' : '#ffffff',
                      cursor: 'pointer',
                      fontWeight: isSelected ? 'bold' : 'normal',
                      color: isSelected ? '#1d4ed8' : '#334155',
                      boxShadow: isSelected ? '0 2px 4px rgba(37,99,235,0.12)' : 'none',
                      userSelect: 'none'
                    }}
                  >
                    <input
                      type="radio"
                      name="quotationTemplateOption"
                      value={t.id}
                      checked={quotationDetails.quotationTemplate === t.id && isTemplateConfirmed}
                      disabled={Boolean(initialData?.recordVersion)}
                      onChange={() => handleSelectTemplate(t)}
                      style={{ cursor: 'pointer', width: '16px', height: '16px', accentColor: '#2563eb' }}
                    />
                    <span style={{ fontSize: '14px' }}>{t.label}</span>
                  </label>
                );
              })}
            </div>

            {isTemplateConfirmed && (
              <div style={{ marginTop: '8px', fontSize: '12.5px', color: '#16a34a', fontWeight: '600', display: 'flex', alignItems: 'center', gap: '4px' }}>
                <span>✓ Active Template:</span>
                <span>{selectedTemplateRecord?.name || selectedTemplateRecord?.label || quotationDetails.templateSnapshot?.name || 'Saved Quotation Template'}</span>
              </div>
            )}
            {templateLoadError && <div role="alert" className="field-hint error">{templateLoadError}</div>}
            {templateLoading && <div role="status" className="field-hint"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></div>}
            {!templateLoading && !templateLoadError && selectableQuotationTemplates.length === 0 && (
              <div role="alert" className="field-hint error">No active quotation templates are configured in PostgreSQL. Ask an administrator to activate or configure a template.</div>
            )}
            {errors.quotationTemplate && (
              <div style={{ color: '#dc2626', fontSize: '12px', marginTop: '6px', fontWeight: 'bold' }}>
                {errors.quotationTemplate}
              </div>
            )}
          </div>

          <div className="section-grid">
            <div className="field-group">
              <label htmlFor="quotationNumber">Quotation Number</label>
              <input
                id="quotationNumber"
                name="quotationNumber"
                type="text"
                value={quotationDetails.quotationNumber}
                onChange={handleQuotationChange}
              />
            </div>
            <div className="field-group">
              <label htmlFor="quotationDate">Date</label>
              <input
                id="quotationDate"
                name="quotationDate"
                type="date"
                value={quotationDetails.quotationDate}
                onChange={handleQuotationChange}
              />
            </div>
            <div className="field-group">
              <label htmlFor="validUntil">Valid Until</label>
              <input
                id="validUntil"
                name="validUntil"
                type="date"
                min={quotationDetails.quotationDate || undefined}
                value={quotationDetails.validUntil || ''}
                onChange={handleQuotationChange}
              />
              {errors.validUntil && <div className="field-hint error">{errors.validUntil}</div>}
            </div>
            <div className="field-group">
              <label htmlFor="placeOfSupply">Place of Supply</label>
              <input
                id="placeOfSupply"
                name="placeOfSupply"
                type="text"
                value={quotationDetails.placeOfSupply}
                onChange={handleQuotationChange}
              />
            </div>
            <div className="field-group">
              <label htmlFor="quotationCurrency">Currency</label>
              <select
                id="quotationCurrency"
                name="currency"
                value={currencyCode}
                onChange={handleQuotationChange}
              >
                {CURRENCIES.map((currency) => (
                  <option key={currency.code} value={currency.code}>
                    {currency.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field-group">
              <label htmlFor="taxMode">Tax Treatment</label>
              <select
                id="taxMode"
                name="taxMode"
                value={taxMode}
                onChange={handleQuotationChange}
              >
                <option value="intra">CGST + SGST (within state)</option>
                <option value="inter">IGST (inter-state)</option>
                <option value="export">Export / LUT - zero rated</option>
              </select>
            </div>
            {isForeignCurrency(currencyCode) && (
              <div className="field-group">
                <label htmlFor="exchangeRate">Exchange Rate (1 {currencyCode} to INR) *</label>
                <input
                  id="exchangeRate"
                  name="exchangeRate"
                  type="number"
                  min="0"
                  step="0.0001"
                  value={quotationDetails.exchangeRate}
                  onChange={handleQuotationChange}
                  placeholder="e.g. 83.4500"
                />
                {errors.exchangeRate ? (
                  <div className="field-hint error">{errors.exchangeRate}</div>
                ) : (
                  <div className="field-hint">
                    1 {currencyCode} = {quotationDetails.exchangeRate} INR · Grand Total ≈{' '}
                    {money(grandTotalINR, 'INR')}
                  </div>
                )}
              </div>
            )}
            {isForeignCurrency(currencyCode) && (
              <div className="field-group">
                <label htmlFor="rateDate">Rate Date</label>
                <input
                  id="rateDate"
                  name="rateDate"
                  type="date"
                  value={quotationDetails.rateDate}
                  onChange={handleQuotationChange}
                />
              </div>
            )}
          </div>
        </div>

        <div className="form-section">
          <div className="section-heading">
            <h3>Item Details</h3>
            {!isQuantityBasedTemplate && <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button type="button" className="button-secondary button-small" onClick={handleDownloadQuotationExcelTemplate}>
                Download Excel Template
              </button>
              <label className="button-secondary button-small" style={{ cursor: isTemplateConfirmed ? 'pointer' : 'not-allowed', opacity: isTemplateConfirmed ? 1 : 0.5 }}>
                Import Excel Items
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  onChange={handleQuotationExcelFileChange}
                  disabled={!isTemplateConfirmed}
                  style={{ display: 'none' }}
                />
              </label>
            </div>}
          </div>

          {quotationExcelMessage && <div role="status" className="field-hint">{quotationExcelMessage}</div>}
          {quotationExcelPreview && (
            <div className="template-modal-backdrop" role="presentation">
              <div className="template-modal" role="dialog" aria-modal="true" aria-labelledby="quotation-excel-preview-title" style={{ maxWidth: '1000px', width: '94vw' }}>
                <div className="template-modal-header">
                  <h3 id="quotation-excel-preview-title">Preview Quotation Items</h3>
                  <button type="button" className="template-modal-close" onClick={() => setQuotationExcelPreview(null)} aria-label="Close">×</button>
                </div>
                <p>{quotationExcelPreview.fileName} · {quotationExcelPreview.items.length} item row(s)</p>
                {quotationExcelPreview.errors.length > 0 && (
                  <div role="alert" className="form-error">
                    {quotationExcelPreview.errors.map((row) => (
                      <div key={row.rowNumber}>Excel row {row.rowNumber}: {row.messages.join(' ')}</div>
                    ))}
                  </div>
                )}
                <div className="item-table-wrapper" style={{ maxHeight: '55vh', overflow: 'auto' }}>
                  <table className="item-table">
                    <thead>
                      <tr>{QUOTATION_EXCEL_COLUMNS.map((column) => <th key={column}>{column}</th>)}<th>Validation</th></tr>
                    </thead>
                    <tbody>
                      {quotationExcelPreview.items.map((item, index) => {
                        const rowError = quotationExcelPreview.errors.find((row) => row.rowNumber === index + 2);
                        return (
                          <tr key={index}>
                            <td>{item.partNumber}</td>
                            <td>{item.itemName}</td>
                            <td>{item.hsnSac}</td>
                            <td>{item.quantity}</td>
                            <td>{item.unit}</td>
                            <td>{item.unitPrice}</td>
                            <td>{item.gst}</td>
                            <td>{calculateLineAmount(Number(item.quantity), Number(item.unitPrice)).toFixed(2)}</td>
                            <td>{rowError ? rowError.messages.join(' ') : 'Ready to import'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="template-modal-actions">
                  <button type="button" className="button-secondary" onClick={() => setQuotationExcelPreview(null)}>Cancel</button>
                  <button type="button" className="button-primary" onClick={handleImportQuotationExcelItems} disabled={quotationExcelPreview.errors.length > 0}>
                    Add Items to Quotation
                  </button>
                </div>
              </div>
            </div>
          )}

          {!isTemplateConfirmed && (
            <div style={{ background: '#fffbeb', border: '1px solid #fef08a', color: '#92400e', padding: '12px 16px', borderRadius: '8px', marginBottom: '14px', fontWeight: '500' }}>
              ⚠️ Please select and confirm a Quotation Template above to start adding items.
            </div>
          )}

          {errors.itemsError && <div className="form-error">{errors.itemsError}</div>}

          {isQuantityBasedTemplate ? (
            <div style={{
              opacity: isTemplateConfirmed ? 1 : 0.4,
              pointerEvents: isTemplateConfirmed ? 'auto' : 'none',
              filter: isTemplateConfirmed ? 'none' : 'grayscale(30%)'
            }}>
              <QuantityPricingEntryTable
                items={computedItems}
                config={templateConfig}
                currencyCode={currencyCode}
                errors={errors.items}
                inventoryOptions={quotationMachineItemOptions}
                inventoryLoading={quotationMachineItemsLoading}
                canManageTiers={true}
                onItemChange={handleItemFieldChange}
                onAddItem={addItem}
                onRemoveItem={removeItem}
                onSelectInventoryItem={selectQuantityInventoryItem}
                onAddTier={handleAddQuantityTier}
                onRemoveTier={handleRemoveQuantityTier}
                onUpdateTier={handleUpdateQuantityTier}
              />
            </div>
          ) : (
          <div
            className="item-table-wrapper"
            style={{
              opacity: isTemplateConfirmed ? 1 : 0.4,
              pointerEvents: isTemplateConfirmed ? 'auto' : 'none',
              filter: isTemplateConfirmed ? 'none' : 'grayscale(30%)',
              transition: 'opacity 0.2s ease'
            }}
          >
            <table className="item-table">
              <thead>
                <tr>
                  <th style={{ width: '40px' }}>SL.No</th>
                  {getTemplateColumns(templateConfig, quotationTemplates).map(col => (
                    <th key={col.id} style={{ width: col.width || 'auto' }}>
                      {col.label} {col.required && !OPTIONAL_QUOTATION_ITEM_FIELDS.has(col.id) && <b>*</b>}
                    </th>
                  ))}
                  <th className="action-column">Action</th>
                </tr>
              </thead>
              <tbody>
                {computedItems.map((item, index) => {
                  const itemErrors = errors.items[index] || {};
                  return (
                    <React.Fragment key={index}>
                    <tr className="item-row">
                      <td style={{ textAlign: 'center', fontWeight: 'bold' }}>{index + 1}</td>
                      {getTemplateColumns(templateConfig, quotationTemplates).map((col) => {
                        if (col.id === 'amount') {
                          return (
                            <td key={col.id}>
                              <input
                                type="text"
                                readOnly
                                value={item.amount ? item.amount.toFixed(2) : '0.00'}
                                style={{ background: '#e5e7eb', cursor: 'not-allowed' }}
                              />
                            </td>
                          );
                        }
                        if (col.id === 'unit') {
                          return (
                            <td key={col.id}>
                              <AddableSelect
                                value={item.unit || 'Nos'}
                                onChange={(event) => handleUnitChange(index, event.target.value)}
                                options={templateConfig?.units?.length ? templateConfig.units : DEFAULT_UNITS}
                                masterType="unit"
                                title="Add Unit of Measurement"
                                addLabel="+ Add New Unit"
                                addNewInOptions
                                selectStyle={{ width: '100%', padding: '12px 8px', borderRadius: '10px', background: '#f9fafb' }}
                              />
                            </td>
                          );
                        }
                        if (col.type === 'readonly') {
                          return <td key={col.id}><input type="text" readOnly value={item[col.id] || ''} /></td>;
                        }
                        if (col.id === 'partNumber') {
                          return (
                            <td key={col.id}>
                              <SearchableSelect
                                value={item.partNumber || ''}
                                options={quotationMachineItemOptions}
                                onChange={(code) => selectQuantityInventoryItem(index, code)}
                                placeholder="Type or select Item / Part No."
                                label="Inventory Item Master"
                                disabled={quotationMachineItemsLoading}
                                allowFreeText={true}
                              />
                              {itemErrors[col.id] && <div className="field-hint error">{itemErrors[col.id]}</div>}
                            </td>
                          );
                        }
                        if (col.type === 'textarea') {
                          return (
                            <td key={col.id}>
                              <textarea
                                rows="2"
                                ref={growTextarea}
                                value={item[col.id] || ''}
                                onChange={(event) => {
                                  handleItemFieldChange(index, col.id, event.target.value);
                                  growTextarea(event.currentTarget);
                                }}
                                placeholder={col.label}
                                style={{
                                  width: '100%',
                                  padding: '8px 10px',
                                  border: '1px solid #d1d5db',
                                  borderRadius: '8px',
                                  boxSizing: 'border-box',
                                  minHeight: '44px',
                                  lineHeight: 1.5,
                                  resize: 'none',
                                  overflow: 'hidden',
                                  whiteSpace: 'pre-wrap',
                                  overflowWrap: 'break-word',
                                  wordBreak: 'break-word'
                                }}
                              />
                            </td>
                          );
                        }
                        
                        return (
                          <td key={col.id}>
                            <input
                              type={col.type || 'text'}
                              value={item[col.id] ?? ''}
                              onChange={(event) => handleItemFieldChange(index, col.id, event.target.value)}
                              placeholder={col.label}
                              required={Boolean(col.required && !OPTIONAL_QUOTATION_ITEM_FIELDS.has(col.id))}
                            />
                            {itemErrors[col.id] && !['itemName', 'quantity', 'unitPrice'].includes(col.id) && <div className="field-hint error">{itemErrors[col.id]}</div>}
                            {col.id === 'itemName' && itemErrors.itemName && (
                              <div className="field-hint error">{itemErrors.itemName}</div>
                            )}
                            {col.id === 'quantity' && itemErrors.quantity && (
                              <div className="field-hint error">{itemErrors.quantity}</div>
                            )}
                            {col.id === 'unitPrice' && itemErrors.unitPrice && (
                              <div className="field-hint error">{itemErrors.unitPrice}</div>
                            )}
                            {col.id === 'unitPrice' && item.bomRef && (
                              <div style={{ fontSize: '10.5px', color: '#0f766e', fontWeight: 600, marginTop: '2px' }}>
                                List: {item.bomRef}
                              </div>
                            )}
                          </td>
                        );
                      })}
                      <td className="action-column">
                        <button
                          type="button"
                          className="button-secondary button-small button-delete"
                          onClick={() => removeItem(index)}
                          disabled={items.length === 1}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                    {quotationDetails.quotationTemplate === 'machine_equipment' && (
                      <tr className="sub-parts-row">
                        <td className="sub-parts-cell" colSpan={getTemplateColumns(templateConfig, quotationTemplates).length + 2}>
                          <div className="sub-parts-section">
                            <div className="sub-parts-header">
                              <span className="sub-parts-title">Sub Parts</span>
                              <button
                                type="button"
                                className="button-secondary button-small"
                                onClick={() => addSubPart(index)}
                              >
                                + Add Sub Part
                              </button>
                            </div>
                            {quotationMachineItemsLoading && <div className="field-hint" role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></div>}
                            {quotationMachineItemsError && (
                              <div className="field-hint error" role="alert">
                                {quotationMachineItemsError}{' '}
                                <button type="button" className="button-small" onClick={() => setQuotationMachineItemsReload((value) => value + 1)}>
                                  Retry
                                </button>
                              </div>
                            )}
                            {(item.subParts || []).length > 0 ? (
                              <table className="sub-parts-table">
                                <thead>
                                  <tr>
                                    <th className="sp-sl">SL.No</th>
                                    <th className="sp-desc">Sub Part</th>
                                    <th className="sp-qty">Quantity</th>
                                    <th className="sp-act">Action</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {item.subParts.map((subPart, subIndex) => (
                                    <tr key={subIndex}>
                                      <td className="sp-sl">{subIndex + 1}</td>
                                      <td className="sp-desc">
                                        <select aria-label={`Sub Part ${subIndex + 1} entry mode`} value={subPart.entryMode || (subPart.isManual ? 'manual' : 'inventory')} onChange={(event) => setSubPartMode(index, subIndex, event.target.value)}>
                                          <option value="inventory">Select from Inventory</option>
                                          <option value="manual">Enter Manually</option>
                                        </select>
                                        {(subPart.entryMode || (subPart.isManual ? 'manual' : 'inventory')) === 'manual' ? (
                                          <div className="sub-part-manual-fields">
                                            <input aria-label="Sub Part Name" placeholder="Sub Part Name *" value={subPart.subPartName || ''} onChange={(event) => updateSubPart(index, subIndex, 'subPartName', event.target.value)} />
                                            <input aria-label="Description" placeholder="Description" value={subPart.description || ''} onChange={(event) => updateSubPart(index, subIndex, 'description', event.target.value)} />
                                            <input aria-label="Part Number / Code" placeholder="Part Number / Code (optional)" value={subPart.partNumber || ''} onChange={(event) => updateSubPart(index, subIndex, 'partNumber', event.target.value)} />
                                            <input aria-label="Unit" placeholder="Unit" value={subPart.unit || ''} onChange={(event) => updateSubPart(index, subIndex, 'unit', event.target.value)} />
                                          </div>
                                        ) : <>
                                          <span style={{ display: 'block', fontSize: '11px', fontWeight: 600, marginBottom: 4 }}>Inventory Item Master</span>
                                          <SearchableSelect value={subPart.inventoryItemCode || ''} options={quotationMachineItemOptions} onChange={(itemCode) => selectSubPartInventoryItem(index, subIndex, itemCode)} placeholder="Search by item name, code or description..." label="PostgreSQL Inventory Item Master" disabled={quotationMachineItemsLoading} />
                                          {subPart.inventoryItemCode && <small style={{ display: 'block', color: '#475569', marginTop: 3 }}>{subPart.inventoryItemCode}{subPart.inventoryItemSnapshot?.specification ? ` · ${subPart.inventoryItemSnapshot.specification}` : ''}{subPart.inventoryItemSnapshot?.unit ? ` · ${subPart.inventoryItemSnapshot.unit}` : ''}</small>}
                                        </>}
                                        {itemErrors[`subPart-${subIndex}`] && <small className="form-error">{itemErrors[`subPart-${subIndex}`]}</small>}
                                      </td>
                                      <td className="sp-qty">
                                        <input
                                          type="number"
                                          min="1"
                                          value={subPart.quantity ?? ''}
                                          onChange={(event) => updateSubPart(index, subIndex, 'quantity', event.target.value)}
                                          placeholder="Quantity"
                                        />
                                        {itemErrors[`subPart-${subIndex}-quantity`] && <small className="form-error">{itemErrors[`subPart-${subIndex}-quantity`]}</small>}
                                      </td>
                                      <td className="sp-act">
                                        <DeleteIconButton
                                          type="button"
                                          className="button-secondary button-small button-delete"
                                          onClick={() => deleteSubPart(index, subIndex)}
                                         />
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            ) : (
                              <div className="field-hint">No sub parts added yet. Click "Add Sub Part" to add one.</div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                    </React.Fragment>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={getTemplateColumns(templateConfig, quotationTemplates).length + 2}>
                    <button type="button" className="button-secondary button-small" onClick={addItem}>
                      + Add Item
                    </button>
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          )}

          {!isQuantityBasedTemplate && <div className="tax-summary">
            <div className="tax-summary-row">
              <span>Subtotal ({currencyCode})</span>
              <strong>{money(totals.subtotal, currencyCode)}</strong>
            </div>
            <div className="tax-summary-row">
              <span>Discount</span>
              <div>
                {activeCurrency.symbol}{' '}
                <input
                  type="number"
                  name="discount"
                  value={quotationDetails.discount}
                  onChange={handleQuotationChange}
                  placeholder="0.00"
                  min="0"
                  className="discount-input"
                />
              </div>
            </div>
            <div className="tax-summary-row">
              <span>Taxable Amount</span>
              <strong>{money(totals.taxableAmount, currencyCode)}</strong>
            </div>
            {taxMode === 'inter' && (
              <div className="tax-summary-row">
                <span>IGST</span>
                <strong>{money(totals.igst, currencyCode)}</strong>
              </div>
            )}
            {taxMode === 'intra' && (
              <>
                <div className="tax-summary-row">
                  <span>CGST</span>
                  <strong>{money(totals.cgst, currencyCode)}</strong>
                </div>
                <div className="tax-summary-row">
                  <span>SGST</span>
                  <strong>{money(totals.sgst, currencyCode)}</strong>
                </div>
              </>
            )}
            <div className="tax-summary-row">
              <span>{taxMode === 'export' ? 'GST (zero rated)' : 'Total GST'}</span>
              <strong>{money(totals.totalGST, currencyCode)}</strong>
            </div>
            <div className="tax-summary-row total">
              <span>Grand Total</span>
              <strong>{money(totals.grandTotal, currencyCode)}</strong>
            </div>
            {isForeignCurrency(currencyCode) && (
              <div className="tax-summary-row">
                <span>≈ Value in INR</span>
                <strong>{money(grandTotalINR, 'INR')}</strong>
              </div>
            )}
            <div className="amount-in-words">
              <span>Total Amount in Words</span>
              <p>{amountInWords}</p>
            </div>
          </div>}
        </div>

        <div className="form-section">
          <div className="section-heading">
            <h3>Terms and Conditions</h3>
          </div>
          <div className="field-group full-width">
            <div className="template-toolbar" style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
              <div className="template-picker" style={{ position: 'relative' }}>
                <button
                  type="button"
                  id="termsTemplateSelect"
                  className="template-select template-select-button"
                  aria-haspopup="listbox"
                  aria-expanded={isTemplateMenuOpen}
                  onClick={() => setIsTemplateMenuOpen((open) => !open)}
                  style={{ minWidth: '220px', height: '40px', padding: '8px 14px' }}
                >
                  <span>{termsTemplates.find((item) => item.id === selectedTemplateId)?.name || 'Select a template...'}</span>
                  <span className="template-chevron">▾</span>
                </button>

                {isTemplateMenuOpen && (
                  <>
                    <div
                      className="template-menu"
                      role="listbox"
                      style={{
                        position: 'absolute',
                        top: '100%',
                        left: 0,
                        marginTop: '6px',
                        width: '230px',
                        background: '#ffffff',
                        border: '1px solid #cbd5e1',
                        borderRadius: '10px',
                        boxShadow: '0 10px 25px rgba(0,0,0,0.12)',
                        zIndex: 999,
                        overflow: 'hidden'
                      }}
                    >
                      {[...termsTemplates].sort((a, b) => a.number - b.number).map((template) => (
                        <div
                          key={template.id}
                          className={`template-option ${selectedTemplateId === template.id ? 'selected' : ''}`}
                          onMouseEnter={() => setHoveredTemplateId(template.id)}
                          onMouseLeave={() => setHoveredTemplateId('')}
                          onClick={() => {
                            applyTermsTemplate(template);
                            setHoveredTemplateId('');
                          }}
                          role="option"
                          aria-selected={selectedTemplateId === template.id}
                          style={{
                            padding: '10px 14px',
                            cursor: 'pointer',
                            borderBottom: '1px solid #f1f5f9',
                            background: selectedTemplateId === template.id ? '#eff6ff' : hoveredTemplateId === template.id ? '#f8fafc' : '#ffffff'
                          }}
                        >
                          <div className="template-option-main">
                            <div style={{ fontWeight: '600', color: '#1e293b', fontSize: '13px' }}>
                              {template.name || `Template ${template.number}`}
                            </div>
                            <span style={{ fontSize: '11px', color: '#64748b' }}>Hover to preview</span>
                          </div>
                        </div>
                      ))}
                      <button
                        type="button"
                        className="template-add-option"
                        onClick={() => {
                          const nextNum = getNextTemplateNumber(termsTemplates);
                          setNewTemplateName(`Template ${nextNum}`);
                          setNewTemplateContent('');
                          setIsAddTemplateOpen(true);
                          setIsTemplateMenuOpen(false);
                          setHoveredTemplateId('');
                        }}
                        style={{
                          width: '100%',
                          padding: '10px 14px',
                          textAlign: 'left',
                          background: '#f8fafc',
                          border: 'none',
                          borderTop: '1px solid #e2e8f0',
                          color: '#2563eb',
                          fontWeight: '600',
                          cursor: 'pointer',
                          fontSize: '13px'
                        }}
                      >
                        <span className="restored-emoji-icon">＋</span> Add Template
                      </button>
                    </div>

                    {/* Side-by-Side Floating Template Preview Box */}
                    {hoveredTemplateId && (() => {
                      const activeTpl = termsTemplates.find((t) => t.id === hoveredTemplateId);
                      if (!activeTpl) return null;
                      return (
                        <div
                          style={{
                            position: 'absolute',
                            left: '240px',
                            top: '100%',
                            marginTop: '6px',
                            width: '380px',
                            background: '#ffffff',
                            border: '1px solid #cbd5e1',
                            borderRadius: '10px',
                            boxShadow: '0 12px 30px rgba(15, 23, 42, 0.2)',
                            padding: '16px',
                            zIndex: 1000,
                            pointerEvents: 'none'
                          }}
                        >
                          <div
                            style={{
                              fontWeight: 'bold',
                              fontSize: '13.5px',
                              color: '#0f172a',
                              borderBottom: '1px solid #e2e8f0',
                              paddingBottom: '8px',
                              marginBottom: '10px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between'
                            }}
                          >
                            <span><FileText size={14} aria-hidden="true" /> {activeTpl.name || `Template ${activeTpl.number}`}</span>
                            <span style={{ fontSize: '11px', color: '#2563eb', background: '#eff6ff', padding: '2px 8px', borderRadius: '10px', fontWeight: 'bold' }}>
                              Content Preview
                            </span>
                          </div>
                          <div style={{ fontSize: '12.5px', color: '#334155', lineHeight: '1.6', whiteSpace: 'pre-line' }}>
                            {activeTpl.content}
                          </div>
                        </div>
                      );
                    })()}
                  </>
                )}
              </div>

              <button
                type="button"
                className="button-secondary button-small"
                onClick={saveTermsTemplate}
                style={{ height: '40px', padding: '8px 16px', display: 'inline-flex', alignItems: 'center' }}
              >
                Save as Template
              </button>

              <DeleteIconButton
                type="button"
                className="button-secondary button-small button-delete"
                onClick={() => deleteTermsTemplate(selectedTemplateId)}
                disabled={!selectedTemplateId}
                style={{ height: '40px', width: '40px', minWidth: '40px', padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
               />
            </div>
            <textarea
              id="termsAndConditions"
              name="termsAndConditions"
              rows="4"
              placeholder="Enter each term on a new line"
              value={quotationDetails.termsAndConditions}
              onChange={handleQuotationChange}
              onKeyDown={handleTermsKeyDown}
            />
            {termsMessage && <div className="field-success no-print">{termsMessage}</div>}
          </div>
          <div className="field-group full-width" style={{ marginTop: '20px' }}>
            <label htmlFor="notes" className="template-label">Notes</label>
            <textarea
              id="notes"
              name="notes"
              rows="3"
              placeholder="Any additional notes..."
              value={quotationDetails.notes}
              onChange={handleQuotationChange}
            />
          </div>
        </div>

        {isAddTemplateOpen && (
          <div className="template-modal-backdrop no-print" onMouseDown={() => setIsAddTemplateOpen(false)}>
            <div className="template-modal" onMouseDown={(event) => event.stopPropagation()}>
              <div className="template-modal-header">
                <div>
                  <h3>Add Terms &amp; Conditions Template</h3>
                  <p>Create a reusable template for future quotations.</p>
                </div>
                <button type="button" className="template-modal-close" onClick={() => setIsAddTemplateOpen(false)} aria-label="Close">×</button>
              </div>
              <div className="template-modal-form">
                <div className="field-group full-width">
                  <label htmlFor="newTemplateName">Template Name</label>
                  <input
                    id="newTemplateName"
                    value={newTemplateName}
                    onChange={(event) => setNewTemplateName(event.target.value)}
                    placeholder="e.g. Standard Payment Terms"
                    autoFocus
                  />
                </div>
                <div className="field-group full-width">
                  <label htmlFor="newTemplateContent">Terms &amp; Conditions</label>
                  <textarea
                    id="newTemplateContent"
                    rows="8"
                    value={newTemplateContent}
                    onChange={(event) => setNewTemplateContent(event.target.value)}
                    placeholder="Enter each condition on a new line"
                  />
                </div>
                <div className="template-modal-actions" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '20px' }}>
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => setIsAddTemplateOpen(false)}
                    style={{
                      background: '#f1f5f9',
                      color: '#334155',
                      border: '1px solid #cbd5e1',
                      padding: '10px 18px',
                      borderRadius: '8px',
                      fontWeight: '600',
                      cursor: 'pointer'
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="button-primary"
                    onClick={handleAddTemplate}
                    style={{
                      background: '#2563eb',
                      color: '#ffffff',
                      border: 'none',
                      padding: '10px 22px',
                      borderRadius: '8px',
                      fontWeight: 'bold',
                      cursor: 'pointer',
                      boxShadow: '0 2px 6px rgba(37, 99, 235, 0.3)'
                    }}
                  >
                    Save Template
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="form-actions quotation-actions no-print">
          <button type="submit" className="button-primary" disabled={isSaving}>{(isSaving) && <ButtonLoader />}{isSaving ? 'Saving' : 'Save'}</button>
        </div>
        {statusMessage && <div className="field-success no-print">{statusMessage}</div>}
        {pdfMessage && <div className="field-success no-print">{pdfMessage}</div>}
      </form>


      {templateManagerOpen && (
        <QuotationTemplateManager
          templates={quotationTemplates}
          onSaved={handleTemplateSaved}
          onClose={() => setTemplateManagerOpen(false)}
        />
      )}

      {/* Template Confirmation Popup Modal */}
      {templateConfirmModal && (
        <div className="template-modal-backdrop" style={{ zIndex: 99999 }}>
          <div
            className="template-modal"
            style={{
              maxWidth: '420px',
              padding: '28px 24px',
              textAlign: 'center',
              borderRadius: '12px',
              boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.25)',
              background: '#ffffff'
            }}
          >
            <div className="restored-emoji-icon" style={{ fontSize: '42px', marginBottom: '12px' }}>📋</div>
            <h3 style={{ margin: '0 0 10px 0', fontSize: '18px', color: '#0f172a', fontWeight: 'bold' }}>
              Template Selected
            </h3>
            <p style={{ margin: '0 0 24px 0', fontSize: '15px', color: '#334155', lineHeight: '1.5' }}>
              You have chosen <strong>"{templateConfirmModal.label}"</strong> template.
            </p>
            <button
              type="button"
              className="button-primary"
              style={{
                width: '100%',
                padding: '11px 0',
                fontSize: '15px',
                fontWeight: 'bold',
                borderRadius: '8px',
                background: '#2563eb',
                color: '#ffffff',
                border: 'none',
                cursor: 'pointer'
              }}
              onClick={() => handleConfirmTemplate(templateConfirmModal)}
            >
              OK
            </button>
          </div>
        </div>
      )}
    </section>
  );
};

export default QuotationForm;

