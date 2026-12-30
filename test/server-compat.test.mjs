// SERWER — krok odbioru 11: warstwa zgodności (9.4). Lista wejściowa to wszystkie ścieżki
// dotychczasowego `openapi.yaml` (parsowanego tutaj) i aliasy z 9.4 — z prefiksem i bez.
// Do tego kontrakt strony /komunikacja/ (z innego pochodzenia: CORS).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parse } from 'yaml';
import { MODES, startFixtureServer } from './fixtures/server/harness.mjs';
import { LEGACY_OPENAPI, SLUG, CLOSED_DAY, OPEN_DAY } from './fixtures/server/setup.mjs';

const PUB = `https://dane.example.test/${SLUG}`;
const SUNSET = 'Wed, 30 Jun 2027 00:00:00 GMT'; // `sunset: 2027-06-30` z instance.json fikstury
const DEPRECATION = `@${Date.parse('2026-12-08T00:00:00Z') / 1000}`;

const legacy = parse(fs.readFileSync(LEGACY_OPENAPI, 'utf8'));

/** Ścieżka dotychczasowa → [zachowanie, następca (względem `/<slug>/`)]. */
const EXPECT = {
  '/v1/vehicles': ['same'],
  '/v1/lines': ['deprecated', 'gtfs/static.zip'],
  '/siri/stop-monitoring': ['same'],
  '/siri/vehicle-monitoring': ['same'],
  '/netex.xml': ['deprecated', 'netex.zip'],
  '/gtfs/releases.json': ['same'],
  '/gtfs/releases/{wersja}.zip': ['same'],
  '/gtfs-rt/archive': ['same'],
  '/gtfs-rt/archive/{dzien}.jsonl.gz': ['same'],
  '/v1/warianty': ['deprecated', 'v1/variants'],
  '/v1/kursy': ['deprecated', 'v1/trip-register'],
  '/v1/stops': ['deprecated', 'gtfs/static.zip'],
  '/v1/stops/{id}/departures': ['deprecated', 'gtfs/static.zip'],
  '/v1/trips/{tripId}': ['deprecated', 'gtfs/static.zip'],
  '/v1/summary': ['deprecated', 'status'],
  '/status': ['same'],
  '/v1/traffic': ['same'],
  '/v1/route-changes': ['same'],
  '/v1/history/days': ['same'],
  '/v1/history/summary': ['same'],
  '/v1/history/days/{day}': ['same'],
  '/v1/history/days/{day}/observations': ['deprecated', `history/${CLOSED_DAY}/tides.zip`],
  '/v1/history/days/{day}/tides.zip': ['deprecated', `history/${CLOSED_DAY}/tides.zip`],
  '/v1/history/days/{day}/tides/{table}': ['deprecated', `history/${CLOSED_DAY}/tides.zip`],
  '/metrics': ['same'],
  '/gtfs-rt/vehicle-positions.pb': ['same'],
  '/gtfs-rt/trip-updates.pb': ['same'],
  '/gtfs-rt/alerts.pb': ['same'],
  '/gtfs/static.zip': ['same'],
  '/gtfs/{plik}': ['deprecated', 'gtfs/static.zip'],
  '/gtfs/compare.json': ['gone', 'reports/build.json'],
  '/stops.geojson': ['same'],
  '/routes.geojson': ['same'],
  '/shapes.geojson': ['deprecated', 'routes.geojson'],
  '/ilsip/pass/moving_vehicles/{przewoznik}': ['gone', 'gtfs-rt/vehicle-positions.pb'],
  '/ilsip/pass/stop_points/{przewoznik}': ['gone', 'stops.geojson'],
  '/ilsip/pass/lines/{przewoznik}': ['gone', 'v1/variants'],
  '/ilsip/pass/variants/{przewoznik}/line_id/{linia}': ['gone', 'v1/variants'],
  '/ilsip/pass/day_types/{przewoznik}': ['gone', 'gtfs/static.zip'],
  '/ilsip/pass/msgs/{przewoznik}': ['gone', 'gtfs-rt/alerts.pb'],
  '/ilsip/pass/departures/nearest/{przewoznik}/{slupek}': ['gone', 'siri/stop-monitoring'],
  '/ilsip/pass/departures/date/{przewoznik}/{slupek}/{data}': ['gone', 'siri/stop-monitoring'],
  // `/admin/*` przez GET (z `?token=`) nie jest przenoszone: tylko POST z Bearer (9.3).
  '/admin/refresh-static': ['admin'],
};

