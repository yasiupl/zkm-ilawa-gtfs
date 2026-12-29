// Adapter systemu tablic przystankowych — parser zapisanych odpowiedzi (4.2, CONTRACTS §6).
//
// Funkcje czyste: wejście to odpowiedź źródła (wartość JSON, tak jak leży w archiwum) i profil
// przewoźnika; wyjście — jedna postać danych. Wszystko, co specyficzne dla przewoźnika (pusta
// wartość, format słupka, wzorzec wariantu, strefa, postać numeru bocznego, próg odchyłki,
// normalizacja nazw), pochodzi z profilu — w kodzie nie ma wartości przewoźnika, także domyślnych.
// Nazwy pól (`vehicle_side_number`, `correction`…) są nazwami systemu tablic, nie przewoźnika.
//
// Parsery nigdy nie rzucają na złej treści: odpowiedź o nieznanym kształcie daje pustą listę,
// a nie wyjątek w serwerze. Rzucają tylko na profilu bez opisu tego źródła (błąd konfiguracji).
//
// Właściwości źródła sprawdzone na archiwum strumienia 8.12.2026 (5747 ramek z treścią,
// 36 182 wpisy pojazdów; polecenie pomiaru w `measure.mjs`):
// - `correction` dodatnia = spóźnienie, ta sama konwencja co `delay` w GTFS-RT. Dowód: odczyty,
//   w których pojazd na pewno jest spóźniony (chwila odczytu ≥ 180 s po planowym przyjeździe na
//   następny słupek), mają `correction > 0` w 3700 z 3700 przypadków; na pewno przed czasem
//   (≥ 180 s przed planowym odjazdem z poprzedniego) — `correction < 0` w 2673 z 2673;
// - `last_time` to czas lokalny przewoźnika bez strefy: wiek odczytu w chwili pobrania ma wtedy
//   zakres 0…124 s, a czytany jako UTC wyszedłby ujemny (−3600 s);
// - pojazd bez kursu ma `correction: 0` (7684 z 7684 takich wpisów) — to wypełniacz, nie pomiar;
// - pozycja `(0, 0)` (39 wpisów, wszystkie bez kursu) to brak fiksu, nie punkt;
// - `course_symbol` jest równy `task_number` w 36 182 z 36 182 wpisów;
// - `departures/nearest` dopełnia odpowiedź pustymi wierszami (wszystkie pola `null`, 16 013
//   wierszy) — to nie odjazdy; `departures/date` takich nie ma;
// - `real_time` bywa chwilą odpowiedzi także bez „<<<” (2 z 6958 odjazdów z `_real`, 3 h po
//   planowej godzinie) — odcina je próg `max_delay_s`.
import { formatHms, localToEpochMs, parseHms } from '../../lib/time.mjs';
import { canonicalJson, shortHash } from '../../lib/hash.mjs';

/** Identyfikator źródła w archiwum i w metrykach. */
export const SOURCE = 'epasazer';

const squash = (s) => String(s).replace(/\s+/g, ' ').trim();
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

const compiled = new WeakMap();

/** Opis źródła z profilu; brak opisu to błąd konfiguracji, nie pusta odpowiedź. */
export function sourceProfile(profile) {
  const src = profile?.sources?.[SOURCE];
  if (!src) throw new TypeError(`Profil ${profile?.slug ?? '(bez slug)'} nie opisuje systemu tablic (sources.${SOURCE})`);
  return src;
}

/** Wyrażenia z profilu kompilujemy raz na profil — parser pojazdów biegnie co kilka sekund. */
function compile(profile) {
  let c = compiled.get(profile);
  if (c) return c;
  const src = sourceProfile(profile);
  // `empty_values` nie ma jeszcze w schemacie profilu (pytanie w .praca/pytania-ZRODLA.md):
  // pole `direction` ma własny wypełniacz „- brak -”. Czytamy je, gdy profil je poda.
  const empties = [src.empty_value, ...(Array.isArray(src.empty_values) ? src.empty_values : [])]
    .filter((x) => typeof x === 'string');
  c = {
    tz: profile.tz ?? profile.agency?.timezone,
    lang: profile.agency?.lang ?? null,
    empties: new Set(empties.map(squash)),
    stopRe: new RegExp(src.stop_id.pattern, 'u'),
    stopFormat: src.stop_id.format,
    variantRe: new RegExp(src.variant_id.pattern, 'u'),
    maxDelay: src.max_delay_s,
    sideMode: profile.vehicles?.side_number ?? 'as_is',
    publishPlates: profile.vehicles?.publish_plates === true,
    strip: (profile.names?.strip ?? []).map((p) => new RegExp(p, 'u')),
    replace: (profile.names?.replace ?? []).map((r) => ({ re: new RegExp(r.pattern, 'gu'), with: r.with })),
    dayTypes: new Set(profile.day_types ?? []),
    bbox: profile.bbox ?? null,
  };
  compiled.set(profile, c);
  return c;
}

