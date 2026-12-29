// Wiązanie pojazdu z kursem (SPEC 6.7) — każdy punkt tej sekcji był w pierwszej
// implementacji źródłem błędu (N19), dlatego kod idzie za nią punkt po punkcie:
//
// - doba obsługi i start: planowy start pojazdu zamieniamy na czas doby obsługi
//   (`serviceDayForPlannedStart`: `00:30` → `24:30`, doba bliższa chwili odczytu);
// - typ dnia: z kalendarza przewoźnika, a dla doby, której w nim nie ma — z wydania;
//   rozbieżność obu zrywa poziom 2 dla wszystkich kursów tej doby;
// - każdy poziom wymaga kursu z usługą aktywną w dobie obsługi w bieżącym wydaniu;
// - poziom 1: numer zadania i typ dnia wskazują **dokładnie jeden** klucz `aktywny`
//   w migawce kursów, a jego linia zgadza się z linią pojazdu;
// - poziom 2: klucz liczony `makeKey` z danych pojazdu, musi istnieć w wydaniu;
// - poziom 3: wyłącznie jednoznaczny — ta sama linia i kierunek, start różny najwyżej
//   o `approx_match_s`, następny słupek pojazdu leży na kursie; zero albo kilku kandydatów
//   to brak wiązania (żadnej punktacji ani rozstrzygania remisów);
// - jedno wykonanie (klucz + data obsługi) — jeden pojazd: kurs zostaje przy nowszym
//   odczycie, drugi pojazd zostaje bez wiązania, konflikt jest liczony;
// - pojazd w służbie ma linię, wariant i numer zadania; pozostałe nie trafiają do kanałów.
//
// Wynik nie zależy od chwili bieżącej (poza wskaźnikiem rozbieżności kalendarza doby bieżącej),
// więc archiwum RT i dziennik obserwacji odtwarzają się z archiwum surowego co do bajtu.
import { makeKey, KeyError, parseKey } from '../key.mjs';
import { serviceDayForPlannedStart, serviceDayOf, serviceDayReferenceMs, formatHms } from '../lib/time.mjs';
import { keyLine } from './schedule.mjs';

export const ACTIVE = 'aktywny';

/** Kolejność pojazdów w kanałach: po numerze bocznym, liczbowo. */
export const bySide = (a, b) => String(a).localeCompare(String(b), 'pl', { numeric: true });

const registerIndexes = new WeakMap();

/**
 * Indeks migawki kursów: numer przewoźnika → wpisy `aktywny` (6.6: przejście numer → klucz
 * zwraca wyłącznie klucz aktywny). Klucze są sprawdzone schematem rejestru przy odczycie.
 */
function registerIndex(tripRegister) {
  if (!tripRegister) return new Map();
  let idx = registerIndexes.get(tripRegister);
  if (idx) return idx;
  idx = new Map();
  for (const entry of tripRegister.values()) {
    if (entry.status !== ACTIVE || entry.operator_trip_id === null || entry.operator_trip_id === undefined || entry.operator_trip_id === '') continue;
    const parsed = parseKey(entry.key);
    const id = String(entry.operator_trip_id);
    if (!idx.has(id)) idx.set(id, []);
    idx.get(id).push({ key: entry.key, dayType: parsed.dayType, line: parsed.line });
  }
  registerIndexes.set(tripRegister, idx);
  return idx;
}

/**
 * Typ dnia doby po stronie danych bieżących (6.7) i rozbieżność z wydaniem.
 * @returns {{carrier: string|null, release: string|null, dayType: string|null, mismatch: boolean}}
 */
export function dayTypeFor(date, schedule, carrierCalendar) {
  const carrier = carrierCalendar?.days?.[date] ?? null;
  const release = schedule ? schedule.dayTypeOf(date) : null;
  return { carrier, release, dayType: carrier ?? release, mismatch: Boolean(carrier && release && carrier !== release) };
}

/**
 * Pojazdy w służbie z czasem odczytu, po jednym na numer boczny (nowszy odczyt wygrywa) —
 * identyfikator encji jest stały dla pojazdu i unikalny w wiadomości (11.6).
 */
