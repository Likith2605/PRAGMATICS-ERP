import React, { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation, useParams } from 'react-router-dom';
import Sidebar from './components/Sidebar.jsx';
import Header from './components/Header.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import LoginPage, { getStoredAuth } from './pages/LoginPage.jsx';
import { hasAnyPermission, hasPermission, normalizeDepartment } from './utils/permissions.js';
import { authHeaders, setStoredAuth, isAdmin } from './utils/auth.js';
import { homePathFor } from './utils/roleNavigation.js';
import DashboardPage from './pages/DashboardPage.jsx';
import SalesDashboardPage from './pages/SalesDashboardPage.jsx';
import QuotationPage from './pages/QuotationPage.jsx';
import QuotationPreviewPage from './pages/QuotationPreviewPage.jsx';
import ProjectRequestPage from './pages/ProjectRequestPage.jsx';
import AddProjectRequestPage from './pages/AddProjectRequestPage.jsx';
import SalesOrderPage from './pages/SalesOrderPage.jsx';
import ProductionPage from './pages/ProductionPage.jsx';
import CustomerInvoicePage from './pages/CustomerInvoicePage.jsx';
import ExportInvoicePage from './pages/ExportInvoicePage.jsx';
import CustomerPurchaseOrderPage from './pages/CustomerPurchaseOrderPage.jsx';
import InventoryPage from './pages/InventoryPage.jsx';
import StoreInventoryPage from './pages/StoreInventoryPage.jsx';
import ConsumablesStorePage from './pages/ConsumablesStorePage.jsx';
import StoreDashboardPage from './pages/StoreDashboardPage.jsx';
import ProjectStorePage from './pages/ProjectStorePage.jsx';
import ConsumablesStoreDashboardPage from './pages/ConsumablesStoreDashboardPage.jsx';
import ConsumablesStoreReportsPage from './pages/ConsumablesStoreReportsPage.jsx';
import ConsumablesStoreInwardPage from './pages/ConsumablesStoreInwardPage.jsx';
import EmployeeMasterPage from './pages/EmployeeMasterPage.jsx';
import MachineMasterPage from './pages/MachineMasterPage.jsx';
import ProductionMaterialRequestsPage from './pages/ProductionMaterialRequestsPage.jsx';
import BOMPage from './pages/BOMPage.jsx';
import StoreMaterialRequestsPage from './pages/StoreMaterialRequestsPage.jsx';
import StoreIssuesPage from './pages/StoreIssuesPage.jsx';
import MaterialReturnsPage from './pages/MaterialReturnsPage.jsx';
import InventoryTransactionsPage from './pages/InventoryTransactionsPage.jsx';
import StoreInventoryWorkflowsPage from './pages/StoreInventoryWorkflowsPage.jsx';
import ShelfLifePage from './pages/ShelfLifePage.jsx';
import PurchaseOrderPage from './pages/PurchaseOrderPage.jsx';
import SupplierInvoicePage from './pages/SupplierInvoicePage.jsx';
import DeliveryChallanPage from './pages/DeliveryChallanPage.jsx';
import VendorEnquiryPage from './pages/VendorEnquiryPage.jsx';
import VendorEnquiryPreviewPage from './pages/VendorEnquiryPreviewPage.jsx';
import VendorQuotationPage from './pages/VendorQuotationPage.jsx';
import VendorQuotationReviewPage from './pages/VendorQuotationReviewPage.jsx';
import VendorQuotationPreviewPage from './pages/VendorQuotationPreviewPage.jsx';
import VendorMasterPage from './pages/VendorMasterPage.jsx';
import HTOutsourcePage from './pages/HTOutsourcePage.jsx';
import StoreItemRequirementsPage from './pages/StoreItemRequirementsPage.jsx';
import ProductionItemRequirementsPage from './pages/ProductionItemRequirementsPage.jsx';
import PurchaseIndentsPage from './pages/PurchaseIndentsPage.jsx';
import ProjectPurchaseRequirementsPage from './pages/ProjectPurchaseRequirementsPage.jsx';
import MaterialReceiptsPage from './pages/MaterialReceiptsPage.jsx';
import VendorSupplierRecordPage from './pages/VendorSupplierRecordPage.jsx';
import QualityCheckPage from './pages/QualityCheckPage.jsx';
import QualityReportPage from './pages/QualityReportPage.jsx';
import QualityModulePage from './pages/quality/QualityPage.jsx';
import DebitNotesPage from './pages/DebitNotesPage.jsx';
import WorkflowDashboardPage from './pages/WorkflowDashboardPage.jsx';
import SettingsPage from './pages/SettingsPage.jsx';
import BackupExportPage from './pages/BackupExportPage.jsx';
import RecycleBinPage from './pages/RecycleBinPage.jsx';
import TallyExportPage from './pages/TallyExportPage.jsx';
import ReportsHomePage from './pages/ReportsHomePage.jsx';
import InventoryStockStatusPage from './pages/reports/InventoryStockStatusPage.jsx';
import InventoryValuationPage from './pages/reports/InventoryValuationPage.jsx';
import MaterialIssueRegisterPage from './pages/reports/MaterialIssueRegisterPage.jsx';
import MaterialWithSupplierPage from './pages/reports/MaterialWithSupplierPage.jsx';
import ItemListPage from './pages/reports/ItemListPage.jsx';
import CustomerListPage from './pages/reports/CustomerListPage.jsx';
import SalesRegisterPage from './pages/reports/SalesRegisterPage.jsx';
import SalesOrderAgeingPage from './pages/reports/SalesOrderAgeingPage.jsx';
import SupplierOutstandingPage from './pages/reports/SupplierOutstandingPage.jsx';
import JobCardPlannedActualPage from './pages/reports/JobCardPlannedActualPage.jsx';
import JobCardMaterialPage from './pages/reports/JobCardMaterialPage.jsx';
import ReadyToDespatchPage from './pages/reports/ReadyToDespatchPage.jsx';
import StalePurchaseOrdersPage from './pages/reports/StalePurchaseOrdersPage.jsx';
import PreClosedPurchaseOrdersPage from './pages/reports/PreClosedPurchaseOrdersPage.jsx';
import SupplierWiseItemsPage from './pages/reports/SupplierWiseItemsPage.jsx';
import InventoryLotReportPage from './pages/reports/InventoryLotReportPage.jsx';
import TrackAReportPage from './pages/reports/TrackAReportPage.jsx';
import CustomersPage from './pages/CustomersPage.jsx';
import { ensureSeededData, enforceStorageBudget } from './utils/storeService.js';
import { ensureWorkflowSeeded, migrateWorkflowRecords } from './utils/workflowService.js';
import { clearMasterCaches, getCompanySettings } from './services/masterApi.js';
import { listJobCards, listRequirements } from './services/productionApi.js';
import { listBoms } from './services/bomApi.js';
import { clearProductionAuthorityCaches } from './services/productionAuthorityCache.js';
import { resetERPStateSyncBaseline, startERPStateMirror, syncERPState } from './services/erpStateSync.js';
import { pullRecordsFromServer, startRecordsSync } from './services/recordsSync.js';
import SyncStatusBar from './components/SyncStatusBar.jsx';
import { installContactValidation } from './utils/installContactValidation.js';
import { hydrateProjectAuthorityData } from './utils/projectTracker.js';
import { hydrateAddableMasterAuthority } from './utils/addableMasters.js';
import { hydrateDebitNoteAuthority, hydrateSalesOrderAuthority } from './utils/workflowService.js';
import { notifyBusinessDataResetEpochChange, reconcileBusinessDataResetEpoch } from './services/dataResetEpoch.js';
import {
  clearInventoryAuthorityCache,
  hydrateInventoryBatchAuthority,
  hydrateInventoryItemAuthority
} from './utils/storeService.js';
import './styles/quotation.css';
import './styles/erp-theme.css';
import './styles/ballooning-tailwind.css';
import BallooningDashboardPage from './pages/ballooning/Dashboard.jsx';
import BallooningNewProjectPage from './pages/ballooning/NewProject.jsx';
import BallooningWorkspacePage from './pages/ballooning/DrawingWorkspace.jsx';
import BallooningApprovalPage from './pages/ballooning/Approval.jsx';
import BallooningExportPage from './pages/ballooning/Export.jsx';
import VyavasthaModulePage from './pages/VyavasthaModulePage.jsx';
import VyavasthaMachineryAssetsPage from './pages/VyavasthaMachineryAssetsPage.jsx';
import VyavasthaPurchaseRequestsPage from './pages/VyavasthaPurchaseRequestsPage.jsx';
import VyavasthaComplaintsPage from './pages/VyavasthaComplaintsPage.jsx';
import VyavasthaITAssetsPage from './pages/VyavasthaITAssetsPage.jsx';
import VyavasthaEquipmentAssetsPage from './pages/VyavasthaEquipmentAssetsPage.jsx';
import DataImportPage from './pages/DataImportPage.jsx';

