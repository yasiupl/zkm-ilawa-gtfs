// Migawka kursów z dziennika obserwacji (SPEC 8.4, 6.6, 7.1).
//
// Dziennik obserwacji mówi, który kurs wyjechał, z jaką brygadą i numerem zadania. Do
// rejestru kursów (migawki) wartość wchodzi dopiero po progu pewności — ten sam klucz z tą
// samą wartością w co najmniej `profile.thresholds.confidence_days` dobach tego samego typu
// dnia i bez żadnej sprzeczności (decyzja z 8.12.2026). Bez progu `block_id` zmieniałby się
// z każdą obserwacją, a paczka traciłaby determinizm.
//
// Tożsamość wykonania liczymy z danych samego pojazdu (wariant, planowy start, typ dnia) tą
// samą funkcją klucza co rozkład (6.4) — a nie z wiązania zapisanego w dzienniku. Wiązanie
// poziomu 1 idzie przez numer zadania z rejestru, więc liczenie go jako dowodu numeru
// potwierdzałoby rejestr nim samym. Różnica między kluczem z wiązania a kluczem z danych
// pojazdu to osobny wpis raportu.
//
// Odjazdy `departures/date` z archiwum są dowodem dodatkowym (7.1: kontrola numeru kursu):
// odjazd z pierwszego słupka wariantu wyznacza klucz wprost (godzina odjazdu = start kursu),
// pozostałe potwierdzają tylko parę wariant–numer. Do progu się nie liczą (8.4 mówi
// o obserwacjach), ale sprzeczność z nimi zatrzymuje propozycję.
import { makeKey, parseKey } from '../key.mjs';
import { parseHms, formatHm, formatHms } from '../lib/time.mjs';

export const CONFIDENCE = Object.freeze(['wysoka', 'niska', 'tylko-człowiek', 'informacja']);

/** Pola rejestru kursów, które proponuje uzgadniacz, i nazwy list w dzienniku obserwacji. */
const FIELDS = Object.freeze([
  { field: 'block_id', list: 'brigades', what: 'brygada' },
  { field: 'operator_trip_id', list: 'tasks', what: 'numer kursu przewoźnika' },
]);

const EXAMPLES = 20;

/** Identyfikator wariantu w formacie z profilu → `{line, variantNo, direction}` albo `null`. */
export function parseVariantId(id, profile) {
  const pattern = profile.sources?.epasazer?.variant_id?.pattern;
  if (!pattern || id === null || id === undefined) return null;
  const m = new RegExp(pattern, 'u').exec(String(id));
  if (!m?.groups) return null;
  const variantNo = Number(m.groups.variant);
  const direction = Number(m.groups.direction);
  if (!m.groups.line || !Number.isInteger(variantNo) || (direction !== 0 && direction !== 1)) return null;
  return { line: m.groups.line, variantNo, direction };
}

/** Planowa godzina startu podana przez pojazd → sekundy doby obsługi (przed początkiem doby: ≥ 24 h, 6.7). */
export function startSecsOf(hms, dayStartSecs) {
  const s = parseHms(hms);
  if (s === null) return null;
  return s < dayStartSecs ? s + 86400 : s;
}

/**
 * Klucz wykonania z danych pojazdu (6.4) i klucz z wiązania zapisanego w dzienniku.
 * @returns {{key: string|null, bound: string|null, dayType: string|null, line, variantId, variantNo, direction, startSecs, problem: string|null}}
 */
