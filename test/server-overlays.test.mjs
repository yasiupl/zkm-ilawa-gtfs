// SERWER — krok odbioru 10 (część serwera): opis interfejsu i /docs/, wyłączenie nakładek nie
// zmienia rdzenia, `v1/vehicles` zgodny z kanałami pole po polu (N13), marka z konfiguracji,
// własne API (warianty, rejestr kursów), metryki 13.5.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { readZip } from '../src/lib/zip.mjs';
import { parseCsv } from '../src/lib/csv.mjs';
import { formatHms, parseHms } from '../src/lib/time.mjs';
import { MODES, REAL_AVAILABLE, startFixtureServer } from './fixtures/server/harness.mjs';
import { SLUG, CLOSED_DAY, EXAMPLE_BRAND, OTHER_BRAND, ACTIVE_KEY, REPLACED_KEY, ACTIVE_NUMBER, cleanup } from './fixtures/server/setup.mjs';

const TEMPLATES = { pl: new URL('../src/server/openapi.yaml', import.meta.url), en: new URL('../src/server/openapi.en.yaml', import.meta.url) };
const POLISH = /[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/;

/** Ścieżki 1.0.0 (9.1, 9.2) i wycofywane (9.4), które opis musi zawierać. */
const PATHS_100 = [
  '/gtfs/static.zip', '/gtfs/releases.json', '/gtfs/releases/{release}.zip',
  '/gtfs-rt/vehicle-positions.pb', '/gtfs-rt/trip-updates.pb', '/gtfs-rt/alerts.pb',
  '/gtfs-rt/vehicle-positions.json', '/gtfs-rt/trip-updates.json', '/gtfs-rt/alerts.json',
  '/gtfs-rt/archive', '/gtfs-rt/archive/{date}.jsonl.gz', '/siri/vehicle-monitoring', '/siri/stop-monitoring',
  '/netex.zip', '/history/{date}/tides.zip', '/stops.geojson', '/routes.geojson', '/openapi.yaml', '/docs/',
  '/v1/variants', '/v1/trip-register', '/v1/vehicles', '/v1/history/days', '/v1/history/days/{date}',
  '/v1/history/days/{date}/journeys', '/v1/history/summary', '/v1/traffic', '/v1/route-changes',
  '/reports/build.json', '/reports/reconciliation.json', '/status', '/metrics', '/admin/reload',
];
const PATHS_DEPRECATED = [
  '/netex.xml', '/v1/warianty', '/v1/kursy', '/v1/history/days/{date}/tides.zip', '/v1/history/days/{date}/tides/{table}',
  '/v1/history/days/{date}/observations', '/v1/summary', '/v1/lines', '/v1/stops', '/v1/stops/{id}/departures',
  '/v1/trips/{tripId}', '/gtfs/{file}', '/shapes.geojson',
];
const FAMILIES = [
  'gtfs_build_info', 'gtfs_release_info', 'gtfs_gate_passed', 'gtfs_gate_findings', 'gtfs_build_age_seconds',
  'gtfs_snapshot_age_seconds', 'gtfs_vehicles', 'gtfs_binding_vehicles', 'gtfs_binding_conflicts_total',
  'gtfs_calendar_mismatch', 'gtfs_delay_seconds', 'gtfs_punctuality_ratio', 'gtfs_raw_archive_bytes',
  'gtfs_raw_archive_last_write_age_seconds', 'gtfs_source_requests_total', 'gtfs_errors_total',
];

/** Barwa `#rrggbb` → luminancja względna (WCAG 2). */
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(x, y) {
  const [hi, lo] = [luminance(x), luminance(y)].sort((m, n) => n - m);
  return (hi + 0.05) / (lo + 0.05);
}
/** `color-mix(in srgb, x share, y)` dla barw `#rrggbb`. */
const mix = (x, share, y) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(x.slice(i, i + 2), 16) * share + parseInt(y.slice(i, i + 2), 16) * (1 - share)).toString(16).padStart(2, '0')).join('');