const AccessDeniedHome = () => (
  <section className="page-section">
    <div className="page-header">
      <div>
        <h1 className="page-title">Dashboard unavailable</h1>
        <p className="page-description">Your account is not assigned to a department dashboard. Contact an administrator for access.</p>
      </div>
    </div>
  </section>
);

const DebitNotesAccessDenied = () => (
  <section className="page-section" role="alert">
    <div className="page-header">
      <div>
        <h1 className="page-title">Access Denied</h1>
        <p className="page-description">Your department does not have access to Debit Notes. Contact Purchase or an administrator if you need access.</p>
      </div>
    </div>
  </section>
);

const DepartmentSelection = ({ auth, onSelect }) => (
  <div className="department-selection-screen">
    <section className="department-selection-card">
      <span className="header-overline">VYAVASTA ERP</span>
      <h1>Choose a department</h1>
      <p>Welcome, {auth.username || auth.name || auth.email}. Select the department you are working in.</p>
      <div className="department-selection-options">
        {(Array.isArray(auth.assignments) ? auth.assignments : []).filter((assignment) => assignment && typeof assignment.department === 'string' && assignment.department.trim()).map((assignment) => (
          <button key={assignment.department} type="button" className="department-selection-option" onClick={() => onSelect(assignment.department)}>
            <strong>{assignment.department}</strong>
            <span>{assignment.role}</span>
          </button>
        ))}
      </div>
    </section>
  </div>
);

const HomeRoute = ({ auth }) => {
  if (!auth) return <Navigate to="/" replace />;
  const home = homePathFor(auth);
  if (home === '/') return <DashboardPage />;
  if (home === '/access-denied') return <AccessDeniedHome />;
  return <Navigate to={home} replace />;
};

const Guard = ({ perm, children }) => {
  const allowed = hasAnyPermission(perm);
  if (allowed) return children;
  return <Navigate to={homePathFor(getStoredAuth())} replace />;
};

const StoreTypeGuard = ({ perm, children }) => {
  if (hasPermission('store.module') && hasAnyPermission(perm)) return children;
  return <Navigate to={homePathFor(getStoredAuth())} replace />;
};

const ProjectStoreRoute = () => {
  const { section } = useParams();
  const hasProjectStoreAccess = isAdmin() || hasPermission('store.module');
  const hasProductionIssueAccess = section === 'material-issues' && hasPermission('material_issue.view');
  if (hasProjectStoreAccess || hasProductionIssueAccess) return <ProjectStorePage />;
  return <Navigate to={homePathFor(getStoredAuth())} replace />;
};

const ProjectPurchaseIndentsRoute = () => {
  if (isAdmin() || hasAnyPermission(['indent.view', 'indent.create', 'indent.review', 'indent.additional', 'project_requirement.view', 'project_requirement.indent.create'])) {
    return <PurchaseIndentsPage purchaseTypeScope="PROJECT_PO" />;
  }
  return <Navigate to={homePathFor(getStoredAuth())} replace />;
};

