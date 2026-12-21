import 'dotenv/config';
import { spawn } from 'node:child_process';

const host = '127.0.0.1';
const port = Number(process.env.PORT) || 3001;
const healthUrl = `http://${host}:${port}/api/health`;
// A process can answer /api/health yet still hold an old Express router table.
// These capabilities are published by server.js from the mounted routers, so
// an API started before a route was added is detected instead of silently
// serving 404s to a hot-reloaded frontend.
const requiredCapabilities = [
  'customerEnquiries',
  'customerPurchaseOrders',
  'salesOrders',
  'inventoryCategoriesMaster',
  'productionInventoryAvailability',
  'productionSalesOrderReferences',
  'vendorQuotationRevisionRequests',
  'procurementEmailHistory',
  'employeeProfiles',
  'quotationTemplates',
  'quotationTemplatesReady',
  'consumablesStore',
  'projectStore',
  'vyavasthaSkillMatrices',
  'ballooningDrawingFilesPostgres'
];
const viteArgs = ['node_modules/vite/bin/vite.js', ...process.argv.slice(2)];
let backend;
let frontend;
let stopping = false;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const apiHealth = async () => {
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return null;
    return await response.json().catch(() => ({}));
  } catch {
    return null;
  }
};

const missingCapabilities = (health) =>
  requiredCapabilities.filter((name) => health?.capabilities?.[name] !== true);

const backendReady = async () => {
  const health = await apiHealth();
  return Boolean(health?.ready && missingCapabilities(health).length === 0);
};

const backendHealthy = async () => Boolean(await apiHealth());

const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const child of [frontend, backend]) {
    if (child && child.exitCode == null) child.kill('SIGTERM');
  }
  process.exitCode = code;
};

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

if (await backendHealthy()) {
  const health = await apiHealth();
  const missing = missingCapabilities(health);
  if (missing.length) {
    console.error(`An Express API is responding at ${healthUrl}, but it is stale or has not completed quotation-template initialization. Missing readiness capabilities: ${missing.join(', ')}. Stop or restart that API process, then run the development server again.`);
    stop(1);
  } else {
    console.log(`Using existing Express API at ${healthUrl} with all required routes.`);
  }
} else {
  backend = spawn(process.execPath, ['server.js'], { stdio: 'inherit', env: process.env });
  backend.once('error', (error) => {
    console.error(`Could not start the Express API: ${error.message}`);
    stop(1);
  });
  backend.once('exit', (code) => {
    if (!stopping) {
      console.error(`Express API exited before development shutdown (code ${code ?? 'unknown'}).`);
      stop(code || 1);
    }
  });

  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (await backendReady()) {
      ready = true;
      break;
    }
    if (backend.exitCode != null) break;
    await wait(250);
  }
  if (!ready) {
    console.error(`Express API did not become ready with all required router capabilities at ${healthUrl}.`);
    stop(1);
  }
}

if (!stopping) {
  frontend = spawn(process.execPath, viteArgs, { stdio: 'inherit', env: process.env });
  frontend.once('error', (error) => {
    console.error(`Could not start Vite: ${error.message}`);
    stop(1);
  });
  frontend.once('exit', (code) => stop(code || 0));
}
