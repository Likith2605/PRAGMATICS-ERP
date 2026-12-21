import React, { useEffect, useRef, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import {
  Activity, Archive, ArrowLeftRight, Boxes, ClipboardCheck, ClipboardList,
  Factory, FileCheck2, FileClock, FileDown, FilePlus2, FileText, Gauge,
  HardHat, Layers3, LifeBuoy, LogOut, Package, PackageCheck, PackageOpen,
  ReceiptText, Settings2, ShieldCheck, ShoppingCart, TrendingUp, Truck, Users, Wrench,
  ChevronDown
} from 'lucide-react';
import { NEUTRAL_LOGO_DATA_URI as defaultLogoUrl } from '../utils/companyBranding.js';
import { useCompanyBranding } from '../utils/companyBranding.js';
import { getStoredAuth, isAdmin } from '../utils/auth.js';
import { hasPermission, hasAnyPermission, getCurrentUserInfo } from '../utils/permissions.js';
import {
  PURCHASE_DASHBOARD_LINK, PRODUCTION_DASHBOARD_LINK, SALES_DASHBOARD_LINK, STORE_DASHBOARD_LINK,
  dashboardNavigationItemFor, filterNavigationItems, validateNavigationItems
} from '../utils/roleNavigation.js';

const ICONS = {
  Dashboard: Gauge, 'Sales Dashboard': Gauge, Enquiry: FilePlus2, Quotation: FileText,
  'Customer Purchase Order': ReceiptText, 'Sales Order': ClipboardCheck,
  Customers: Users, Inventory: Boxes, Employees: Users,
  'Machine Master': Wrench, 'Delivery Challan': Truck,
  'Company Settings': Settings2, 'Backup & Export': Archive,
  'Export to Tally': FileDown, 'Workflow Dashboard': Activity,
  'Items to Review': ClipboardList, 'Purchase Indents': FileClock,
  'Project PO Requirements': FileClock,
  'Material Receipts': PackageCheck, 'Vendor Supplier Record': FileCheck2,
  'Debit Notes': ReceiptText,
  'Store Issues': PackageOpen, 'HT Outsource': Factory,
  'Regular Store': Boxes, 'Project Store': Package, 'Consumables Store': PackageCheck,
  'Project-wise Inventory': Boxes, 'Project Material Receipts': PackageCheck,
  'Project Quality Inspection': ShieldCheck, 'Project Stock': Boxes,
  'Project Material Issues': PackageOpen, 'Project Stock Transactions': Layers3,
  'Project-wise Reports': Activity,
  'Consumables Inventory': Boxes,
  'Material Inward Register': PackageCheck, 'Material Outward Register': PackageOpen,
  'Stock Adjustment': ArrowLeftRight, 'Reorder Alerts': FileClock,
  'Stock Movement History': Layers3,
  'Material Returns': ArrowLeftRight, 'Inventory Transactions': Layers3,
  'Stock Transfers & Verification': ArrowLeftRight,
  'Shelf Life / Expiry': FileClock, 'Ballooning Dashboard': ClipboardCheck,
  'New Inspection Project': FilePlus2, 'Production Home': HardHat,
  'Item Requirements': ClipboardList, 'Quality Checks': ShieldCheck,
  'Material Requests': PackageOpen, 'HT Outsource Requests': Factory,
  'Quality Module': ShieldCheck, 'Quality Report': FileCheck2,
  'Purchase Dashboard': Gauge, 'Purchase Order': ShoppingCart, 'Vendor Enquiry': FilePlus2,
  'Vendor Quotation': FileText, 'Supplier Invoice': ReceiptText,
  'Vendor Master': Users, 'Customer Invoice (GST)': ReceiptText, 'Customer Invoice': ReceiptText,
  'Export Invoice': FileDown, 'Reports Home': Activity, 'Machinery Assets': Wrench,
  'IT Assets': Boxes, 'Equipment Assets': HardHat, 'Complaints': ClipboardCheck,
  'Purchase Requests': ClipboardList, 'Users': Users, 'Skill Matrix': ClipboardCheck,
  'Import': FileDown, 'Administrative Reports': Activity
};

const REGULAR_STORE_ITEMS = [
  { label: 'Dashboard', path: '/store/regular/dashboard', perm: 'store.module', legacyPaths: [STORE_DASHBOARD_LINK.path] },
  { label: 'Inventory', path: '/store/regular/inventory', perm: 'inventory.view', legacyPaths: ['/inventory', '/store/inventory'] },
  { label: 'Items to Review', path: '/store/regular/item-requirements', perm: 'store.module', legacyPaths: ['/store/item-requirements', '/store/sales-orders'] },
  { label: 'Purchase Indents', path: '/store/regular/purchase-indents', perm: 'indent.view', legacyPaths: ['/purchase-indents'] },
  { label: 'Material Receipts', path: '/store/regular/material-receipts', perm: 'receipt.view', legacyPaths: ['/material-receipts'] },
  { label: 'Quality Inspection', path: '/store/regular/quality-inspection', perm: ['production.qc.view', 'production.qc.manage', 'receipt.create'], legacyPaths: ['/quality-checks'] },
  { label: 'Vendor Supplier Record', path: '/store/regular/vendor-supplier-record', perm: 'receipt.view', legacyPaths: ['/vendor-supplier-record'] },
  { label: 'Debit Notes', path: '/store/regular/debit-notes', perm: 'debitnote.view', legacyPaths: ['/debit-notes'] },
  { label: 'Store Issues', path: '/store/regular/issues', perm: 'material_issue.view', legacyPaths: ['/store/issues'] },
  { label: 'HT Outsource', path: '/store/regular/ht-outsource', perm: 'ht_outsource.view', legacyPaths: ['/ht-outsource'] },
  { label: 'Material Returns', path: '/store/regular/material-returns', perm: 'material_return.view', legacyPaths: ['/store/returns'] },
  { label: 'Inventory Transactions', path: '/store/regular/transactions', perm: 'inventory.transaction.view', legacyPaths: ['/store/transactions'] },
  { label: 'Stock Reports', path: '/store/regular/stock-reports', perm: 'inventory.view' },
  { label: 'Stock Transfers & Verification', path: '/store/regular/inventory-workflows', perm: ['inventory.view', 'inventory.transaction.view', 'inventory.adjust', 'store.module'], legacyPaths: ['/store/inventory-workflows'] },
  { label: 'Shelf Life / Expiry', path: '/store/regular/expiry', perm: 'inventory.adjust', legacyPaths: ['/store/expiry'] },
  { label: 'Workflow Dashboard', path: '/workflow', perm: 'store.module' }
];

const PROJECT_STORE_ITEMS = [
  { label: 'Dashboard', path: '/store/project/dashboard', perm: 'store.module' },
  { label: 'Project-wise Inventory', path: '/store/project/inventory', perm: 'store.module' },
  { label: 'Project Material Receipts', path: '/store/project/material-receipts', perm: 'store.module' },
  { label: 'Project Quality Inspection', path: '/store/project/quality-inspection', perm: 'store.module' },
  { label: 'Project Stock', path: '/store/project/stock', perm: 'store.module' },
  { label: 'Project Material Issues', path: '/store/project/material-issues', perm: 'store.module' },
  { label: 'Purchase Indents', path: '/store/project/purchase-indents', perm: 'indent.view' },
  { label: 'Project Stock Transactions', path: '/store/project/transactions', perm: 'store.module' },
  { label: 'Project-wise Reports', path: '/store/project/reports', perm: 'store.module' }
];

const CONSUMABLES_STORE_ITEMS = [
  { label: 'Dashboard', path: '/store/consumables/dashboard', perm: 'store.module' },
  { label: 'Consumables Inventory', path: '/store/consumables/inventory', perm: 'inventory.view' },
  { label: 'Purchase Requests', path: '/store/consumables/requests', perm: 'purchase_request.view' },
  { label: 'Material Inward Register', path: '/store/consumables/inward', perm: ['receipt.view', 'store.module'] },
  { label: 'Material Outward Register', path: '/store/consumables/outward', perm: ['inventory.transaction.view', 'material_issue.create'] },
  { label: 'Stock Adjustment', path: '/store/consumables/adjustments', perm: 'inventory.adjust' },
  { label: 'Reorder Alerts', path: '/store/consumables/reorder-alerts', perm: 'inventory.view' },
  { label: 'Stock Movement History', path: '/store/consumables/movements', perm: 'inventory.transaction.view' },
  { label: 'Reports', path: '/store/consumables/reports', perm: ['reports.view', 'store.module'] }
];

const STORE_TYPES = [
  { label: 'Regular Store', path: '/store/regular', icon: Boxes, items: REGULAR_STORE_ITEMS },
  { label: 'Project Store', path: '/store/project', icon: Package, items: PROJECT_STORE_ITEMS },
  { label: 'Consumables Store', path: '/store/consumables', icon: PackageCheck, items: CONSUMABLES_STORE_ITEMS },
  { label: 'Delivery Challan', path: '/store/delivery-challans', icon: Truck, perm: 'delivery.view' }
];

const LEGACY_SALES_STORE_ITEMS = REGULAR_STORE_ITEMS
  .filter((item) => !['Dashboard', 'Quality Inspection', 'Stock Reports'].includes(item.label))
  .map(({ legacyPaths, ...item }) => ({ ...item, path: legacyPaths?.[0] || item.path }));

const GROUPS = [
  { label: 'Sales', icon: TrendingUp, basePath: '/project-request', items: [
    SALES_DASHBOARD_LINK,
    { label: 'Enquiry', path: '/project-request', perm: 'sales.enquiry' },
    { label: 'Quotation', path: '/quotation', perm: 'sales.quotation' },
    { label: 'Customer Purchase Order', path: '/customer-purchase-order', perm: 'sales.customer_order' },
    { label: 'Sales Order', path: '/sales-order', perm: 'sales_order.view' },
    { label: 'Customer Invoice', path: '/customer-invoice', perm: 'invoice.view', end: true },
    { label: 'Export Invoice', path: '/export-invoice', perm: 'invoice.view' }
  ] },
  { label: 'Store', icon: Package, basePath: '/store', items: STORE_TYPES.flatMap((storeType) => storeType.items || []) },
  { label: 'Production & QC', icon: Factory, basePath: '/production', items: [
    { label: 'Ballooning Dashboard', path: '/ballooning', perm: 'ballooning.view', end: true },
    { label: 'New Inspection Project', path: '/ballooning/new', perm: 'ballooning.manage' },
    PRODUCTION_DASHBOARD_LINK,
    { label: 'Item Requirements', path: '/production/item-requirements', perm: ['production.requirement.manage', 'production.view'] },
    { label: 'Quality Checks', path: '/quality-checks', perm: 'production.qc.view' },
    { label: 'Project Material Issues', path: '/production/project-material-issues', perm: 'material_issue.view' },
    { label: 'Material Requests', path: '/production/material-requests', perm: 'material_request.create' },
    { label: 'HT Outsource Requests', path: '/ht-outsource', perm: 'ht_outsource.view' }
  ] },
  { label: 'Quality', icon: ShieldCheck, basePath: '/quality-report', items: [
    { label: 'Quality Module', path: '/quality-module', perm: 'production.qc.view' },
    { label: 'Quality Report', path: '/quality-report', perm: 'production.qc.view', end: true },
    { label: 'Complaints', path: '/vyavastha/complaints', perm: 'project.view' }
  ] },
  { label: 'Purchase', icon: ShoppingCart, basePath: '/purchase-order', items: [
    PURCHASE_DASHBOARD_LINK,
    { label: 'Project PO Requirements', path: '/purchase/project-requirements', perm: 'project_requirement.view' },
    { label: 'Purchase Order', path: '/purchase-order', perm: 'purchase.order' },
    { label: 'Vendor Enquiry', path: '/vendor-enquiry', perm: 'purchase_request.view' },
    { label: 'Vendor Quotation', path: '/vendor-quotations', perm: 'purchase_request.view' },
    { label: 'Supplier Invoice', path: '/supplier-invoice', perm: 'purchase.supplier_invoice' },
    { label: 'Debit Notes', path: '/debit-notes', perm: 'debitnote.view' },
    { label: 'Vendor Master', path: '/vendor-master', perm: 'purchase.order' },
    { label: 'Purchase Requests', path: '/vyavastha/purchase-requests', perm: 'purchase_request.view' }
  ] },
  { label: 'Maintenance', icon: LifeBuoy, basePath: '/vyavastha/it-assets', items: [
    { label: 'IT Assets', path: '/vyavastha/it-assets', perm: 'inventory.view' },
    { label: 'Machinery Assets', path: '/vyavastha/assets/machinery', perm: 'inventory.view' },
    { label: 'Equipment Assets', path: '/vyavastha/equipment-assets', perm: 'inventory.view' },
    { label: 'Maintenance', path: '/vyavastha/maintenance', perm: 'inventory.view' }
  ] },
  { label: 'HR', icon: Users, basePath: '/employees', items: [
    { label: 'Employees', path: '/employees', perm: 'employee.view' },
    { label: 'Users', path: '/vyavastha/profile', perm: null },
    { label: 'Skill Matrix', path: '/vyavastha/skill-matrix', perm: null }
  ] },
  { label: 'Reports', icon: Activity, basePath: '/reports', items: [
    { label: 'Reports Home', path: '/reports', perm: ['reports.view', 'purchase.reports.view'], end: true },
    { label: 'Administrative Reports', path: '/vyavastha/reports', perm: 'reports.view' }
  ] },
  { label: 'Utilities', icon: Settings2, basePath: '/customers', items: [
    { label: 'Export to Tally', path: '/tally-export', perm: 'tally.export' },
    { label: 'Import', path: '/vyavastha/import', perm: 'import.manage' },
    { label: 'Customers', path: '/customers', perm: 'sales_order.view' },
    { label: 'Machine Master', path: '/machines', perm: 'settings.view' },
    { label: 'Company Settings', path: '/settings', perm: 'settings.view' },
    { label: 'Backup & Export', path: '/backup-export', perm: 'backup.view' },
    { label: 'Recycle Bin', path: '/recycle-bin', perm: ['settings.view', 'store.module', 'purchase.order', 'purchase_request.view', 'production.view', 'sales_order.view', 'invoice.view'] }
  ] }
];

const MenuItem = ({ label, path, end, sub }) => {
  const Icon = ICONS[label] || ClipboardList;
  return (
    <NavLink to={path} end={end} className={({ isActive }) => `nav-link${sub ? ' nav-sub-link' : ''}${isActive ? ' active' : ''}`}>
      <Icon className="nav-icon" size={16} strokeWidth={1.75} aria-hidden="true" />
      <span className="nav-label">{label}</span>
    </NavLink>
  );
};

const MenuEntries = ({ items, sub = true }) => validateNavigationItems(items).map((item) => (
  item.children?.length
    ? <div className="nav-group-items" key={item.label || item.path}>
        <div className="nav-link nav-group-header"><span className="nav-label">{item.label}</span></div>
        <MenuEntries items={item.children} sub={sub} />
      </div>
    : <MenuItem key={item.path} {...item} sub={sub} />
));

const StoreNavigationGroup = ({ isOpen, onToggle, isActive }) => {
  const location = useLocation();
  const storeTypes = STORE_TYPES.filter((storeType) => Array.isArray(storeType.items));
  const standaloneStoreLinks = filterNavigationItems(
    STORE_TYPES.filter((storeType) => !Array.isArray(storeType.items)),
    hasAnyPermission
  ).filter((item) => hasPermission('store.module'));
  const visibleStoreTypes = STORE_TYPES.filter(Boolean).filter((storeType) =>
    Array.isArray(storeType.items) && (storeType.label === 'Regular Store' || hasPermission('store.module'))
  );
  const [openTypes, setOpenTypes] = useState(() => Object.fromEntries(storeTypes.map((storeType) => [
    storeType.label,
    location.pathname === storeType.path ||
      location.pathname.startsWith(`${storeType.path}/`) ||
      validateNavigationItems(storeType.items).some((item) =>
        location.pathname === item.path ||
        location.pathname.startsWith(`${item.path}/`) ||
        item.legacyPaths?.includes(location.pathname))
  ])));
  useEffect(() => {
    const activeType = storeTypes.find((storeType) =>
      location.pathname === storeType.path ||
      location.pathname.startsWith(`${storeType.path}/`) ||
      validateNavigationItems(storeType.items).some((item) =>
        location.pathname === item.path ||
        location.pathname.startsWith(`${item.path}/`) ||
        item.legacyPaths?.includes(location.pathname))
    );
    if (activeType) setOpenTypes((previous) => previous[activeType.label]
      ? previous
      : { ...previous, [activeType.label]: true });
  }, [location.pathname]);

  return (
    <div className="nav-group">
      <button type="button" className={`nav-link nav-group-header${isActive ? ' active' : ''}`} onClick={onToggle} aria-expanded={isOpen}>
        <Package className="nav-icon" size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Store</span>
        <ChevronDown className={`nav-chevron${isOpen ? ' is-open' : ''}`} size={15} strokeWidth={1.75} aria-hidden="true" />
      </button>
      {isOpen && <div className="nav-group-items">{visibleStoreTypes.map((storeType) => {
        const visibleItems = filterNavigationItems(storeType.items, hasAnyPermission);
        if (!visibleItems.length) return null;
        const active = location.pathname === storeType.path ||
          location.pathname.startsWith(`${storeType.path}/`) ||
          visibleItems.some((item) =>
            location.pathname === item.path ||
            location.pathname.startsWith(`${item.path}/`) ||
            item.legacyPaths?.includes(location.pathname));
        const TypeIcon = storeType.icon;
        const typeIsOpen = !!openTypes[storeType.label];
        return (
          <div className="nav-store-type" key={storeType.label}>
            <button type="button" className={`nav-link nav-store-type-header${active ? ' active' : ''}`} onClick={() => setOpenTypes((previous) => ({ ...previous, [storeType.label]: !previous[storeType.label] }))} aria-expanded={typeIsOpen}>
              <TypeIcon className="nav-icon" size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="nav-label">{storeType.label}</span>
              <ChevronDown className={`nav-chevron${typeIsOpen ? ' is-open' : ''}`} size={15} strokeWidth={1.75} aria-hidden="true" />
            </button>
            {typeIsOpen && <div className="nav-group-items nav-store-type-items"><MenuEntries items={visibleItems} /></div>}
          </div>
        );
      })}
        {standaloneStoreLinks.map((item) => <MenuItem key={item.path} {...item} sub />)}
      </div>}
    </div>
  );
};

const itemsForGroup = (group, isProdDept, isSalesDept, isStoreDept, userAdmin) => validateNavigationItems(group?.items).filter((item) => {
  if (group.label === 'Utilities' && isStoreDept && item.label !== 'Export to Tally') return false;
  if (group.label === 'HR' && isProdDept && item.label === 'Employees') return false;
  if (isProdDept && ['Complaints', 'Purchase Requests', 'Import'].includes(item.label)) return false;
  if (group.label === 'Sales' && !isSalesDept && !userAdmin && item.path === SALES_DASHBOARD_LINK.path) return false;
  return true;
});

const CollapsibleGroup = ({ group, isOpen, onToggle, isProdDept, isSalesDept, isStoreDept, userAdmin }) => {
  const location = useLocation();
  const groupItems = group.label === 'Store' && isSalesDept
    ? LEGACY_SALES_STORE_ITEMS
    : itemsForGroup(group, isProdDept, isSalesDept, isStoreDept, userAdmin);
  const visibleItems = filterNavigationItems(groupItems, hasAnyPermission);
  const isActive = visibleItems.some((item) => location.pathname === item.path || location.pathname.startsWith(`${item.path}/`) || item.legacyPaths?.includes(location.pathname));
  if (group.label === 'Store' && !isSalesDept) {
    return <StoreNavigationGroup isOpen={isOpen} onToggle={onToggle} isActive={isActive} />;
  }
  const Icon = group.icon;
  return (
    <div className="nav-group">
      <button type="button" className={`nav-link nav-group-header${isActive ? ' active' : ''}`} onClick={onToggle} aria-expanded={isOpen}>
        <Icon className="nav-icon" size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">{group.label}</span>
        <ChevronDown className={`nav-chevron${isOpen ? ' is-open' : ''}`} size={15} strokeWidth={1.75} aria-hidden="true" />
      </button>
      {isOpen && <div className="nav-group-items"><MenuEntries items={visibleItems} /></div>}
    </div>
  );
};

const PlaceholderNavigationItem = () => (
  <a
    href={import.meta.env.VITE_VYAVASTHA_OLD_ERP_URL || 'http://192.168.1.200:3000'}
    target="_blank"
    rel="noopener noreferrer"
    className="nav-link"
    aria-label="Open old Vyavastha ERP in a new tab"
  >
    <LifeBuoy className="nav-icon" size={16} strokeWidth={1.75} aria-hidden="true" />
    <span className="nav-label">Vyavastha</span>
  </a>
);

const Sidebar = ({ onLogout, mobileOpen = false, onMobileClose }) => {
  const { logoUrl, companyName: brandName, company: brandCompany } = useCompanyBranding(defaultLogoUrl);
  const companyNameRef = useRef(null);
  const [companyNameFontSize, setCompanyNameFontSize] = useState(18.6667);

  // Keep the full legal name inside two lines: wrap normally and only shrink
  // the font when the available sidebar width requires it.
  useEffect(() => {
    const element = companyNameRef.current;
    if (!element || !brandName) return undefined;
    const fitCompanyName = () => {
      const maxWidth = element.parentElement?.clientWidth || element.clientWidth;
      if (!maxWidth) return;
      const context = document.createElement('canvas').getContext('2d');
      const family = window.getComputedStyle(element).fontFamily;
      const words = String(brandName).trim().split(/\s+/);
      let size = 18.6667;
      while (size > 12) {
        context.font = `600 ${size}px ${family}`;
        let lines = 1;
        let current = '';
        let fits = true;
        for (const word of words) {
          if (context.measureText(word).width > maxWidth) { fits = false; break; }
          const candidate = current ? `${current} ${word}` : word;
          if (context.measureText(candidate).width <= maxWidth) current = candidate;
          else { lines += 1; current = word; }
        }
        if (fits && lines <= 2) break;
        size -= 0.5;
      }
      setCompanyNameFontSize(size);
    };
    fitCompanyName();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fitCompanyName) : null;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [brandName]);

  const userAdmin = isAdmin();
  const auth = getStoredAuth();
  const info = getCurrentUserInfo();
  const location = useLocation();
  const displayName = userAdmin ? 'Admin' : (auth?.username || 'Staff Employee');
  const roleLabel = userAdmin ? 'Administrator (Full Access)' : `${info.employee?.department || ''} · ${info.employee?.role || 'Team Member'}`.trim();
  const avatarLetter = userAdmin ? 'A' : ((auth?.username || 'E').charAt(0).toUpperCase());
  const [openGroups, setOpenGroups] = useState(() => Object.fromEntries(GROUPS.filter(Boolean).map((group) => [
    group.label,
    location.pathname === group.basePath || location.pathname.startsWith(`${group.basePath}/`) || validateNavigationItems(group.items).some((item) => location.pathname === item.path || (item.path && location.pathname.startsWith(`${item.path}/`)) || item.legacyPaths?.includes(location.pathname))
  ])));
  useEffect(() => {
    const activeGroup = GROUPS.find((group) =>
      location.pathname === group.basePath ||
      location.pathname.startsWith(`${group.basePath}/`) ||
      validateNavigationItems(group.items).some((item) => location.pathname === item.path || (item.path && location.pathname.startsWith(`${item.path}/`)) || item.legacyPaths?.includes(location.pathname))
    );
    if (activeGroup) {
      setOpenGroups((previous) => previous[activeGroup.label]
        ? previous
        : { ...previous, [activeGroup.label]: true });
    }
  }, [location.pathname]);

  const allMenuItems = [
    { label: 'Dashboard', path: '/', perm: null }
  ];
  const isStoreDept = info.employee?.department === 'Store Department';
  const isProdDept = info.employee?.department === 'Production Department';
  const isPurchaseDept = info.employee?.department === 'Purchase Department';
  const isSalesDept = info.employee?.department === 'Sales Department';
  const filteredMenuItems = allMenuItems.filter((item) => {
    if (item.label === 'Employees' && (isStoreDept || isProdDept)) return false;
    if (item.label === 'Inventory' && (isStoreDept || isProdDept)) return false;
    if (item.label === 'Dashboard' && (isProdDept || isPurchaseDept)) return false;
    return !item.perm || hasAnyPermission(item.perm);
  }).map((item) => item.label === 'Dashboard'
    ? { ...item, ...dashboardNavigationItemFor(info.employee?.department) }
    : item).filter((item) => item.path !== SALES_DASHBOARD_LINK.path);
  const filteredGroups = GROUPS.filter(Boolean).filter((group) => {
    if (isPurchaseDept && ['Store', 'Maintenance', 'HR', 'Utilities'].includes(group.label)) return false;
    if (isProdDept && !['Production & QC', 'Quality', 'Utilities'].includes(group.label)) return false;
    const groupItems = itemsForGroup(group, isProdDept, isSalesDept, isStoreDept, userAdmin);
    return groupItems.some((item) => !item.perm || hasAnyPermission(item.perm));
  });
  const topMenuItems = filteredMenuItems.filter((item) => ['Dashboard'].includes(item.label));
  const bottomMenuItems = filteredMenuItems.filter((item) => !['Dashboard'].includes(item.label));

  return (
    <aside className={`sidebar${mobileOpen ? ' sidebar--mobile-open' : ''}`} onClick={(event) => { if (event.target.closest('a')) onMobileClose?.(); }}>
      <div className="brand-block">
        <img className="brand-logo" src={logoUrl} alt={brandName} />
        <div className="brand-copy">
          <h1 ref={companyNameRef} title={brandName} style={{ fontSize: `${companyNameFontSize}px`, lineHeight: `${Math.max(14, Math.round(companyNameFontSize + 3))}px` }}>{brandName}</h1>
          <p>VYAVASTA</p>
        </div>
      </div>
      <nav className="sidebar-nav" aria-label="Main navigation">
        <PlaceholderNavigationItem />
        {isStoreDept ? <>
          {filteredGroups.filter((group) => ['Store', 'Utilities'].includes(group.label)).map((group) => <CollapsibleGroup key={group.label} group={group} isOpen={!!openGroups[group.label]} isProdDept={isProdDept} isSalesDept={isSalesDept} isStoreDept={isStoreDept} userAdmin={userAdmin} onToggle={() => setOpenGroups((prev) => ({ ...prev, [group.label]: !prev[group.label] }))} />)}
          {bottomMenuItems.map((item) => <MenuItem key={item.path} {...item} />)}
        </> : <>
          {topMenuItems.map((item) => <MenuItem key={item.path} {...item} />)}
          {filteredGroups.map((group) => <CollapsibleGroup key={group.label} group={group} isOpen={!!openGroups[group.label]} isProdDept={isProdDept} isSalesDept={isSalesDept} isStoreDept={isStoreDept} userAdmin={userAdmin} onToggle={() => setOpenGroups((prev) => ({ ...prev, [group.label]: !prev[group.label] }))} />)}
          {bottomMenuItems.map((item) => <MenuItem key={item.path} {...item} />)}
        </>}
      </nav>
      <div className="sidebar-account">
        <div className="sidebar-user">
          <div className="sidebar-avatar" aria-hidden="true">{avatarLetter}</div>
          <div className="sidebar-user-copy"><div className="sidebar-user-name">{displayName}</div><div className="sidebar-user-role">{roleLabel}</div></div>
        </div>
        <button type="button" className="sidebar-logout" onClick={onLogout}><LogOut size={16} strokeWidth={1.75} aria-hidden="true" /> Sign out</button>
      </div>
    </aside>
  );
};

export default Sidebar;