function concrete(p, release) {
  const v = { release, date: CLOSED_DAY, table: 'vehicle_locations', id: '02002', tripId: 'Z1-R-3-04-0-0600', file: 'stops.txt' };
  const out = p.replace(/\{(\w+)\}/g, (_, k) => v[k]);
  return p === '/siri/stop-monitoring' ? `${out}?MonitoringRef=020-02` : out;
}

test('szablony opisu parsują się jako YAML (OpenAPI 3.1) i różnią się tylko językiem', () => {
  const docs = Object.fromEntries(Object.entries(TEMPLATES).map(([lang, file]) => [lang, parse(fs.readFileSync(file, 'utf8'))]));
  for (const [lang, doc] of Object.entries(docs)) {
    assert.match(doc.openapi, /^3\.1\./);
    for (const p of [...PATHS_100, ...PATHS_DEPRECATED]) assert.ok(doc.paths[p], `szablon ${lang} bez ${p}`);
  }
  // Teksty dla ludzi zastępujemy znacznikiem: ścieżki, parametry i pola mają być te same.
  const TEXT = new Set(['title', 'summary', 'description']);
  const shape = (v) => (Array.isArray(v) ? v.map(shape)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, TEXT.has(k) && typeof x === 'string' ? 'tekst' : shape(x)])) : v);
  assert.deepEqual(shape(docs.en), shape(docs.pl));
});

