// Czas w strefie przewoźnika — niezależnie od strefy procesu (NF9, 13.1).
//
// Każda funkcja dostaje strefę jawnie. Nigdzie nie używamy `Date#getHours()` ani
// `new Date(rok, miesiąc, dzień)`: obie zależą od TZ procesu, a w pierwszej
// implementacji ta sama treść dawała inne bajty przy `TZ=UTC`.
//
// Pojęcia:
// - data `YYYY-MM-DD` — dzień kalendarzowy, bez strefy (arytmetyka na UTC);
// - czas doby obsługi — sekundy od „południa minus 12 h” danej daty (tak liczy GTFS),
//   może przekraczać 24 h (`24:30:00` = 00:30 następnego dnia kalendarzowego);
// - początek doby obsługi — z profilu przewoźnika (np. 03:00).

const formatters = new Map();

function formatter(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** Data `YYYY-MM-DD` i godzina ściennego zegara w strefie `tz` dla chwili `epochMs`. */
export function localParts(epochMs, tz) {
  const parts = {};
  for (const p of formatter(tz).formatToParts(new Date(epochMs))) parts[p.type] = p.value;
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, hour, minute, second, secOfDay: hour * 3600 + minute * 60 + second, weekday: weekday(date) };
}

/** Przesunięcie strefy w minutach na wschód od UTC w chwili `epochMs`. */
export function offsetMinutes(epochMs, tz) {
  const p = localParts(epochMs, tz);
  const asUtc = Date.UTC(...p.date.split('-').map((x, i) => (i === 1 ? Number(x) - 1 : Number(x))), p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(epochMs / 1000) * 1000) / 60000);
}

/** Północ UTC danej daty, w ms — do arytmetyki na datach. */
function utcMidnight(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date));
  if (!m) throw new RangeError(`Data ma postać YYYY-MM-DD: ${date}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/**
 * Chwila (ms) odpowiadająca godzinie ściennej `secOfDay` w dniu `date` w strefie `tz`.
 * `secOfDay` może przekraczać dobę. Przy zmianie czasu: godzina nieistniejąca
 * przesuwa się do przodu, podwójna — bierzemy wcześniejszą.
 */
export function localToEpochMs(date, secOfDay, tz) {
  const wall = utcMidnight(date) + secOfDay * 1000; // zegar ścienny zapisany jak UTC
  const before = offsetMinutes(wall - 12 * 3600000, tz);
  const after = offsetMinutes(wall + 12 * 3600000, tz);
  const valid = [...new Set([before, after])]
    .map((o) => wall - o * 60000)
    .filter((t) => offsetMinutes(t, tz) * 60000 === wall - t);
  if (valid.length) return Math.min(...valid);
  // Godzina w luce wiosennej: liczymy ją z przesunięciem sprzed zmiany, czyli „do przodu”.
  return wall - Math.min(before, after) * 60000;
}

/** `YYYY-MM-DD HH:MM:SS` (czas lokalny przewoźnika, bez strefy) → ms. */
export function parseLocalDateTime(text, tz) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(text ?? '').trim());
  if (!m) return null;
  return localToEpochMs(m[1], Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0), tz);
}

/** Punkt odniesienia doby obsługi w GTFS: „południe minus 12 h” (ms). */
export function serviceDayReferenceMs(date, tz) {
  return localToEpochMs(date, 12 * 3600, tz) - 12 * 3600 * 1000;
}

/** Chwila (ms) dla czasu doby obsługi `secs` w dobie `date`. */
export function serviceTimeToEpochMs(date, secs, tz) {
  return serviceDayReferenceMs(date, tz) + secs * 1000;
}

/** Czas doby obsługi `date` (sekundy) dla chwili `epochMs`. */
export function epochMsToServiceTime(date, epochMs, tz) {
  return Math.round((epochMs - serviceDayReferenceMs(date, tz)) / 1000);
}

/** Doba obsługi, do której należy chwila: przed `dayStartSecs` — doba poprzednia. */
export function serviceDayOf(epochMs, tz, dayStartSecs) {
  const p = localParts(epochMs, tz);
  return p.secOfDay < dayStartSecs ? addDays(p.date, -1) : p.date;
}

/**
 * Doba obsługi i start kursu w jej czasie z planowej godziny startu podanej przez pojazd (6.7).
 *
 * Godzinę ścienną przed początkiem doby obsługi zapisujemy jako ≥ 24 h (`00:30` → `24:30`).
 * Dobę wybieramy z dwóch kandydatów — doby kalendarzowej odczytu i poprzedniej — tę,
 * w której planowy start leży bliżej chwili odczytu.
 */
export function serviceDayForPlannedStart(readMs, startHms, tz, dayStartSecs) {
  const wall = parseHms(startHms);
  if (wall === null || wall >= 86400) return null;
  const startSecs = wall < dayStartSecs ? wall + 86400 : wall;
  const today = localParts(readMs, tz).date;
  let best = null;
  for (const date of [today, addDays(today, -1)]) {
    const distance = Math.abs(serviceTimeToEpochMs(date, startSecs, tz) - readMs);
    if (!best || distance < best.distance) best = { serviceDate: date, startSecs, distance };
  }
  return { serviceDate: best.serviceDate, startSecs: best.startSecs };
}

export function addDays(date, n) {
  return new Date(utcMidnight(date) + n * 86400000).toISOString().slice(0, 10);
}

/** Dzień tygodnia ISO: 1 = poniedziałek … 7 = niedziela. */
export function weekday(date) {
  const d = new Date(utcMidnight(date)).getUTCDay();
  return d === 0 ? 7 : d;
}

export function daysBetween(from, to) {
  return Math.round((utcMidnight(to) - utcMidnight(from)) / 86400000);
}

/** Wszystkie daty od `from` do `to` włącznie. */
export function dateRange(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** `HH:MM` albo `HH:MM:SS` (godziny mogą być ≥ 24) → sekundy; inaczej `null`. */
export function parseHms(text) {
  const m = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(String(text ?? '').trim());
  if (!m || Number(m[2]) > 59 || Number(m[3] ?? 0) > 59) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
}

/** Sekundy → `HH:MM:SS` (godziny ≥ 24 zostają, jak w GTFS). */
export function formatHms(secs) {
  const s = Math.round(secs);
  return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
}

/** Sekundy → `HH:MM`. */
export function formatHm(secs) {
  return formatHms(secs).slice(0, 5);
}

/** `YYYY-MM-DD` ↔ `YYYYMMDD` (GTFS). */
export const compactDate = (date) => String(date).replaceAll('-', '');
export const expandDate = (yyyymmdd) => {
  const s = String(yyyymmdd);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
};

/** ISO 8601 z przesunięciem strefy przewoźnika, np. `2026-12-08T16:10:10+01:00`. */
export function isoLocal(epochMs, tz) {
  const p = localParts(epochMs, tz);
  const off = offsetMinutes(epochMs, tz);
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return `${p.date}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${sign}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

/** Czas trwania w sekundach → ISO 8601 (`PT2M5S`, `-PT30S`), jak w SIRI. */
export function isoDuration(secs) {
  const s = Math.round(secs);
  const a = Math.abs(s);
  const h = Math.floor(a / 3600);
  const m = Math.floor((a % 3600) / 60);
  const r = a % 60;
  const body = `${h ? `${h}H` : ''}${m ? `${m}M` : ''}${r || (!h && !m) ? `${r}S` : ''}`;
  return `${s < 0 ? '-' : ''}PT${body}`;
}
