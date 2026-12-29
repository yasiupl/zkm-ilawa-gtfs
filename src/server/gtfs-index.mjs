// Indeks bieżącego wydania na potrzeby serwera: pliki paczki, słupki, linie, kursy
// z godzinami i kalendarz usług.
//
// Silnik RT ma własny indeks (`loadSchedule`) do wiązania pojazdów; ten służy ścieżkom,
// które wyprowadzają treść z rdzenia (9.4: dotychczasowe `/v1/stops`, `/v1/trips/…`,
// `/gtfs/<plik>.txt`, liczby kursów wariantów). Budujemy go raz na wydanie, przy zmianie
// wskaźnika — nigdy na żądanie (NF7). Paczka waży ~70 kB, więc indeks to ułamek pamięci.
import { readZip } from '../lib/zip.mjs';
import { parseCsv } from '../lib/csv.mjs';
import { parseHms, weekday, expandDate } from '../lib/time.mjs';

const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

export function buildGtfsIndex(zipBuf) {
  const files = readZip(zipBuf);
  const rows = (name) => (files.has(name) ? parseCsv(files.get(name).toString('utf8')) : []);

  const feedInfo = rows('feed_info.txt')[0] ?? null;
  const agencies = rows('agency.txt');
  const stops = new Map();
  for (const r of rows('stops.txt')) stops.set(r.stop_id, { ...r, lat: num(r.stop_lat), lon: num(r.stop_lon) });
  const routes = new Map(rows('routes.txt').map((r) => [r.route_id, r]));

  const trips = new Map();
  for (const r of rows('trips.txt')) trips.set(r.trip_id, { ...r, stops: [] });
  for (const r of rows('stop_times.txt')) {
    const t = trips.get(r.trip_id);
    if (!t) continue;
    t.stops.push({
      stop_id: r.stop_id,
      seq: Number(r.stop_sequence),
      arr: parseHms(r.arrival_time),
      dep: parseHms(r.departure_time),
      pickup_type: r.pickup_type ?? '',
      drop_off_type: r.drop_off_type ?? '',
    });
  }
  for (const t of trips.values()) t.stops.sort((a, b) => a.seq - b.seq);

  // Kalendarz usług: calendar.txt + wyjątki z calendar_dates.txt.
  const services = new Map();
  const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  for (const r of rows('calendar.txt')) {
    services.set(r.service_id, {
      id: r.service_id,
      days: DAYS.map((d) => r[d] === '1'),
      start: r.start_date ? expandDate(r.start_date) : null,
      end: r.end_date ? expandDate(r.end_date) : null,
      exceptions: new Map(),
    });
  }
  for (const r of rows('calendar_dates.txt')) {
    if (!services.has(r.service_id)) {
      services.set(r.service_id, { id: r.service_id, days: DAYS.map(() => false), start: null, end: null, exceptions: new Map() });
    }
    services.get(r.service_id).exceptions.set(expandDate(r.date), Number(r.exception_type));
  }

  /** Usługi aktywne w dobie obsługi `date` (YYYY-MM-DD). */
  function servicesOn(date) {
    const wd = weekday(date) - 1;
    const out = new Set();
    for (const s of services.values()) {
      const ex = s.exceptions.get(date);
      if (ex === 2) continue;
      if (ex === 1) { out.add(s.id); continue; }
      if ((!s.start || date >= s.start) && (!s.end || date <= s.end) && s.days[wd]) out.add(s.id);
    }
    return out;
  }

  // Odjazdy słupka (bez ostatniego słupka kursu — tam nikt nie wsiada) i linie przez słupek.
  const departures = new Map();
  const linesAtStop = new Map();
  for (const t of trips.values()) {
    const line = routes.get(t.route_id)?.route_short_name ?? t.route_id;
    t.stops.forEach((s, i) => {
      if (!linesAtStop.has(s.stop_id)) linesAtStop.set(s.stop_id, new Set());
      linesAtStop.get(s.stop_id).add(line);
      if (i === t.stops.length - 1 || s.dep === null) return;
      if (!departures.has(s.stop_id)) departures.set(s.stop_id, []);
      departures.get(s.stop_id).push({ trip: t, dep: s.dep, seq: s.seq });
    });
  }
  for (const list of departures.values()) list.sort((a, b) => a.dep - b.dep || a.trip.trip_id.localeCompare(b.trip.trip_id));

  const lineOf = (trip) => routes.get(trip.route_id)?.route_short_name ?? trip.route_id;

  return {
    files,
    feedInfo,
    agencies,
    stops,
    routes,
    trips,
    services,
    servicesOn,
    departures,
    linesAtStop: new Map([...linesAtStop].map(([k, v]) => [k, [...v].sort((a, b) => a.localeCompare(b, 'pl', { numeric: true }))])),
    lineOf,
  };
}
