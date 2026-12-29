// `calendar.txt` i `calendar_dates.txt` z rejestru kalendarza (SPEC 8.3, 7.2 reguła 8).
//
// Wszystko pochodzi z rejestru: stałe okno ważności (okno liczone od dnia budowy dawało nowe
// wydanie co noc), rozkład obowiązujący w każde święto (pole `timetable`, a nie „święto =
// niedziela” w kodzie, jak w pierwszej implementacji), przerwy w nauce i ferie (usługa szkolna
// jeździła w feedzie w ferie i w wakacje).
//
// Dzień ze skróconym kursowaniem (`from`, `until`) dzieli usługę swojego typu dnia na pory:
// `NIEDZIELA_PRZED_1400`, `NIEDZIELA`, `NIEDZIELA_OD_1900`. O porze decyduje odjazd z pierwszego
// słupka: kurs, który ruszył przed 19:00, dojeżdża do końca. Zwykłego dnia jeżdżą wszystkie pory.
//
// Wyjątki liczymy ze stanu: dla każdej daty i usługi porównujemy „jeździ według dni tygodnia”
// z „jeździ naprawdę”, a wiersz powstaje tylko przy różnicy. Stąd wprost reguła 8.3: wyjątek
// świąteczny nie dotyczy usługi, która w tym dniu tygodnia i tak nie jeździ, i żadna para
// (usługa, data) nie dostaje dwóch wierszy.
import { toCsv } from '../lib/csv.mjs';
import { compactDate, dateRange, weekday } from '../lib/time.mjs';
import { serviceFor } from '../registers/load.mjs';

export const CALENDAR_COLUMNS = ['service_id', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'start_date', 'end_date'];
export const CALENDAR_DATES_COLUMNS = ['service_id', 'date', 'exception_type'];

const secsOf = (hhmm) => Number(hhmm.slice(0, 2)) * 3600 + Number(hhmm.slice(3, 5)) * 60;

/** Godziny z rejestru, które dzielą kursy typu dnia na osobne usługi: `{from: […], until: […]}`. */
function partLimits(calendar, dayType) {
  const days = calendar.holidays.filter((h) => h.timetable === dayType);
  const sorted = (field) => [...new Set(days.map((h) => h[field]).filter(Boolean))].sort();
  return { from: sorted('from'), until: sorted('until') };
}

/**
 * Pora usługi dla startu kursu. `before` — kurs rusza przed tą godziną, `after` — o tej godzinie
 * albo później; `null` — bez ograniczenia. Nazwa jest częścią `service_id` w paczce.
 */
function partOf(service, limits, startSecs) {
  const before = limits.from.find((t) => startSecs < secsOf(t)) ?? null;
  const after = limits.until.findLast((t) => startSecs >= secsOf(t)) ?? null;
  const suffix = (before ? `_PRZED_${before.replace(':', '')}` : '') + (after ? `_OD_${after.replace(':', '')}` : '');
  return { ...service, id: service.id + suffix, base: service.id, before, after };
}

/** Usługi paczki: usługi rejestru podzielone na pory dnia, jeśli rejestr ma dni ze skróconym kursowaniem. */
export function packageServices(calendar) {
  return calendar.services.flatMap((s) => {
    const limits = partLimits(calendar, s.day_type);
    const starts = [...new Set([0, ...[...limits.from, ...limits.until].map(secsOf)])].sort((a, b) => a - b);
    const parts = new Map(starts.map((t) => partOf(s, limits, t)).map((p) => [p.id, p]));
    return [...parts.values()];
  });
}

/** Usługa kursu: typ dnia i szkolność (7.2 reguły 8 i 13) oraz pora startu z pierwszego słupka. */
export function serviceOfTrip(calendar, { dayType, school, startSecs }) {
  const service = serviceFor(calendar, dayType, school);
  return service && partOf(service, partLimits(calendar, dayType), startSecs);
}

/** Czy pora usługi mieści się w godzinach kursowania dnia szczególnego. */
function partRuns(service, { from, until }) {
  if (from && service.before && service.before <= from) return false;
  if (until && service.after && service.after >= until) return false;
  return true;
}

/** Dni bez nauki szkolnej: przerwy z rozporządzenia i ferie zimowe z rejestru. */
export function noSchoolDays(calendar) {
  const out = new Set();
  for (const p of [...calendar.school_breaks, ...calendar.winter_holidays]) {
    for (const d of dateRange(p.start, p.end)) out.add(d);
  }
  return out;
}

/**
 * Stan usług w dniu: `Map(service_id → {normal, active, why})`. `why` — skąd różnica
 * (`holiday`, `no_school`, `exception`), do raportu i testów.
 */