/** Wartość napisowa albo `null`, gdy źródło podało pustą wartość z profilu (np. „ - ”). */
function text(value, c) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value !== 'string') return null;
  const s = squash(value);
  return s === '' || c.empties.has(s) ? null : s;
}

const toNumber = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
};

/** Czy wartość jest pustą wartością źródła (z profilu). */
export const isEmptyValue = (value, profile) => text(value, compile(profile)) === null;

/** Nazwa słupka albo celu według reguł normalizacji z profilu (przedrostek miejscowości, „O2” → „02”). */
export function normalizeName(raw, profile) {
  return nameOf(raw, compile(profile));
}

function nameOf(raw, c) {
  let s = text(raw, c);
  if (s === null) return null;
  for (const re of c.strip) s = s.replace(re, '');
  for (const r of c.replace) s = s.replace(r.re, r.with);
  s = squash(s);
  return s || null;
}

/** Identyfikator słupka w postaci kanonicznej z profilu: `00501` → `005-01`; postać kanoniczna zostaje. */
export function canonicalStopId(raw, profile) {
  return stopOf(raw, compile(profile));
}

function stopOf(raw, c) {
  const s = text(raw, c);
  if (s === null) return null;
  if (c.stopRe.test(s)) return s.replace(c.stopRe, c.stopFormat);
  // Postać już kanoniczna (`005-01`) — po zdjęciu separatorów pasuje do wzorca źródła.
  const compact = s.replace(/[^\p{L}\p{N}]/gu, '');
  if (compact !== s && c.stopRe.test(compact)) return compact.replace(c.stopRe, c.stopFormat);
  return s; // nieznana postać: bez zgadywania, odbiorca jej nie znajdzie w rejestrze
}

/** Numer boczny w postaci kanonicznej z profilu: „015” i „15” to ten sam pojazd (4.2, 11.3). */
export function canonicalSide(raw, profile) {
  return sideOf(raw, compile(profile));
}

function sideOf(raw, c) {
  const s = text(raw, c);
  if (s === null) return null;
  if (c.sideMode === 'strip_leading_zeros' && /^\d+$/.test(s)) return s.replace(/^0+(?=\d)/, '');
  return s;
}

/**
 * Identyfikator wariantu według wzorca z profilu (grupy `line`, `variant`, `direction`).
 * Identyfikator, który nie pasuje, zostaje (`recognized: false`) — bez numeru i kierunku.
 */
export function parseVariantId(raw, profile) {
  return variantOf(raw, compile(profile));
}

function variantOf(raw, c) {
  const id = text(raw, c);
  if (id === null) return null;
  const g = c.variantRe.exec(id)?.groups;
  if (!g) return { id, line: null, variantNo: null, direction: null, recognized: false };
  const variantNo = Number(g.variant);
  const direction = Number(g.direction);
  return {
    id,
    line: g.line ?? null,
    variantNo: Number.isInteger(variantNo) ? variantNo : null,
    direction: direction === 0 || direction === 1 ? direction : null,
    recognized: true,
  };
}

/** Oznaczenie linii z pola z opisem linii („3 - Nowa Wieś - >Długa || …” → „3”). */
function lineOf(raw, c) {
  const s = text(raw, c);
  if (s === null) return null;
  const m = /^(\S+?)\s+-(?:\s|$)/u.exec(s);
  if (m) return m[1];
  return /^\S+$/u.test(s) ? s : null;
}

/** Godzina `H:MM[:SS]` → `HH:MM:SS` (godziny ≥ 24 zostają). */
function clockOf(raw, c) {
  const s = text(raw, c);
  if (s === null) return null;
  const secs = parseHms(s);
  return secs === null ? null : formatHms(secs);
}