export function journeyKey(journey, log, profile, vehicleStartSecs = null) {
  const bound = journey.key ?? (journey.trip ? String(journey.trip).split(':').at(-1) : null);
  let dayType = log.day_type ?? null;
  let boundProblem = null;
  if (!dayType && bound) {
    try {
      dayType = parseKey(bound).dayType;
    } catch (e) {
      boundProblem = `klucz z wiązania nieczytelny (${e.message})`;
    }
  }
  const out = { key: null, bound, dayType, line: journey.line ?? null, variantId: journey.variant ?? null, variantNo: null, direction: null, startSecs: null, problem: null };
  const v = parseVariantId(journey.variant, profile);
  if (!v) {
    out.problem = journey.variant ? `wariant „${journey.variant}” nie pasuje do formatu z profilu` : 'brak wariantu';
    return out;
  }
  if (journey.line !== null && journey.line !== undefined && String(journey.line) !== v.line) {
    out.problem = `linia ${journey.line} niezgodna z wariantem ${journey.variant}`;
    return out;
  }
  const startSecs = vehicleStartSecs ?? startSecsOf(journey.planned_start, profile.dayStartSecs);
  Object.assign(out, { line: v.line, variantNo: v.variantNo, direction: v.direction, startSecs });
  if (startSecs === null) {
    out.problem = 'brak planowej godziny startu';
    return out;
  }
  if (!dayType) {
    out.problem = boundProblem ?? 'brak typu dnia doby';
    return out;
  }
  try {
    out.key = makeKey({ scheme: profile.key.scheme, dayType, line: v.line, variantNo: v.variantNo, direction: v.direction, startSecs });
  } catch (e) {
    out.problem = `nie da się policzyć klucza: ${e.message}`;
  }
  return out;
}

const listOf = (x) => (Array.isArray(x) ? x.filter((v) => v !== null && v !== undefined && v !== '').map(String) : []);

/**
 * Zbiera dowody z dzienników: klucz (z danych pojazdu) → doba → wartości.
 * @param {object[]} logs  dzienniki obserwacji (schemat observation-log), dowolna kolejność
 */
/** Przejazdy pojazdów z archiwum (`readArchive`): doba|wariant|numer boczny → przejazdy. */
function vehicleIndex(vehicles) {
  const idx = new Map();
  for (const v of vehicles ?? []) {
    const k = `${v.serviceDate}|${v.variantId}|${v.side}`;
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push(v);
  }
  return idx;
}

/**
 * Start kursu według pojazdu dla wpisu dziennika: przejazdy tego pojazdu i wariantu, które
 * nakładają się w czasie z wpisem. Przy wiązaniu dziennik podaje start z wydania, więc kurs
 * związany w przybliżeniu (6.7 poziom 3, np. 17:09 do kursu 17:08) albo po numerze zadania
 * (poziom 1) miałby w nim klucz z rejestru — tożsamość liczymy z danych pojazdu (6.4).
 */
function vehicleStartOf(j, date, idx) {
  if (!idx.size || !j.variant || !Number.isFinite(j.first_ms) || !Number.isFinite(j.last_ms)) return { start: null, ambiguous: false };
  const starts = new Set();
  for (const side of listOf(j.vehicles)) {
    for (const v of idx.get(`${date}|${j.variant}|${side}`) ?? []) {
      if (v.tMax >= j.first_ms && v.tMin <= j.last_ms) starts.add(v.startSecs);
    }
  }
  return starts.size === 1 ? { start: [...starts][0], ambiguous: false } : { start: null, ambiguous: starts.size > 1 };
}

