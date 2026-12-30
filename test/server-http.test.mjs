// SERWER — zasady HTTP (9.3): metody, CORS, pamięć podręczna, kompresja, błędy, prefiks,
// operacje administracyjne, dziennik żądań. Na zaślepkach i (gdy są) na prawdziwych modułach.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { MODES, ADMIN_TOKEN, startFixtureServer } from './fixtures/server/harness.mjs';
import { SLUG, CLOSED_DAY, OPEN_DAY, NOW_MS } from './fixtures/server/setup.mjs';

const ISO_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}:\d{2}$/;

function assertCors(r, what) {
  assert.equal(r.headers['access-control-allow-origin'], '*', `${what}: Access-Control-Allow-Origin`);
  const exposed = (r.headers['access-control-expose-headers'] ?? '').toLowerCase();
  for (const h of ['deprecation', 'sunset', 'link', 'etag']) assert.ok(exposed.includes(h), `${what}: Expose-Headers bez ${h}`);
}

function assertProblem(r, status, inst) {
  assert.equal(r.status, status);
  assert.match(r.headers['content-type'], /^application\/problem\+json/);
  assert.match(r.headers['cache-control'], /no-store/);
  const p = r.json();
  assert.equal(p.status, status);
  assert.equal(typeof p.title, 'string');
  assert.equal(typeof p.type, 'string');
  const text = r.text();
  for (const secret of [inst.root, inst.dataRoot, '/tmp/', 'at file://', 'Error:']) assert.ok(!text.includes(secret), `Problem Details ujawnia: ${secret}`);
  return p;
}

