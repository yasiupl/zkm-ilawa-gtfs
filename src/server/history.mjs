// Doby zamknięte i archiwum RT w postaci dotychczasowych ścieżek (9.4).
//
// Paczki TIDES zamkniętych dób składa zadanie nocne (11.9), archiwum RT pisze silnik (11.7).
// Serwer tylko je czyta. Dotychczasowe `/v1/history/days/{dzień}/observations` i `…/tides/{tabela}`
// wyprowadzamy z paczki TIDES doby — doba zamknięta się nie zmienia, więc rozpakowanie
// i przekształcenie robimy raz na paczkę (po jej ETag), nie na żądanie (NF7).
import fs from 'node:fs';
import zlib from 'node:zlib';
import { readZip } from '../lib/zip.mjs';
import { parseCsv } from '../lib/csv.mjs';
import { formatHms, parseLocalDateTime } from '../lib/time.mjs';
import { parseKey } from '../key.mjs';
import { etagOf } from './http.mjs';
import { Lru } from './files.mjs';

/** Najwyżej tyle przekształconych dób trzymamy w pamięci (jak pierwsza implementacja: dwie). */
const KEEP_DAYS = 2;
/** Doba archiwum RT, którą silnik jeszcze pisze, pakowana najwyżej raz na minutę (9.3). */
const OPEN_DAY_TTL_MS = 60000;

const tidesCache = new Lru(KEEP_DAYS * 4);
const observationsCache = new Lru(KEEP_DAYS);

/** Tabele paczki TIDES (`Map(nazwa pliku → Buffer)`), rozpakowane raz na treść paczki. */
export function tidesFiles(entry) {
  return tidesCache.get(entry.etag, () => readZip(entry.buf));
}

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
const finite = (v) => (Number.isFinite(v) ? v : null);
const round5 = (x) => (x === null ? null : Math.round(x * 1e5) / 1e5);

/**
 * Chwila z znacznika TIDES → sekundy uniksowe. Znacznik z przesunięciem strefy jest
 * jednoznaczny; bez przesunięcia czytamy go w strefie przewoźnika, nigdy w strefie procesu.
 */
function seconds(text, tz) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  let ms = null;
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s)) ms = Date.parse(s);
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(s)) ms = parseLocalDateTime(s.slice(0, 19).replace('T', ' '), tz);
  return Number.isFinite(ms) ? Math.round(ms / 1000) : null;
}

function table(files, name) {
  const buf = files.get(`${name}.csv`);
  return buf ? parseCsv(buf.toString('utf8')) : [];
}

/** Linia i planowy start z klucza kursu (6.3) — bez żadnej tabeli. */
function keyFeatures(tripId, profile) {
  if (!tripId) return null;
  try {
    return parseKey(tripId, { ownVariantRange: profile.key?.own_variant_range });
  } catch {
    return null;
  }
}

/**
 * Obserwacje doby w kształcie dotychczasowym (`t`, `pojazd`, `linia`, `kurs`, `zrodlo_kursu`,
 * `start`, `przystanek`, `odchylka`, `lat`, `lon`) z tabel TIDES. Najbliższa dotychczasowej
 * treści jest `vehicle_locations` (odczyt z odchyłką i następnym słupkiem); paczka bez niej
 * — z `stop_visits` (przejazd przez słupek, 11.8).
 */