/**
 * Chwila z pola czasu źródła. Napis bez strefy to czas lokalny przewoźnika (tak podaje go system
 * tablic); ułamki sekund odcinamy. Liczba — sekundy albo milisekundy epoki.
 */
export function parseSourceTime(raw, profile) {
  return timeOf(raw, compile(profile));
}

function timeOf(raw, c) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    if (raw > 1e11) return Math.round(raw);
    if (raw > 1e8) return Math.round(raw * 1000);
    return null;
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d/.test(s) && /(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = Date.parse(s.replace(' ', 'T'));
    return Number.isFinite(t) ? t : null;
  }
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?)?$/.exec(s);
  if (!m) return null;
  if (m[2] === undefined) return localToEpochMs(m[1], 0, c.tz);
  if (Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[4] ?? 0) > 59) return null;
  return localToEpochMs(m[1], Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0), c.tz);
}

function positionOf(raw) {
  const p = isObject(raw.position) ? raw.position : raw;
  const lat = toNumber(p.lat);
  const lon = toNumber(p.lon ?? p.lng);
  // (0, 0) to brak fiksu odbiornika, nie punkt na mapie.
  if (lat === null || lon === null || (lat === 0 && lon === 0)) return { lat: null, lon: null };
  return { lat, lon };
}

/**
 * Pierwsza implementacja zapisywała nieudaną odpowiedź strumienia jako treść
 * `{blad: <status>, tresc: <początek>}`; czytnik archiwum oddaje ją jako udaną (zgłoszone
 * w pytaniach). Zwraca `{status, head}` dla takiej treści, inaczej `null`.
 */
export function legacyErrorOf(body) {
  if (!isObject(body) || !('blad' in body)) return null;
  if (!Object.keys(body).every((k) => k === 'blad' || k === 'tresc')) return null;
  return { status: typeof body.blad === 'number' ? body.blad : null, error: String(body.blad), head: typeof body.tresc === 'string' ? body.tresc : null };
}

// ── pojazdy ─────────────────────────────────────────────────────────────────────────────

function vehicleOf(raw, c) {
  const variant = variantOf(raw.line_variant_id, c);
  const line = variant?.line ?? lineOf(raw.line_number, c);
  const task = text(raw.task_number, c) ?? text(raw.course_symbol, c);
  const plannedStart = clockOf(raw.start_course, c);
  const correction = toNumber(raw.correction);
  let delaySec = null;
  let delayRejected = false;
  // Odchyłka ma sens tylko przy kursie; bez kursu źródło wstawia 0.
  if (plannedStart !== null && correction !== null) {
    if (Math.abs(correction) > c.maxDelay) delayRejected = true; // błąd danych, nie 13 h spóźnienia (4.2)
    else delaySec = Math.round(correction);
  }
  const { lat, lon } = positionOf(raw);
  return {
    side: sideOf(raw.vehicle_side_number, c),
    sideRaw: text(raw.vehicle_side_number, c),
    plate: c.publishPlates ? text(raw.registration_number, c) : null,
    line,
    variantId: variant?.id ?? null,
    variantNo: variant?.variantNo ?? null,
    direction: variant?.direction ?? null,
    task,
    brigade: text(raw.brigade_number, c),
    plannedStart,
    plannedEnd: clockOf(raw.end_course, c),
    delaySec,
    delayRejected,
    lat,
    lon,
    nextStopId: stopOf(raw.next_stop_id, c),
    // Pole `direction` źródła to cel kursu (napis na czole), nie azymut — azymutu ani prędkości
    // (`speed`, jednostka nieustalona) nie publikujemy (4.2), więc parser ich nie oddaje.
    destination: nameOf(raw.direction, c),
    readMs: timeOf(raw.last_time, c),
    // 6.7: pojazd w służbie ma linię, wariant i numer zadania.
    inService: Boolean(line && variant && task),
  };
}

/**
 * Odpowiedź `moving_vehicles` → lista pojazdów (CONTRACTS §6). Ten sam pojazd pod dwiema
 * postaciami numeru („015” i „15”) w jednej odpowiedzi to jeden pojazd — zostaje nowszy odczyt,
 * bo identyfikator encji w kanale musi być unikalny (11.6).
 */
