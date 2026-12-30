// Obsługa żądań: przewoźnik z prefiksu, metody, ścieżki rdzenia i nakładek (9.1), własne API
// (9.2), warstwa zgodności (9.4) i operacje administracyjne. Zasady HTTP (9.3) egzekwuje
// `send` — tu powstaje wyłącznie wynik ścieżki.
//
// Przewoźnik jest w ścieżce (`/<slug>/…`). Ścieżki bez prefiksu obsługuje przewoźnik domyślny
// instancji — to warstwa zgodności, nie kontrakt; `/`, `/status` i `/metrics` bez prefiksu
// dotyczą całej instancji.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readZip } from '../lib/zip.mjs';
import { CACHE, EXPOSED_HEADERS, headerText, problem, send } from './http.mjs';
import { FileCache, Lru } from './files.mjs';
import * as views from './views.mjs';
import { GONE, ALIASES, matchList, deprecationHeaders } from './compat.mjs';
import { tidesFiles, observationsFromTides, filterObservations, openDayGzip } from './history.mjs';
import { renderMetrics, METRICS_TYPE } from './metrics.mjs';
import { createPortal } from './portal.mjs';
import { ASSETS } from './assets.mjs';
import * as keys from './keys.mjs';

const JSON_TYPE = 'application/json; charset=utf-8';
const GEOJSON_TYPE = 'application/geo+json; charset=utf-8';
const HTML_TYPE = 'text/html; charset=utf-8';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FEEDS = { 'vehicle-positions': 'vehiclePositions', 'trip-updates': 'tripUpdates', alerts: 'alerts' };
const LOGO_TYPES = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
/** Strony portalu nie mają skryptów; style i kroje tylko własne, jeden blok z barwami marki. */
const HTML_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** Dokumentacja (Swagger UI) dostaje skrypty i zapytania — wyłącznie z własnego serwera. */
const DOCS_CSP = `${HTML_CSP}; script-src 'self'; connect-src 'self'`;

const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
};

const toBuffer = (x) => (Buffer.isBuffer(x) ? x : x instanceof Uint8Array ? Buffer.from(x.buffer, x.byteOffset, x.byteLength) : null);

/** Ścieżka i zapytanie z celu żądania (także w postaci bezwzględnej, od pośrednika). */
export function parseTarget(rawUrl) {
  let s = String(rawUrl ?? '');
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = `${u.pathname}${u.search}`;
    } catch {
      return null;
    }
  }
  const i = s.indexOf('?');
  const rawPath = i < 0 ? s : s.slice(0, i);
  const search = i < 0 ? '' : s.slice(i);
  if (!rawPath.startsWith('/') || rawPath.includes('\0')) return null;
  return { rawPath, search: search === '?' ? '' : search, query: new URLSearchParams(search) };
}