export function observationsFromTides(entry, { profile, gtfs }) {
  return observationsCache.get(`${entry.etag}|${gtfs?.feedInfo?.feed_version ?? ''}`, () => {
    const files = tidesFiles(entry);
    const performed = new Map(table(files, 'trips_performed').map((r) => [r.trip_id_performed, r]));
    const lineOf = (tripId, perf) => {
      const route = perf?.route_id ? gtfs?.routes.get(perf.route_id) : null;
      if (route?.route_short_name) return route.route_short_name;
      return keyFeatures(tripId, profile)?.line ?? null;
    };
    const startOf = (tripId) => {
      const k = keyFeatures(tripId, profile);
      return k ? formatHms(k.startMin * 60) : null;
    };

    const locations = table(files, 'vehicle_locations');
    if (locations.length) {
      return {
        source: 'vehicle_locations',
        rows: locations.map((r) => {
          const perf = performed.get(r.trip_id_performed);
          const trip = r.trip_id_scheduled || perf?.trip_id_scheduled || null;
          return {
            t: seconds(r.event_timestamp, profile.tz),
            pojazd: r.vehicle_id || perf?.vehicle_id || null,
            linia: lineOf(trip, perf),
            kurs: trip,
            zrodlo_kursu: trip ? 'schedule' : null,
            start: startOf(trip),
            przystanek: r.stop_id || null,
            odchylka: finite(num(r.schedule_deviation)),
            lat: round5(finite(num(r.latitude))),
            lon: round5(finite(num(r.longitude))),
          };
        }),
      };
    }

    const visits = table(files, 'stop_visits');
    return {
      source: 'stop_visits',
      rows: visits.map((r) => {
        const perf = performed.get(r.trip_id_performed);
        const trip = perf?.trip_id_scheduled || null;
        const actual = seconds(r.actual_departure_time || r.actual_arrival_time, profile.tz);
        const planned = seconds(r.schedule_departure_time || r.schedule_arrival_time, profile.tz);
        const stop = r.stop_id ? gtfs?.stops.get(r.stop_id) : null;
        return {
          t: actual,
          pojazd: r.vehicle_id || perf?.vehicle_id || null,
          linia: lineOf(trip, perf),
          kurs: trip,
          zrodlo_kursu: trip ? 'schedule' : null,
          start: startOf(trip),
          przystanek: r.stop_id || null,
          odchylka: actual !== null && planned !== null ? actual - planned : null,
          lat: round5(stop?.lat ?? null),
          lon: round5(stop?.lon ?? null),
        };
      }),
    };
  });
}

/** Zawężenie obserwacji jak w pierwszej implementacji: linia, kurs, słupek, limit (domyślnie 5000, najwyżej 50 000). */
export function filterObservations(rows, { line = null, trip = null, stop = null, limit = null } = {}) {
  const n = Math.min(Number(limit) || 5000, 50000);
  const out = [];
  for (const o of rows) {
    if (line !== null && String(o.linia) !== String(line)) continue;
    if (trip !== null && o.kurs !== trip) continue;
    if (stop !== null && o.przystanek !== stop) continue;
    out.push(o);
    if (out.length >= n) break;
  }
  return out;
}

const openDays = new Map(); // ścieżka → {atMs, buf, etag, mtimeMs}

/**
 * Doba archiwum RT jeszcze otwarta: pełne wiersze pliku `.jsonl` (bez urwanego ostatniego),
 * spakowane gzipem. Pierwsza implementacja wydawała ją tak samo, ale pakowała przy każdym
 * żądaniu; tu najwyżej raz na minutę na dobę.
 */
export function openDayGzip(file, nowMs) {
  const hit = openDays.get(file);
  if (hit && nowMs - hit.atMs < OPEN_DAY_TTL_MS) return hit;
  let text;
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
    if (hit && hit.mtimeMs === mtimeMs) {
      hit.atMs = nowMs;
      return hit;
    }
    text = fs.readFileSync(file);
  } catch {
    openDays.delete(file);
    return null;
  }
  const end = text.lastIndexOf(0x0a);
  const complete = end < 0 ? Buffer.alloc(0) : text.subarray(0, end + 1);
  const buf = zlib.gzipSync(complete, { level: 6 });
  const entry = { atMs: nowMs, buf, etag: etagOf(buf), mtimeMs };
  openDays.set(file, entry);
  // Otwarta jest zwykle jedna doba na przewoźnika; starsze wpisy nie są już potrzebne.
  while (openDays.size > 8) openDays.delete(openDays.keys().next().value);
  return entry;
}