export function servicesOnDate(calendar, date, { holidays = new Map(calendar.holidays.map((h) => [h.date, h])), noSchool = noSchoolDays(calendar), exceptions = indexExceptions(calendar) } = {}) {
  const wd = weekday(date);
  const inWindow = date >= calendar.window.start && date <= calendar.window.end;
  const holiday = holidays.get(date) ?? null;
  const out = new Map();
  for (const s of packageServices(calendar)) {
    const normal = inWindow && s.weekdays.includes(wd);
    let active = normal;
    let why = null;
    if (!inWindow) {
      active = false;
    } else if (holiday) {
      // W święto jeździ rozkład z pola rejestru; w święto nie ma nauki, więc usługa szkolna stoi.
      active = s.day_type === holiday.timetable && !s.school_only && partRuns(s, holiday);
      why = active !== normal ? 'holiday' : null;
    } else if (s.school_only && noSchool.has(date)) {
      active = false;
      why = normal ? 'no_school' : null;
    }
    const ex = exceptions.get(`${date}|${s.base}`);
    if (ex && inWindow) {
      active = ex.type === 'add';
      why = active !== normal ? 'exception' : null;
    }
    out.set(s.id, { normal, active, why });
  }
  return out;
}

function indexExceptions(calendar) {
  return new Map(calendar.exceptions.map((e) => [`${e.date}|${e.service}`, e]));
}

/**
 * Typ dnia według rejestru kalendarza: typ usług aktywnych w dniu; `null` poza oknem albo gdy
 * aktywne usługi mają różne typy. Do porównania z kalendarzem przewoźnika (8.3).
 */
export function dayTypeOn(calendar, date) {
  const states = servicesOnDate(calendar, date);
  const types = new Set(packageServices(calendar).filter((s) => states.get(s.id).active).map((s) => s.day_type));
  return types.size === 1 ? [...types][0] : null;
}

/** Usługi aktywne w dniu — to samo, co wynika z `calendar.txt` + `calendar_dates.txt`. */
export function activeServices(calendar, date) {
  return new Set([...servicesOnDate(calendar, date)].filter(([, s]) => s.active).map(([id]) => id));
}

/**
 * @param {object} calendar  rejestr kalendarza
 * @param {{serviceIds?: string[]}} opts  usługi, które mają kursy (domyślnie wszystkie)
 * @returns {{calendar: object[], calendarDates: object[], stats: object}}
 */
export function buildCalendar(calendar, { serviceIds = null } = {}) {
  const wanted = serviceIds ? new Set(serviceIds) : null;
  const services = packageServices(calendar).filter((s) => !wanted || wanted.has(s.id));
  const start = compactDate(calendar.window.start);
  const end = compactDate(calendar.window.end);

  const calendarRows = [...services].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((s) => ({
    service_id: s.id,
    monday: s.weekdays.includes(1) ? 1 : 0,
    tuesday: s.weekdays.includes(2) ? 1 : 0,
    wednesday: s.weekdays.includes(3) ? 1 : 0,
    thursday: s.weekdays.includes(4) ? 1 : 0,
    friday: s.weekdays.includes(5) ? 1 : 0,
    saturday: s.weekdays.includes(6) ? 1 : 0,
    sunday: s.weekdays.includes(7) ? 1 : 0,
    start_date: start,
    end_date: end,
  }));

  const ctx = {
    holidays: new Map(calendar.holidays.map((h) => [h.date, h])),
    noSchool: noSchoolDays(calendar),
    exceptions: indexExceptions(calendar),
  };
  const rows = [];
  const stats = { holiday: 0, no_school: 0, exception: 0, holidays_in_window: 0, no_school_weekdays: 0 };
  for (const date of dateRange(calendar.window.start, calendar.window.end)) {
    if (ctx.holidays.has(date)) stats.holidays_in_window++;
    const state = servicesOnDate(calendar, date, ctx);
    if (!ctx.holidays.has(date) && ctx.noSchool.has(date) && weekday(date) <= 5) stats.no_school_weekdays++;
    for (const id of services.map((s) => s.id).sort()) {
      const s = state.get(id);
      if (s.active === s.normal) continue;
      rows.push({ service_id: id, date: compactDate(date), exception_type: s.active ? 1 : 2 });
      stats[s.why]++;
    }
  }
  // Kolejność jak w dotychczasowych wydaniach: data, potem usługa.
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.service_id < b.service_id ? -1 : a.service_id > b.service_id ? 1 : 0));
  return { calendar: calendarRows, calendarDates: rows, stats };
}

/** Pliki GTFS kalendarza. */
export function calendarFiles(calendar, opts) {
  const built = buildCalendar(calendar, opts);
  return {
    files: {
      'calendar.txt': toCsv(built.calendar, CALENDAR_COLUMNS),
      'calendar_dates.txt': toCsv(built.calendarDates, CALENDAR_DATES_COLUMNS),
    },
    ...built,
  };
}