export function vehiclesInService(vehicles) {
  const bySideMap = new Map();
  for (const v of vehicles ?? []) {
    if (!v?.inService || !v.side || v.readMs === null || v.readMs === undefined) continue;
    const prev = bySideMap.get(v.side);
    if (!prev || v.readMs > prev.readMs) bySideMap.set(v.side, v);
  }
  return [...bySideMap.values()].sort((a, b) => bySide(a.side, b.side));
}

/**
 * Wizyta następnego słupka pojazdu na związanym kursie (11.3) albo `null`. Słupek
 * powtórzony w kursie (pętla) — wizyta, której godzina rozkładowa jest najbliższa położeniu
 * pojazdu według rozkładu (chwila odczytu minus odchyłka).
 */
export function nextStopOf({ vehicle, binding }, profile) {
  if (binding.level === null || !vehicle.nextStopId) return null;
  const hits = binding.trip.stopSeqs.get(vehicle.nextStopId);
  if (!hits?.length) return null;
  if (hits.length === 1) return hits[0];
  const scheduleSecs = (vehicle.readMs - (vehicle.delaySec ?? 0) * 1000 - serviceDayReferenceMs(binding.serviceDate, profile.tz)) / 1000;
  return hits.reduce((best, s) => (Math.abs(s.dep - scheduleSecs) < Math.abs(best.dep - scheduleSecs) ? s : best));
}

function unbound(base, reason) {
  return { ...base, level: null, tripId: null, trip: null, startTime: null, reason };
}

/**
 * @param {object} p
 * @param {object[]} p.vehicles      pojazdy z parsera adaptera (CONTRACTS 6)
 * @param {object|null} p.schedule   `loadSchedule(...)`
 * @param {Map|null} p.tripRegister  `registers.trips` (klucz → wpis)
 * @param {{days: object}|null} p.carrierCalendar
 * @param {number} p.nowMs           chwila bieżąca — tylko do wskaźnika rozbieżności kalendarza doby bieżącej
 * @param {object} p.profile
 * @returns {{ vehicles: {vehicle: object, binding: object}[], conflicts: object[], calendar: object }}
 */