/** Porównanie tokenu w stałym czasie (skróty mają równą długość). */
function sameToken(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function loadLogo(brand, log) {
  const file = brand.portal?.logo?.file;
  if (!file) return null;
  const type = LOGO_TYPES[path.extname(file).toLowerCase()];
  try {
    if (!type) throw new Error(`nieobsługiwany format logo: ${path.extname(file)}`);
    return { buf: fs.readFileSync(path.join(brand.dir, path.basename(file))), type };
  } catch (e) {
    log.error('brand-logo', e);
    return null;
  }
}

/** Przebiegi wariantów zawężone do linii albo połączone w linie (`?per=route`). */
function routeView(fc, per, routeId) {
  let features = fc.features ?? [];
  if (routeId !== null) features = features.filter((f) => f.properties.route_id === routeId);
  if (per === 'route') {
    const groups = new Map();
    for (const f of features) {
      const k = f.properties.route_id;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(f);
    }
    const uniq = (xs) => [...new Set(xs.filter((x) => x !== null && x !== undefined))];
    features = [...groups].map(([k, list]) => {
      const p0 = list[0].properties ?? {};
      return {
        type: 'Feature',
        id: `route:${k}`,
        geometry: { type: 'MultiLineString', coordinates: list.map((f) => f.geometry?.coordinates ?? []) },
        properties: {
          route_id: k,
          route_short_name: p0.route_short_name ?? null,
          route_long_name: p0.route_long_name ?? null,
          route_color: p0.route_color ?? null,
          trip_headsigns: uniq(list.flatMap((f) => f.properties?.trip_headsigns ?? [])).sort(),
          variant_count: list.length,
          trip_count: list.reduce((s, f) => s + (f.properties?.trip_count ?? 0), 0),
          geometry_source: uniq(list.map((f) => f.properties?.geometry_source)).join('+') || null,
        },
      };
    });
  }
  return { ...fc, properties: { ...(fc.properties ?? {}), split: per }, features };
}

/** Dotychczasowy kształt `/shapes.geojson` (9.4) z bieżącego pliku przebiegów. */
function legacyShapes(fc, line) {
  const { feed_start_date: from, ...meta } = fc.properties;
  return {
    ...fc,
    properties: { ...meta, published: from ? `${from.slice(0, 4)}-${from.slice(4, 6)}-${from.slice(6)}` : null },
    features: fc.features.filter((f) => line === null || f.properties.route_short_name === line).map((f) => {
      const p = f.properties;
      return {
        ...f,
        properties: {
          route_id: p.route_id, line: p.route_short_name, name: p.route_long_name, color: p.route_color ? `#${p.route_color}` : null,
          variant: p.variant_id, direction_id: p.direction_id, basic: p.basic, shape_id: p.shape_id, headsigns: p.trip_headsigns,
          variants: p.variant_count, trips: p.trip_count, geometry_source: p.geometry_source, osm_extract_date: p.osm_extract_date,
        },
      };
    }),
  };
}

/**
 * @param {object} p
 * @param {object} p.cfg
 * @param {Map<string, object>} p.operators  slug → stan przewoźnika (`createOperator`)
 * @param {object} p.log
 * @param {{now: () => number}} p.clock
 * @param {() => string|null} p.adminToken
 */
export function createApp({ cfg, operators, log, clock, adminToken }) {
  const files = new FileCache();
  const portal = createPortal({ cfg });
  const logo = loadLogo(cfg.brand, log);
  const publicUrl = cfg.instance.public_url;
  const defaultSlug = cfg.instance.default_operator;
  const modules = cfg.instance.modules;
  const licenseLink = `<${cfg.brand.license.url}>; rel="license"`;
  const baseHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': EXPOSED_HEADERS.join(', '),
    'X-Content-Type-Options': 'nosniff',
    // Marka w nagłówkach (12): kto publikuje, a przy official=false — dopisek o nieoficjalności.
    'X-Publisher': headerText(cfg.brand.name),
    ...(cfg.brand.official ? {} : { 'X-Data-Notice': headerText(cfg.brand.texts.unofficial_note) }),
  };

  const jsonBuffers = new WeakMap();
  /** JSON obiektu z pamięci (widok, ramka silnika) serializujemy raz na obiekt, nie na żądanie. */
  function jsonBody(value) {
    if (value === null || typeof value !== 'object') return Buffer.from(JSON.stringify(value ?? null));
    let b = jsonBuffers.get(value);
    if (!b) {
      b = Buffer.from(JSON.stringify(value));
      jsonBuffers.set(value, b);
    }
    return b;
  }
  const ok = (value, cache, extra = {}) => ({ status: 200, body: jsonBody(value), type: JSON_TYPE, cache, ...extra });
  const html = (text, cache = CACHE.short, csp = HTML_CSP) => ({ status: 200, body: Buffer.from(text), type: HTML_TYPE, cache, headers: { 'Content-Security-Policy': csp } });
  const fileResult = (e, type, cache, headers) => ({ status: 200, body: e.buf, type, cache, etag: e.etag, lastModified: e.mtimeMs, headers });
  const redirect = (location) => ({ status: 308, location, cache: CACHE.redirect });
  const unavailable = (detail) => ({ ...problem(503, detail), headers: { 'Retry-After': '60' } });
  const noRelease = () => unavailable('Nie ma wczytanego wydania rozkładu — rozkładu zastępczego nie ma.');
  const moduleOff = (name) => problem(404, `Nakładka ${name} jest wyłączona w tej instancji.`);
  /** Parametr o dawnej nazwie jest błędem: przemilczany dałby odpowiedź bez filtra. */
  function renamedParam(c, names) {
    for (const [old, name] of Object.entries(names)) {
      if (c.query.has(old)) return problem(400, `Parametr ${old} nazywa się teraz ${name}.`);
    }
    return null;
  }
  const badDate = () => problem(400, 'Data w formacie RRRR-MM-DD.');

  function derived(c, name) {
    if (!c.op.release) return { error: noRelease() };
    const entry = files.read(c.op.derivedPath(name));
    if (!entry) return { error: unavailable('Pliki pochodne bieżącego wydania nie są jeszcze gotowe.') };
    return { entry };
  }

  const releaseIndexes = new WeakMap();
  /** Indeks wydań z adresem każdej paczki, z angielskimi nazwami pól. */
  function releasesWithUrls(idx, pub) {
    let out = releaseIndexes.get(idx);
    if (!out) {
      out = keys.english({ ...idx, _opis: keys.RELEASES_DESCRIPTION, wydania: (idx.wydania ?? []).map((w) => ({ ...w, url: `${pub}/gtfs/releases/${w.wersja}.zip` })) }, keys.RELEASES);
      releaseIndexes.set(idx, out);
    }
    return out;
  }

  const parsedGeo = new Lru(4);
  const routeViews = new Lru(64);
  /** Widok pliku przebiegów, liczony raz na treść pliku i parametry. */
  function geoView(c, key, view) {
    const d = derived(c, 'routes.geojson');
    if (d.error) return d.error;
    const body = routeViews.get(`${d.entry.etag}|${key}`, () => {
      const fc = parsedGeo.get(d.entry.etag, () => JSON.parse(d.entry.buf.toString('utf8')));
      return Buffer.from(JSON.stringify(view(fc)));
    });
    return { status: 200, body, type: GEOJSON_TYPE, cache: CACHE.long, lastModified: d.entry.mtimeMs };
  }

  const netexXmls = new Lru(2);
  function netexXmlOf(entry) {
    return netexXmls.get(entry.etag, () => {
      const zip = readZip(entry.buf);
      const name = zip.has('netex.xml') ? 'netex.xml' : [...zip.keys()].find((n) => n.endsWith('.xml'));
      return name ? zip.get(name) : null;
    });
  }

  const REPORT_KEYS = { 'build.json': keys.buildReportKeys, 'reconciliation.json': keys.reconciliationKeys };
  const reports = new Lru(8);
  /** Raport z nazwami pól odpowiedzi, przekształcony raz na treść pliku. */
  function reportResult(name, entry) {
    const body = reports.get(`${name}|${entry.etag}`, () => Buffer.from(JSON.stringify(REPORT_KEYS[name](JSON.parse(entry.buf.toString('utf8'))))));
    return { status: 200, body, type: JSON_TYPE, cache: CACHE.short, lastModified: entry.mtimeMs };
  }

  // Opis interfejsu i dokumentacja w obu językach, składane raz na przewoźnika i język.
  const openapiBuffers = new Lru(64);
  const docsBuffers = new Lru(64);

  function tidesEntry(c, date) {
    return files.read(c.op.historyPath(date, 'tides.zip'));
  }

  function dayList(days) {
    const list = Array.isArray(days) ? days : days?.service_dates ?? [];
    return list.map((d) => (typeof d === 'string' ? d : d?.date)).filter((d) => DATE_RE.test(d ?? '')).sort();
  }

  function statusResult(focus, nowMs) {
    let body;
    try {
      body = views.statusView({ cfg, operators, focus, nowMs, log });
    } catch (e) {
      // `status` odpowiada 200, dopóki proces żyje (13.4) — także gdy diagnostyka zawiedzie.
      log.error('status', e);
      body = { ready: false, ok: true, publisher: cfg.brand.name, operators: {}, error: 'Stan chwilowo niedostępny.' };
    }
    return { status: 200, body: Buffer.from(JSON.stringify(body)), type: JSON_TYPE, cache: CACHE.status };
  }

  const metricsResult = (nowMs) => ({
    status: 200, body: Buffer.from(renderMetrics({ cfg, operators, nowMs, log })), type: METRICS_TYPE, cache: CACHE.noStore,
  });

  /* ——— ścieżki 1.0.0 ——————————————————————————————————————————— */

  const H = {
    staticZip(c) {
      const r = c.op.release;
      if (!r) return noRelease();
      return {
        status: 200, body: r.zip, type: 'application/zip', cache: CACHE.medium, etag: r.etag, lastModified: r.mtimeMs,
        headers: { 'Content-Disposition': `attachment; filename="${c.op.slug}-gtfs.zip"` },
      };
    },

    releasesIndex(c) {
      const idx = c.op.releasesIndex();
      if (!idx) return unavailable('Indeks wydań jest chwilowo nieczytelny.');
      return ok(releasesWithUrls(idx, c.pub), CACHE.medium, { lastModified: c.op.releasesIndexMtime() });
    },

    releaseFile(c, p) {
      const name = decode(p.name);
      if (name === null || !/^\w[\w.-]*\.zip$/.test(name)) return problem(400, 'Zła nazwa wydania — oczekiwana postać <początek>-<skrót>.zip.');
      const file = c.op.releaseFile(name.slice(0, -'.zip'.length));
      const e = file ? files.read(file) : null;
      if (!e) return problem(404, 'Nie ma takiego wydania.');
      // Wydanie raz opublikowane nigdy się nie zmienia (N21).
      return fileResult(e, 'application/zip', CACHE.immutable, { 'Content-Disposition': `attachment; filename="${name}"` });
    },

    rtFeed(c, p) {
      const cur = c.op.engine.current(c.nowMs);
      const feed = cur?.[FEEDS[p.feed]];
      if (!feed) return unavailable('Kanał chwilowo niedostępny.');
      const lastModified = Number.isFinite(cur.header_ms) ? cur.header_ms : undefined;
      if (p.ext === 'json' || c.query.get('format') === 'json') return ok(feed.json, CACHE.realtime, { lastModified });
      const body = toBuffer(feed.pb);
      if (!body) return unavailable('Kanał chwilowo niedostępny.');
      return { status: 200, body, type: 'application/x-protobuf', cache: CACHE.realtime, lastModified };
    },

    async archiveIndex(c) {
      const days = [...((await c.op.engine.archiveDays()) ?? [])].sort((a, b) => String(a.date).localeCompare(String(b.date)));
      return ok({
        enabled: true,
        service_dates: days.map((d) => d.date),
        from: days[0]?.date ?? null,
        to: days.at(-1)?.date ?? null,
        bytes: days.reduce((s, d) => s + (Number(d.bytes) || 0), 0),
        days: days.map((d) => ({ service_date: d.date, closed: !!d.closed, bytes: d.bytes ?? null, url: `${c.pub}/gtfs-rt/archive/${d.date}.jsonl.gz` })),
      }, CACHE.short);
    },

    async archiveDay(c, p) {
      const disposition = { 'Content-Disposition': `attachment; filename="${p.date}.jsonl.gz"` };
      const file = await c.op.engine.archiveFile(p.date);
      const closed = file ? files.read(file) : null;
      if (closed) return fileResult(closed, 'application/gzip', CACHE.immutable, disposition);
      const day = ((await c.op.engine.archiveDays()) ?? []).find((d) => d.date === p.date);
      if (day && !day.closed) {
        const g = openDayGzip(c.op.openArchivePath(p.date), c.nowMs);
        if (g) return { status: 200, body: g.buf, type: 'application/gzip', cache: CACHE.short, etag: g.etag, lastModified: g.mtimeMs, headers: disposition };
      }
      return problem(404, 'Nie mamy tej doby w archiwum RT.');
    },

    async siri(c, p) {
      if (!modules.siri) return moduleOff('SIRI-Lite');
      const q = new URLSearchParams(c.query);
      if (p.kind === 'stop-monitoring') {
        const ref = q.get('MonitoringRef') ?? q.get('slupek');
        if (!ref) return problem(400, 'Podaj MonitoringRef — identyfikator słupka.');
        q.set('MonitoringRef', ref);
        const max = q.get('MaximumStopVisits');
        if (max !== null) {
          const n = Number(max);
          if (!Number.isInteger(n) || n < 1) return problem(400, 'MaximumStopVisits to liczba całkowita od 1 do 50.');
          if (n > 50) q.set('MaximumStopVisits', '50');
        }
      }
      const out = await c.op.engine.siri(p.kind, q, c.nowMs);
      if (out === null || out === undefined) return problem(404, 'Brak odpowiedzi SIRI-Lite dla tego zapytania.');
      return ok(out, CACHE.realtime);
    },

    netexZip(c) {
      if (!modules.netex) return moduleOff('NeTEx');
      const d = derived(c, 'netex.zip');
      if (d.error) return d.error;
      return fileResult(d.entry, 'application/zip', CACHE.long, { 'Content-Disposition': `attachment; filename="${c.op.slug}-netex.zip"` });
    },

    tidesZip(c, p) {
      if (!DATE_RE.test(p.date)) return badDate();
      const e = tidesEntry(c, p.date);
      if (!e) return problem(404, 'Nie ma paczki TIDES tej doby — zadanie nocne składa ją dla dób zamkniętych.');
      return fileResult(e, 'application/zip', CACHE.immutable, { 'Content-Disposition': `attachment; filename="${c.op.slug}-tides-${p.date}.zip"` });
    },

    stopsGeojson(c) {
      const d = derived(c, 'stops.geojson');
      return d.error ?? fileResult(d.entry, GEOJSON_TYPE, CACHE.long);
    },

    routesGeojson(c) {
      const renamed = renamedParam(c, { line: 'route_id' });
      if (renamed) return renamed;
      const per = c.query.get('per') ?? 'variant';
      const routeId = c.query.get('route_id');
      if (per !== 'variant' && per !== 'route') return problem(400, 'Parametr per: variant albo route.');
      if (per === 'variant' && routeId === null) {
        const d = derived(c, 'routes.geojson');
        return d.error ?? fileResult(d.entry, GEOJSON_TYPE, CACHE.long);
      }
      return geoView(c, `${per}|${routeId ?? ''}`, (fc) => routeView(fc, per, routeId));
    },

    openapi(c) {
      const lang = portal.langOf(c.query.get('lang'));
      const body = openapiBuffers.get(`${c.op.slug}|${lang}`, () => Buffer.from(portal.openapiText(c.op, lang)));
      return { status: 200, body, type: 'application/yaml; charset=utf-8', cache: CACHE.medium };
    },

    variants: (c) => renamedParam(c, { line: 'route_id' }) ?? ok(views.variantsView(c.op, { routeId: c.query.get('route_id') }), CACHE.long),

    tripRegister: (c) => renamedParam(c, { line: 'route_id', key: 'trip_id' }) ?? ok(views.tripRegisterView(c.op, {
      operatorTripId: c.query.get('operator_trip_id'),
      tripId: c.query.get('trip_id'),
      routeId: c.query.get('route_id'),
      dayType: c.query.get('day_type'),
    }), CACHE.long),

    vehicles(c) {
      const cur = c.op.engine.current(c.nowMs);
      return ok(cur?.vehicles ?? { timestamp: null, count: 0, vehicles: [] }, CACHE.realtime, { lastModified: Number.isFinite(cur?.header_ms) ? cur.header_ms : undefined });
    },

    historyDays: async (c) => ok(await c.op.engine.history.days(), CACHE.short),

    async historyDay(c, p) {
      if (!DATE_RE.test(p.date)) return badDate();
      const v = await c.op.engine.history.day(p.date);
      return v ? ok(v, CACHE.short) : problem(404, 'Nie mamy danych z tej doby.');
    },

    async historyJourneys(c, p) {
      if (!DATE_RE.test(p.date)) return badDate();
      const v = await c.op.engine.history.journeys(p.date);
      if (!v) return problem(404, 'Nie mamy dziennika obserwacji tej doby.');
      // Dziennik na dysku ma `readings` jako licznik; w API liczba to zawsze `…_count`.
      return ok({ ...v, journeys: v.journeys.map(({ readings, ...j }) => ({ ...j, reading_count: readings })) }, CACHE.short);
    },

    async historySummary(c) {
      const renamed = renamedParam(c, { line: 'route_id' });
      if (renamed) return renamed;
      const from = c.query.get('from');
      const to = c.query.get('to');
      if ((from !== null && !DATE_RE.test(from)) || (to !== null && !DATE_RE.test(to))) return badDate();
      let f = from;
      let t = to;
      if (f === null || t === null) {
        // Domyślnie cały dostępny zakres, jak dotąd.
        const list = dayList(await c.op.engine.history.days());
        const today = c.op.serviceDay(c.nowMs);
        f ??= list[0] ?? today;
        t ??= list.at(-1) ?? today;
      }
      return ok(await c.op.engine.history.summary(f, t, { routeId: c.query.get('route_id') }), CACHE.short);
    },

    traffic: () => ok({
      timestamp: null,
      window_days: null,
      city_congestion: null,
      segments: [],
      note: 'Czasy przejazdu ze śladów GPS nie są liczone w tej wersji — struktura odpowiedzi zostaje, lista odcinków jest pusta.',
    }, CACHE.medium),

    routeChanges: () => ok({
      changes: [],
      count: 0,
      note: 'Wykrywanie zmian tras ze śladów GPS nie jest liczone w tej wersji — struktura odpowiedzi zostaje, lista zmian jest pusta.',
    }, CACHE.medium),

    report: (name) => (c) => {
      const e = files.read(c.op.reportPath(name));
      if (!e) return problem(404, 'Raportu jeszcze nie ma.');
      return reportResult(name, e);
    },

    status: (c) => statusResult(c.op, c.nowMs),
    metrics: (c) => metricsResult(c.nowMs),
  };

  /* ——— ścieżki wycofywane (9.4) — treść dotychczasowa z rdzenia ———————————— */

  const L = {
    netexXml(c) {
      if (!modules.netex) return moduleOff('NeTEx');
      const d = derived(c, 'netex.zip');
      if (d.error) return d.error;
      const xml = netexXmlOf(d.entry);
      if (!xml) return unavailable('Paczka NeTEx nie zawiera dokumentu XML.');
      return { status: 200, body: xml, type: 'application/xml; charset=utf-8', cache: CACHE.long, lastModified: d.entry.mtimeMs };
    },

    variants: (c) => ok(views.legacyVariants(c.op, { line: c.query.get('linia') }), CACHE.long),

    trips: (c) => ok(views.legacyTripRegister(c.op, {
      line: c.query.get('linia'), number: c.query.get('numer'), key: c.query.get('klucz'),
    }), CACHE.long),

    tidesTable(c, p) {
      if (!DATE_RE.test(p.date)) return badDate();
      const e = tidesEntry(c, p.date);
      if (!e) return problem(404, 'Nie mamy danych z tej doby.');
      const tf = tidesFiles(e);
      const names = [...tf.keys()].sort();
      if (p.table === undefined) return ok({ day: p.date, files: names }, CACHE.immutable);
      const table = decode(p.table);
      const name = table === null ? null : tf.has(table) ? table : tf.has(`${table}.csv`) ? `${table}.csv` : null;
      if (!name) return problem(404, 'Nie ma takiej tabeli.', { files: names });
      return { status: 200, body: tf.get(name), type: name.endsWith('.json') ? JSON_TYPE : 'text/csv; charset=utf-8', cache: CACHE.immutable, lastModified: e.mtimeMs };
    },

    observations(c, p) {
      if (!DATE_RE.test(p.date)) return badDate();
      const e = tidesEntry(c, p.date);
      if (!e) return problem(404, 'Nie mamy danych z tej doby.');
      const all = observationsFromTides(e, { profile: c.op.profile, gtfs: c.op.gtfs });
      const q = c.query;
      return ok({
        day: p.date,
        observations: filterObservations(all.rows, { line: q.get('line'), trip: q.get('trip'), stop: q.get('stop'), limit: q.get('limit') }),
        source: `tides.zip/${all.source}`,
      }, CACHE.long);
    },

    summary: (c) => ok(views.legacySummary(c.op, c.nowMs, log), CACHE.realtime),
    lines: (c) => ok(views.legacyLines(c.op), CACHE.long),

    stops(c) {
      if (!c.op.gtfs) return noRelease();
      return ok(views.legacyStops(c.op), CACHE.long);
    },

    departures(c, p) {
      if (!c.op.gtfs) return noRelease();
      const id = decode(p.id);
      if (id === null) return problem(400, 'Nieprawidłowy identyfikator słupka.');
      const limit = Math.min(Number(c.query.get('limit')) || 10, 50);
      let rt = null;
      try {
        rt = c.op.engine.current(c.nowMs);
      } catch (e) {
        log.error('rt-current', e);
      }
      const out = views.legacyDepartures(c.op, id, { limit, nowMs: c.nowMs, rt });
      return out ? ok(out, CACHE.departures) : problem(404, 'Nie ma takiego przystanku.');
    },

    trip(c, p) {
      if (!c.op.gtfs) return noRelease();
      const id = decode(p.id);
      const out = id === null ? null : views.legacyTrip(c.op, id);
      return out ? ok(out, CACHE.medium) : problem(404, 'Nie ma takiego kursu.');
    },

    gtfsFile(c, p) {
      if (!c.op.gtfs) return noRelease();
      const name = decode(p.file);
      const buf = name === null ? null : c.op.gtfs.files.get(name);
      if (!buf) return problem(404, 'Nie ma takiego pliku GTFS.', { files: [...c.op.gtfs.files.keys()].sort() });
      return { status: 200, body: buf, type: 'text/csv; charset=utf-8', cache: CACHE.medium, lastModified: c.op.release.mtimeMs };
    },

    shapes(c) {
      const line = c.query.get('line');
      return geoView(c, `shapes|${line ?? ''}`, (fc) => legacyShapes(fc, line));
    },
  };

  /** Ścieżki 1.0.0 względem prefiksu przewoźnika. */
  const CURRENT = [
    ['/gtfs/static.zip', H.staticZip],
    ['/gtfs/releases.json', H.releasesIndex],
    [/^\/gtfs\/releases\/(?<name>[^/]+)$/, H.releaseFile],
    [/^\/gtfs-rt\/(?<feed>vehicle-positions|trip-updates|alerts)\.(?<ext>pb|json)$/, H.rtFeed],
    ['/gtfs-rt/archive', H.archiveIndex],
    [/^\/gtfs-rt\/archive\/(?<date>\d{4}-\d{2}-\d{2})\.jsonl\.gz$/, H.archiveDay],
    [/^\/siri\/(?<kind>vehicle-monitoring|stop-monitoring)$/, H.siri],
    ['/netex.zip', H.netexZip],
    [/^\/history\/(?<date>[^/]+)\/tides\.zip$/, H.tidesZip],
    ['/stops.geojson', H.stopsGeojson],
    ['/routes.geojson', H.routesGeojson],
    ['/openapi.yaml', H.openapi],
    ['/v1/variants', H.variants],
    ['/v1/trip-register', H.tripRegister],
    ['/v1/vehicles', H.vehicles],
    ['/v1/history/days', H.historyDays],
    [/^\/v1\/history\/days\/(?<date>[^/]+)$/, H.historyDay],
    [/^\/v1\/history\/days\/(?<date>[^/]+)\/journeys$/, H.historyJourneys],
    ['/v1/history/summary', H.historySummary],
    ['/v1/traffic', H.traffic],
    ['/v1/route-changes', H.routeChanges],
    ['/reports/build.json', H.report('build.json')],
    ['/reports/reconciliation.json', H.report('reconciliation.json')],
    ['/status', H.status],
    ['/metrics', H.metrics],
  ];

  /** Ścieżki wycofywane: obsługa jak dotąd + następca (względem prefiksu). */
  const DEPRECATED = [
    ['/netex.xml', L.netexXml, () => 'netex.zip'],
    ['/v1/warianty', L.variants, () => 'v1/variants'],
    ['/v1/kursy', L.trips, () => 'v1/trip-register'],
    [/^\/v1\/history\/days\/(?<date>[^/]+)\/tides\.zip$/, H.tidesZip, (p) => `history/${p.date}/tides.zip`],
    [/^\/v1\/history\/days\/(?<date>[^/]+)\/tides(?:\/(?<table>[^/]+))?$/, L.tidesTable, (p) => `history/${p.date}/tides.zip`],
    [/^\/v1\/history\/days\/(?<date>[^/]+)\/observations$/, L.observations, (p) => `history/${p.date}/tides.zip`],
    ['/v1/summary', L.summary, () => 'status'],
    ['/v1/lines', L.lines, () => 'gtfs/static.zip'],
    ['/v1/stops', L.stops, () => 'gtfs/static.zip'],
    [/^\/v1\/stops\/(?<id>[^/]+)\/departures$/, L.departures, () => 'gtfs/static.zip'],
    [/^\/v1\/trips\/(?<id>[^/]+)$/, L.trip, () => 'gtfs/static.zip'],
    [/^\/gtfs\/(?<file>[^/]+\.txt)$/, L.gtfsFile, () => 'gtfs/static.zip'],
    ['/shapes.geojson', L.shapes, () => 'routes.geojson'],
  ];

  function match(table, p) {
    for (const [pattern, handler, successor] of table) {
      if (typeof pattern === 'string') {
        if (pattern === p) return { handler, successor, params: {} };
      } else {
        const m = pattern.exec(p);
        if (m) return { handler, successor, params: m.groups ?? {} };
      }
    }
    return null;
  }

  function withDeprecation(result, c, successorRel) {
    const out = { ...result, headers: { ...(result.headers ?? {}), ...deprecationHeaders(cfg, `${c.pub}/${successorRel}`) } };
    // Dotychczasowi odbiorcy czytali błąd z pola `error` — zostaje obok pól RFC 9457.
    if (out.problem) out.problem = { ...out.problem, error: out.problem.detail };
    return out;
  }

  function gone(c, successorRel, why) {
    const url = `${c.pub}/${successorRel}`;
    return { ...problem(410, `Ścieżka wycofana: ${why}. Następca: ${url}`), headers: { Link: `<${url}>; rel="successor-version"` } };
  }

  async function routeOperator(c, trailing) {
    const r = c.rest;
    if (r === '/') return html(portal.operatorHtml(c.op));
    if (r === '/docs') {
      if (!trailing) return redirect(`/${c.op.slug}/docs/${c.search}`);
      const lang = portal.langOf(c.query.get('lang'));
      return html(docsBuffers.get(`${c.op.slug}|${lang}`, () => portal.docsHtml(c.op, lang)), CACHE.medium, DOCS_CSP);
    }
    let m = match(CURRENT, r);
    if (m) return m.handler(c, m.params);
    m = match(DEPRECATED, r);
    if (m) return withDeprecation(await m.handler(c, m.params), c, m.successor(m.params));
    const g = matchList(GONE, r);
    if (g) return gone(c, g.entry.successor(g.params), g.entry.why);
    const a = matchList(ALIASES, r);
    if (a) return redirect(`/${c.op.slug}/${a.entry.target(a.params)}${c.search}`);
    return problem(404, `Nie ma takiej ścieżki. Opis interfejsu: ${c.pub}/docs/`);
  }

  /* ——— operacje administracyjne ————————————————————————————————————— */

  async function admin(req, rest, targets) {
    const expected = adminToken();
    // Bez tokenu w środowisku operacje są wyłączone, a nie „bez hasła” (9.3, NF4).
    if (!expected) return problem(403, 'Operacje administracyjne są wyłączone: instancja nie ma ustawionego GTFS_ADMIN_TOKEN.');
    const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization ?? ''));
    if (!m || !sameToken(m[1], expected)) {
      return { ...problem(401, 'Wymagany nagłówek Authorization: Bearer <token>. Token nigdy w adresie.'), headers: { 'WWW-Authenticate': 'Bearer realm="admin"' } };
    }
    const operation = rest.slice('/admin/'.length);
    if (operation === 'reload') {
      const reloaded = {};
      for (const op of targets) {
        const changed = await op.reload({ force: true });
        reloaded[op.slug] = { changed: !!changed, release: op.release?.name ?? null, feed_version: op.release?.feedVersion ?? null };
      }
      return ok({ reloaded }, CACHE.noStore);
    }
    return problem(404, 'Nieznana operacja administracyjna. Dostępna: POST /admin/reload.');
  }

  function preflight(isAdmin) {
    const methods = isAdmin ? 'POST, OPTIONS' : 'GET, HEAD, OPTIONS';
    return {
      status: 204,
      headers: {
        Allow: methods,
        'Access-Control-Allow-Methods': methods,
        'Access-Control-Allow-Headers': 'Accept, Accept-Encoding, Authorization, Content-Type, If-Modified-Since, If-None-Match',
        'Access-Control-Max-Age': '86400',
      },
    };
  }

  const methodNotAllowed = (allow) => ({ ...problem(405, `Dozwolone metody: ${allow}.`), headers: { Allow: allow } });

  /* ——— rozdział: instancja / przewoźnik ———————————————————————————————— */

  async function dispatch(req, { rawPath, search, query }) {
    const nowMs = clock.now();
    const norm = rawPath.replace(/\/+$/, '') || '/';
    const trailing = rawPath.length > 1 && rawPath.endsWith('/');
    const first = norm.split('/')[1] ?? '';
    let op;
    let rest;
    let prefixed = false;
    if (operators.has(first)) {
      // `/<slug>` bez ukośnika → `/<slug>/` z zachowaniem zapytania (9.3).
      if (rawPath === `/${first}`) return redirect(`/${first}/${search}`);
      op = operators.get(first);
      rest = norm.slice(first.length + 1) || '/';
      prefixed = true;
    } else {
      op = operators.get(defaultSlug);
      rest = norm;
    }

    const isAdmin = rest === '/admin' || rest.startsWith('/admin/');
    if (req.method === 'OPTIONS') return preflight(isAdmin);
    if (isAdmin) {
      if (req.method !== 'POST') return methodNotAllowed('POST, OPTIONS');
      return admin(req, rest, prefixed ? [op] : [...operators.values()]);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed('GET, HEAD, OPTIONS');

    if (!prefixed) {
      if (rest === '/') return html(portal.portalHtml(operators));
      if (rest === '/assets/logo') {
        return logo
          ? { status: 200, body: logo.buf, type: logo.type, cache: CACHE.assets, headers: { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" } }
          : problem(404, 'Wydawca nie ma pliku logo.');
      }
      const asset = rest.startsWith('/assets/') ? ASSETS.get(rest.slice('/assets/'.length)) : null;
      if (asset) return { status: 200, body: asset.buf, type: asset.type, cache: CACHE.assets };
    }
    const c = { op, rest, query, search, nowMs, pub: `${publicUrl}/${op.slug}` };
    return routeOperator(c, trailing);
  }

  /** Nagłówek `Link`: następca (gdy jest) i licencja opracowania z konfiguracji wydawcy. */
  function finalize(result) {
    const link = result.headers?.Link ? `${result.headers.Link}, ${licenseLink}` : licenseLink;
    return { ...result, headers: { ...(result.headers ?? {}), Link: link } };
  }

  async function handle(req, res) {
    const t0 = performance.now();
    req.on('error', (e) => log.error('request-stream', e));
    res.on('error', (e) => log.error('response-stream', e));
    // Treści żądań nie czytamy (nawet POST /admin/* jej nie ma) — odpływ, żeby nie blokowała połączenia.
    if (req.method !== 'GET' && req.method !== 'HEAD') req.resume();
    const target = parseTarget(req.url);
    let result;
    try {
      result = target ? await dispatch(req, target) : problem(400, 'Nieprawidłowy adres żądania.');
    } catch (e) {
      log.error('request', e, { path: target?.rawPath ?? null });
      result = problem(500, 'Wewnętrzny błąd serwera — zdarzenie zapisano w dzienniku.');
    }
    let status;
    try {
      status = send({ req, res, method: req.method, baseHeaders }, finalize(result));
    } catch (e) {
      log.error('send', e, { path: target?.rawPath ?? null });
      status = 500;
      if (!res.headersSent) {
        res.writeHead(500, { ...baseHeaders, 'Content-Type': 'application/problem+json; charset=utf-8', 'Cache-Control': CACHE.noStore });
        res.end(JSON.stringify(problem(500, 'Wewnętrzny błąd serwera.').problem));
      } else {
        res.destroy();
      }
    }
    // Dziennik żądań: metoda, ścieżka bez zapytania, status, czas — bez adresu odwiedzającego.
    log.info('http', { method: req.method, path: target?.rawPath ?? null, status, ms: Math.round((performance.now() - t0) * 10) / 10 });
  }

  return { handle, files, portal };
}