export function collectObservations(logs, profile, vehicles = []) {
  const idx = vehicleIndex(vehicles);
  const vehicleStarts = { matched: 0, differs: 0, ambiguous: 0 };
  const byKey = new Map();
  const unkeyed = [];
  const bindingMismatch = [];
  const multi = { brigades: [], tasks: [], vehicles: [] };
  const taskShared = [];
  const dayTypeMismatch = [];
  let journeys = 0;

  for (const log of [...logs].sort((a, b) => (a.service_date < b.service_date ? -1 : a.service_date > b.service_date ? 1 : 0))) {
    const date = log.service_date;
    const tasksOfDay = new Map(); // numer → Set(klucz)
    for (const j of log.journeys ?? []) {
      journeys++;
      const vs = vehicleStartOf(j, date, idx);
      if (vs.start !== null) vehicleStarts.matched++;
      if (vs.ambiguous) vehicleStarts.ambiguous++;
      const logStart = startSecsOf(j.planned_start, profile.dayStartSecs);
      if (vs.start !== null && logStart !== null && Math.floor(vs.start / 60) !== Math.floor(logStart / 60)) vehicleStarts.differs++;
      const k = journeyKey(j, log, profile, vs.start);
      const brigades = [...new Set(listOf(j.brigades))].sort();
      const tasks = [...new Set(listOf(j.tasks))].sort();
      const vehicles = [...new Set(listOf(j.vehicles))].sort();
      const sample = { service_date: date, day_type: log.day_type ?? null, key: k.key, bound: k.bound, line: k.line, variant: k.variantId, planned_start: j.planned_start ?? null, vehicle_start: vs.start === null ? null : formatHms(vs.start), brigades, tasks, vehicles, levels: [...new Set(listOf(j.levels))].sort(), readings: j.readings ?? null };
      if (brigades.length > 1) multi.brigades.push(sample);
      if (tasks.length > 1) multi.tasks.push(sample);
      if (vehicles.length > 1) multi.vehicles.push(sample);
      if (!k.key) {
        unkeyed.push({ ...sample, problem: k.problem });
        continue;
      }
      if (k.bound && k.bound !== k.key) bindingMismatch.push(sample);
      const keyDayType = parseKey(k.key).dayType;
      if (log.day_type && keyDayType !== log.day_type) dayTypeMismatch.push(sample);
      for (const t of tasks) {
        if (!tasksOfDay.has(t)) tasksOfDay.set(t, new Set());
        tasksOfDay.get(t).add(k.key);
      }
      if (!byKey.has(k.key)) {
        byKey.set(k.key, { key: k.key, dayType: keyDayType, line: k.line, variantId: k.variantId, variantNo: k.variantNo, direction: k.direction, startSecs: k.startSecs, days: new Map() });
      }
      const ev = byKey.get(k.key);
      if (!ev.days.has(date)) {
        ev.days.set(date, { service_date: date, day_type: log.day_type ?? null, closed: Boolean(log.closed), brigades: new Set(), tasks: new Set(), vehicles: new Set(), levels: new Set(), bound: new Set(), journeys: 0, readings: 0, first_ms: null, last_ms: null });
      }
      const d = ev.days.get(date);
      // Doba innego typu niż typ w kluczu nie jest „tym samym typem dnia” (8.4) — nie liczy się do progu.
      d.countable = !log.day_type || log.day_type === keyDayType;
      for (const b of brigades) d.brigades.add(b);
      for (const t of tasks) d.tasks.add(t);
      for (const v of vehicles) d.vehicles.add(v);
      for (const l of listOf(j.levels)) d.levels.add(l);
      if (k.bound) d.bound.add(k.bound);
      d.journeys++;
      d.readings += Number(j.readings) || 0;
      if (Number.isFinite(j.first_ms)) d.first_ms = d.first_ms === null ? j.first_ms : Math.min(d.first_ms, j.first_ms);
      if (Number.isFinite(j.last_ms)) d.last_ms = d.last_ms === null ? j.last_ms : Math.max(d.last_ms, j.last_ms);
    }
    for (const [task, keys] of tasksOfDay) {
      if (keys.size > 1) taskShared.push({ service_date: date, task, keys: [...keys].sort() });
    }
  }
  return { byKey, unkeyed, bindingMismatch, multi, taskShared, dayTypeMismatch, journeys, vehicleStarts };
}

/**
 * Odjazdy `departures/date` jako dowód numeru kursu.
 * @param {{date, dayType, stopId, line, variantId, operatorTripId, time}[]} departures
 * @returns {{exact: Map<string, object[]>, byVariantNumber: Map<string, object[]>, total: number, exactCount: number, unkeyable: object[]}}
 */