export function bindVehicles({ vehicles, schedule, tripRegister, carrierCalendar, nowMs, profile }) {
  const { tz, dayStartSecs } = profile;
  const scheme = profile.key.scheme;
  const approxS = profile.thresholds.approx_match_s;
  const byTask = registerIndex(tripRegister);
  const dayTypes = new Map();
  const dayTypeOn = (date) => {
    if (!dayTypes.has(date)) dayTypes.set(date, dayTypeFor(date, schedule, carrierCalendar));
    return dayTypes.get(date);
  };

  const results = vehiclesInService(vehicles).map((vehicle) => {
    const line = vehicle.line === null || vehicle.line === undefined ? null : keyLine(vehicle.line);
    const sd = vehicle.plannedStart ? serviceDayForPlannedStart(vehicle.readMs, vehicle.plannedStart, tz, dayStartSecs) : null;
    const base = {
      serviceDate: sd?.serviceDate ?? serviceDayOf(vehicle.readMs, tz, dayStartSecs),
      startSecs: sd?.startSecs ?? null,
      plannedStart: sd ? formatHms(sd.startSecs) : null,
      dayType: null,
      attempts: {},
    };
    // Bez planowego startu nie ma doby obsługi według 6.7 — nie zgadujemy jej.
    if (!sd) return { vehicle, binding: unbound(base, 'no_start') };
    const day = dayTypeOn(base.serviceDate);
    base.dayType = day.dayType;
    if (!schedule) return { vehicle, binding: unbound(base, 'no_release') };
    const active = schedule.servicesOn(base.serviceDate);
    const bound = (level, trip, reason) => ({ ...base, level, tripId: trip.trip_id, trip, startTime: formatHms(trip.start), reason });

    // Poziom 1: numer zadania → numer kursu w migawce kursów → klucz.
    if (vehicle.task && day.dayType) {
      const cands = (byTask.get(String(vehicle.task)) ?? []).filter((c) => c.dayType === day.dayType);
      if (cands.length === 1) {
        const trip = schedule.trips.get(cands[0].key);
        if (cands[0].line !== line) base.attempts[1] = 'line_mismatch';
        else if (!trip) base.attempts[1] = 'not_in_release';
        else if (!active.has(trip.service_id)) base.attempts[1] = 'service_inactive';
        else return { vehicle, binding: bound(1, trip, 'task') };
      } else base.attempts[1] = cands.length ? 'ambiguous' : 'not_found';
    } else base.attempts[1] = vehicle.task ? 'no_day_type' : 'no_task';

    // Poziom 2: klucz policzony tą samą funkcją co w rozkładzie.
    if (day.mismatch) base.attempts[2] = 'calendar_mismatch';
    else if (!day.dayType) base.attempts[2] = 'no_day_type';
    else {
      let key = null;
      try {
        key = makeKey({ scheme, dayType: day.dayType, line, variantNo: vehicle.variantNo, direction: vehicle.direction, startSecs: base.startSecs });
      } catch (e) {
        if (!(e instanceof KeyError)) throw e;
        base.attempts[2] = 'bad_key'; // wariant spoza formatu z profilu — zapisane w próbach wiązania
      }
      if (key) {
        const trip = schedule.trips.get(key);
        if (!trip) base.attempts[2] = 'not_in_release';
        else if (!active.has(trip.service_id)) base.attempts[2] = 'service_inactive';
        else return { vehicle, binding: bound(2, trip, 'key') };
      }
    }

    // Poziom 3: dopasowanie przybliżone — wyłącznie jednoznaczne. Kursy z wariantem własnym
    // (32–63) wiążą się tylko przez numer zadania (6.4), więc nie są kandydatami.
    if (vehicle.direction !== 0 && vehicle.direction !== 1) base.attempts[3] = 'no_direction';
    else if (!vehicle.nextStopId) base.attempts[3] = 'no_next_stop';
    else {
      const cands = (schedule.byLineDir.get(`${line}|${vehicle.direction}`) ?? []).filter((t) => !t.key.ownVariant
        && Math.abs(t.start - base.startSecs) <= approxS
        && active.has(t.service_id)
        && t.stopSeqs.has(vehicle.nextStopId));
      if (cands.length === 1) return { vehicle, binding: bound(3, cands[0], 'approx') };
      base.attempts[3] = cands.length ? 'ambiguous' : 'none';
    }
    return { vehicle, binding: unbound(base, 'no_match') };
  });

  // Jedno wykonanie — jeden pojazd.
  const byExecution = new Map();
  for (const r of results) {
    if (r.binding.level === null) continue;
    const k = `${r.binding.tripId}|${r.binding.serviceDate}`;
    if (!byExecution.has(k)) byExecution.set(k, []);
    byExecution.get(k).push(r);
  }
  const conflicts = [];
  for (const group of byExecution.values()) {
    if (group.length < 2) continue;
    const newest = Math.max(...group.map((r) => r.vehicle.readMs));
    const winners = group.filter((r) => r.vehicle.readMs === newest);
    // Remis czasu odczytu: reguła mówi „nowszy odczyt” — przy równych nie zgadujemy, kurs zostaje bez pojazdu.
    const winner = winners.length === 1 ? winners[0] : null;
    const losers = group.filter((r) => r !== winner);
    conflicts.push({
      tripId: group[0].binding.tripId,
      serviceDate: group[0].binding.serviceDate,
      winner: winner?.vehicle.side ?? null,
      losers: losers.map((r) => r.vehicle.side).sort(bySide),
    });
    for (const r of losers) {
      r.binding = { ...unbound(r.binding, 'conflict'), attempts: { ...r.binding.attempts, conflict: r.binding.tripId } };
    }
  }

  const current = serviceDayOf(nowMs, tz, dayStartSecs);
  return { vehicles: results, conflicts, calendar: { date: current, ...dayTypeFor(current, schedule, carrierCalendar) } };
}
