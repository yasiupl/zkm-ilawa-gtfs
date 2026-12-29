// SERWER jako proces: żadnych połączeń wychodzących (13.1), zatrzymanie sygnałem z kodem 0,
// wynik niezależny od strefy czasowej procesu (9.3), pamięć w granicy 1 GiB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeInstance, cleanup, NOW_MS, SLUG, CLOSED_DAY, OPEN_DAY } from './fixtures/server/setup.mjs';
import { request, MODES, ADMIN_TOKEN } from './fixtures/server/harness.mjs';

const RUNNER = fileURLToPath(new URL('./fixtures/server/run-server.mjs', import.meta.url));

function startChild(file, env = {}) {
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, GTFS_CONFIG: file, GTFS_TEST_NOW_MS: String(NOW_MS), GTFS_ADMIN_TOKEN: ADMIN_TOKEN, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const port = new Promise((resolve, reject) => {
    child.stderr.on('data', (d) => {
      stderr += d;
      const m = /"msg":"serwer słucha".*?"port":(\d+)/.exec(stderr);
      if (m) resolve(Number(m[1]));
    });
    exited.then(({ code }) => reject(new Error(`serwer zakończył się (${code}) przed startem:\n${stderr.slice(-3000)}`)));
  });
  return { child, port, exited, stderr: () => stderr };
}

const PATHS = [
  '/', '/status', '/metrics', `/${SLUG}/`, `/${SLUG}/docs/`, `/${SLUG}/openapi.yaml`,
  `/${SLUG}/gtfs/static.zip`, `/${SLUG}/gtfs/releases.json`,
  `/${SLUG}/gtfs-rt/vehicle-positions.pb`, `/${SLUG}/gtfs-rt/trip-updates.pb`, `/${SLUG}/gtfs-rt/alerts.pb`,
  `/${SLUG}/gtfs-rt/vehicle-positions.json`, `/${SLUG}/gtfs-rt/trip-updates.json`,
  `/${SLUG}/gtfs-rt/archive`, `/${SLUG}/gtfs-rt/archive/${CLOSED_DAY}.jsonl.gz`, `/${SLUG}/gtfs-rt/archive/${OPEN_DAY}.jsonl.gz`,
  `/${SLUG}/siri/vehicle-monitoring`, `/${SLUG}/siri/stop-monitoring?MonitoringRef=020-02`,
  `/${SLUG}/netex.zip`, `/${SLUG}/history/${CLOSED_DAY}/tides.zip`, `/${SLUG}/stops.geojson`, `/${SLUG}/routes.geojson`,
  `/${SLUG}/v1/variants`, `/${SLUG}/v1/trip-register`, `/${SLUG}/v1/vehicles`, `/${SLUG}/v1/history/days`,
  `/${SLUG}/v1/history/days/${CLOSED_DAY}`, `/${SLUG}/v1/history/summary`, `/${SLUG}/v1/traffic`, `/${SLUG}/v1/route-changes`,
  `/${SLUG}/reports/build.json`, `/${SLUG}/v1/warianty`, `/${SLUG}/v1/kursy`, `/${SLUG}/v1/stops/02002/departures`,
  `/${SLUG}/v1/history/days/${CLOSED_DAY}/observations`, '/ilsip/pass/lines/ILAWA', '/live.json',
];

/** Odpowiedzi zależne od czasu — przy stałym zegarze identyczne bez względu na TZ procesu. */
const TIME_PATHS = [
  `/${SLUG}/v1/stops/02002/departures?limit=5`, `/${SLUG}/v1/vehicles`, `/${SLUG}/gtfs-rt/vehicle-positions.json`,
  `/${SLUG}/gtfs-rt/trip-updates.json`, `/${SLUG}/v1/history/days/${CLOSED_DAY}/observations`,
  `/${SLUG}/siri/vehicle-monitoring`, `/${SLUG}/v1/variants`, `/${SLUG}/gtfs-rt/archive`,
];

for (const mode of MODES) {
  test(`proces serwera (${mode}): bez połączeń wychodzących, SIGTERM → kod 0, pamięć < 1 GiB`, { timeout: 60000 }, async () => {
    const inst = makeInstance({});
    const s = startChild(inst.file, { GTFS_TEST_DEPS: mode });
    try {
      const port = await s.port;
      for (const p of PATHS) {
        const r = await request(port, 'GET', p, { 'Accept-Encoding': 'gzip' });
        assert.ok(r.status < 500, `${p}: ${r.status}`);
      }
      const admin = await request(port, 'POST', '/admin/reload', { Authorization: `Bearer ${ADMIN_TOKEN}` });
      assert.equal(admin.status, 200);
      const status = fs.existsSync(`/proc/${s.child.pid}/status`) ? fs.readFileSync(`/proc/${s.child.pid}/status`, 'utf8') : '';
      const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
      assert.ok(rssKb < 1024 * 1024, `pamięć ${rssKb} kB`);
      s.child.kill('SIGTERM');
      const { code } = await s.exited;
      assert.equal(code, 0, s.stderr().slice(-2000));
      assert.ok(!s.stderr().includes('NETWORK-ATTEMPT'), s.stderr().split('\n').filter((l) => l.includes('NETWORK-ATTEMPT')).join('\n'));
      assert.match(s.stderr(), /"msg":"zatrzymanie"/);
    } finally {
      if (s.child.exitCode === null) s.child.kill('SIGKILL');
      cleanup(inst.root);
    }
  });
}

test('wynik nie zależy od strefy czasowej procesu (UTC i America/New_York)', { timeout: 60000 }, async () => {
  const bodies = [];
  for (const TZ of ['UTC', 'America/New_York']) {
    const inst = makeInstance({});
    const s = startChild(inst.file, { TZ, GTFS_TEST_DEPS: MODES.at(-1) });
    try {
      const port = await s.port;
      const out = {};
      for (const p of TIME_PATHS) out[p] = (await request(port, 'GET', p)).text();
      out.now = JSON.parse((await request(port, 'GET', '/status')).text()).now;
      bodies.push(out);
      s.child.kill('SIGTERM');
      await s.exited;
    } finally {
      if (s.child.exitCode === null) s.child.kill('SIGKILL');
      cleanup(inst.root);
    }
  }
  assert.equal(bodies[0].now, '2026-12-08T13:27:16+01:00');
  for (const p of Object.keys(bodies[0])) assert.equal(bodies[1][p], bodies[0][p], p);
});