/** Aliasy spoza `openapi.yaml` (9.4) i używane dotąd warianty zapisu → cel 308. */
const ALIASES = [
  ['/live.json', 'v1/vehicles'],
  ['/trasy.geojson', 'routes.geojson'],
  ['/gtfs/wydania.json', 'gtfs/releases.json'],
  ['/gtfs-rt/archiwum', 'gtfs-rt/archive'],
  [`/gtfs-rt/archiwum/${CLOSED_DAY}.jsonl.gz`, `gtfs-rt/archive/${CLOSED_DAY}.jsonl.gz`],
  ['/v1/courses', 'v1/kursy'],
  ['/gtfs.zip', 'gtfs/static.zip'],
  ['/pass/moving_vehicles/ILAWA', 'ilsip/pass/moving_vehicles/ILAWA'],
  ['/pass/departures/nearest/ILAWA/02002', 'ilsip/pass/departures/nearest/ILAWA/02002'],
];

/** Wycofane spoza `openapi.yaml` → 410 z `Link` do następcy. */
const GONE = [
  ['/gtfs/learned.zip', 'gtfs/static.zip'],
  ['/gtfs/report.json', 'reports/build.json'],
  ['/stops.json', 'stops.geojson'],
  ['/stops.csv', 'gtfs/static.zip'],
  ['/api/v1/lines', 'docs/'],
];

function concrete(p, release) {
  const values = {
    wersja: release, dzien: CLOSED_DAY, day: CLOSED_DAY, id: '02002', tripId: 'Z1-R-3-04-0-0600', plik: 'stops.txt',
    table: 'vehicle_locations', przewoznik: 'ILAWA', linia: '3', slupek: '02002', data: OPEN_DAY,
  };
  const out = p.replace(/\{(\w+)\}/g, (_, k) => {
    assert.ok(k in values, `brak wartości parametru {${k}} w teście`);
    return values[k];
  });
  return p === '/siri/stop-monitoring' ? `${out}?MonitoringRef=020-02&MaximumStopVisits=3` : out;
}

const successorLink = (r, succ) => assert.ok((r.headers.link ?? '').includes(`<${PUB}/${succ}>; rel="successor-version"`), `Link: ${r.headers.link} (oczekiwany następca ${succ})`);

test('tabela obejmuje dokładnie ścieżki dotychczasowego openapi.yaml', () => {
  assert.equal(legacy.openapi, '3.1.0');
  const paths = Object.keys(legacy.paths);
  assert.equal(paths.length, 43);
  assert.deepEqual([...paths].sort(), Object.keys(EXPECT).sort());
});

