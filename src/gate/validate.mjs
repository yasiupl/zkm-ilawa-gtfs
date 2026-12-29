// Walidator GTFS bramki (SPEC 10.1 pkt 1) — celowo wąski: to, co psuje odbiorcę, i to, co
// specyfikacja czyni warunkiem (kolizje kluczy, prostokąt z profilu, okno z rejestru, ważność
// feedu, komplet `feed_info.txt`, kursy krótsze niż dwa odjazdy, dwa identyczne słupki pod rząd).
// Pełnej specyfikacji GTFS nie udaje — od tego jest walidator MobilityData, uruchamiany osobno.
//
// Wynik: lista `{check, severity: 'error'|'warning'|'info', message, data}`. Błąd blokuje
// wydanie, ostrzeżenie idzie do raportu.
import { parseCsv } from '../lib/csv.mjs';
import { parseHms, compactDate, daysBetween, expandDate } from '../lib/time.mjs';
import { parseKey, KeyError } from '../key.mjs';
import { packageServices } from '../build/calendar.mjs';

const REQUIRED_FILES = ['agency.txt', 'stops.txt', 'routes.txt', 'trips.txt', 'stop_times.txt', 'calendar.txt', 'feed_info.txt'];
const FEED_INFO_REQUIRED = ['feed_publisher_name', 'feed_publisher_url', 'feed_lang', 'feed_start_date', 'feed_end_date', 'feed_version'];
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const DATE_RE = /^\d{8}$/u;
const HEX_RE = /^[0-9A-Fa-f]{6}$/u;
/** Najwyżej tyle przykładów jednego rodzaju w raporcie — reszta jako liczba. */
const MAX_EXAMPLES = 20;

const validDate = (d) => DATE_RE.test(d) && !Number.isNaN(Date.parse(`${expandDate(d)}T00:00:00Z`)) && compactDate(new Date(Date.parse(`${expandDate(d)}T00:00:00Z`)).toISOString().slice(0, 10)) === d;

