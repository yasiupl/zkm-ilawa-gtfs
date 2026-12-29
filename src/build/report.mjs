// Raport budowy (SPEC 9.2, F6): liczby, zadziałane reguły, kontrola zewnętrzna, decyzja bramki
// — przy każdej budowie, także odrzuconej i przerwanej. Leży w katalogu wyników (klasa D)
// i jest publiczny (`reports/build.json`).
//
// Raport niesie też różnicę wobec bieżącego wydania: zbiór `trip_id` i każdą różnicę
// w `stop_times.txt` z przyczyną (krok 6 planu). Przyczynę bierzemy z Modelu (słupek wstawiony,
// kraniec dołożony) i z ustaleń składania dla tego kursu; różnica bez przyczyny jest wypisana
// jako „nieustalona” — to sygnał, a nie szum do pominięcia.
import path from 'node:path';
import { parseCsv } from '../lib/csv.mjs';
import { readZip } from '../lib/zip.mjs';
import { writeJsonAtomic } from '../lib/atomic.mjs';
import { formatHms } from '../lib/time.mjs';

export const REPORT_FILE = path.join('reports', 'build.json');
const MAX_EXAMPLES = 20;
const MAX_DIFFERENCES = 2000;

const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 };

/**
 * Ustalenia pogrupowane po regule (albo sprawdzeniu bramki) i wadze: liczba, pierwszy komunikat,
 * przykłady. Kolejność stała — raport z tych samych wejść wygląda tak samo.
 */
export function groupFindings(findings, { by = 'rule' } = {}) {
  const groups = new Map();
  for (const f of findings ?? []) {
    const key = `${f[by] ?? f.kind ?? '?'}|${f.severity ?? 'info'}`;
    if (!groups.has(key)) groups.set(key, { [by]: f[by] ?? f.kind ?? '?', severity: f.severity ?? 'info', count: 0, message: f.message ?? '', examples: [] });
    const g = groups.get(key);
    g.count += f.data?.count ?? 1;
    if (g.examples.length < MAX_EXAMPLES) g.examples.push(f.data && Object.keys(f.data).length ? { message: f.message, ...f.data } : { message: f.message });
  }
  return [...groups.values()].sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) || byCodeUnits(String(a[by]), String(b[by])));
}

export function severityCounts(findings) {
  const out = { error: 0, warning: 0, info: 0 };
  for (const f of findings ?? []) out[f.severity] = (out[f.severity] ?? 0) + 1;
  return out;
}

const filesMap = (files) => (files instanceof Map ? files : new Map(files.map((f) => [f.name, f.data])));
const text = (v) => (v === undefined ? '' : String(v));

/** Komunikat grupy ustaleń bez licznika na końcu („…: 4”) — przyczyna jednej różnicy. */
const causeText = (f, ex) => {
  const base = `${f.rule}: ${String(f.message ?? '').replace(/:\s*\d+$/u, '')}`;
  const detail = [ex?.fragment && `fragment ${ex.fragment}`, ex?.stopId && `słupek ${ex.stopId}`, ex?.segment && `odcinek ${ex.segment}`].filter(Boolean);
  return detail.length ? `${base} (${detail.join(', ')})` : base;
};

/**
 * Przyczyny różnic jednego kursu z Modelu: sposób ustalenia czasu słupka i ustalenia składania.
 * Ustalenie wskazuje kurs kluczem (`data.trip`, `data.key`, `data.trips`) albo — w przykładach
 * grupy — linią, typem dnia, pierwszym słupkiem i godziną odjazdu z niego (tak opisuje kurs
 * strona przewoźnika), z wariantem, gdy jest podany.
 */