export function departureEvidence(departures, variants, profile) {
  const exact = new Map();
  const byVariantNumber = new Map();
  const seen = new Set();
  const unkeyable = [];
  let total = 0;
  let exactCount = 0;
  for (const d of departures) {
    if (!d || !d.operatorTripId || !d.variantId || !d.dayType) continue;
    const id = `${d.date}|${d.stopId}|${d.variantId}|${d.time}|${d.operatorTripId}`;
    if (seen.has(id)) continue; // ta sama doba pobrana kilka razy to jedno świadectwo
    seen.add(id);
    total++;
    const entry = { date: d.date, day_type: d.dayType, stop: d.stopId, time: d.time, number: String(d.operatorTripId) };
    const vn = `${d.variantId}|${entry.number}`;
    if (!byVariantNumber.has(vn)) byVariantNumber.set(vn, []);
    byVariantNumber.get(vn).push(entry);

    // Odjazd z pierwszego słupka wariantu to start kursu — klucz wprost, bez rozkładu.
    const variant = variants.get(d.variantId);
    const parsed = parseVariantId(d.variantId, profile);
    if (!variant || !parsed || variant.stops[0] !== d.stopId || variant.stops.indexOf(d.stopId, 1) !== -1) continue;
    const startSecs = startSecsOf(d.time, profile.dayStartSecs);
    if (startSecs === null) continue;
    let key;
    try {
      key = makeKey({ scheme: profile.key.scheme, dayType: d.dayType, line: parsed.line, variantNo: parsed.variantNo, direction: parsed.direction, startSecs });
    } catch (e) {
      unkeyable.push({ ...entry, variant: d.variantId, problem: e.message });
      continue;
    }
    if (!exact.has(key)) exact.set(key, []);
    exact.get(key).push(entry);
    exactCount++;
  }
  return { exact, byVariantNumber, total, exactCount, unkeyable };
}

const sortDates = (xs) => [...xs].sort();

/** Dowód bez obserwacji (klucz znany tylko z odjazdów systemu tablic). */
function emptyEvidence(key, variants) {
  const p = parseKey(key);
  const variant = [...variants.values()].find((v) => v.line === p.line && v.variant_no === p.variantNo && v.direction === p.direction);
  return { key, dayType: p.dayType, line: p.line, variantId: variant?.id ?? null, variantNo: p.variantNo, direction: p.direction, startSecs: p.startMin * 60, days: new Map() };
}

/** Wartości pola w kolejnych dobach: `Map(wartość → [doby])` i doby z więcej niż jedną wartością. */
function valuesByDay(ev, list) {
  const values = new Map();
  const ambiguousDays = [];
  for (const d of [...ev.days.values()].sort((a, b) => (a.service_date < b.service_date ? -1 : 1))) {
    const vs = [...d[list]];
    if (vs.length > 1) ambiguousDays.push({ service_date: d.service_date, values: vs.sort() });
    for (const v of vs) {
      if (!values.has(v)) values.set(v, []);
      values.get(v).push(d.service_date);
    }
  }
  return { values, ambiguousDays };
}

function dayBasis(ev) {
  return [...ev.days.values()].sort((a, b) => (a.service_date < b.service_date ? -1 : 1)).map((d) => ({
    service_date: d.service_date,
    day_type: d.day_type,
    closed: d.closed,
    counted: d.countable,
    brigades: [...d.brigades].sort(),
    tasks: [...d.tasks].sort(),
    vehicles: [...d.vehicles].sort(),
    levels: [...d.levels].sort(),
    bound_keys: [...d.bound].sort(),
    journeys: d.journeys,
    readings: d.readings,
  }));
}

const describeStart = (secs) => (Number.isFinite(secs) ? formatHm(secs) : '?');

/**
 * Propozycje dla rejestru kursów.
 *
 * @param {object} p
 * @param {object[]} p.logs          dzienniki obserwacji
 * @param {object}   p.registers     wynik `loadRegisters` (trips, variants)
 * @param {object}   p.profile       profil przewoźnika z `loadOperator`
 * @param {object[]} [p.departures]  odjazdy `departures/date` z archiwum
 * @param {object}   [p.timetable]   `{startsNear(line, stopId, dayType, secs, toleranceS) → {exact, near: number[]}|null}` z rozkładów przystankowych w archiwum
 * @param {object[]} [p.vehicles]    przejazdy pojazdów z archiwum (`readArchive().gps.journeys`) — start kursu według pojazdu
 */
