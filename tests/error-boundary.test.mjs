import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
try {
  const { default: ErrorBoundary } = await vite.ssrLoadModule('/src/components/ErrorBoundary.jsx');
  const error = new Error('Synthetic page render failure');
  const boundary = new ErrorBoundary({ children: null });
  boundary.state = ErrorBoundary.getDerivedStateFromError(error);
  const markup = renderToStaticMarkup(boundary.render());

  assert.match(markup, /This page could not be displayed/);
  assert.match(markup, /Synthetic page render failure/);
  assert.match(markup, /Reload page/);
  assert.match(markup, /href="\/dashboard">Go to dashboard/);

  const appSource = readFileSync('src/App.jsx', 'utf8');
  assert.match(appSource, /<ErrorBoundary key=\{location\.key\}>/);
  assert.match(appSource, /<RouteErrorBoundary>\s*<Routes>/);
  console.log('ErrorBoundary fallback rendering and route reset checks passed.');
} finally {
  await vite.close();
}