/** Pliki paczki w postaci `Map(nazwa → tekst)` z tablicy `{name, data}` albo mapy buforów. */
export function filesAsText(files) {
  const out = new Map();
  const entries = files instanceof Map ? [...files] : files.map((f) => [f.name, f.data]);
  for (const [name, data] of entries) out.set(name, Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
  return out;
}

/** Liczby paczki, które porównuje próg regresji. */
export function packageCounts(files) {
  const text = filesAsText(files);
  const rows = (name) => (text.has(name) ? parseCsv(text.get(name)).length : 0);
  return { trips: rows('trips.txt'), stop_times: rows('stop_times.txt'), stops: rows('stops.txt'), routes: rows('routes.txt'), services: rows('calendar.txt'), shapes: new Set(parseCsv(text.get('shapes.txt') ?? '').map((s) => s.shape_id)).size };
}

/**
 * @param {Map|Array} files  pliki paczki
 * @param {{profile: object, registers?: object, today: string}} ctx  `today` — data bramki `YYYY-MM-DD`
 * @returns {{findings: object[], counts: object}}
 */
export function validateGtfs(files, { profile, registers = null, today }) {
  const text = filesAsText(files);
  const findings = [];
  const grouped = new Map();
  // Jeden wpis na rodzaj problemu, z liczbą i przykładami — raport ma być czytelny przy 5000 wierszy.
  const add = (check, severity, message, data = {}) => {
    const k = `${check}|${severity}`;
    const g = grouped.get(k);
    if (!g) {
      const f = { check, severity, message, data: { count: 1, examples: [data] } };
      grouped.set(k, { f, first: message });
      findings.push(f);
    } else {
      g.f.data.count++;
      if (g.f.data.examples.length < MAX_EXAMPLES) g.f.data.examples.push(data);
      g.f.message = `${g.first} (i ${g.f.data.count - 1} więcej)`;
    }
  };

  for (const name of REQUIRED_FILES) if (!text.has(name)) add('required_files', 'error', `brakuje pliku ${name}`, { file: name });
  const csv = (name) => (text.has(name) ? parseCsv(text.get(name)) : []);
  const agency = csv('agency.txt');
  const stops = csv('stops.txt');
  const routes = csv('routes.txt');
  const trips = csv('trips.txt');
  const stopTimes = csv('stop_times.txt');
  const calendar = csv('calendar.txt');
  const calendarDates = csv('calendar_dates.txt');
  const shapes = csv('shapes.txt');
  const feedInfo = csv('feed_info.txt');
  const attributions = text.has('attributions.txt') ? csv('attributions.txt') : null;

  // --- przewoźnik
  const agencyIds = new Set();
  for (const a of agency) {
    if (agencyIds.has(a.agency_id)) add('duplicate_id', 'error', `agency_id ${a.agency_id} dwa razy`, { file: 'agency.txt', id: a.agency_id });
    agencyIds.add(a.agency_id);
    for (const f of ['agency_name', 'agency_url', 'agency_timezone']) if (!a[f]) add('agency', 'error', `agency.txt bez ${f}`, { field: f });
    try { new Intl.DateTimeFormat('en', { timeZone: a.agency_timezone }); } catch { add('agency', 'error', `nieznana strefa ${a.agency_timezone}`, { tz: a.agency_timezone }); }
  }
  if (text.has('agency.txt') && !agency.length) add('agency', 'error', 'agency.txt bez przewoźnika');

  // --- słupki: pozycja w prostokącie z profilu (system tablic potrafi pomylić się o 33 km)
  const stopIds = new Set();
  const { bbox } = profile;
  for (const s of stops) {
    if (!s.stop_id) { add('stops', 'error', 'wiersz stops.txt bez stop_id', {}); continue; }
    if (stopIds.has(s.stop_id)) add('duplicate_id', 'error', `stop_id ${s.stop_id} dwa razy`, { file: 'stops.txt', id: s.stop_id });
    stopIds.add(s.stop_id);
    if (!s.stop_name) add('stops', 'error', `słupek ${s.stop_id} bez nazwy`, { stop: s.stop_id });
    const lat = s.stop_lat === '' ? NaN : Number(s.stop_lat);
    const lon = s.stop_lon === '' ? NaN : Number(s.stop_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) add('stops', 'error', `słupek ${s.stop_id} bez pozycji`, { stop: s.stop_id });
    else if (lat < bbox.min_lat || lat > bbox.max_lat || lon < bbox.min_lon || lon > bbox.max_lon) {
      add('bbox', 'error', `słupek ${s.stop_id} poza prostokątem przewoźnika (${lat}, ${lon})`, { stop: s.stop_id, lat, lon });
    }
  }

  // --- linie
  const routeById = new Map();
  for (const r of routes) {
    if (routeById.has(r.route_id)) add('duplicate_id', 'error', `route_id ${r.route_id} dwa razy`, { file: 'routes.txt', id: r.route_id });
    routeById.set(r.route_id, r);
    if (r.agency_id ? !agencyIds.has(r.agency_id) : agencyIds.size > 1) add('reference', 'error', `linia ${r.route_id} wskazuje nieznanego przewoźnika ${r.agency_id}`, { route: r.route_id });
    if (!r.route_short_name && !r.route_long_name) add('routes', 'error', `linia ${r.route_id} bez nazwy`, { route: r.route_id });
    if (!/^\d+$/u.test(r.route_type ?? '')) add('routes', 'error', `linia ${r.route_id} bez route_type`, { route: r.route_id });
    for (const f of ['route_color', 'route_text_color']) if (r[f] && !HEX_RE.test(r[f])) add('routes', 'error', `linia ${r.route_id}: zły ${f}`, { route: r.route_id });
  }

  // --- kalendarz: kolejność dat i okno z rejestru
  const window = registers?.calendar?.window ? { start: compactDate(registers.calendar.window.start), end: compactDate(registers.calendar.window.end) } : null;
  const serviceIds = new Set();
  const serviceDayType = new Map((registers?.calendar ? packageServices(registers.calendar) : []).map((s) => [s.id, s.day_type]));
  for (const c of calendar) {
    if (serviceIds.has(c.service_id)) add('duplicate_id', 'error', `service_id ${c.service_id} dwa razy`, { file: 'calendar.txt', id: c.service_id });
    serviceIds.add(c.service_id);
    if (!validDate(c.start_date) || !validDate(c.end_date)) add('calendar', 'error', `usługa ${c.service_id}: zła data`, { service: c.service_id });
    else if (c.start_date > c.end_date) add('calendar', 'error', `usługa ${c.service_id}: początek po końcu`, { service: c.service_id });
    if (window && (c.start_date !== window.start || c.end_date !== window.end)) {
      add('calendar_window', 'error', `usługa ${c.service_id}: okno ${c.start_date}–${c.end_date} inne niż w rejestrze (${window.start}–${window.end})`, { service: c.service_id });
    }
    for (const d of WEEKDAYS) if (!['0', '1'].includes(c[d])) add('calendar', 'error', `usługa ${c.service_id}: ${d}=${c[d]}`, { service: c.service_id });
  }
  const datePairs = new Set();
  for (const d of calendarDates) {
    serviceIds.add(d.service_id);
    const k = `${d.service_id}|${d.date}`;
    if (datePairs.has(k)) add('duplicate_id', 'error', `calendar_dates: ${d.service_id} ${d.date} dwa razy`, { service: d.service_id, date: d.date });
    datePairs.add(k);
    if (!validDate(d.date)) add('calendar', 'error', `calendar_dates: zła data ${d.date}`, { service: d.service_id, date: d.date });
    else if (window && (d.date < window.start || d.date > window.end)) add('calendar_window', 'error', `calendar_dates: ${d.date} poza oknem z rejestru`, { service: d.service_id, date: d.date });
    if (!['1', '2'].includes(d.exception_type)) add('calendar', 'error', `calendar_dates: exception_type=${d.exception_type}`, { service: d.service_id, date: d.date });
  }

  // --- przebiegi
  const shapeSeq = new Map();
  for (const p of shapes) {
    const lat = Number(p.shape_pt_lat);
    const lon = Number(p.shape_pt_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) add('shapes', 'error', `przebieg ${p.shape_id}: punkt bez współrzędnych`, { shape: p.shape_id });
    const seq = Number(p.shape_pt_sequence);
    const last = shapeSeq.get(p.shape_id);
    if (!Number.isInteger(seq) || (last !== undefined && seq <= last)) add('shapes', 'error', `przebieg ${p.shape_id}: kolejność punktów`, { shape: p.shape_id, seq: p.shape_pt_sequence });
    shapeSeq.set(p.shape_id, seq);
  }

  // --- kursy: spójność odniesień i kolizje kluczy (N8)
  const tripById = new Map();
  const usedRoutes = new Set();
  const usedShapes = new Set();
  const usedServices = new Set();
  for (const t of trips) {
    if (tripById.has(t.trip_id)) {
      add('key_collision', 'error', `kolizja kluczy: ${t.trip_id} dwa razy — kursy bisowe albo błąd składania`, { trip: t.trip_id });
      continue;
    }
    tripById.set(t.trip_id, t);
    const route = routeById.get(t.route_id);
    if (!route) add('reference', 'error', `kurs ${t.trip_id} wskazuje nieznaną linię ${t.route_id}`, { trip: t.trip_id });
    if (!serviceIds.has(t.service_id)) add('reference', 'error', `kurs ${t.trip_id} wskazuje nieznaną usługę „${t.service_id}”`, { trip: t.trip_id });
    if (t.shape_id && !shapeSeq.has(t.shape_id)) add('reference', 'error', `kurs ${t.trip_id} wskazuje nieznany przebieg ${t.shape_id}`, { trip: t.trip_id });
    if (!['0', '1'].includes(t.direction_id)) add('trips', 'error', `kurs ${t.trip_id} bez kierunku (direction_id=${t.direction_id})`, { trip: t.trip_id });
    usedRoutes.add(t.route_id);
    if (t.shape_id) usedShapes.add(t.shape_id);
    usedServices.add(t.service_id);
    // Klucz jest odwracalny (6.3): to, co z niego czytamy, musi zgadzać się z kursem.
    let key = null;
    try { key = parseKey(t.trip_id, { ownVariantRange: profile.key.own_variant_range }); } catch (e) {
      if (!(e instanceof KeyError)) throw e;
      add('key', 'error', `trip_id ${t.trip_id} nie jest kluczem kursu (${e.message})`, { trip: t.trip_id });
    }
    if (key) {
      if (key.scheme !== profile.key.scheme) add('key', 'error', `kurs ${t.trip_id}: schemat klucza ${key.scheme} zamiast ${profile.key.scheme}`, { trip: t.trip_id });
      if (route && key.line !== String(route.route_short_name).replaceAll('-', '')) add('key', 'error', `kurs ${t.trip_id}: linia w kluczu ≠ linia kursu ${route.route_short_name}`, { trip: t.trip_id });
      if (String(key.direction) !== t.direction_id) add('key', 'error', `kurs ${t.trip_id}: kierunek w kluczu ≠ direction_id ${t.direction_id}`, { trip: t.trip_id });
      const dt = serviceDayType.get(t.service_id);
      if (dt && dt !== key.dayType) add('key', 'error', `kurs ${t.trip_id}: typ dnia w kluczu ≠ typ dnia usługi ${t.service_id} (${dt})`, { trip: t.trip_id });
      t.keyStartMin = key.startMin;
    }
  }

  // --- odjazdy: odniesienia, czasy, kolejność, powtórzony słupek
  const perTrip = new Map();
  for (const st of stopTimes) {
    if (!tripById.has(st.trip_id)) { add('reference', 'error', `stop_times wskazuje nieznany kurs ${st.trip_id}`, { trip: st.trip_id }); continue; }
    if (!stopIds.has(st.stop_id)) add('reference', 'error', `kurs ${st.trip_id} wskazuje nieznany słupek ${st.stop_id}`, { trip: st.trip_id, stop: st.stop_id });
    if (!perTrip.has(st.trip_id)) perTrip.set(st.trip_id, []);
    perTrip.get(st.trip_id).push(st);
  }
  const usedStops = new Set();
  for (const [tripId, list] of perTrip) {
    list.sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
    let prev = null;
    const seqs = new Set();
    for (const st of list) {
      usedStops.add(st.stop_id);
      const seq = Number(st.stop_sequence);
      if (!Number.isInteger(seq) || seq < 0) add('stop_times', 'error', `kurs ${tripId}: zły stop_sequence ${st.stop_sequence}`, { trip: tripId });
      if (seqs.has(seq)) add('duplicate_id', 'error', `kurs ${tripId}: stop_sequence ${seq} dwa razy`, { trip: tripId, seq });
      seqs.add(seq);
      const arr = parseHms(st.arrival_time);
      const dep = parseHms(st.departure_time);
      if (arr === null || dep === null) { add('stop_times', 'error', `kurs ${tripId} na ${st.stop_id}: zły czas „${st.arrival_time}”/„${st.departure_time}”`, { trip: tripId, stop: st.stop_id }); prev = null; continue; }
      if (dep < arr) add('times', 'error', `kurs ${tripId} na ${st.stop_id}: odjazd przed przyjazdem`, { trip: tripId, stop: st.stop_id });
      if (prev && arr < prev.dep) add('times', 'error', `kurs ${tripId} na ${st.stop_id}: czas cofa się (${st.arrival_time} po ${formatPrev(prev)})`, { trip: tripId, stop: st.stop_id });
      if (prev && prev.stop_id === st.stop_id) add('repeated_stop', 'error', `kurs ${tripId}: słupek ${st.stop_id} dwa razy pod rząd`, { trip: tripId, stop: st.stop_id });
      for (const f of ['pickup_type', 'drop_off_type']) if (st[f] !== undefined && st[f] !== '' && !['0', '1', '2', '3'].includes(st[f])) add('stop_times', 'error', `kurs ${tripId}: ${f}=${st[f]}`, { trip: tripId });
      if (st.timepoint !== undefined && st.timepoint !== '' && !['0', '1'].includes(st.timepoint)) add('stop_times', 'error', `kurs ${tripId}: timepoint=${st.timepoint}`, { trip: tripId });
      prev = { stop_id: st.stop_id, dep, time: st.departure_time };
    }
    const t = tripById.get(tripId);
    const first = parseHms(list[0]?.departure_time);
    if (t?.keyStartMin !== undefined && first !== null && Math.floor(first / 60) !== t.keyStartMin) {
      add('key', 'error', `kurs ${tripId}: minuta startu w kluczu ≠ pierwszy odjazd ${list[0].departure_time}`, { trip: tripId });
    }
  }
  for (const t of tripById.values()) {
    const n = perTrip.get(t.trip_id)?.length ?? 0;
    if (n < 2) add('short_trip', 'error', `kurs ${t.trip_id} ma ${n} odjazd(ów) — mniej niż dwa`, { trip: t.trip_id, stop_times: n });
  }

  // --- elementy bez użycia: nie psują odbiorcy, ale są sygnałem
  for (const id of stopIds) if (!usedStops.has(id)) add('unused', 'warning', `słupek ${id} bez odjazdów`, { stop: id });
  for (const id of routeById.keys()) if (!usedRoutes.has(id)) add('unused', 'warning', `linia ${id} bez kursów`, { route: id });
  for (const id of shapeSeq.keys()) if (!usedShapes.has(id)) add('unused', 'warning', `przebieg ${id} bez kursów`, { shape: id });
  for (const c of calendar) if (!usedServices.has(c.service_id)) add('unused', 'warning', `usługa ${c.service_id} bez kursów`, { service: c.service_id });

  // --- feed_info: komplet i ważność w dniu bramki (jak walidator MobilityData: < 30 dni — ostrzeżenie)
  if (text.has('feed_info.txt')) {
    if (feedInfo.length !== 1) add('feed_info', 'error', `feed_info.txt ma ${feedInfo.length} wierszy zamiast jednego`, {});
    const fi = feedInfo[0] ?? {};
    for (const f of FEED_INFO_REQUIRED) if (!fi[f]) add('feed_info', 'error', `feed_info.txt bez ${f}`, { field: f });
    if (!fi.feed_contact_url && !fi.feed_contact_email) add('feed_info', 'error', 'feed_info.txt bez kontaktu (feed_contact_url/feed_contact_email)', {});
    if (fi.feed_start_date && fi.feed_end_date) {
      if (!validDate(fi.feed_start_date) || !validDate(fi.feed_end_date)) add('feed_info', 'error', 'feed_info.txt: zła data ważności', {});
      else {
        if (window && (fi.feed_start_date !== window.start || fi.feed_end_date !== window.end)) add('calendar_window', 'error', `feed_info.txt: okno ${fi.feed_start_date}–${fi.feed_end_date} inne niż w rejestrze`, {});
        const day = compactDate(today);
        if (day < fi.feed_start_date || day > fi.feed_end_date) {
          add('feed_validity', 'error', `feed nieważny w dniu bramki ${today} (ważny ${fi.feed_start_date}–${fi.feed_end_date})`, { today, start: fi.feed_start_date, end: fi.feed_end_date });
        } else {
          const left = daysBetween(today, expandDate(fi.feed_end_date));
          if (left < 30) add('feed_expiring', 'warning', `feed traci ważność za ${left} dni (${fi.feed_end_date})`, { today, days_left: left });
        }
      }
    }
  }

  // --- atrybucja: przewoźnik jako operator, wydawca jako producent zbioru (12). Nie ma jej na
  // liście warunków bramki (10.1 pkt 1) i nie psuje odbiorcy — brak to ostrzeżenie do raportu.
  if (attributions) {
    if (!attributions.some((a) => a.is_operator === '1')) add('attributions', 'warning', 'attributions.txt bez przewoźnika (is_operator=1)', {});
    if (!attributions.some((a) => a.is_producer === '1')) add('attributions', 'warning', 'attributions.txt bez wydawcy (is_producer=1)', {});
  } else add('attributions', 'warning', 'brakuje attributions.txt (wydawca i przewoźnik)', {});

  return {
    findings,
    counts: { trips: tripById.size, trip_rows: trips.length, stop_times: stopTimes.length, stops: stopIds.size, routes: routeById.size, services: calendar.length, calendar_dates: calendarDates.length, shapes: shapeSeq.size },
  };
}

const formatPrev = (prev) => prev.time;