export function parseVehicles(body, profile) {
  const c = compile(profile);
  if (!Array.isArray(body)) return [];
  const out = [];
  const index = new Map(); // numer kanoniczny → pozycja w `out`
  for (const raw of body) {
    if (!isObject(raw)) continue;
    const v = vehicleOf(raw, c);
    if (v.side === null) {
      out.push(v);
      continue;
    }
    const at = index.get(v.side);
    if (at === undefined) {
      index.set(v.side, out.length);
      out.push(v);
    } else if (v.readMs !== null && (out[at].readMs === null || v.readMs > out[at].readMs)) {
      out[at] = v;
    }
  }
  return out;
}

// ── komunikaty ──────────────────────────────────────────────────────────────────────────
//
// Kształt `msgs` jest nieustalony: w całym archiwum 7–8.12.2026 odpowiedź była pustą tablicą.
// Parser przyjmuje kilka postaci (tablica, obiekt z tablicą, pojedynczy komunikat, napis),
// szuka tekstu w typowych nazwach pól i nigdy nie rzuca. Komunikat bez tekstu pomijamy.

const TEXT_FIELDS = ['content', 'text', 'message', 'msg', 'description', 'body', 'tresc', 'value'];
const TITLE_FIELDS = ['title', 'subject', 'header', 'name', 'tytul'];
const ID_FIELDS = ['id', 'msg_id', 'message_id', 'uuid', 'guid'];
const START_FIELDS = ['date_from', 'valid_from', 'start_date', 'start_time', 'start', 'from', 'begin', 'data_od', 'od'];
const END_FIELDS = ['date_until', 'date_to', 'valid_until', 'valid_to', 'end_date', 'end_time', 'end', 'to', 'until', 'data_do', 'do'];
const LINE_FIELDS = ['lines', 'line_ids', 'line_id', 'line', 'line_variant_id', 'linie'];
const STOP_FIELDS = ['stops', 'stop_points', 'stop_point_ids', 'stop_point_id', 'stop_ids', 'stop_id', 'przystanki'];

function messageItems(body) {
  if (Array.isArray(body)) return body;
  if (typeof body === 'string') return body.trim() ? [body] : [];
  if (!isObject(body) || legacyErrorOf(body)) return [];
  for (const v of Object.values(body)) if (Array.isArray(v)) return v;
  return [...TEXT_FIELDS, ...TITLE_FIELDS].some((f) => typeof body[f] === 'string') ? [body] : [];
}

function firstText(item, fields, c) {
  for (const f of fields) {
    const v = item[f];
    if (isObject(v)) {
      const t = text(v[c.lang] ?? v.text ?? Object.values(v).find((x) => typeof x === 'string'), c);
      if (t) return t;
    } else {
      const t = typeof v === 'string' ? text(v, c) : null;
      if (t) return t;
    }
  }
  return null;
}

// Napis z wieloma wartościami dzielimy tylko po przecinku i średniku — „||” rozdziela kierunki
// w opisie jednej linii („3 - Nowa Wieś - >Długa || Długa - >Nowa Wieś”).
const listOf = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : v === undefined || v === null ? [] : [v]);

function messageLines(item, c) {
  const out = new Set();
  for (const f of LINE_FIELDS) {
    for (const el of listOf(item[f])) {
      const raw = isObject(el) ? (el.symbol ?? el.displ_name ?? el.id ?? el.line_id) : el;
      const variant = variantOf(raw, c);
      const line = variant?.recognized ? variant.line : lineOf(raw, c);
      if (line) out.add(line);
    }
  }
  return [...out].sort();
}

function messageStops(item, c) {
  const out = new Set();
  for (const f of STOP_FIELDS) {
    for (const el of listOf(item[f])) {
      const id = stopOf(isObject(el) ? (el.id ?? el.symbol ?? el.stop_point_id) : el, c);
      if (id) out.add(id);
    }
  }
  return [...out].sort();
}