function causesOf(model) {
  const howOf = new Map(); // trip → [how]
  const byIdentity = new Map(); // linia|typ dnia|HH:MM → [kurs]
  for (const t of model?.trips ?? []) {
    howOf.set(t.key, t.stops.map((s) => s.how ?? 'source'));
    const start = t.stops[0] ? formatHms(t.stops[0].dep).slice(0, 5) : null;
    const id = `${t.line}|${t.dayType}|${start}`;
    if (!byIdentity.has(id)) byIdentity.set(id, []);
    byIdentity.get(id).push(t);
  }
  const rulesOf = new Map(); // trip → Set(przyczyna)
  const addCause = (key, text) => {
    if (!rulesOf.has(key)) rulesOf.set(key, new Set());
    rulesOf.get(key).add(text);
  };
  for (const f of model?.findings ?? []) {
    const trip = f.data?.trip ?? f.data?.key ?? null;
    for (const k of trip ? [trip] : f.data?.trips ?? []) addCause(k, causeText(f));
    for (const ex of Array.isArray(f.data?.examples) ? f.data.examples : []) {
      if (ex?.trip || ex?.key) {
        addCause(ex.trip ?? ex.key, causeText(f, ex));
        continue;
      }
      if (!ex?.line || !ex?.dayType || !ex?.time) continue;
      const time = String(ex.time).slice(0, 5);
      for (const t of byIdentity.get(`${ex.line}|${ex.dayType}|${time}`) ?? []) {
        if (ex.variant && ex.variant !== t.variantId) continue;
        if (ex.stop && t.stops[0]?.stopId !== ex.stop) continue;
        addCause(t.key, causeText(f, ex));
      }
    }
  }
  const HOW = { interpolated: 'słupek wstawiony — czas interpolowany (7.2)', terminal: 'kraniec dołożony (7.2)' };
  return (trip, index) => {
    const out = [];
    const how = howOf.get(trip)?.[index];
    if (how && HOW[how]) out.push(HOW[how]);
    for (const r of [...(rulesOf.get(trip) ?? [])].sort(byCodeUnits)) out.push(r);
    return out;
  };
}

/** Godzina `HH:MM` z sekund doby albo z napisu `HH:MM[:SS]`. */
const hhmm = (t) => (typeof t === 'number' ? formatHms(t).slice(0, 5) : String(t ?? '').slice(0, 5));

/**
 * Przyczyna z rozkładów przystankowych przewoźnika (strony `r7xp` tej budowy — te same, które
 * sprawdza kontrola zewnętrzna): gdy strona słupka podaje minutę nowej paczki, a nie wydania,
 * różnica jest poprawką wobec wydania; gdy odwrotnie — paczka odchodzi od strony słupka o minutę
 * (ostrzeżenie kontroli zewnętrznej), a przebieg kursu i rozkład przystankowy różnią się u przewoźnika.
 */
function pageCauses(pageDepartures) {
  const idx = new Map();
  for (const d of pageDepartures ?? []) {
    const k = `${d.stopId}|${d.line}|${d.dayType}`;
    if (!idx.has(k)) idx.set(k, new Set());
    idx.get(k).add(hhmm(d.time));
  }
  return (trip, stopId, oldTime, newTime) => {
    const [, dayType, line] = trip.split('-');
    const times = idx.get(`${stopId}|${line}|${dayType}`);
    if (!times) return [];
    const o = hhmm(oldTime);
    const n = hhmm(newTime);
    if (times.has(n) && !times.has(o)) return [`10.1: rozkład przystankowy przewoźnika podaje ${n} — jak nowa paczka; wydanie miało ${o}`];
    if (times.has(o) && !times.has(n)) return [`10.1: rozkład przystankowy przewoźnika podaje ${o} (jak wydanie), przebieg kursu ${n} — różnica ±1 min między stronami przewoźnika, ostrzeżenie kontroli zewnętrznej`];
    return [];
  };
}

/**
 * Różnica nowej paczki wobec wydania: `trip_id` dodane i usunięte, różnice `stop_times.txt`
 * w kolumnach wspólnych obu paczek (nowe kolumny, np. `timepoint`, nie są różnicą treści),
 * z przyczyną; pozostałe pliki — czy są identyczne.
 */