for (const mode of MODES) {
  describe(`HTTP 9.3 (${mode})`, () => {
    let s;
    before(async () => { s = await startFixtureServer({ mode }); });
    after(async () => { await s?.close(); });

    test('GET i HEAD; OPTIONS → 204 z CORS; pozostałe metody → 405 z Allow', async () => {
      const get = await s.get(`/${SLUG}/gtfs/static.zip`);
      assert.equal(get.status, 200);
      const head = await s.req('HEAD', `/${SLUG}/gtfs/static.zip`);
      assert.equal(head.status, 200);
      assert.equal(head.body.length, 0);
      assert.equal(head.headers.etag, get.headers.etag);
      const opt = await s.req('OPTIONS', `/${SLUG}/v1/variants`, { Origin: 'http://localhost:8744', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' });
      assert.equal(opt.status, 204);
      assertCors(opt, 'OPTIONS');
      assert.match((opt.headers['access-control-allow-headers'] ?? '').toLowerCase(), /authorization/);
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        const r = await s.req(method, `/${SLUG}/gtfs/static.zip`, { 'Content-Type': 'text/plain' }, 'x');
        assertProblem(r, 405, s.inst);
        assert.match(r.headers.allow, /GET/);
        assert.ok(!/POST/.test(r.headers.allow), 'POST nie jest dozwolony poza /admin/*');
        assertCors(r, `${method} 405`);
      }
    });

    test('CORS na każdej odpowiedzi: 200, 304, 308, 404, 410, 405', async () => {
      const ok = await s.get(`/${SLUG}/v1/vehicles`, { Origin: 'http://localhost:8744' });
      assert.equal(ok.status, 200);
      assertCors(ok, '200');
      const nm = await s.get(`/${SLUG}/v1/vehicles`, { 'If-None-Match': ok.headers.etag });
      assert.equal(nm.status, 304);
      assertCors(nm, '304');
      const redirect = await s.get(`/${SLUG}?a=1&b=2`);
      assert.equal(redirect.status, 308);
      assert.equal(redirect.headers.location, `/${SLUG}/?a=1&b=2`);
      assertCors(redirect, '308');
      const missing = await s.get(`/${SLUG}/nie-ma-takiej-sciezki`);
      assertProblem(missing, 404, s.inst);
      assertCors(missing, '404');
      const gone = await s.get('/gtfs/compare.json');
      assert.equal(gone.status, 410);
      assertCors(gone, '410');
    });

    test('ETag i Last-Modified: 304 dla If-None-Match (także słabego) i If-Modified-Since', async () => {
      for (const p of [`/${SLUG}/gtfs/static.zip`, `/${SLUG}/gtfs/releases.json`, `/${SLUG}/stops.geojson`, `/${SLUG}/routes.geojson`]) {
        const r = await s.get(p);
        assert.equal(r.status, 200, p);
        assert.ok(r.headers.etag, `${p}: brak ETag`);
        assert.ok(r.headers['last-modified'], `${p}: brak Last-Modified`);
        assert.equal((await s.get(p, { 'If-None-Match': r.headers.etag })).status, 304, p);
        assert.equal((await s.get(p, { 'If-None-Match': `W/${r.headers.etag}` })).status, 304, `${p}: słaby ETag`);
        assert.equal((await s.get(p, { 'If-None-Match': '"inny"' })).status, 200, p);
        const ims = await s.get(p, { 'If-Modified-Since': r.headers['last-modified'] });
        assert.equal(ims.status, 304, `${p}: If-Modified-Since`);
        assert.equal(ims.body.length, 0);
      }
    });

    test('wydania i zamknięte doby — immutable; kanały RT — max-age=5; błędy — no-store', async () => {
      const index = (await s.get(`/${SLUG}/gtfs/releases.json`)).json();
      assert.ok(Array.isArray(index.releases) && index.releases.length >= 1);
      const name = s.inst.releaseName;
      const rel = await s.get(`/${SLUG}/gtfs/releases/${name}.zip`);
      assert.equal(rel.status, 200);
      assert.match(rel.headers['cache-control'], /immutable/);
      assert.deepEqual(rel.body, (await s.get(`/${SLUG}/gtfs/static.zip`)).body, 'bieżące wydanie = static.zip');
      for (const p of [`/${SLUG}/gtfs-rt/archive/${CLOSED_DAY}.jsonl.gz`, `/${SLUG}/history/${CLOSED_DAY}/tides.zip`]) {
        const r = await s.get(p);
        assert.equal(r.status, 200, p);
        assert.match(r.headers['cache-control'], /immutable/, p);
      }
      for (const feed of ['vehicle-positions', 'trip-updates', 'alerts']) {
        for (const ext of ['pb', 'json']) {
          const r = await s.get(`/${SLUG}/gtfs-rt/${feed}.${ext}`);
          assert.equal(r.status, 200, `${feed}.${ext}`);
          assert.match(r.headers['cache-control'], /max-age=5\b/, `${feed}.${ext}`);
          assert.ok(r.headers['last-modified'], `${feed}.${ext}: Last-Modified z nagłówka kanału`);
        }
      }
      assert.match((await s.get(`/${SLUG}/gtfs/releases/2020-01-01-0000000000.zip`)).headers['cache-control'], /no-store/);
    });

    test('gzip dla tekstu, gdy klient go przyjmuje (q-wartości); nigdy dla ZIP', async () => {
      const p = `/${SLUG}/v1/variants`;
      const plain = await s.get(p);
      const gz = await s.get(p, { 'Accept-Encoding': 'br, gzip;q=0.8' });
      assert.equal(gz.headers['content-encoding'], 'gzip');
      assert.match(gz.headers.vary, /Accept-Encoding/i);
      assert.deepEqual(zlib.gunzipSync(gz.body), plain.body);
      assert.notEqual(gz.headers.etag, plain.headers.etag, 'inna reprezentacja — inny ETag');
      assert.equal((await s.get(p, { 'Accept-Encoding': 'gzip', 'If-None-Match': gz.headers.etag })).status, 304);
      assert.equal((await s.get(p, { 'Accept-Encoding': 'gzip;q=0' })).headers['content-encoding'], undefined);
      assert.equal((await s.get(p, { 'Accept-Encoding': 'identity' })).headers['content-encoding'], undefined);
      assert.equal((await s.get(`/${SLUG}/gtfs/static.zip`, { 'Accept-Encoding': 'gzip' })).headers['content-encoding'], undefined);
    });

    test('Problem Details bez ścieżek i treści wyjątków; 500 z CORS', async () => {
      const p = assertProblem(await s.get(`/${SLUG}/history/2026-13-45/tides.zip`), 404, s.inst);
      assert.ok(p.detail);
      assertProblem(await s.get(`/${SLUG}/gtfs/releases/..%2F..%2Fetc%2Fpasswd.zip`), 400, s.inst);
      assertProblem(await s.get(`/${SLUG}/siri/stop-monitoring`), 400, s.inst);
      // Wyjątek w silniku: 500 bez treści wyjątku.
      const engine = s.srv.operators.get(SLUG).engine;
      const original = engine.current;
      engine.current = () => { throw new Error(`${s.inst.root}/sekretna-sciezka nie istnieje`); };
      try {
        const r = await s.get(`/${SLUG}/v1/vehicles`);
        assert.ok(r.status >= 500, `status ${r.status}`);
        assertProblem(r, r.status, s.inst);
        assert.ok(!r.text().includes('sekretna'));
        assertCors(r, '5xx');
      } finally {
        engine.current = original;
      }
    });

    test('status: 200, czas ISO 8601 z przesunięciem, bez ścieżek na dysku', async () => {
      for (const p of ['/status', `/${SLUG}/status`, `/${SLUG}/v1/summary`]) {
        const r = await s.get(p);
        assert.equal(r.status, 200, p);
        const text = r.text();
        for (const secret of [s.inst.root, s.inst.dataRoot, '/tmp/', 'surowe', 'wyniki']) assert.ok(!text.includes(secret), `${p} ujawnia ${secret}`);
      }
      const st = (await s.get('/status')).json();
      assert.equal(st.now, '2026-12-08T13:27:16+01:00');
      const times = [];
      const walk = (v, k) => {
        if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) times.push([k, v]);
        else if (v && typeof v === 'object') for (const [kk, vv] of Object.entries(v)) walk(vv, kk);
      };
      walk(st, '');
      assert.ok(times.length >= 1);
      for (const [k, v] of times) assert.match(v, ISO_OFFSET, `status.${k}`);
      const dep = await s.get(`/${SLUG}/v1/stops/02002/departures?limit=3`);
      assert.equal(dep.status, 200);
      walk(dep.json(), '');
      for (const [k, v] of times) assert.match(v, ISO_OFFSET, `odjazdy.${k}`);
    });

    test('prefiks: /<slug> → 308 z zapytaniem; ścieżki bez prefiksu = przewoźnik domyślny', async () => {
      const r = await s.get(`/${SLUG}?format=json`);
      assert.equal(r.status, 308);
      assert.equal(r.headers.location, `/${SLUG}/?format=json`);
      for (const p of ['/gtfs/static.zip', '/gtfs-rt/vehicle-positions.pb', '/v1/variants', '/stops.geojson']) {
        const a = await s.get(p);
        const b = await s.get(`/${SLUG}${p}`);
        assert.equal(a.status, 200, p);
        assert.deepEqual(a.body, b.body, p);
      }
      assert.equal((await s.get(`/${SLUG}/`)).status, 200);
      assert.equal((await s.get('/')).status, 200);
    });

    test('brak wydania → static.zip 503 (bez rozkładu zastępczego)', async () => {
      const t = await startFixtureServer({ mode, instance: { withRelease: false } });
      try {
        const r = await t.get(`/${SLUG}/gtfs/static.zip`);
        assertProblem(r, 503, t.inst);
        assert.ok(r.headers['retry-after']);
        assertCors(r, '503');
        assert.equal((await t.get('/status')).status, 200);
      } finally {
        await t.close();
      }
    });

    test('archiwum RT: doba bieżąca to pełne wiersze (gzip), urwany wiersz pominięty', async () => {
      const file = path.join(s.inst.dataRoot, 'rt', SLUG, 'archive', `${OPEN_DAY}.jsonl`);
      fs.appendFileSync(file, '{"v":1,"vehicle":"99","re');
      s.setNow(NOW_MS + 120000);
      try {
        const r = await s.get(`/${SLUG}/gtfs-rt/archive/${OPEN_DAY}.jsonl.gz`);
        assert.equal(r.status, 200);
        assert.ok(!/immutable/.test(r.headers['cache-control']), 'doba otwarta nie jest immutable');
        const lines = zlib.gunzipSync(r.body).toString('utf8').split('\n').filter(Boolean);
        assert.ok(lines.length >= 1);
        for (const l of lines) JSON.parse(l);
        const index = (await s.get(`/${SLUG}/gtfs-rt/archive`)).json();
        assert.ok(index.service_dates.includes(CLOSED_DAY));
        assert.ok(index.days.some((d) => d.service_date === CLOSED_DAY && d.closed === true));
      } finally {
        s.setNow(NOW_MS);
      }
    });

    test('/admin/*: tylko POST z Bearer; token nigdy w adresie; nieznana operacja 404', async () => {
      assertProblem(await s.get('/admin/reload'), 405, s.inst);
      const none = await s.req('POST', '/admin/reload');
      assertProblem(none, 401, s.inst);
      assert.match(none.headers['www-authenticate'], /^Bearer/);
      assertProblem(await s.req('POST', '/admin/reload', { Authorization: 'Bearer zly-token' }), 401, s.inst);
      assertProblem(await s.req('POST', `/admin/reload?token=${ADMIN_TOKEN}`), 401, s.inst);
      const ok = await s.req('POST', '/admin/reload', { Authorization: `Bearer ${ADMIN_TOKEN}` });
      assert.equal(ok.status, 200);
      assert.match(ok.headers['cache-control'], /no-store/);
      assert.ok(ok.json().reloaded[SLUG]);
      assertCors(ok, 'admin');
      assertProblem(await s.req('POST', '/admin/refresh-static', { Authorization: `Bearer ${ADMIN_TOKEN}` }), 404, s.inst);
      const t = await startFixtureServer({ mode, adminToken: null });
      try {
        assertProblem(await t.req('POST', '/admin/reload', { Authorization: `Bearer ${ADMIN_TOKEN}` }), 403, t.inst);
      } finally {
        await t.close();
      }
    });

    test('dziennik żądań: bez adresów odwiedzających i bez zapytań', async () => {
      await s.get(`/${SLUG}/v1/variants?route_id=L3&token=tajne`, { 'X-Forwarded-For': '203.0.113.7' });
      const http = s.lines.filter((l) => l.includes('"msg":"http"'));
      assert.ok(http.length > 5);
      for (const l of http) {
        for (const bad of ['127.0.0.1', '203.0.113.7', '::ffff', 'tajne', 'route_id=L3']) assert.ok(!l.includes(bad), `dziennik zawiera ${bad}: ${l}`);
      }
    });
  });
}