for (const mode of MODES) {
  describe(`nakładki i własne API (${mode})`, () => {
    let a; // nakładki włączone, marka przykładowa
    let b; // SIRI-Lite i NeTEx wyłączone, te same dane
    let c; // inna marka, te same dane
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-serwer-dane-'));
    before(async () => {
      a = await startFixtureServer({ mode, instance: { dataRoot } });
      b = await startFixtureServer({ mode, instance: { dataRoot, modules: { siri: false, netex: false } } });
      c = await startFixtureServer({ mode, instance: { dataRoot, brand: OTHER_BRAND } });
    });
    after(async () => {
      for (const s of [a, b, c]) await s?.close();
      cleanup(dataRoot);
    });

    test('opis interfejsu: parsuje się, 3.1, bez wolnych pól, wszystkie ścieżki; /docs/ pokazuje każdą', async () => {
      const r = await a.get(`/${SLUG}/openapi.yaml`);
      assert.equal(r.status, 200);
      assert.ok(!r.text().includes('{{'), 'niepodstawione pole szablonu');
      const doc = parse(r.text());
      assert.match(doc.openapi, /^3\.1\./);
      assert.equal(doc.servers[0].url, `https://dane.example.test/${SLUG}`);
      for (const p of PATHS_100) {
        assert.ok(doc.paths[p], `brak ${p}`);
        for (const op of Object.values(doc.paths[p])) assert.notEqual(op.deprecated, true, `${p} nie jest wycofywana`);
      }
      for (const p of PATHS_DEPRECATED) {
        assert.ok(doc.paths[p], `brak ${p}`);
        for (const op of Object.values(doc.paths[p])) assert.equal(op.deprecated, true, `${p}: deprecated: true`);
      }
      const docs = await a.get(`/${SLUG}/docs/`);
      assert.equal(docs.status, 200);
      assert.match(docs.headers['content-type'], /text\/html/);
      for (const p of Object.keys(doc.paths)) assert.ok(docs.text().includes(p), `/docs/ bez ${p}`);
      // Każda opisana ścieżka GET jest naprawdę obsługiwana.
      for (const [p, ops] of Object.entries(doc.paths)) {
        if (!ops.get) continue;
        const res = await a.get(`/${SLUG}${concrete(p, a.inst.releaseName)}`);
        // Ścieżka z parametrem może uczciwie odpowiedzieć 404 (np. brak przejazdów doby w danych testowych).
        const okStatus = res.status === 200 || (p.includes('{') && res.status === 404 && /problem\+json/.test(res.headers['content-type']));
        assert.ok(okStatus, `${p}: ${res.status}`);
      }
    });

    test('wyłączenie SIRI-Lite i NeTEx nie zmienia rdzenia (te same bajty paczki i kanałów)', async () => {
      const core = ['/gtfs/static.zip', '/gtfs/releases.json', `/gtfs/releases/${a.inst.releaseName}.zip`];
      for (const f of ['vehicle-positions', 'trip-updates', 'alerts']) core.push(`/gtfs-rt/${f}.pb`, `/gtfs-rt/${f}.json`);
      for (const p of core) {
        const x = await a.get(`/${SLUG}${p}`);
        const y = await b.get(`/${SLUG}${p}`);
        assert.equal(x.status, 200, p);
        assert.ok(x.body.equals(y.body), `${p}: inne bajty przy wyłączonych nakładkach`);
        assert.equal(x.headers.etag, y.headers.etag, p);
      }
      for (const p of ['/siri/vehicle-monitoring', '/siri/stop-monitoring?MonitoringRef=020-02', '/netex.zip', '/netex.xml']) {
        assert.equal((await a.get(`/${SLUG}${p}`)).status, 200, `włączone: ${p}`);
        assert.equal((await b.get(`/${SLUG}${p}`)).status, 404, `wyłączone: ${p}`);
      }
      const docB = parse((await b.get(`/${SLUG}/openapi.yaml`)).text());
      for (const p of Object.keys(docB.paths)) assert.ok(!/^\/(siri|netex)/.test(p), `opis przy wyłączonych nakładkach zawiera ${p}`);
    });

    test('marka z konfiguracji: portal, opis interfejsu, nagłówki', async () => {
      for (const [s, brand, other] of [[a, EXAMPLE_BRAND, OTHER_BRAND], [c, OTHER_BRAND, EXAMPLE_BRAND]]) {
        const portal = await s.get('/');
        assert.ok(portal.text().includes(brand.portal.title), 'tytuł portalu');
        assert.ok(!portal.text().includes(other.name), 'obca marka w portalu');
        assert.equal(decodeURIComponent(portal.headers['x-publisher'].replace(/^UTF-8''/, '')), brand.name);
        assert.equal('x-data-notice' in portal.headers, !brand.official, 'X-Data-Notice tylko dla nieoficjalnych');
        assert.ok(portal.headers.link.includes(`<${brand.license.url}>; rel="license"`));
        const doc = parse((await s.get(`/${SLUG}/openapi.yaml`)).text());
        assert.equal(doc.info.license.url, brand.license.url);
        assert.equal(doc.info.contact.url, brand.contact_url);
        assert.ok(JSON.stringify(doc).includes(brand.name));
        assert.ok(!JSON.stringify(doc).includes(other.name));
        const docs = (await s.get(`/${SLUG}/docs/`)).text();
        assert.ok(docs.includes(brand.name) && !docs.includes(other.name));
      }
      // Dane rdzenia nie zależą od marki serwera.
      assert.ok((await a.get(`/${SLUG}/gtfs/static.zip`)).body.equals((await c.get(`/${SLUG}/gtfs/static.zip`)).body));
    });

    test('dokumentacja: po polsku i po angielsku, z własnych plików, czytelne barwy', async () => {
      // Szablon bez podstawień: nazwy przewoźnika i wydawcy mają prawo do polskich liter.
      const english = fs.readFileSync(TEMPLATES.en, 'utf8').replace(/^(?:#[^\n]*\n)+/, '');
      assert.deepEqual(english.split('\n').filter((l) => POLISH.test(l)), [], 'polski tekst w angielskim opisie');
      const summary = async (query) => parse((await a.get(`/${SLUG}/openapi.yaml${query}`)).text()).paths['/gtfs/releases.json'].get.summary;
      assert.match(await summary(''), POLISH);
      assert.equal(await summary('?lang=pl'), await summary(''));
      assert.equal(await summary('?lang=nie-ma'), await summary(''));
      assert.doesNotMatch(await summary('?lang=en'), POLISH);
      for (const [query, lang, other] of [['', 'pl', 'en'], ['?lang=en', 'en', 'pl']]) {
        const page = (await a.get(`/${SLUG}/docs/${query}`)).text();
        assert.ok(page.includes(`<html lang="${lang}">`));
        assert.ok(page.includes(`data-spec="/${SLUG}/openapi.yaml?lang=${lang}"`));
        assert.ok(page.includes(`href="/${SLUG}/docs/?lang=${other}"`), 'bez przełącznika języka');
      }

      for (const s of [a, c]) {
        const res = await s.get(`/${SLUG}/docs/`);
        const page = res.text();
        const csp = res.headers['content-security-policy'];
        assert.match(csp, /script-src 'self'(;|$)/);
        assert.match(csp, /connect-src 'self'(;|$)/);
        assert.ok(!/<script(?![^>]* src=)/.test(page), 'skrypt w treści strony nie zadziała przy tej polityce');
        const used = [...page.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
        for (const name of ['swagger-ui.css', 'docs.css', 'portal.css', 'swagger-ui-bundle.js', 'docs.js']) {
          assert.ok(used.some((u) => u.startsWith(`/assets/${name}?v=`)), `strona bez ${name}`);
        }
        for (const u of used) {
          const file = await s.get(u);
          assert.equal(file.status, 200, u);
          assert.match(file.headers['content-type'], /^(text\/(css|javascript)|image\/)/, u);
        }

        const v = Object.fromEntries([...page.matchAll(/--(\w+):(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
        const share = /--ground: color-mix\(in srgb, var\(--text\) (\d+)%, var\(--paper\)\)/.exec((await s.get('/assets/portal.css')).text())[1];
        const ground = mix(v.text, share / 100, v.paper);
        for (const [fg, bg, what] of [
          [v.text, v.paper, 'tekst na karcie'], [v.text, ground, 'tekst na tle strony'],
          [v.muted, v.paper, 'tekst pomocniczy na karcie'], [v.muted, ground, 'tekst pomocniczy na tle strony'],
          [v.link, v.paper, 'odnośnik na karcie'], [v.link, ground, 'odnośnik na tle strony'],
          [v.text, v.accent, 'przycisk'],
        ]) assert.ok(contrast(fg, bg) >= 4.5, `${what}: ${fg} na ${bg} = ${contrast(fg, bg).toFixed(2)}`);
      }
      // Portal nie uruchamia skryptów, a pliki spoza katalogu nie wychodzą.
      assert.ok(!/script-src/.test((await a.get('/')).headers['content-security-policy']));
      for (const p of ['/assets/nie-ma.js', '/assets/THIRD-PARTY.md', '/assets/..%2fapp.mjs']) assert.equal((await a.get(p)).status, 404, p);
    });

    test('v1/variants: kształt koordynatora, kursy z bieżącego wydania, zera dla wariantu bez kursów', async () => {
      const v = (await a.get(`/${SLUG}/v1/variants`)).json();
      assert.deepEqual(Object.keys(v), ['operator', 'release', 'feed_version', 'routes', 'variants']);
      assert.equal(v.release, a.inst.releaseName);
      assert.equal(v.feed_version, 'fv-test-1');
      const l3 = v.routes.find((r) => r.route_id === 'L3');
      assert.deepEqual(Object.keys(l3), ['route_id', 'route_short_name', 'route_long_name', 'route_color', 'route_text_color']);
      const byId = new Map(v.variants.map((x) => [x.variant_id, x]));
      const v340 = byId.get('3_4_0');
      assert.deepEqual(Object.keys(v340), ['variant_id', 'route_id', 'route_short_name', 'variant_no', 'direction_id', 'trip_headsign', 'stop_ids', 'basic', 'basic_note', 'trip_count', 'trips_by_day_type']);
      assert.equal(v340.variant_no, 4);
      assert.equal(v340.direction_id, 0);
      assert.equal(v340.trips_by_day_type.R, 3);
      assert.equal(v340.trips_by_day_type.S, 1);
      assert.equal(v340.trips_by_day_type.N, 0);
      assert.equal(v340.trip_count, 4);
      const v350 = byId.get('3_5_0');
      assert.equal(v350.trip_count, 0);
      assert.ok(Object.values(v350.trips_by_day_type).every((n) => n === 0));
      assert.equal(v350.stop_ids.filter((s) => s === '020-02').length, 2, '3_5_0: 020-02 dwa razy');
      const only3 = (await a.get(`/${SLUG}/v1/variants?route_id=L3`)).json();
      assert.ok(only3.variants.length >= 2 && only3.variants.every((x) => x.route_id === 'L3' && x.route_short_name === '3'));
    });

    test('v1/trip-register: numer przewoźnika wskazuje tylko kurs aktywny', async () => {
      const all = (await a.get(`/${SLUG}/v1/trip-register`)).json();
      const replaced = all.trips.find((t) => t.trip_id === REPLACED_KEY);
      assert.equal(replaced.status, 'replaced');
      assert.equal(replaced.successor, ACTIVE_KEY);
      const byNumber = (await a.get(`/${SLUG}/v1/trip-register?operator_trip_id=${ACTIVE_NUMBER}`)).json();
      assert.deepEqual(byNumber.trips.map((t) => t.trip_id), [ACTIVE_KEY]);
      assert.equal(byNumber.trips[0].status, 'active');
      const legacy = (await a.get(`/${SLUG}/v1/kursy?numer=${ACTIVE_NUMBER}`)).json();
      const rows = Object.values(legacy).find(Array.isArray);
      assert.deepEqual(rows.map((t) => t.klucz), [ACTIVE_KEY]);
    });

    test('metryki: wszystkie rodziny 13.5, bez powtórzonych serii', async () => {
      const r = await a.get('/metrics');
      assert.match(r.headers['content-type'], /^text\/plain; version=0\.0\.4/);
      assert.match(r.headers['cache-control'], /no-store/);
      const text = r.text();
      for (const f of FAMILIES) assert.match(text, new RegExp(`^# TYPE ${f} `, 'm'), `brak rodziny ${f}`);
      const series = text.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.slice(0, l.lastIndexOf(' ')));
      assert.equal(new Set(series).size, series.length, 'powtórzona seria');
      assert.match(text, new RegExp(`^gtfs_build_info\\{feed_version="fv-test-1",operator="${SLUG}",publisher="${EXAMPLE_BRAND.name}"\\} 1$`, 'm'));
      assert.match(text, new RegExp(`^gtfs_release_info\\{operator="${SLUG}",release="${a.inst.releaseName}"\\} 1$`, 'm'));
      assert.match(text, new RegExp(`^gtfs_build_age_seconds\\{operator="${SLUG}"\\} 3600$`, 'm'));
      assert.match(text, new RegExp(`^gtfs_snapshot_age_seconds\\{operator="${SLUG}"\\} 5$`, 'm'));
      assert.match(text, /^gtfs_source_requests_total\{operator="zkm-ilawa",result="ok",source="epasazer"\} 41$/m);
      assert.match(text, /^gtfs_raw_archive_bytes\{operator="zkm-ilawa",source="stream"\} \d+$/m);
    });

    test('v1/vehicles zgodny z kanałami pole po polu (N13)', { skip: mode !== 'real' && 'widok z prawdziwego silnika RT' }, async () => {
      const vp = (await a.get(`/${SLUG}/gtfs-rt/vehicle-positions.json`)).json();
      const tu = (await a.get(`/${SLUG}/gtfs-rt/trip-updates.json`)).json();
      const view = (await a.get(`/${SLUG}/v1/vehicles`)).json();
      const zip = readZip((await a.get(`/${SLUG}/gtfs/static.zip`)).body);
      const csv = (n) => parseCsv(zip.get(n).toString('utf8'));
      const routes = new Map(csv('routes.txt').map((r) => [r.route_id, r]));
      const trips = new Map(csv('trips.txt').map((t) => [t.trip_id, t]));
      const ends = new Map();
      for (const st of csv('stop_times.txt')) ends.set(st.trip_id, Math.max(ends.get(st.trip_id) ?? 0, parseHms(st.arrival_time)));
      const stops = new Map(csv('stops.txt').map((s) => [s.stop_id, s]));
      const delays = new Map();
      for (const e of tu.entity ?? []) {
        const u = e.trip_update.stop_time_update?.[0];
        delays.set(e.trip_update.vehicle?.id ?? e.id, u?.departure?.delay ?? u?.arrival?.delay ?? null);
      }
      const positioned = (vp.entity ?? []).filter((e) => e.vehicle?.position);
      assert.ok(positioned.length >= 1, 'fikstura ma pojazdy w kanale');
      assert.equal(view.count, positioned.length);
      assert.equal(view.vehicles.length, positioned.length);
      assert.equal(view.timestamp, vp.header.timestamp);
      for (const e of positioned) {
        const id = e.vehicle.vehicle?.id ?? e.id;
        const v = view.vehicles.find((x) => x.vehicle_id === id);
        assert.ok(v, `pojazd ${id} w widoku`);
        const trip = e.vehicle.trip ?? {};
        assert.equal(v.latitude, e.vehicle.position.latitude);
        assert.equal(v.longitude, e.vehicle.position.longitude);
        assert.equal(v.trip_id, trip.trip_id ?? null);
        assert.equal(v.route_id, trip.route_id ?? null);
        assert.equal(v.direction_id, trip.direction_id ?? null);
        assert.equal(v.start_time, trip.start_time ?? null);
        assert.equal(v.start_date, trip.start_date ?? null);
        assert.equal(v.timestamp, e.vehicle.timestamp ?? null);
        assert.equal(v.delay, delays.get(id) ?? null);
        assert.equal(v.trip_source, trip.trip_id ? 'schedule' : null);
        assert.equal(v.route_short_name, trip.route_id ? routes.get(trip.route_id)?.route_short_name ?? null : null);
        assert.equal(v.trip_headsign, trip.trip_id ? trips.get(trip.trip_id)?.trip_headsign ?? null : null);
        assert.equal(v.end_time, trip.trip_id && ends.has(trip.trip_id) ? formatHms(ends.get(trip.trip_id)) : null);
        assert.equal(v.stop_id, e.vehicle.stop_id ?? null);
        assert.equal(v.stop_name, e.vehicle.stop_id ? stops.get(e.vehicle.stop_id)?.stop_name ?? null : null);
      }
    });
  });
}

// Liczby kursów na wydaniu referencyjnym (GTFS_TEST_DATA): 3_4_0 → R 11, S 6, N 3.
const REF = process.env.GTFS_TEST_DATA ? path.join(process.env.GTFS_TEST_DATA, 'wydania-14-200') : null;
test('v1/variants na wydaniu referencyjnym: 3_4_0 = R 11, S 6, N 3', { skip: !(REF && fs.existsSync(path.join(REF, 'releases.json'))) && 'ustaw GTFS_TEST_DATA' }, async () => {
  // Katalog wydań przewoźnika to dowiązanie do archiwum wydań z danych testowych (tylko odczyt).
  const releasesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-serwer-ref-'));
  fs.symlinkSync(REF, path.join(releasesRoot, SLUG));
  const s = await startFixtureServer({ mode: 'stub', instance: { releasesRoot } });
  try {
    const v = (await s.get(`/${SLUG}/v1/variants?route_id=L3`)).json();
    const v340 = v.variants.find((x) => x.variant_id === '3_4_0');
    assert.deepEqual({ R: v340.trips_by_day_type.R, S: v340.trips_by_day_type.S, N: v340.trips_by_day_type.N, total: v340.trip_count }, { R: 11, S: 6, N: 3, total: 20 });
  } finally {
    await s.close();
    cleanup(releasesRoot);
  }
});