function messageOf(item, c) {
  if (typeof item === 'string') {
    const t = text(item, c);
    return t ? { id: `m-${shortHash(t)}`, text: t, title: null, lang: c.lang, start_ms: null, end_ms: null, lines: [], stops: [] } : null;
  }
  if (!isObject(item)) return null;
  const title = firstText(item, TITLE_FIELDS, c);
  const body = firstText(item, TEXT_FIELDS, c);
  if (!body && !title) return null;
  const idRaw = ID_FIELDS.map((f) => item[f]).find((v) => (typeof v === 'string' && v.trim()) || typeof v === 'number');
  const firstTime = (fields) => {
    for (const f of fields) {
      const t = timeOf(item[f], c);
      if (t !== null) return t;
    }
    return null;
  };
  return {
    // Identyfikator stały między ramkami — encja alertu w kanale nie może skakać (11.6).
    id: idRaw !== undefined ? String(idRaw).trim() : `m-${shortHash(canonicalJson(item))}`,
    text: body ?? title,
    title: body ? title : null,
    lang: text(item.lang ?? item.language, c) ?? c.lang,
    start_ms: firstTime(START_FIELDS),
    end_ms: firstTime(END_FIELDS),
    lines: messageLines(item, c),
    stops: messageStops(item, c),
  };
}