export function diffAgainstRelease({ files, previous, model = null, pageDepartures = null }) {
  if (!previous?.zip) return null;
  const cur = filesMap(files);
  const old = readZip(previous.zip);
  const fileStatus = {};
  for (const name of [...new Set([...cur.keys(), ...old.keys()])].sort(byCodeUnits)) {
    if (!old.has(name)) fileStatus[name] = 'nowy';
    else if (!cur.has(name)) fileStatus[name] = 'brak';
    else fileStatus[name] = text(cur.get(name)) === old.get(name).toString('utf8') ? 'identyczny' : 'zmieniony';
  }
  const tripsNew = parseCsv(text(cur.get('trips.txt')));
  const tripsOld = parseCsv(old.get('trips.txt')?.toString('utf8') ?? '');
  const idsNew = new Set(tripsNew.map((t) => t.trip_id));
  const idsOld = new Set(tripsOld.map((t) => t.trip_id));
  const added = [...idsNew].filter((id) => !idsOld.has(id)).sort(byCodeUnits);
  const removed = [...idsOld].filter((id) => !idsNew.has(id)).sort(byCodeUnits);

  const group = (rows) => {
    const m = new Map();
    for (const r of rows) {
      if (!m.has(r.trip_id)) m.set(r.trip_id, []);
      m.get(r.trip_id).push(r);
    }
    for (const l of m.values()) l.sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
    return m;
  };
  const stNewText = text(cur.get('stop_times.txt'));
  const stOldText = old.get('stop_times.txt')?.toString('utf8') ?? '';
  const header = (t) => t.slice(0, t.indexOf('\n')).replace(/\r$/, '').split(',');
  const shared = header(stNewText).filter((c) => header(stOldText).includes(c) && c !== 'trip_id');
  const stNew = group(parseCsv(stNewText));
  const stOld = group(parseCsv(stOldText));
  const fromModel = causesOf(model);
  const orUnknown = (list) => (list.length ? list : ['nieustalona']);
  const fromPages = pageCauses(pageDepartures);
  const differences = [];
  const tripsChanged = new Set();
  const byCause = {};
  let total = 0;
  const note = (d) => {
    total++;
    tripsChanged.add(d.trip);
    for (const c of d.cause) byCause[c.split(':')[0]] = (byCause[c.split(':')[0]] ?? 0) + 1;
    if (differences.length < MAX_DIFFERENCES) differences.push(d);
  };
  for (const id of [...idsNew].filter((x) => idsOld.has(x)).sort(byCodeUnits)) {
    const a = stOld.get(id) ?? [];
    const b = stNew.get(id) ?? [];
    const seqA = a.map((r) => r.stop_id).join('>');
    const seqB = b.map((r) => r.stop_id).join('>');
    if (seqA !== seqB) {
      // Ciąg słupków inny: wskazujemy słupki, których nie było, i tych, które zniknęły.
      const setA = a.map((r) => r.stop_id);
      const setB = b.map((r) => r.stop_id);
      const extra = b.map((r, i) => ({ r, i })).filter(({ r }) => !setA.includes(r.stop_id));
      const missing = a.filter((r) => !setB.includes(r.stop_id)).map((r) => r.stop_id);
      const causes = orUnknown(extra.length ? [...new Set(extra.flatMap(({ i }) => fromModel(id, i)))] : fromModel(id, -1));
      note({ trip: id, kind: 'stops', old: setA, new: setB, added_stops: extra.map(({ r }) => r.stop_id), removed_stops: missing, cause: causes });
      continue;
    }
    b.forEach((rb, i) => {
      const ra = a[i];
      const fields = shared.filter((c) => c !== 'stop_sequence' && text(ra[c]) !== text(rb[c]));
      if (!fields.length) return;
      note({
        trip: id,
        kind: 'values',
        stop_sequence: Number(rb.stop_sequence),
        stop_id: rb.stop_id,
        fields: Object.fromEntries(fields.map((c) => [c, { old: ra[c], new: rb[c] }])),
        cause: orUnknown([...fromModel(id, i), ...fromPages(id, rb.stop_id, ra.departure_time, rb.departure_time)]),
      });
    });
  }
  return {
    previous: previous.name,
    files: fileStatus,
    trip_ids: { identical: !added.length && !removed.length, added, removed, common: [...idsNew].filter((x) => idsOld.has(x)).length },
    stop_times: {
      compared_columns: shared,
      trips_changed: tripsChanged.size,
      differences_total: total,
      by_cause: Object.fromEntries(Object.keys(byCause).sort(byCodeUnits).map((k) => [k, byCause[k]])),
      differences,
      truncated: total > differences.length,
    },
  };
}

/** Kursy ze słupkami o czasie nieźródłowym (`timepoint = 0`) — do raportu i odbioru (4 + 1). */
export function timepointZero(model) {
  const out = [];
  for (const t of model?.trips ?? []) {
    t.stops.forEach((s, i) => {
      if (s.timepoint === 0) out.push({ trip: t.key, variant: t.variantId, stop_sequence: i + 1, stop_id: s.stopId, how: s.how ?? null, time: formatHms(s.dep) });
    });
  }
  return out;
}

/** Zapis raportu (atomowo) — `<out>/<slug>/reports/build.json`. */
export function writeBuildReport(outDir, report) {
  const file = path.join(outDir, REPORT_FILE);
  writeJsonAtomic(file, report);
  return file;
}
