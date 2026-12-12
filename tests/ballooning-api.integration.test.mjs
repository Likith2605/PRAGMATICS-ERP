import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) {
  console.log('SKIP: ERP_TEST_DATABASE_URL is not configured; no database was contacted.');
  process.exit(0);
}
const databaseName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
if (databaseName !== 'vyavastha_test') throw new Error('Refusing to run outside the isolated vyavastha_test database.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) {
  console.log('SKIP: ERP Admin test credentials are not configured.');
  process.exit(0);
}

const { Pool } = pg;
const pool = new Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing writes: connected database is not vyavastha_test.');
}

const port = Number(process.env.ERP_BALLOONING_TEST_PORT || 3397);
const base = `http://127.0.0.1:${port}`;
let child;
let projectId;
let token = '';
const api = async (path, { method = 'GET', body, auth = true } = {}) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(auth ? { Authorization: `Bearer ${token}`, 'X-ERP-Department': 'Admin' } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const assertStatus = (response, expected, label) => {
  assert.equal(response.status, expected, `${label}: ${JSON.stringify(response.body)}`);
};

try {
  const env = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete env.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.capabilities?.ballooningDrawingFilesPostgres) {
        ready = true;
        break;
      }
    } catch { /* Wait for the isolated test server. */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(ready, 'isolated ERP server did not become ready');

  const login = await api('/api/auth/login', {
    method: 'POST',
    auth: false,
    body: {
      email: process.env.ERP_ADMIN_EMAIL,
      password: process.env.ERP_ADMIN_PASSWORD,
      portal: 'admin'
    }
  });
  assertStatus(login, 200, 'admin login');
  assert.ok(login.body.token, 'admin login returns a session token');
  token = login.body.token;

  const project = await api('/api/ballooning/projects', {
    method: 'POST',
    body: { projectId: `BALLOONING-TEST-${randomUUID()}`, drawingNumber: 'TEST-DWG' }
  });
  assertStatus(project, 201, 'create isolated ballooning project');
  projectId = project.body._id;

  const first = await api(`/api/ballooning/projects/${projectId}/balloons`, {
    method: 'POST',
    body: {
      number: 2,
      text: '12.5 +0.2/-0.1',
      type: 'dimension',
      characteristic: {
        number: 2,
        type: 'dimension',
        value: '12.5',
        plusTolerance: '0.2',
        minusTolerance: '0.1',
        upperLimit: '12.7',
        lowerLimit: '12.4',
        specification: '12.5 +0.2/-0.1',
        actualValue: '',
        result: 'NOT INSPECTED',
        status: 'Verified'
      }
    }
  });
  assertStatus(first, 201, 'create balloon and characteristic atomically');
  assert.ok(first.body._id && first.body.characteristic?._id, 'atomic create returns both persisted IDs');

  const second = await api(`/api/ballooning/projects/${projectId}/balloons`, {
    method: 'POST',
    body: {
      number: 5,
      text: '8',
      type: 'dimension',
      characteristic: {
        number: 5,
        type: 'dimension',
        value: '8',
        plusTolerance: '',
        minusTolerance: '',
        actualValue: '',
        result: 'NOT INSPECTED',
        status: 'Verified'
      }
    }
  });
  assertStatus(second, 201, 'create second balloon and characteristic atomically');

  const edited = await api(`/api/ballooning/characteristics/${first.body.characteristic._id}`, {
    method: 'PUT',
    body: {
      number: 1,
      value: '12.6',
      plusTolerance: '0.3',
      minusTolerance: '0.2',
      upperLimit: '12.9',
      lowerLimit: '12.4',
      specification: '12.6 +0.3/-0.2'
    }
  });
  assertStatus(edited, 200, 'save edited dimension and tolerances');

  const balloons = await api(`/api/ballooning/projects/${projectId}/balloons`);
  const characteristics = await api(`/api/ballooning/projects/${projectId}/characteristics`);
  assertStatus(balloons, 200, 'reload persisted balloons');
  assertStatus(characteristics, 200, 'reload persisted characteristics');
  assert.equal(balloons.body.find((item) => item._id === first.body._id)?.number, 1);
  assert.equal(characteristics.body.find((item) => item._id === first.body.characteristic._id)?.value, '12.6');
  assert.equal(characteristics.body.find((item) => item._id === first.body.characteristic._id)?.plusTolerance, '0.3');
  assert.equal(characteristics.body.find((item) => item._id === first.body.characteristic._id)?.minusTolerance, '0.2');

  const persisted = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM ballooning_projects WHERE id=$1) AS projects,
       (SELECT count(*)::int FROM ballooning_balloons WHERE project_id=$1) AS balloons,
       (SELECT count(*)::int FROM ballooning_characteristics WHERE project_id=$1) AS characteristics,
       (SELECT number FROM ballooning_balloons WHERE id=$2) AS edited_balloon_number,
       (SELECT data->>'value' FROM ballooning_characteristics WHERE id=$3) AS edited_value,
       (SELECT data->>'plusTolerance' FROM ballooning_characteristics WHERE id=$3) AS plus_tolerance,
       (SELECT data->>'minusTolerance' FROM ballooning_characteristics WHERE id=$3) AS minus_tolerance`,
    [projectId, first.body._id, first.body.characteristic._id]
  );
  assert.deepEqual(persisted.rows[0], {
    projects: 1,
    balloons: 2,
    characteristics: 2,
    edited_balloon_number: 1,
    edited_value: '12.6',
    plus_tolerance: '0.3',
    minus_tolerance: '0.2'
  });

  const removed = await api(`/api/ballooning/balloons/${first.body._id}`, {
    method: 'DELETE',
    body: { reason: 'Remove isolated ballooning integration-test record' }
  });
  assertStatus(removed, 200, 'delete uninspected test balloon');
  const afterDelete = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM ballooning_balloons WHERE project_id=$1) AS balloons,
       (SELECT count(*)::int FROM ballooning_characteristics WHERE project_id=$1) AS characteristics,
       (SELECT number FROM ballooning_balloons WHERE id=$2) AS remaining_number,
       (SELECT data->>'number' FROM ballooning_characteristics WHERE balloon_id=$2) AS remaining_characteristic_number`,
    [projectId, second.body._id]
  );
  assert.deepEqual(afterDelete.rows[0], {
    balloons: 1,
    characteristics: 1,
    remaining_number: 1,
    remaining_characteristic_number: '1'
  });
  console.log('Ballooning PostgreSQL create/edit/tolerance/delete integration checks passed.');
} finally {
  if (projectId) await pool.query('DELETE FROM ballooning_projects WHERE id=$1', [projectId]);
  if (child) {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
  }
  await pool.end();
}