const ConsumablesStoreSectionRoute = () => {
  const location = useLocation();
  const activeSection = location.pathname
    .replace(/^\/store\/consumables\/?/, '')
    .replace(/\/$/, '')
    .replace(/\//g, '-');
  return <ConsumablesStorePage section={activeSection} />;
};

const DeliveryChallanDepartmentGuard = ({ children }) => {
  const auth = getStoredAuth();
  const department = normalizeDepartment(auth?.activeDepartment || auth?.department || '');
  if (isAdmin() || department === 'Store Department') return children;
  return <Navigate to={homePathFor(auth)} replace />;
};

const RouteErrorBoundary = ({ children }) => {
  const location = useLocation();
  return <ErrorBoundary key={location.key}>{children}</ErrorBoundary>;
};

// Scopes every selector of styles/ballooning-tailwind.css to this wrapper so
// the ballooning pages keep their original look without touching ERP styles.
const BalloonScope = ({ flush = false, children }) => (
  <div className={flush ? 'balloon-scope balloon-scope--flush' : 'balloon-scope'}>
    {children}
  </div>
);

const hydrateAccessibleProductionAuthority = async () => {
  const requests = [];
  if (hasAnyPermission(['job_card.view', 'job_card.create', 'production.view'])) requests.push(listJobCards());
  if (hasAnyPermission(['production.view', 'material_request.create'])) requests.push(listBoms());
  if (hasAnyPermission(['production.requirement.manage', 'production.view', 'job_card.view', 'store.module'])) requests.push(listRequirements());
  await Promise.all(requests);
};

function App() {
  const [auth, setAuth] = useState(() => getStoredAuth());
  const [erpReady, setErpReady] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [masterDataError, setMasterDataError] = useState('');
  const [startupError, setStartupError] = useState('');
  const reportMasterDataLoadError = (label, error) => {
    if (error?.status === 403) return;
    setMasterDataError(`${label}: ${error?.message || 'Request failed.'}`);
  };

  useEffect(() => installContactValidation(), []);
  useEffect(() => {
    const reloadAfterReset = () => window.location.reload();
    window.addEventListener('erp-data-reset-epoch-changed', reloadAfterReset);
    return () => window.removeEventListener('erp-data-reset-epoch-changed', reloadAfterReset);
  }, []);
  useEffect(() => {
    const showAuditError = (event) => window.alert(event.detail?.message || 'Audit event could not be saved.');
    window.addEventListener('erp-audit-write-error', showAuditError);
    return () => window.removeEventListener('erp-audit-write-error', showAuditError);
  }, []);

  useEffect(() => {
    let disposed = false;
    let stopMirror = () => {};
    let permissionRefreshTimer = null;

    const initializeERP = async () => {
      const saved = getStoredAuth();
      let verifiedSession = null;
      if (saved?.token) {
        try {
          const base = window.location.port === '5173' ? `http://${window.location.hostname || 'localhost'}:3001/api` : '/api';
          const check = await fetch(`${base}/auth/me`, { headers: authHeaders() });
          if (!check.ok) throw new Error('Session expired');
          verifiedSession = await check.json();
          await reconcileBusinessDataResetEpoch(verifiedSession.resetEpoch);
        } catch (error) {
          console.warn('ERP session could not be verified before cache synchronization.', error.message);
        }
      }

      // localStorage is a single ~5 MB quota shared by every module; reclaim
      // space from old derived data before anything else writes to it.
      enforceStorageBudget();
      clearMasterCaches();

      // Seed employee master + warehouse module data if missing
      ensureSeededData();
      ensureWorkflowSeeded();
      // Backfill Project ID / document-chain traceability and reconcile PO physical status
      // for records created before this workflow release. Existing data is preserved.
      migrateWorkflowRecords();

      if (disposed) return;
      if (saved?.token && verifiedSession) {
        try {
          const verified = { ...verifiedSession.user, token: saved.token, expiresAt: saved.expiresAt };
          localStorage.setItem('erp_auth', JSON.stringify(verified));
          try {
            await getCompanySettings();
            setMasterDataError('');
          } catch (error) {
            reportMasterDataLoadError('Company settings could not be loaded from PostgreSQL', error);
          }
          try {
            await hydrateAccessibleProductionAuthority();
          } catch (error) {
            reportMasterDataLoadError('Production authority could not be loaded from PostgreSQL', error);
          }
          try {
            await hydrateAddableMasterAuthority();
          } catch (error) {
            reportMasterDataLoadError('Unit and category masters could not be loaded from PostgreSQL', error);
          }
          if (hasPermission('inventory.view')) {
            try {
              await Promise.all([hydrateInventoryItemAuthority(), hydrateInventoryBatchAuthority()]);
            } catch (error) {
              reportMasterDataLoadError('ERP PostgreSQL authority data could not be loaded', error);
            }
          }
          if (hasPermission('sales_order.view') && hasPermission('invoice.view')) {
            try {
              await hydrateProjectAuthorityData();
            } catch (error) {
              reportMasterDataLoadError('Project lifecycle authority could not be loaded from PostgreSQL', error);
            }
          }
          if (hasPermission('sales_order.view')) {
            try {
              await hydrateSalesOrderAuthority();
            } catch (error) {
              reportMasterDataLoadError('Sales Order workflow authority could not be loaded from PostgreSQL', error);
            }
          }
          if (hasPermission('debitnote.view')) {
            try {
              await hydrateDebitNoteAuthority();
            } catch (error) {
              reportMasterDataLoadError('Debit Note relationship authority could not be loaded from PostgreSQL', error);
            }
          }
          if (hasPermission('inventory.view')) {
            try {
              await hydrateInventoryBatchAuthority();
            } catch (error) {
              reportMasterDataLoadError('Inventory batch authority could not be loaded from PostgreSQL', error);
            }
            try {
              await hydrateInventoryItemAuthority();
            } catch (error) {
              reportMasterDataLoadError('Inventory Item Master could not be loaded from PostgreSQL', error);
            }
          }
          setAuth(verified);
          await syncERPState(); // sync reports transport failures through SyncStatusBar
          try { await pullRecordsFromServer(); }
          catch (error) { reportMasterDataLoadError('ERP records could not be refreshed from PostgreSQL', error); }
          stopMirror = startERPStateMirror();
          startRecordsSync();
          setStartupError('');
        } catch (error) {
          console.error('ERP startup initialization failed:', error);
          setStartupError(`ERP initialization could not be completed: ${error?.message || 'Unknown error'}`);
          // Keep a verified session and show a recoverable page-level error.
          if (verifiedSession) setAuth({ ...verifiedSession.user, token: saved.token, expiresAt: saved.expiresAt });
          else { localStorage.removeItem('erp_auth'); setAuth(null); }
        }
      } else {
        if (saved?.token) localStorage.removeItem('erp_auth');
        clearMasterCaches();
        clearProductionAuthorityCaches();
        setAuth(null);
      }
      // Always ensure erpReady progresses so the UI isn't stuck loading
      if (!disposed) setErpReady(true);
      // If auth ended up null after initialization, force login page
      if (!auth?.isLoggedIn) setAuth(getStoredAuth());
    };

    initializeERP();
    const refreshLatestPermissions = async () => {
      const saved = getStoredAuth();
      if (!saved?.token) return;
      const base = window.location.port === '5173' ? `http://${window.location.hostname || 'localhost'}:3001/api` : '/api';
      try {
        const response = await fetch(`${base}/auth/me`, { headers: authHeaders() });
        if (!response.ok || disposed) return;
        const payload = await response.json();
        if (await reconcileBusinessDataResetEpoch(payload.resetEpoch)) {
          notifyBusinessDataResetEpochChange();
          return;
        }
        const current = getStoredAuth();
        if (!current?.token || current.token !== saved.token) return;
        const verified = { ...current, ...payload.user, token: saved.token, expiresAt: saved.expiresAt };
        const oldPermissionView = JSON.stringify((current.assignments || []).map((item) => [item.departmentId, item.roleId, item.permissions || []]));
        const newPermissionView = JSON.stringify((verified.assignments || []).map((item) => [item.departmentId, item.roleId, item.permissions || []]));
        localStorage.setItem('erp_auth', JSON.stringify(verified));
        setAuth(verified);
        if (oldPermissionView !== newPermissionView) window.dispatchEvent(new CustomEvent('erp-auth-permissions-updated'));
      } catch { /* A transient refresh failure must not replace an existing session. */ }
    };
    permissionRefreshTimer = window.setInterval(refreshLatestPermissions, 20000);
    return () => {
      disposed = true;
      window.clearInterval(permissionRefreshTimer);
      stopMirror();
    };
  }, []);

  const handleLoginSuccess = async (authData) => {
    await reconcileBusinessDataResetEpoch(authData.resetEpoch);
    // Preserve activeDepartment from authData if explicitly set; only derive from assignments when not specified
    const nextAuth = {
      ...authData,
      activeDepartment:
        authData.activeDepartment !== undefined ? authData.activeDepartment : Array.isArray(authData.assignments) && authData.assignments.length === 1 ? authData.assignments[0]?.department || '' : ''
    };
    setStoredAuth(nextAuth);
    clearMasterCaches();
    clearProductionAuthorityCaches();
    try {
      await getCompanySettings();
      setMasterDataError('');
    } catch (error) {
      reportMasterDataLoadError('Company settings could not be loaded from PostgreSQL', error);
    }
    try {
      await hydrateAccessibleProductionAuthority();
    } catch (error) {
      reportMasterDataLoadError('Production authority could not be loaded from PostgreSQL', error);
    }
    try {
      await hydrateAddableMasterAuthority();
    } catch (error) {
      reportMasterDataLoadError('Unit and category masters could not be loaded from PostgreSQL', error);
    }
    setAuth(nextAuth);
    // Always proceed with sync; department selection (if needed) happens
    // after auth is established and the user is routed to their dashboard.
    await syncERPState();
    await pullRecordsFromServer();
    startERPStateMirror();
    startRecordsSync();
  };

  const handleDepartmentChange = async (department) => {
    const saved = getStoredAuth();
    if (!saved?.token) return;
    const base = window.location.port === '5173' ? `http://${window.location.hostname || 'localhost'}:3001/api` : '/api';
    try {
      const response = await fetch(`${base}/auth/me`, { headers: { Authorization: `Bearer ${saved.token}`, 'X-ERP-Department': department } });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'This department assignment is no longer available.');
      const nextAuth = { ...saved, ...payload.user, token: saved.token, expiresAt: saved.expiresAt, activeDepartment: payload.user.department, department: payload.user.department, role: payload.user.role, roleKey: payload.user.roleKey };
      setStoredAuth(nextAuth);
      setAuth(nextAuth);
      setMasterDataError('');
      if (hasPermission('inventory.view')) {
        try {
          await Promise.all([hydrateInventoryItemAuthority(), hydrateInventoryBatchAuthority()]);
        } catch (error) {
          console.warn('Inventory authority could not be refreshed after department switch.', error);
        }
      } else {
        clearInventoryAuthorityCache();
      }
      if (hasPermission('debitnote.view')) {
        try {
          await hydrateDebitNoteAuthority();
        } catch (error) {
          console.warn('Debit Note authority could not be refreshed after department switch.', error);
        }
      }
      window.dispatchEvent(new CustomEvent('erp-department-changed', { detail: { department: nextAuth.activeDepartment } }));
      resetERPStateSyncBaseline();
      await syncERPState();
      await pullRecordsFromServer();
    } catch (error) {
      window.alert(error.message || 'Unable to switch department.');
    }
  };

  const handleDepartmentSelect = async (department) => {
    await handleDepartmentChange(department);
    const selected = getStoredAuth();
    if (selected?.activeDepartment) {
      startERPStateMirror();
      startRecordsSync();
    }
  };

  const handleLogout = () => {
    const saved = getStoredAuth();
    const base = window.location.port === '5173' ? `http://${window.location.hostname || 'localhost'}:3001/api` : '/api';
    if (saved?.token) fetch(`${base}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${saved.token}` } }).catch(() => {});
    localStorage.removeItem('erp_auth');
    clearMasterCaches();
    setAuth(null);
  };

  if (!erpReady) {
    return <div className="app-loading" aria-busy="true">Loading ERP</div>;
  }

  // If not authenticated, show Admin Login Portal
  if (!auth || !auth.isLoggedIn) {
    return (
      <>
        {startupError && <div role="alert" className="form-error">{startupError}</div>}
        <LoginPage onLoginSuccess={handleLoginSuccess} />
        <SyncStatusBar />
      </>
    );
  }

