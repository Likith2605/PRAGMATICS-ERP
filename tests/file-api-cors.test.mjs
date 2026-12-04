import assert from 'node:assert/strict';
import cors from 'cors';
import express from 'express';
import { createCorsOptions } from '../server/corsConfig.js';

const lanInterfaces = {
  Ethernet: [{ family: 'IPv4', internal: false, address: '192.168.10.24' }]
};
const testServer = async (corsOptions) => {
  const app = express();
  app.use(cors(corsOptions));
  app.get('/api/files/:id/content', (_req, res) => {
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="drawing.pdf"',
      'X-File-Id': 'drawing::PE-TEST::DWG-1',
      'X-File-Name': 'ZHJhd2luZy5wZGY',
      'X-File-Mime-Type': 'application/pdf',
      'X-File-Metadata': 'e30',
      'X-File-Checksum-Sha256': 'a'.repeat(64),
      'X-File-Size-Bytes': '10'
    }).send('%PDF-1.4\n%%EOF');
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/api/files/drawing%3A%3APE-TEST%3A%3ADWG-1/content`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  };
};

const legacyServer = await testServer();
try {
  const response = await fetch(legacyServer.url, { headers: { Origin: 'http://localhost:5173' } });
  assert.equal(response.status, 200);
  assert.ok(response.headers.get('x-file-metadata'), 'the server sends X-File-Metadata over HTTP');
  assert.equal(response.headers.get('access-control-expose-headers'), null, 'plain cors() does not expose custom file headers to browser JavaScript');
} finally {
  await legacyServer.close();
}

const server = await testServer(createCorsOptions({
  env: { PORT: '3001' },
  networkInterfaces: lanInterfaces
}));
try {
  const response = await fetch(server.url, { headers: { Origin: 'http://localhost:5173' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  const exposedHeaders = new Set(
    (response.headers.get('access-control-expose-headers') || '')
      .split(',')
      .map((header) => header.trim().toLowerCase())
  );
  for (const header of [
    'x-file-id',
    'x-file-name',
    'x-file-mime-type',
    'x-file-metadata',
    'x-file-checksum-sha256',
    'x-file-size-bytes',
    'content-disposition'
  ]) {
    assert.ok(exposedHeaders.has(header), `CORS exposes ${header}`);
  }

  const lanResponse = await fetch(server.url, { headers: { Origin: 'http://192.168.10.24:3001' } });
  assert.equal(lanResponse.headers.get('access-control-allow-origin'), 'http://192.168.10.24:3001', 'default allowlist includes the LAN origin printed by the production launcher');

  const blockedResponse = await fetch(server.url, { headers: { Origin: 'http://untrusted.example' } });
  assert.equal(blockedResponse.headers.get('access-control-allow-origin'), null, 'origins outside the allowlist are not granted CORS access');
} finally {
  await server.close();
}

const configuredServer = await testServer(createCorsOptions({
  env: { PORT: '3001', ALLOWED_ORIGINS: 'https://erp.example' },
  networkInterfaces: lanInterfaces
}));
try {
  const configuredOrigin = await fetch(configuredServer.url, { headers: { Origin: 'https://erp.example' } });
  assert.equal(configuredOrigin.headers.get('access-control-allow-origin'), 'https://erp.example', 'ALLOWED_ORIGINS configures explicit allowed origins');
  const omittedDefault = await fetch(configuredServer.url, { headers: { Origin: 'http://localhost:5173' } });
  assert.equal(omittedDefault.headers.get('access-control-allow-origin'), null, 'configured allowlist replaces defaults');
} finally {
  await configuredServer.close();
}

console.log('File API CORS checks passed: legacy header visibility reproduced and allowlisted response headers verified.');