for (const mode of MODES) {
  describe(`zgodność 9.4 (${mode})`, () => {
    let s;
    before(async () => { s = await startFixtureServer({ mode }); });
    after(async () => { await s?.close(); });

    for (const prefix of ['', `/${SLUG}`]) {
      test(`każda ścieżka dotychczasowego openapi.yaml ${prefix ? 'z prefiksem' : 'bez prefiksu'}`, async () => {
        for (const [p, [kind, succ]] of Object.entries(EXPECT)) {
          const url = `${prefix}${concrete(p, s.inst.releaseName)}`;
          const r = await s.get(url);
          assert.equal(r.headers['access-control-allow-origin'], '*', url);
          assert.equal(r.headers.warning, undefined, `${url}: nagłówek Warning`);
          if (kind === 'same') {
            assert.equal(r.status, 200, `${url}: ${r.text().slice(0, 200)}`);
            assert.equal(r.headers.deprecation, undefined, `${url}: ścieżka 1.0.0 bez Deprecation`);
          } else if (kind === 'deprecated') {
            assert.equal(r.status, 200, `${url}: ${r.text().slice(0, 200)}`);
            assert.equal(r.headers.deprecation, DEPRECATION, url);
            assert.equal(r.headers.sunset, SUNSET, url);
            successorLink(r, succ);
          } else if (kind === 'gone') {
            assert.equal(r.status, 410, url);
            assert.match(r.headers['content-type'], /problem\+json/);
            successorLink(r, succ);
          } else if (kind === 'admin') {
            assert.equal(r.status, 405, url);
            assert.equal(r.headers.allow, 'POST, OPTIONS');
            assert.equal((await s.get(`${url}?token=cokolwiek`)).status, 405);
          }
        }
      });
    }

    test('aliasy → 308 do ścieżki kanonicznej (z zapytaniem), cel odpowiada', async () => {
      for (const prefix of ['', `/${SLUG}`]) {
        for (const [alias, target] of ALIASES) {
          const r = await s.get(`${prefix}${alias}?x=1`);
          assert.equal(r.status, 308, `${prefix}${alias}`);
          assert.equal(r.headers.location, `/${SLUG}/${target}?x=1`, `${prefix}${alias}`);
          assert.equal(r.headers['access-control-allow-origin'], '*');
          const next = await s.get(r.headers.location);
          assert.equal(next.status, target.startsWith('ilsip/') ? 410 : 200, r.headers.location);
        }
        for (const [p, succ] of GONE) {
          const r = await s.get(`${prefix}${p}`);
          assert.equal(r.status, 410, `${prefix}${p}`);
          successorLink(r, succ);
        }
      }
    });

    test('ścieżki wycofywane: dotychczasowa treść', async () => {
      const w = (await s.get('/v1/warianty?linia=3')).json();
      assert.ok(w.warianty.length >= 2);
      assert.ok(w.warianty.every((v) => v.linia === '3'));
      const v340 = w.warianty.find((v) => v.id === '3_4_0');
      for (const k of ['linia', 'wariant', 'kierunek', 'kierunek_opis', 'podstawowy', 'przystanki', 'kursow']) assert.ok(k in v340, `warianty[].${k}`);
      assert.ok(v340.przystanki.every((p) => typeof p.id === 'string' && 'nazwa' in p));
      const netex = await s.get(`/${SLUG}/netex.xml`);
      assert.match(netex.headers['content-type'], /xml/);
      assert.match(netex.text(), /PublicationDelivery/);
      const csv = await s.get(`/${SLUG}/gtfs/stops.txt`);
      assert.match(csv.text(), /^stop_id,/);
      const obs = (await s.get(`/${SLUG}/v1/history/days/${CLOSED_DAY}/observations?limit=10`)).json();
      assert.ok(Array.isArray(obs.observations));
      const tides = await s.get(`/${SLUG}/v1/history/days/${CLOSED_DAY}/tides/vehicle_locations`);
      assert.match(tides.text(), /^location_ping_id,/);
    });

    test('ścieżki 1.0.0 mają angielskie pola', async () => {
      const archive = (await s.get(`/${SLUG}/gtfs-rt/archive`)).json();
      for (const k of ['enabled', 'dates', 'from', 'to', 'bytes']) assert.ok(k in archive, `gtfs-rt/archive.${k}`);
      const days = (await s.get(`/${SLUG}/v1/history/days`)).json();
      for (const k of ['day_count', 'from', 'to']) assert.ok(k in days, `v1/history/days.${k}`);
      const st = (await s.get(`/${SLUG}/status`)).json();
      assert.equal(st.ok, true);
      for (const k of ['total', 'in_service']) assert.equal(typeof st.vehicles[k], 'number', `status.vehicles.${k}`);
      assert.equal(typeof st.matched.schedule, 'number');
      const releases = (await s.get(`/${SLUG}/gtfs/releases.json`)).json();
      assert.equal(releases.current, s.inst.releaseName);
      assert.ok(releases.releases.every((w) => w.url === `${PUB}/gtfs/releases/${w.release}.zip`));
    });

    test('strona /komunikacja/ (z innego pochodzenia): warianty, pojazdy, status', async () => {
      const origin = { Origin: 'http://localhost:8744' };
      // Gałąź robocza strony: v1/variants i v1/vehicles; `main`: v1/warianty, v1/vehicles, status.
      for (const p of ['/v1/variants', '/v1/vehicles', '/v1/warianty', '/status']) {
        const pre = await s.req('OPTIONS', `/${SLUG}${p}`, { ...origin, 'Access-Control-Request-Method': 'GET' });
        assert.equal(pre.status, 204);
        const r = await s.get(`/${SLUG}${p}`, origin);
        assert.equal(r.status, 200, p);
        assert.equal(r.headers['access-control-allow-origin'], '*', p);
      }
      const variants = (await s.get(`/${SLUG}/v1/variants`, origin)).json();
      assert.equal(variants.operator, SLUG);
      assert.equal(variants.release, s.inst.releaseName);
      const vehicles = (await s.get(`/${SLUG}/v1/vehicles`, origin)).json();
      assert.equal(typeof vehicles.timestamp, 'number');
      assert.ok(vehicles.vehicles.length >= 1);
      for (const v of vehicles.vehicles) {
        for (const k of ['vehicle_id', 'route_id', 'route_short_name', 'trip_id', 'trip_headsign', 'latitude', 'longitude', 'delay', 'trip_source', 'stop_id', 'stop_name', 'start_time', 'end_time', 'timestamp', 'in_service']) assert.ok(k in v, `vehicles[].${k}`);
      }
      const docs = await s.get(`/${SLUG}/docs`);
      assert.equal(docs.status, 308);
      assert.equal(docs.headers.location, `/${SLUG}/docs/`);
      assert.equal((await s.get(`/${SLUG}/`)).status, 200);
    });
  });
}