if (
    auth &&
    auth.roleKey !== 'admin' &&
    Array.isArray(auth.assignments) &&
    auth.assignments.length > 1 &&
    !auth.activeDepartment
  ) {
    return <DepartmentSelection auth={auth} onSelect={handleDepartmentSelect} />;
  }

  // If auth is missing critical properties, redirect to login
  if (
    !auth.roleKey ||
    (Array.isArray(auth.assignments) && auth.assignments.length === 0) ||
    (auth.assignments?.length > 0 && !auth.assignments.some((a) => a?.department))
  ) {
    localStorage.removeItem('erp_auth');
    setAuth(null);
    return (
      <>
        <LoginPage onLoginSuccess={handleLoginSuccess} />
        <SyncStatusBar />
      </>
    );
  }

  return (
    <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <ErrorBoundary>
      <div className="app-shell">
        <Sidebar onLogout={handleLogout} mobileOpen={mobileNavOpen} onMobileClose={() => setMobileNavOpen(false)} />
        {mobileNavOpen && <button type="button" className="mobile-sidebar-backdrop" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)} />}
        <div className="page-area">
          {masterDataError && <div role="alert" className="form-error">{masterDataError}</div>}
          {startupError && <div role="alert" className="form-error">{startupError}</div>}
          <Header auth={auth} onDepartmentChange={handleDepartmentChange} onLogout={handleLogout} onMenuToggle={() => setMobileNavOpen((open) => !open)} />
          <main className="main-content">
            <RouteErrorBoundary>
            <Routes>
              <Route path="/" element={<HomeRoute auth={auth} />} />
              <Route path="/dashboard" element={<HomeRoute auth={auth} />} />
              <Route path="/access-denied" element={<AccessDeniedHome />} />
              <Route path="/sales-dashboard" element={<Guard perm={['sales.enquiry', 'sales.quotation', 'sales.customer_order', 'sales_order.view']}><SalesDashboardPage /></Guard>} />
              <Route path="/quotation" element={<Guard perm="sales.quotation"><QuotationPage /></Guard>} />
              <Route path="/quotation/preview" element={<Guard perm="sales.quotation"><QuotationPreviewPage /></Guard>} />
              <Route path="/customer-purchase-order" element={<Guard perm="sales.customer_order"><CustomerPurchaseOrderPage /></Guard>} />
              <Route path="/sales-order" element={<Guard perm="sales_order.view"><SalesOrderPage /></Guard>} />
              <Route path="/production/job-cards/:number" element={<Guard perm="production.view"><ProductionPage /></Guard>} />
              <Route path="/production" element={<Guard perm="production.view"><ProductionPage /></Guard>} />
              <Route path="/inventory" element={<Guard perm="inventory.view"><InventoryPage /></Guard>} />
              <Route path="/inventory/consumables/*" element={<Guard perm="inventory.view"><ConsumablesStorePage /></Guard>} />
              <Route path="/store" element={<Navigate to="/inventory" replace />} />
              <Route path="/store/regular" element={<Navigate to="/store/regular/dashboard" replace />} />
              <Route path="/store/regular/dashboard" element={<StoreTypeGuard perm="store.module"><StoreDashboardPage /></StoreTypeGuard>} />
              <Route path="/store/regular/inventory" element={<StoreTypeGuard perm="inventory.view"><StoreInventoryPage view="items" /></StoreTypeGuard>} />
              <Route path="/store/regular/item-requirements" element={<StoreTypeGuard perm="store.module"><StoreItemRequirementsPage /></StoreTypeGuard>} />
              <Route path="/store/regular/purchase-indents" element={<StoreTypeGuard perm={['indent.view', 'indent.create', 'indent.review', 'indent.additional']}><PurchaseIndentsPage /></StoreTypeGuard>} />
              <Route path="/store/regular/material-receipts" element={<StoreTypeGuard perm={['receipt.view', 'receipt.create']}><MaterialReceiptsPage /></StoreTypeGuard>} />
              <Route path="/store/regular/quality-inspection" element={<StoreTypeGuard perm={['production.qc.view', 'production.qc.manage', 'receipt.create']}><QualityCheckPage /></StoreTypeGuard>} />
              <Route path="/store/regular/delivery-challans" element={<StoreTypeGuard perm="delivery.view"><DeliveryChallanDepartmentGuard><DeliveryChallanPage /></DeliveryChallanDepartmentGuard></StoreTypeGuard>} />
              <Route path="/store/delivery-challans" element={<StoreTypeGuard perm="delivery.view"><DeliveryChallanDepartmentGuard><DeliveryChallanPage /></DeliveryChallanDepartmentGuard></StoreTypeGuard>} />
              <Route path="/store/regular/vendor-supplier-record" element={<StoreTypeGuard perm={['receipt.view', 'receipt.create']}><VendorSupplierRecordPage /></StoreTypeGuard>} />
              <Route path="/store/regular/debit-notes" element={hasPermission('store.module') && hasAnyPermission(['debitnote.view', 'debitnote.admin_approve']) ? <DebitNotesPage /> : <Navigate to={homePathFor(getStoredAuth())} replace />} />
              <Route path="/store/regular/issues" element={<StoreTypeGuard perm="material_issue.view"><StoreIssuesPage /></StoreTypeGuard>} />
              <Route path="/store/regular/ht-outsource" element={<StoreTypeGuard perm={['ht_outsource.view', 'material_request.create', 'purchase.order', 'store.module']}><HTOutsourcePage /></StoreTypeGuard>} />
              <Route path="/store/regular/material-returns" element={<StoreTypeGuard perm="material_return.view"><MaterialReturnsPage /></StoreTypeGuard>} />
              <Route path="/store/regular/transactions" element={<StoreTypeGuard perm="inventory.transaction.view"><InventoryTransactionsPage /></StoreTypeGuard>} />
              <Route path="/store/regular/stock-reports" element={<StoreTypeGuard perm={['inventory.view', 'reports.view']}><StoreInventoryPage view="stock" /></StoreTypeGuard>} />
              <Route path="/store/regular/inventory-workflows" element={<StoreTypeGuard perm={['inventory.view', 'inventory.transaction.view', 'inventory.adjust', 'store.module']}><StoreInventoryWorkflowsPage /></StoreTypeGuard>} />
              <Route path="/store/regular/expiry" element={<StoreTypeGuard perm="inventory.adjust"><ShelfLifePage /></StoreTypeGuard>} />
              <Route path="/store/regular/workflow" element={<StoreTypeGuard perm={['store.module', 'purchase.order', 'production.view', 'sales_order.view', 'indent.view']}><WorkflowDashboardPage /></StoreTypeGuard>} />
              <Route path="/store/project" element={<Navigate to="/store/project/dashboard" replace />} />
              <Route path="/store/project/purchase-indents" element={<ProjectPurchaseIndentsRoute />} />
              <Route path="/store/project/:section" element={<ProjectStoreRoute />} />
              <Route path="/store/consumables" element={<Navigate to="/store/consumables/dashboard" replace />} />
              <Route path="/store/consumables/dashboard" element={<StoreTypeGuard perm="store.module"><ConsumablesStoreDashboardPage /></StoreTypeGuard>} />
              <Route path="/store/consumables/requests" element={<StoreTypeGuard perm="purchase_request.view"><Navigate to="/vyavastha/purchase-requests" replace /></StoreTypeGuard>} />
              <Route path="/store/consumables/requests/:requestId/edit" element={<StoreTypeGuard perm="purchase_request.view"><Navigate to="/vyavastha/purchase-requests" replace /></StoreTypeGuard>} />
              <Route path="/store/consumables/requests/:requestId" element={<StoreTypeGuard perm="purchase_request.view"><Navigate to="/vyavastha/purchase-requests" replace /></StoreTypeGuard>} />
              <Route path="/store/consumables/reports" element={<StoreTypeGuard perm={['reports.view', 'store.module']}><ConsumablesStoreReportsPage /></StoreTypeGuard>} />
              <Route path="/store/consumables/inventory" element={<StoreTypeGuard perm="inventory.view"><ConsumablesStoreSectionRoute /></StoreTypeGuard>} />
              <Route path="/store/consumables/raise-request" element={<StoreTypeGuard perm="purchase_request.create"><Navigate to="/vyavastha/purchase-requests" replace /></StoreTypeGuard>} />
              <Route path="/store/consumables/inward" element={<StoreTypeGuard perm={['receipt.view', 'store.module']}><ConsumablesStoreInwardPage /></StoreTypeGuard>} />
              <Route path="/store/consumables/inward/post" element={<StoreTypeGuard perm="receipt.create"><ConsumablesStoreSectionRoute /></StoreTypeGuard>} />
              <Route path="/store/consumables/outward" element={<StoreTypeGuard perm={['inventory.transaction.view', 'material_issue.create']}><ConsumablesStoreSectionRoute /></StoreTypeGuard>} />
              <Route path="/store/consumables/adjustments" element={<StoreTypeGuard perm="inventory.adjust"><ConsumablesStoreSectionRoute /></StoreTypeGuard>} />
              <Route path="/store/consumables/reorder-alerts" element={<StoreTypeGuard perm="inventory.view"><ConsumablesStoreSectionRoute /></StoreTypeGuard>} />
              <Route path="/store/consumables/movements" element={<StoreTypeGuard perm="inventory.transaction.view"><ConsumablesStoreSectionRoute /></StoreTypeGuard>} />
              <Route path="/store/inventory" element={<Guard perm="inventory.view"><StoreInventoryPage view="dashboard" /></Guard>} />
              <Route path="/store/inventory/:view" element={<Guard perm="inventory.view"><StoreInventoryPage /></Guard>} />
              <Route path="/store/material-requests" element={<Guard perm="store.module"><StoreMaterialRequestsPage /></Guard>} />
              <Route path="/store/issues" element={<Guard perm="material_issue.view"><StoreIssuesPage /></Guard>} />
              <Route path="/store/returns" element={<Guard perm="material_return.view"><MaterialReturnsPage /></Guard>} />
              <Route path="/store/transactions" element={<Guard perm="inventory.transaction.view"><InventoryTransactionsPage /></Guard>} />
              <Route path="/store/inventory-workflows" element={<Guard perm={['inventory.view', 'inventory.transaction.view', 'inventory.adjust', 'store.module']}><StoreInventoryWorkflowsPage /></Guard>} />
              <Route path="/store/expiry" element={<Guard perm="inventory.adjust"><ShelfLifePage /></Guard>} />
              {/* Store: Items to Review (new workflow). Legacy /store/sales-orders kept as an alias. */}
              <Route path="/store/item-requirements" element={<Guard perm="store.module"><StoreItemRequirementsPage /></Guard>} />
              <Route path="/store/sales-orders" element={<Guard perm="store.module"><StoreItemRequirementsPage /></Guard>} />
              <Route path="/production/item-requirements" element={<Guard perm={['production.requirement.manage', 'production.view']}><ProductionItemRequirementsPage /></Guard>} />
              <Route
                path="/purchase-indents"
                element={<Guard perm={['indent.view', 'indent.create', 'indent.review', 'indent.additional']}><PurchaseIndentsPage /></Guard>}
              />
              <Route
                path="/purchase/project-requirements"
                element={<Guard perm="project_requirement.view"><ProjectPurchaseRequirementsPage /></Guard>}
              />
              <Route
                path="/material-receipts"
                element={<Guard perm={['receipt.view', 'receipt.create']}><MaterialReceiptsPage /></Guard>}
              />
              <Route
                path="/vendor-supplier-record"
                element={<Guard perm={['receipt.view', 'receipt.create']}><VendorSupplierRecordPage /></Guard>}
              />
              <Route
                path="/quality-checks"
                element={<Guard perm={['production.qc.view', 'production.qc.manage', 'receipt.create']}><QualityCheckPage /></Guard>}
              />
              <Route
                path="/quality-report"
                element={<Guard perm={['production.qc.view', 'production.qc.manage', 'reports.view']}><QualityReportPage /></Guard>}
              />
              <Route
                path="/quality-module"
                element={<Guard perm={['production.qc.view', 'production.qc.manage']}><QualityModulePage /></Guard>}
              />
              <Route
                path="/debit-notes"
                element={hasAnyPermission(['debitnote.view', 'debitnote.admin_approve']) ? <DebitNotesPage /> : <DebitNotesAccessDenied />}
              />
              <Route
                path="/workflow"
                element={<Guard perm={['store.module', 'purchase.order', 'production.view', 'sales_order.view', 'indent.view']}><WorkflowDashboardPage /></Guard>}
              />
              <Route path="/production/material-requests" element={<Guard perm="material_request.view"><ProductionMaterialRequestsPage /></Guard>} />
              <Route path="/production/project-material-issues" element={<Guard perm="material_issue.view"><ProjectStorePage productionIssuesView /></Guard>} />
              <Route path="/production/bom" element={<Guard perm="production.view"><BOMPage /></Guard>} />
              <Route path="/ht-outsource" element={<Guard perm={['ht_outsource.view', 'material_request.create', 'purchase.order', 'store.module']}><HTOutsourcePage /></Guard>} />
              <Route path="/employees" element={<Guard perm="employee.view"><EmployeeMasterPage /></Guard>} />
        <Route path="/machines" element={<Guard perm="settings.view"><MachineMasterPage /></Guard>} />
        <Route path="/master-data" element={<Navigate to="/" replace />} />
              <Route path="/purchase-order" element={<Guard perm="purchase.order"><PurchaseOrderPage /></Guard>} />
              <Route path="/supplier-invoice" element={<Guard perm="purchase.supplier_invoice"><SupplierInvoicePage /></Guard>} />
              <Route path="/vendor-enquiry" element={<Guard perm="purchase_request.view"><VendorEnquiryPage /></Guard>} />
              <Route path="/vendor-enquiry/preview" element={<Guard perm="purchase_request.view"><VendorEnquiryPreviewPage /></Guard>} />
              <Route path="/vendor-quotations/review/:quotationNumber" element={<Guard perm="purchase_request.view"><VendorQuotationReviewPage /></Guard>} />
              <Route path="/vendor-quotations" element={<Guard perm="purchase_request.view"><VendorQuotationPage /></Guard>} />
              <Route path="/vendor-quotations/preview" element={<Guard perm="purchase_request.view"><VendorQuotationPreviewPage /></Guard>} />
              <Route path="/vendor-quotations/preview/:quotationNumber" element={<Guard perm="purchase_request.view"><VendorQuotationPreviewPage /></Guard>} />
              <Route path="/vendor-master" element={<Guard perm="purchase.order"><VendorMasterPage /></Guard>} />
              <Route path="/delivery-challan" element={<DeliveryChallanDepartmentGuard><Guard perm="delivery.view"><DeliveryChallanPage /></Guard></DeliveryChallanDepartmentGuard>} />
              <Route path="/customer-invoice" element={<Guard perm="invoice.view"><CustomerInvoicePage /></Guard>} />
              <Route path="/export-invoice" element={<Guard perm="invoice.view"><ExportInvoicePage /></Guard>} />
              <Route path="/settings" element={<Guard perm="settings.view"><SettingsPage /></Guard>} />
              <Route path="/backup-export" element={<Guard perm="backup.view"><BackupExportPage /></Guard>} />
              <Route path="/recycle-bin" element={<Guard perm={['settings.view', 'store.module', 'purchase.order', 'purchase_request.view', 'production.view', 'sales_order.view', 'invoice.view']}><RecycleBinPage /></Guard>} />
              <Route path="/tally-export" element={<Guard perm="tally.export"><TallyExportPage /></Guard>} />
              <Route path="/project-request" element={<Guard perm={['sales.enquiry', 'job_card.view']}><ProjectRequestPage /></Guard>} />
              <Route path="/project-request/new" element={<Guard perm={['sales.enquiry', 'job_card.view']}><AddProjectRequestPage /></Guard>} />
              <Route path="/project-request/edit" element={<Guard perm={['sales.enquiry', 'job_card.view']}><AddProjectRequestPage /></Guard>} />
              <Route path="/add-project-request" element={<Guard perm={['sales.enquiry', 'job_card.view']}><AddProjectRequestPage /></Guard>} />
              <Route path="/project-request/:projectId" element={<Guard perm={['sales.enquiry', 'job_card.view']}><ProjectRequestPage /></Guard>} />
              <Route path="/ballooning" element={<Guard perm="ballooning.view"><BalloonScope><BallooningDashboardPage /></BalloonScope></Guard>} />
              <Route path="/ballooning/new" element={<Guard perm="ballooning.manage"><BalloonScope><BallooningNewProjectPage /></BalloonScope></Guard>} />
              <Route path="/ballooning/project/:id" element={<Guard perm="ballooning.view"><BalloonScope flush><BallooningWorkspacePage /></BalloonScope></Guard>} />
              <Route path="/ballooning/project/:id/approval" element={<Guard perm={['ballooning.approve', 'ballooning.manage']}><BalloonScope><BallooningApprovalPage /></BalloonScope></Guard>} />
              <Route path="/ballooning/project/:id/export" element={<Guard perm="ballooning.view"><BalloonScope><BallooningExportPage /></BalloonScope></Guard>} />
              <Route path="/reports" element={<Guard perm={['reports.view', 'purchase.reports.view']}><ReportsHomePage /></Guard>} />
              <Route path="/reports/inventory/stock-status" element={<Guard perm="reports.view"><InventoryStockStatusPage /></Guard>} />
              <Route path="/reports/inventory/location-lot-ledger" element={<Guard perm="reports.view"><InventoryLotReportPage reportType="locationLedger" /></Guard>} />
              <Route path="/reports/inventory/lot-stock-statement" element={<Guard perm="reports.view"><InventoryLotReportPage reportType="stockStatement" /></Guard>} />
              <Route path="/reports/inventory/expired-lots" element={<Guard perm="reports.view"><InventoryLotReportPage reportType="expiredLots" /></Guard>} />
              <Route path="/reports/inventory/lot-availability" element={<Guard perm="reports.view"><InventoryLotReportPage reportType="availability" /></Guard>} />
              <Route path="/reports/inventory/lot-stock-dimensions" element={<Guard perm="reports.view"><InventoryLotReportPage reportType="dimensions" /></Guard>} />
              <Route path="/reports/inventory/valuation" element={<Guard perm="reports.view"><InventoryValuationPage /></Guard>} />
              <Route path="/reports/inventory/material-issues" element={<Guard perm="reports.view"><MaterialIssueRegisterPage /></Guard>} />
              <Route path="/reports/inventory/available-issued" element={<Guard perm="reports.view"><TrackAReportPage reportType="stock" /></Guard>} />
              <Route path="/reports/inventory/mrn-detail" element={<Guard perm="reports.view"><TrackAReportPage reportType="mrnDetail" /></Guard>} />
              <Route path="/reports/purchase/inward" element={<Guard perm={['reports.view', 'purchase.reports.view']}><TrackAReportPage reportType="inward" /></Guard>} />
              <Route path="/reports/purchase/grn-po-pr" element={<Guard perm={['reports.view', 'purchase.reports.view']}><TrackAReportPage reportType="grnPoPr" /></Guard>} />
              <Route path="/reports/purchase/advance-shipment" element={<Guard perm={['reports.view', 'purchase.reports.view']}><TrackAReportPage reportType="advanceShipment" /></Guard>} />
              <Route path="/reports/sales/customer-material-status" element={<Guard perm="reports.view"><TrackAReportPage reportType="customerMaterialStatus" /></Guard>} />
              <Route path="/reports/masters/suppliers" element={<Guard perm="reports.view"><TrackAReportPage reportType="suppliers" /></Guard>} />
              <Route path="/reports/outsource/material-with-supplier" element={<Guard perm="reports.view"><MaterialWithSupplierPage /></Guard>} />
              <Route path="/reports/masters/items" element={<Guard perm="reports.view"><ItemListPage /></Guard>} />
              <Route path="/reports/masters/customers" element={<Guard perm="reports.view"><CustomerListPage /></Guard>} />
              <Route path="/reports/sales-register" element={<Guard perm="reports.view"><SalesRegisterPage /></Guard>} />
              <Route path="/reports/sales-orders" element={<Guard perm="reports.view"><SalesOrderAgeingPage /></Guard>} />
              <Route path="/reports/purchase/creditors" element={<Guard perm={['reports.view', 'purchase.reports.view']}><SupplierOutstandingPage /></Guard>} />
              <Route path="/reports/purchase/stale-orders" element={<Guard perm={['reports.view', 'purchase.reports.view']}><StalePurchaseOrdersPage /></Guard>} />
              <Route path="/reports/purchase/pre-closed-orders" element={<Guard perm={['reports.view', 'purchase.reports.view']}><PreClosedPurchaseOrdersPage /></Guard>} />
              <Route path="/reports/purchase/supplier-items" element={<Guard perm={['reports.view', 'purchase.reports.view']}><SupplierWiseItemsPage /></Guard>} />
              <Route path="/reports/production/planned-actual" element={<Guard perm="reports.view"><JobCardPlannedActualPage /></Guard>} />
              <Route path="/reports/production/jc-material" element={<Guard perm="reports.view"><JobCardMaterialPage /></Guard>} />
              <Route path="/reports/production/ready-despatch" element={<Guard perm="reports.view"><ReadyToDespatchPage /></Guard>} />
              <Route path="/vyavastha/assets" element={<Navigate to="/vyavastha/it-assets" replace />} />
              <Route path="/vyavastha/assets/machinery" element={<Guard perm="inventory.view"><VyavasthaMachineryAssetsPage /></Guard>} />
              <Route path="/vyavastha/it-assets" element={<Guard perm="inventory.view"><VyavasthaITAssetsPage /></Guard>} />
              <Route path="/vyavastha/equipment-assets" element={<Guard perm="inventory.view"><VyavasthaEquipmentAssetsPage /></Guard>} />
              <Route path="/vyavastha/purchase-requests" element={<Guard perm="purchase_request.view"><VyavasthaPurchaseRequestsPage /></Guard>} />
              <Route path="/vyavastha/import" element={<Guard perm="import.manage"><DataImportPage /></Guard>} />
              <Route path="/vyavastha/complaints/:mode" element={<VyavasthaComplaintsPage />} />
              <Route path="/vyavastha/complaints" element={<VyavasthaComplaintsPage />} />
              <Route path="/vyavastha" element={<Navigate to="/vyavastha/it-assets" replace />} />
              <Route path="/vyavastha/:tab" element={<VyavasthaModulePage />} />
              <Route path="/customers" element={<Guard perm="sales_order.view"><CustomersPage /></Guard>} />
              <Route path="*" element={<Navigate to={homePathFor(auth)} replace />} />
            </Routes>
            </RouteErrorBoundary>
          </main>
        </div>
        <SyncStatusBar />
      </div>
      </ErrorBoundary>
    </BrowserRouter>
  );
}

export default App;