/** Odpowiedź `msgs` → `[{id, text, title, lang, start_ms, end_ms, lines, stops}]`. */
export function parseMessages(body, profile) {
  const c = compile(profile);
  const out = [];
  const seen = new Set();
  for (const item of messageItems(body)) {
    const m = messageOf(item, c);
    if (!m || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

// ── odjazdy ─────────────────────────────────────────────────────────────────────────────

/**
 * Jeden odjazd (`departures/date`, `departures/nearest`). Odjazd zrealizowany („<<<”, `departed`)
 * ma w `real_time` chwilę odpowiedzi zamiast czasu rzeczywistego — stąd dawne „13 h opóźnienia”
 * (4.2) — więc czasu rzeczywistego wtedy nie oddajemy; odchyłka ponad próg z profilu też odpada.
 */
function departureOf(raw, c, date) {
  const variant = variantOf(raw.line_variant_id, c);
  const time = clockOf(raw.dep_time, c);
  const shown = typeof raw.time_as_string === 'string' ? raw.time_as_string.trim() : '';
  const departed = raw.departed === true || shown.startsWith('<<');
  let realMs = null;
  let delaySec = null;
  let delayRejected = false;
  if (!departed && raw._real === true) {
    const real = timeOf(raw.real_time, c);
    const secs = time === null ? null : parseHms(time);
    const day = date ?? (typeof raw.real_time === 'string' ? raw.real_time.trim().slice(0, 10) : null);
    if (real !== null && secs !== null && /^\d{4}-\d{2}-\d{2}$/.test(day ?? '')) {
      const planned = localToEpochMs(day, secs, c.tz);
      const delay = Math.round((real - planned) / 1000);
      if (Math.abs(delay) > c.maxDelay) delayRejected = true;
      else {
        realMs = real;
        delaySec = delay;
      }
    }
  }
  return {
    stopId: stopOf(raw.stop_point_id, c),
    line: variant?.line ?? lineOf(raw.line_name, c),
    variantId: variant?.id ?? null,
    variantNo: variant?.variantNo ?? null,
    direction: variant?.direction ?? null,
    operatorTripId: text(raw.course_id, c),
    time,
    dayType: text(raw.day_type_id, c),
    destination: nameOf(raw.direction, c),
    departed,
    realMs,
    delaySec,
    delayRejected,
  };
}

/**
 * Odpowiedź `departures/date/{c}/{słupek}/{RRRRMMDD}` → `{dayType, dayTypes, departures}`.
 * `dayType` — typ dnia całej odpowiedzi, gdy jest jeden; sprzeczne wpisy albo pusta odpowiedź
 * dają `null` (wszystkie wartości w `dayTypes`, do raportu). Odjazd bez słupka albo godziny
 * nie trafia do `departures`, ale jego typ dnia się liczy.
 * @param {{date?: string}} [opts] doba zapytania `YYYY-MM-DD` — do odchyłki czasu rzeczywistego
 */
export function parseDeparturesDate(body, profile, { date = null } = {}) {
  const c = compile(profile);
  const dayTypes = new Set();
  const departures = [];
  let skipped = 0;
  for (const raw of Array.isArray(body) ? body : []) {
    if (!isObject(raw)) continue;
    const d = departureOf(raw, c, date);
    if (d.dayType) dayTypes.add(d.dayType);
    if (d.stopId === null || d.time === null) {
      skipped++;
      continue;
    }
    departures.push(d);
  }
  const list = [...dayTypes].sort();
  return { dayType: list.length === 1 ? list[0] : null, dayTypes: list, departures, skipped };
}

// ── rejestry systemu tablic (dla uzgadniacza) ──────────────────────────────────────────────

const objects = (body) => (Array.isArray(body) ? body.filter(isObject) : []);

/** `stop_points/{c}` i `stop_points/{c}/by_variant/{w}` → słupki w kolejności odpowiedzi. */
export function parseStopPoints(body, profile) {
  const c = compile(profile);
  return objects(body).map((raw) => {
    const idRaw = text(raw.id, c) ?? text(raw.symbol, c);
    const { lat, lon } = positionOf(raw);
    const b = c.bbox;
    return {
      id: stopOf(idRaw, c),
      idRaw,
      name: nameOf(raw.name ?? raw.displ_name, c),
      nameRaw: text(raw.name ?? raw.displ_name, c),
      lat,
      lon,
      // Prostokąt z profilu jest bezpiecznikiem dla słupka spoza zasiewu (8.1); system tablic
      // potrafi pomylić się o 33 km.
      inBbox: b && lat !== null ? lat >= b.min_lat && lat <= b.max_lat && lon >= b.min_lon && lon <= b.max_lon : null,
      lines: [...new Set((Array.isArray(raw.lines) ? raw.lines : []).map((l) => lineOf(l, c)).filter(Boolean))],
      directions: [...new Set((Array.isArray(raw.directions) ? raw.directions : []).map((d) => nameOf(d, c)).filter(Boolean))],
      onDemand: raw.on_demand === true,
    };
  }).filter((s) => s.id !== null);
}

/** `lines/{c}` → linie; `name` bez oznaczenia na początku (nazwy bywają nieaktualne — Załącznik D). */
export function parseLines(body, profile) {
  const c = compile(profile);
  return objects(body).map((raw) => {
    const id = text(raw.id, c);
    const line = text(raw.symbol, c) ?? text(raw.displ_name, c) ?? id;
    const nameRaw = text(raw.name, c);
    const name = nameRaw && line && nameRaw.startsWith(`${line} `) ? squash(nameRaw.slice(line.length).replace(/^\s*-\s*/, '')) : nameRaw;
    return { id, line, name: name || null, nameRaw };
  }).filter((l) => l.id !== null);
}

/**
 * `variants/{c}/line_id/{l}` → warianty. Kierunek z identyfikatora (wzorzec z profilu), cel
 * — pole `direction` (z numerem słupka, „Księżnej Dobrawy 02”; nagłówek kursu bez numeru
 * wyznacza rejestr, 7.2 reguła 7). Flagi `main`/`longest` są w źródle wyzerowane (8.2) —
 * oddajemy je, nie interpretujemy.
 */
export function parseVariants(body, profile) {
  const c = compile(profile);
  return objects(body).map((raw) => {
    const v = variantOf(raw.id ?? raw.symbol ?? raw.name, c);
    if (!v) return null;
    return {
      id: v.id,
      line: v.line ?? text(raw.line_id, c),
      lineId: text(raw.line_id, c),
      variantNo: v.variantNo,
      direction: v.direction,
      recognized: v.recognized,
      destination: nameOf(raw.direction, c),
      destinationRaw: text(raw.direction, c),
      main: raw.main === true,
      longest: raw.longest === true,
    };
  }).filter(Boolean);
}

/**
 * `day_types/{c}` → typy dni. Kształtu nie ma w archiwum 7–8.12 (pierwsza implementacja tej
 * ścieżki nie archiwizowała), więc parser przyjmuje obiekty (`id`/`symbol`, `name`, `mask`)
 * albo same napisy; `known` — czy typ jest w profilu.
 */
export function parseDayTypes(body, profile) {
  const c = compile(profile);
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(body) ? body : []) {
    const id = isObject(raw) ? (text(raw.id, c) ?? text(raw.symbol, c)) : text(raw, c);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: isObject(raw) ? (text(raw.name, c) ?? text(raw.displ_name, c)) : null,
      mask: isObject(raw) ? toNumber(raw.mask) : null,
      known: c.dayTypes.has(id),
    });
  }
  return out;
}
