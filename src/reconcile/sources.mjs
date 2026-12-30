// Wejścia uzgadniacza (SPEC 8.5, 13.1): archiwum surowe (klasa A, tylko do odczytu),
// dzienniki obserwacji (klasa C) i wycinek OSM. **Nigdy wyniki budowy** — ani paczki
// z archiwum wydań, ani plików pochodnych, ani raportu budowy: w pierwszej implementacji
// skrypty zasiewu czytały opublikowany model rozkładu, więc rejestry były pochodną
// poprzedniej budowy, a budowa czytała rejestry (Załącznik B).
//
// Archiwum pierwszej implementacji trzymało dokumenty systemu tablic (odjazdy na dobę,
// rejestr słupków) w pliku strumienia, a nowy pobieracz zapisuje je w magazynie dokumentów
// z pełnym adresem (CONTRACTS 5). Czytamy oba miejsca, bo pomiar 7–8.12 stoi na starym.
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../lib/hash.mjs';
import { validate } from '../lib/jsonschema.mjs';
import { addDays, expandDate, serviceDayForPlannedStart } from '../lib/time.mjs';
import { SCHEMAS_DIR } from '../config.mjs';
import * as r7 from '../adapters/rozklad7xp/parse.mjs';

const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.json$/;

/** Parser systemu tablic (ŹRÓDŁA). Brak parsera to wpis w raporcie, nie ciche pominięcie. */
export async function loadBoardParser(log) {
  try {
    return await import('../adapters/epasazer/parse.mjs');
  } catch (e) {
    log?.error('board_parser', e);
    return null;
  }
}

/**
 * Dzienniki obserwacji doby z katalogu (`<rt>/<slug>/observations/` albo wynik odtwarzacza).
 * Plik niezgodny ze schematem nie wchodzi do propozycji — trafia do raportu z powodem.
 * @returns {{logs: object[], files: object[], problems: string[]}}
 */
export function readObservationLogs(dir, { from = null, to = null, operator = null } = {}) {
  const files = [];
  const logs = [];
  const problems = [];
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => DAY_FILE_RE.test(f)).sort();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    problems.push(`katalog dzienników obserwacji nie istnieje (${path.basename(dir)})`);
  }
  // Schemat pisze moduł RT; dopóki go nie ma, sprawdzamy kształt z przykładu w kontrakcie (CONTRACTS 10).
  // Uszkodzony plik schematu to błąd instalacji — niech polecenie się zatrzyma, a nie przepuszcza dzienniki.
  const schemaFile = path.join(SCHEMAS_DIR, 'observation-log.schema.json');
  const schema = fs.existsSync(schemaFile) ? JSON.parse(fs.readFileSync(schemaFile, 'utf8')) : null;
  if (!schema) problems.push('brak schematu dziennika obserwacji — sprawdzony tylko kształt z kontraktu');
  for (const name of names) {
    const day = DAY_FILE_RE.exec(name)[1];
    if ((from && day < from) || (to && day > to)) continue;
    const buf = fs.readFileSync(path.join(dir, name));
    const info = { file: name, sha256: sha256(buf), service_date: day };
    let log;
    try {
      log = JSON.parse(buf.toString('utf8'));
    } catch (e) {
      problems.push(`${name}: niepoprawny JSON (${e.message})`);
      files.push({ ...info, used: false });
      continue;
    }
    const errors = schema ? validate(schema, log) : minimalCheck(log);
    if (!errors.length && log.service_date !== day) errors.push(`service_date ${log.service_date} niezgodna z nazwą pliku`);
    if (!errors.length && operator && log.operator !== operator) errors.push(`dziennik przewoźnika ${log.operator}, oczekiwany ${operator}`);
    if (errors.length) {
      problems.push(`${name}: ${errors.slice(0, 5).join('; ')}`);
      files.push({ ...info, used: false });
      continue;
    }
    files.push({ ...info, used: true, day_type: log.day_type ?? null, closed: Boolean(log.closed), feed_version: log.feed_version ?? null, journeys: log.journeys.length });
    logs.push(log);
  }
  return { logs, files, problems };
}