export function tripProposals({ logs, registers, profile, departures = [], timetable = null, vehicles = [] }) {
  const threshold = profile.thresholds.confidence_days;
  const approxS = profile.thresholds.approx_match_s;
  const trips = registers.trips;
  const obs = collectObservations(logs, profile, vehicles);
  const dep = departureEvidence(departures, registers.variants, profile);
  const proposals = [];
  const conflicts = [];
  const passed = { block_id: new Set(), operator_trip_id: new Set() };
  const confirmed = { block_id: 0, operator_trip_id: 0 };

  // Numer przewoźnika → aktywne klucze tego samego typu dnia (6.6: numer wskazuje jeden klucz aktywny).
  const activeByNumber = new Map();
  for (const t of trips.values()) {
    if (t.status !== 'aktywny' || !t.operator_trip_id) continue;
    const k = `${parseKey(t.key).dayType}|${t.operator_trip_id}`;
    if (!activeByNumber.has(k)) activeByNumber.set(k, []);
    activeByNumber.get(k).push(t.key);
  }

  const outside = [];
  const departuresOutside = [];
  const replacements = [];
  const keys = [...new Set([...obs.byKey.keys(), ...dep.exact.keys()])].sort();
  for (const key of keys) {
    const ev = obs.byKey.get(key) ?? emptyEvidence(key, registers.variants);
    const reg = trips.get(ev.key);
    if (!reg) {
      if (obs.byKey.has(key)) outside.push(ev);
      else departuresOutside.push({ key, departures: dep.exact.get(key) });
      continue;
    }
    for (const { field, list, what } of FIELDS) {
      const { values, ambiguousDays } = valuesByDay(ev, list);
      if (!values.size && !(field === 'operator_trip_id' && dep.exact.has(ev.key))) continue;
      const current = reg[field] ?? null;
      const days = dayBasis(ev);
      const depExact = field === 'operator_trip_id' ? (dep.exact.get(ev.key) ?? []) : [];
      const depNumbers = [...new Set(depExact.map((d) => d.number))].sort();
      const corroboration = field === 'operator_trip_id'
        ? [...values.keys()].flatMap((v) => (dep.byVariantNumber.get(`${ev.variantId}|${v}`) ?? []).filter((d) => d.day_type === ev.dayType))
        : [];
      const basis = {
        day_type: ev.dayType,
        threshold_days: threshold,
        register: { [field]: current, status: reg.status, confirmations: reg.confirmations, source: reg.source },
        observed: Object.fromEntries([...values].map(([v, ds]) => [v, ds])),
        days,
        ...(field === 'operator_trip_id' ? { departures_exact: depExact, departures_same_variant: corroboration.slice(0, EXAMPLES) } : {}),
      };
      const id = `trips:${ev.key}:${field}`;

      // Sprzeczności — każda zatrzymuje propozycję (8.4: „bez żadnej sprzeczności”).
      const why = [];
      if (ambiguousDays.length) why.push(`${what}: kilka wartości w jednej dobie (${ambiguousDays.map((d) => `${d.service_date}: ${d.values.join(', ')}`).join('; ')})`);
      if (values.size > 1) why.push(`${what}: różne wartości w różnych dobach (${[...values].map(([v, ds]) => `${v} — ${ds.join(', ')}`).join('; ')})`);
      const observedValue = values.size === 1 ? [...values.keys()][0] : null;
      const candidate = observedValue ?? (values.size === 0 && depNumbers.length === 1 ? depNumbers[0] : null);
      if (current !== null && candidate !== null && current !== candidate) why.push(`${what}: w rejestrze ${current}, ${observedValue !== null ? 'obserwowano' : 'odjazdy systemu tablic podają'} ${candidate}`);
      if (depNumbers.length > 1) why.push(`odjazdy systemu tablic podają dla klucza różne numery: ${depNumbers.join(', ')}`);
      if (depNumbers.length && candidate !== null && depNumbers.some((n) => n !== candidate)) why.push(`odjazdy systemu tablic podają numer ${depNumbers.join(', ')}, obserwowano ${candidate}`);
      if (field === 'operator_trip_id' && candidate !== null) {
        const holders = (activeByNumber.get(`${ev.dayType}|${candidate}`) ?? []).filter((k) => k !== ev.key);
        if (holders.length) why.push(`numer ${candidate} ma w rejestrze inny aktywny kurs: ${holders.join(', ')}`);
      }

      if (why.length) {
        const entry = {
          id,
          register: 'trips',
          target: ev.key,
          field,
          action: 'check',
          current,
          proposed: null,
          change: null,
          confidence: 'tylko-człowiek',
          basis,
          reason: `Sprzeczność — dane zostają bez zmian, decyzja człowieka (8.4, zasada 4): ${why.join('; ')}.`,
        };
        proposals.push(entry);
        conflicts.push({ key: ev.key, field, current, observed: basis.observed, departures: depNumbers, reasons: why });
        continue;
      }

      const countedDays = observedValue === null ? [] : sortDates(values.get(observedValue).filter((date) => ev.days.get(date).countable));
      if (observedValue !== null && countedDays.length >= threshold) passed[field].add(ev.key);
      if (current !== null && current === candidate) {
        confirmed[field]++;
        continue;
      }
      if (candidate === null) continue;

      let confidence;
      let reason;
      if (observedValue !== null && countedDays.length >= threshold) {
        confidence = 'wysoka';
        reason = `${what} ${observedValue} widziana w ${countedDays.length} dobach typu ${ev.dayType} (${countedDays.join(', ')}), bez sprzeczności — próg ${threshold} dób spełniony (8.4).`;
      } else if (observedValue !== null) {
        confidence = 'niska';
        reason = `${what} ${observedValue} widziana w ${countedDays.length} ${countedDays.length === 1 ? 'dobie' : 'dobach'} typu ${ev.dayType} — poniżej progu ${threshold} dób (8.4); nanosi się tylko na wyraźne polecenie.`;
      } else {
        confidence = 'informacja';
        reason = `numer ${candidate} wyłącznie z odjazdów systemu tablic (${depExact.map((d) => d.date).join(', ')}) — to źródło kontrolne (7.1), bez obserwacji kurs nie trafia do migawki.`;
      }
      const lastDay = (countedDays.at(-1) ?? sortDates(depExact.map((d) => d.date)).at(-1)) || null;
      proposals.push({
        id,
        register: 'trips',
        target: ev.key,
        field,
        action: 'set',
        current,
        proposed: candidate,
        change: {
          key: ev.key,
          set: { [field]: candidate },
          confirmations: countedDays.length,
          checked_at: lastDay,
          source: observedValue !== null ? `dziennik obserwacji: ${countedDays.join(', ') || sortDates(values.get(observedValue)).join(', ')}` : `system tablic, departures/date ${sortDates(new Set(depExact.map((d) => d.date))).join(', ')}`,
        },
        confidence,
        basis,
        reason,
      });
    }
  }

  // Kursy jadące, których klucza nie ma w rejestrze (Załącznik D: materiał dla przewoźnika),
  // i — gdy numer przewoźnika przeszedł na nowy klucz — propozycja zastąpienia (6.6).
  const outsideEntries = [];
  // Klucze rejestru przeszły jego schemat, więc dają się rozebrać.
  const registerKeys = [...trips.values()].map((t) => ({ t, p: parseKey(t.key) }));
  const variantOfKey = (p) => [...registers.variants.values()].find((v) => v.line === p.line && v.variant_no === p.variantNo && v.direction === p.direction)?.id ?? null;
  for (const ev of outside) {
    const days = dayBasis(ev);
    const { values: taskValues, ambiguousDays: taskAmbiguous } = valuesByDay(ev, 'tasks');
    const { values: brigadeValues } = valuesByDay(ev, 'brigades');
    const near = registerKeys
      .filter(({ p }) => p.dayType === ev.dayType && p.line === ev.line && p.direction === ev.direction
        && Math.abs(p.startMin * 60 - Math.floor(ev.startSecs / 60) * 60) <= approxS)
      .map(({ t, p }) => ({
        key: t.key,
        status: t.status,
        operator_trip_id: t.operator_trip_id,
        variant: variantOfKey(p),
        start_difference_min: p.startMin - Math.floor(ev.startSecs / 60),
      }))
      .sort((a, b) => (a.key < b.key ? -1 : 1));
    const firstStop = registers.variants.get(ev.variantId)?.stops?.[0] ?? null;
    const tt = timetable && firstStop ? timetable.startsNear(ev.line, firstStop, ev.dayType, ev.startSecs, approxS) : null;
    const entry = {
      key: ev.key,
      line: ev.line,
      variant: ev.variantId,
      day_type: ev.dayType,
      planned_start: describeStart(ev.startSecs),
      days: days.map((d) => ({ service_date: d.service_date, vehicles: d.vehicles, brigades: d.brigades, tasks: d.tasks, levels: d.levels, bound_keys: d.bound_keys, readings: d.readings })),
      nearest_register_keys: near,
      timetable: tt ? { first_stop: firstStop, start_in_timetable: tt.exact, timetable_starts_near: tt.near.map(describeStart) } : null,
      variant_in_register: registers.variants.has(ev.variantId),
    };
    outsideEntries.push(entry);

    // 6.6: numer przewoźnika, który rejestr ma przy aktywnym kluczu, jeździ teraz pod innym kluczem.
    if (taskValues.size !== 1 || taskAmbiguous.length) continue;
    const [task] = [...taskValues.keys()];
    const holders = (activeByNumber.get(`${ev.dayType}|${task}`) ?? []).filter((k) => {
      const p = parseKey(k);
      return p.line === ev.line;
    });
    if (holders.length !== 1) continue;
    const oldKey = holders[0];
    const newDays = sortDates(taskValues.get(task));
    const oldEv = obs.byKey.get(oldKey);
    const oldDays = oldEv ? sortDates(oldEv.days.keys()) : [];
    if (oldDays.some((d) => newDays.includes(d)) || (oldDays.length && oldDays.at(-1) >= newDays[0])) continue; // oba jeżdżą — to nie zmiana rozkładu
    const counted = newDays.filter((d) => ev.days.get(d).countable);
    const brigade = brigadeValues.size === 1 ? [...brigadeValues.keys()][0] : null;
    const oldStart = parseKey(oldKey).startMin * 60;
    const ttNew = tt;
    const oldVariant = [...registers.variants.values()].find((v) => v.line === ev.line && v.variant_no === parseKey(oldKey).variantNo && v.direction === parseKey(oldKey).direction);
    const ttOld = timetable && oldVariant ? timetable.startsNear(ev.line, oldVariant.stops[0], ev.dayType, oldStart, 0) : null;
    let confidence = 'niska';
    let timetableNote = 'rozkładów przystankowych Rozkładu7xp w archiwum brak — nie wiadomo, czy zmienił się rozkład, czy tylko system tablic';
    if (ttNew && ttOld) {
      if (ttNew.exact && !ttOld.exact && counted.length >= threshold) {
        confidence = 'wysoka';
        timetableNote = `Rozkład7xp ma start ${describeStart(ev.startSecs)} i nie ma ${describeStart(oldStart)} — zmiana rozkładu potwierdzona przez rozkład`;
      } else if (!ttNew.exact && ttOld.exact) {
        confidence = 'tylko-człowiek';
        timetableNote = `Rozkład7xp ma nadal start ${describeStart(oldStart)}, a pojazd podaje ${describeStart(ev.startSecs)} — rozbieżność systemu tablic z rozkładem, nie zmiana rozkładu`;
      } else {
        timetableNote = `Rozkład7xp: start ${describeStart(ev.startSecs)} ${ttNew.exact ? 'jest' : 'nie ma'}, start ${describeStart(oldStart)} ${ttOld.exact ? 'jest' : 'nie ma'}`;
      }
    }
    if (confidence === 'wysoka' && counted.length < threshold) confidence = 'niska';
    const proposal = {
      id: `trips:${oldKey}:replace`,
      register: 'trips',
      target: oldKey,
      field: 'status',
      action: 'replace',
      current: { status: 'aktywny', operator_trip_id: task },
      proposed: { status: 'zastąpiony', successor: ev.key, replaced_on: newDays[0] },
      change: confidence === 'tylko-człowiek' ? null : {
        key: oldKey,
        set: { status: 'zastąpiony', successor: ev.key, replaced_on: newDays[0] },
        add: {
          key: ev.key,
          operator_trip_id: task,
          block_id: brigade && brigadeValues.get(brigade).filter((d) => ev.days.get(d).countable).length >= threshold ? brigade : null,
          status: 'aktywny',
          successor: null,
          replaced_on: null,
          source: `dziennik obserwacji: ${counted.join(', ')}`,
          confirmations: counted.length,
          checked_at: counted.at(-1) ?? newDays.at(-1),
          note: `następca ${oldKey} (zmiana startu ${describeStart(oldStart)} → ${describeStart(ev.startSecs)})`,
        },
      },
      confidence,
      basis: { day_type: ev.dayType, threshold_days: threshold, number: task, new_key_days: newDays, counted_days: counted, old_key_days: oldDays, timetable: timetableNote, days },
      reason: `Numer przewoźnika ${task} z rejestru (klucz ${oldKey}) jeździ od ${newDays[0]} pod kluczem ${ev.key}, a stary klucz nie był obserwowany w tych dobach (6.6). ${timetableNote}.`,
    };
    proposals.push(proposal);
    replacements.push(proposal.id);
  }

  proposals.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byConfidence = Object.fromEntries(CONFIDENCE.map((c) => [c, proposals.filter((p) => p.confidence === c).length]));
  const both = [...passed.block_id].filter((k) => passed.operator_trip_id.has(k));
  const stats = {
    logs: logs.length,
    days: sortDates(new Set(logs.map((l) => l.service_date))),
    journeys: obs.journeys,
    vehicle_starts: obs.vehicleStarts,
    journeys_without_key: obs.unkeyed.length,
    keys_observed: obs.byKey.size,
    keys_in_register: obs.byKey.size - outside.length,
    keys_outside_register: outside.length,
    threshold_days: threshold,
    passed_threshold: {
      block_id: passed.block_id.size,
      operator_trip_id: passed.operator_trip_id.size,
      both: both.length,
      any: new Set([...passed.block_id, ...passed.operator_trip_id]).size,
    },
    already_in_register: confirmed,
    proposals: byConfidence,
    conflicts: conflicts.length,
    replacements: replacements.length,
    departures: { total: dep.total, first_stop: dep.exactCount, keys: dep.exact.size, keys_outside_register: departuresOutside.length, without_key: dep.unkeyable.length },
  };
  return {
    proposals,
    stats,
    conflicts,
    outside: outsideEntries,
    departures_outside: departuresOutside,
    anomalies: {
      binding_mismatch: obs.bindingMismatch,
      unkeyed: obs.unkeyed,
      multi_brigade: obs.multi.brigades,
      multi_task: obs.multi.tasks,
      multi_vehicle: obs.multi.vehicles,
      task_on_several_keys: obs.taskShared,
      day_type_mismatch: obs.dayTypeMismatch,
      departures_without_key: dep.unkeyable,
    },
  };
}