function minimalCheck(log) {
  const errors = [];
  if (!log || typeof log !== 'object') return ['to nie jest obiekt'];
  if (log.v !== 2) errors.push(`nieznana wersja ${log.v}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(log.service_date))) errors.push('brak service_date');
  if (!Array.isArray(log.journeys)) errors.push('brak listy journeys');
  return errors;
}

/** Adres dokumentu systemu tablic → ścieżka względem adresu źródła (`departures/date/1/00200/20261208`). */
function boardPath(url, profile) {
  const base = profile.sources?.epasazer?.base_url;
  const u = String(url);
  if (base && u.startsWith(base)) return u.slice(base.length).replace(/^\/+/, '').split('?')[0];
  try {
    return new URL(u).pathname.replace(/^\/+/, '');
  } catch {
    return u;
  }
}

const DEPARTURES_RE = /(?:^|\/)departures\/date\/([^/]+)\/([^/]+)\/(\d{8})$/;
const STOP_POINTS_RE = /(?:^|\/)stop_points\/([^/]+)$/;
const VARIANT_STOPS_RE = /(?:^|\/)stop_points\/([^/]+)\/by_variant\/([^/]+)$/;
const VARIANTS_RE = /(?:^|\/)variants\/([^/]+)\/line_id\/([^/]+)$/;
const LINES_RE = /(?:^|\/)lines\/([^/]+)$/;

const parseBody = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * Wszystko, czego uzgadniacz potrzebuje z archiwum surowego, w zakresie dób `[from, to]`.
 *
 * @param {object} p
 * @param {{documents, stream}} p.archive  `archiveFor(<raw>/<slug>, profile)`
 * @param {object} p.profile
 * @param {object|null} p.board            parser systemu tablic (ŹRÓDŁA) albo `null`
 * @param {string|null} p.from, p.to       zakres dób (domyślnie: wszystkie)
 * @param {boolean} p.gps                  zachować punkty śladów (kontrola pozycji słupków); przejazdy
 *                                         ze startem według pojazdu powstają zawsze
 */
export async function readArchive({ archive, profile, board, from = null, to = null, gps = true }) {
  const problems = [];
  const inputs = [];
  const carrier = profile.sources?.epasazer?.carrier ?? null;
  const ahead = profile.sources?.epasazer?.departures_days_ahead ?? 0;
  const inRange = (d) => (!from || d >= from) && (!to || d <= to);
  const docDays = archive.documents.days();
  const streamDays = archive.stream.days().filter(inRange);

  const departures = [];
  const departuresSeen = new Set();
  const boardDocs = { stops: null, variants: new Map(), variantStops: new Map(), lines: null };
  const addDepartures = (body, { stopRaw, dateRaw, origin, sha }) => {
    const date = expandDate(dateRaw);
    if (!inRange(date)) return;
    // Ta sama odpowiedź pobrana kilka razy (pobieracz pyta z wyprzedzeniem co dobę) to jedno świadectwo.
    const id = `${stopRaw}|${dateRaw}|${sha ?? sha256(JSON.stringify(body))}`;
    if (departuresSeen.has(id)) return;
    departuresSeen.add(id);
    if (!board) return;
    let parsed;
    try {
      parsed = board.parseDeparturesDate(body, profile);
    } catch (e) {
      problems.push(`${origin}: odjazdy nieczytelne (${e.message})`);
      return;
    }
    for (const d of parsed.departures ?? []) {
      departures.push({ date, dayType: parsed.dayType ?? null, stopId: d.stopId, line: d.line, variantId: d.variantId, operatorTripId: d.operatorTripId, time: d.time, origin });
    }
  };
  const keepLatest = (slot, entry) => (!slot || entry.tMs >= slot.tMs ? entry : slot);

  // 1. Magazyn dokumentów: odjazdy z wyprzedzeniem (doby od `from − ahead`), rejestry systemu
  //    tablic i strony Rozkładu7xp z ostatniej doby archiwum nie późniejszej niż `to`.
  const depFrom = from ? addDays(from, -ahead) : null;
  for (const day of docDays) {
    if ((depFrom && day < depFrom) || (to && day > to)) continue;
    for (const [url, doc] of archive.documents.documentsOfDay(day, { source: 'epasazer' })) {
      const p = boardPath(url, profile);
      const tMs = doc.record.t_ms ?? doc.record.t * 1000;
      let m;
      if ((m = DEPARTURES_RE.exec(p)) && (!carrier || m[1] === carrier)) {
        const body = parseBody(doc.text);
        if (body === undefined) problems.push(`${p}: niepoprawny JSON`);
        else addDepartures(body, { stopRaw: m[2], dateRaw: m[3], origin: `dokument ${day}`, sha: doc.record.sha });
        continue;
      }
      if (!inRange(day)) continue;
      const entry = { tMs, day, url, sha: doc.record.sha, text: doc.text };
      if ((m = VARIANT_STOPS_RE.exec(p))) boardDocs.variantStops.set(m[2], keepLatest(boardDocs.variantStops.get(m[2]), entry));
      else if ((m = STOP_POINTS_RE.exec(p))) boardDocs.stops = keepLatest(boardDocs.stops, entry);
      else if ((m = VARIANTS_RE.exec(p))) boardDocs.variants.set(m[2], keepLatest(boardDocs.variants.get(m[2]), entry));
      else if ((m = LINES_RE.exec(p))) boardDocs.lines = keepLatest(boardDocs.lines, entry);
    }
  }

  // 2. Strumień: odjazdy i rejestr słupków w formacie pierwszej implementacji, pozycje pojazdów.
  const journeys = new Map();
  const streamStats = { days: [], readings: 0, vehicles_bodies: 0, problems: 0 };
  for (const day of streamDays) {
    const stats = {};
    for await (const r of archive.stream.read(day, { stats })) {
      if (!r.ok || !r.path) continue;
      let m;
      if ((m = DEPARTURES_RE.exec(r.path))) {
        addDepartures(r.body, { stopRaw: m[2], dateRaw: m[3], origin: `strumień ${day}`, sha: r.sha });
      } else if ((m = STOP_POINTS_RE.exec(r.path)) && r.path.startsWith('stop_points/')) {
        boardDocs.stops = keepLatest(boardDocs.stops, { tMs: r.tMs, day, url: r.path, sha: r.sha, body: r.body });
      } else if (board && r.path.startsWith('moving_vehicles/') && !r.unchanged) {
        streamStats.vehicles_bodies++;
        let vehicles;
        try {
          vehicles = board.parseVehicles(r.body, profile);
        } catch (e) {
          streamStats.problems++;
          if (streamStats.problems <= 5) problems.push(`strumień ${day}: odczyt pojazdów nieczytelny (${e.message})`);
          continue;
        }
        for (const v of vehicles) addReading(journeys, v, profile, gps);
      }
    }
    streamStats.days.push({ day, lines: stats.lines ?? 0, broken: stats.broken ?? 0, unresolved: stats.unresolved ?? 0 });
    if (stats.broken) problems.push(`strumień ${day}: ${stats.broken} uszkodzonych wierszy`);
  }
  for (const j of journeys.values()) {
    j.points.sort((a, b) => a.t - b.t);
    streamStats.readings += j.seen.size;
    delete j.seen;
  }

  // 3. Strony Rozkładu7xp z ostatniej doby w zakresie, która je ma.
  let rozklad7xp = null;
  for (const day of [...docDays].reverse()) {
    if (to && day > to) continue;
    const docs = archive.documents.documentsOfDay(day, { source: 'rozklad7xp' });
    if (!docs.size) continue;
    rozklad7xp = readRozklad7xp(docs, profile, day, problems);
    break;
  }

  // 4. Rejestry systemu tablic — przez parser ŹRÓDŁA.
  const boardData = readBoard(boardDocs, profile, board, problems, inputs);
  for (const d of departures) d.stopId ??= null;
  departures.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.stopId) < String(b.stopId) ? -1 : String(a.stopId) > String(b.stopId) ? 1 : a.time < b.time ? -1 : a.time > b.time ? 1 : 0));

  return {
    departures,
    board: boardData,
    rozklad7xp,
    gps: { journeys: [...journeys.values()].sort((a, b) => (a.id < b.id ? -1 : 1)), stats: streamStats },
    inputs: {
      documents_days: docDays.filter((d) => (!depFrom || d >= depFrom) && (!to || d <= to)),
      stream_days: streamDays,
      rozklad7xp_day: rozklad7xp?.day ?? null,
      board_documents: inputs,
      departures: departures.length,
    },
    problems,
  };
}

/**
 * Przejazd pojazdu z jego własnych danych: doba obsługi, numer boczny, wariant, planowy start.
 * To z niego uzgadniacz zna start kursu według pojazdu — dziennik obserwacji przy wiązaniu
 * podaje start z wydania, więc kurs związany w przybliżeniu (6.7 poziom 3) albo po numerze
 * zadania (poziom 1) wyglądałby w nim jak kurs z rejestru. `points` — tylko z `keepPoints`.
 */
function addReading(journeys, v, profile, keepPoints) {
  if (!v || !v.inService || !Number.isFinite(v.readMs) || !v.variantId || !v.plannedStart || !v.side) return;
  const sd = serviceDayForPlannedStart(v.readMs, v.plannedStart, profile.tz, profile.dayStartSecs);
  if (!sd) return;
  const id = `${sd.serviceDate}|${v.side}|${v.variantId}|${sd.startSecs}`;
  let j = journeys.get(id);
  if (!j) {
    j = { id, serviceDate: sd.serviceDate, side: v.side, line: v.line, variantId: v.variantId, startSecs: sd.startSecs, tMin: v.readMs, tMax: v.readMs, points: [], seen: new Set() };
    journeys.set(id, j);
  }
  // Ten sam odczyt pojazdu wraca w kolejnych pobraniach — liczy się raz.
  if (j.seen.has(v.readMs)) return;
  j.seen.add(v.readMs);
  j.tMin = Math.min(j.tMin, v.readMs);
  j.tMax = Math.max(j.tMax, v.readMs);
  if (keepPoints && Number.isFinite(v.lat) && Number.isFinite(v.lon)) j.points.push({ t: v.readMs, lat: v.lat, lon: v.lon });
}

function readRozklad7xp(docs, profile, day, problems) {
  const out = { day, stops: null, patterns: null, timetable: new Map(), pages: 0, inputs: [] };
  for (const [url, doc] of docs) {
    const page = r7.pageOf(url);
    try {
      if (page?.kind === 'stopsLatLng') {
        out.stops = r7.stopsLatLng(doc.text).stops;
        out.inputs.push({ url, sha: doc.record.sha });
      } else if (page?.kind === 'linie') {
        out.patterns = r7.linie(doc.text).patterns;
        out.inputs.push({ url, sha: doc.record.sha });
      } else if (page?.kind === 'r7xp') {
        const r = r7.r7xp(doc.text, profile);
        if (r.missing || !r.stopId || !r.line) continue;
        out.pages++;
        for (const [dayType, list] of Object.entries(r.days ?? {})) {
          const k = `${r.line}|${r.stopId}|${dayType}`;
          if (!out.timetable.has(k)) out.timetable.set(k, new Set());
          for (const d of list) out.timetable.get(k).add(d.time);
        }
      }
    } catch (e) {
      problems.push(`Rozkład7xp ${day}: strona ${url} nieczytelna (${e.message})`);
    }
  }
  return out;
}

/** Odjazdy linii ze słupka w rozkładach przystankowych (`r7xp`) — kontrola startu kursu. */
export function timetableIndex(rozklad7xp) {
  if (!rozklad7xp || !rozklad7xp.timetable.size) return null;
  return {
    startsNear(line, stopId, dayType, secs, toleranceS) {
      const times = rozklad7xp.timetable.get(`${line}|${stopId}|${dayType}`);
      if (!times) return null;
      const minute = Math.floor(secs / 60) * 60;
      const near = [...times].filter((t) => Math.abs(t - minute) <= toleranceS).sort((a, b) => a - b);
      return { exact: times.has(minute), near };
    },
  };
}

function readBoard(docs, profile, board, problems, inputs) {
  const out = { available: Boolean(board), stops: null, variants: null, lines: null };
  if (!board) {
    if (docs.stops || docs.variants.size || docs.lines) problems.push('parser systemu tablic niedostępny — rejestry systemu tablic z archiwum pominięte');
    return out;
  }
  const bodyOf = (e) => (e.body !== undefined ? e.body : parseBody(e.text));
  if (docs.stops) {
    try {
      out.stops = { day: docs.stops.day, items: board.parseStopPoints(bodyOf(docs.stops), profile) };
      inputs.push({ what: 'stop_points', day: docs.stops.day, sha: docs.stops.sha ?? null });
    } catch (e) {
      problems.push(`rejestr słupków systemu tablic nieczytelny (${e.message})`);
    }
  }
  if (docs.lines) {
    try {
      out.lines = { day: docs.lines.day, items: board.parseLines(bodyOf(docs.lines), profile) };
      inputs.push({ what: 'lines', day: docs.lines.day, sha: docs.lines.sha ?? null });
    } catch (e) {
      problems.push(`linie systemu tablic nieczytelne (${e.message})`);
    }
  }
  if (docs.variants.size) {
    const variants = [];
    for (const [line, e] of [...docs.variants].sort()) {
      try {
        for (const v of board.parseVariants(bodyOf(e), profile)) variants.push({ ...v, line: v.line ?? line });
        inputs.push({ what: `variants/${line}`, day: e.day, sha: e.sha ?? null });
      } catch (err) {
        problems.push(`warianty linii ${line} z systemu tablic nieczytelne (${err.message})`);
      }
    }
    const sequences = new Map();
    for (const [variantId, e] of docs.variantStops) {
      try {
        sequences.set(variantId, board.parseStopPoints(bodyOf(e), profile).map((s) => s.id ?? s.stopId));
      } catch (err) {
        problems.push(`ciąg słupków wariantu ${variantId} z systemu tablic nieczytelny (${err.message})`);
      }
    }
    out.variants = { items: variants, sequences };
  }
  return out;
}
