// Paczka GTFS z Modelu (składanie) i rejestrów (SPEC 6.1, 7.2, 8, 10.2, 12; CONTRACTS 9).
//
// Identyfikatory są te same co w dotychczasowych wydaniach (`agency_id` z profilu, `route_id`
// z rejestru linii, `service_id` z rejestru kalendarza, `shape_id` z rejestru przebiegów,
// `trip_id` = klucz kursu) — przejście na ten program nie zmienia ani jednego z nich (6.3).
//
// Determinizm (10.2): stała kolejność plików i wierszy, żadnego czasu budowy ani daty odczytu
// w treści, `feed_version` ze skrótu manifestu wejść (rejestry, strony, profil, marka, wersja
// programu), znacznik czasu w archiwum = początek ważności. Nic tu nie czyta zegara ani strefy
// procesu.
import { toCsv } from '../lib/csv.mjs';
import { canonicalJson, shortHash, hashJson } from '../lib/hash.mjs';
import { formatHms } from '../lib/time.mjs';
import { writeZip } from '../lib/zip.mjs';
import { effectiveStops, GTFS_STOP_COLUMNS } from '../registers/load.mjs';
import { calendarFiles, serviceOfTrip } from './calendar.mjs';

export const COLUMNS = {
  'agency.txt': ['agency_id', 'agency_name', 'agency_url', 'agency_timezone', 'agency_lang'],
  'stops.txt': GTFS_STOP_COLUMNS,
  'routes.txt': ['route_id', 'agency_id', 'route_short_name', 'route_long_name', 'route_type', 'route_color', 'route_text_color'],
  'trips.txt': ['route_id', 'service_id', 'trip_id', 'trip_headsign', 'direction_id', 'block_id', 'shape_id', 'operator_trip_id'],
  'stop_times.txt': ['trip_id', 'arrival_time', 'departure_time', 'stop_id', 'stop_sequence', 'pickup_type', 'drop_off_type', 'timepoint'],
  'shapes.txt': ['shape_id', 'shape_pt_lat', 'shape_pt_lon', 'shape_pt_sequence'],
  'feed_info.txt': ['feed_publisher_name', 'feed_publisher_url', 'feed_lang', 'feed_start_date', 'feed_end_date', 'feed_version', 'feed_contact_url'],
  'attributions.txt': ['attribution_id', 'organization_name', 'is_producer', 'is_operator', 'is_authority', 'attribution_url'],
};

/** Porządek „naturalny” bez ICU: `2` < `10`, `1A` po `1` — taki sam na każdej maszynie. */
export function naturalCompare(a, b) {
  const re = /(\d+|\D+)/gu;
  const pa = String(a).match(re) ?? [];
  const pb = String(b).match(re) ?? [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    const nx = /^\d/u.test(x);
    const ny = /^\d/u.test(y);
    if (nx && ny) return Number(x) - Number(y) || (x < y ? -1 : 1);
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Wejście do manifestu bez ścieżek na dysku — ten sam profil na innej maszynie daje ten sam skrót. */
function digestConfig(obj) {
  const { dir, registersDir, ...rest } = obj ?? {};
  return hashJson(rest);
}

/**
 * Manifest wejść budowy (10.2, 10.3): z niego pochodzi `feed_version`, więc zmiana rejestru,
 * strony, profilu, marki albo programu zmienia wersję, a nic poza wejściami jej nie zmienia.
 */
export function buildManifest({ model, registers, profile, brand, programVersion }) {
  return {
    program: programVersion,
    operator: profile.slug,
    key_scheme: profile.key.scheme,
    valid_from: registers.calendar.window.start,
    valid_to: registers.calendar.window.end,
    registers: registers.hashes,
    pages_day: model.day ?? null,
    pages: (model.inputs ?? []).map((i) => ({ url: i.url, sha: i.sha })),
    profile: digestConfig(profile),
    brand: digestConfig(brand),
  };
}

/**
 * `feed_version` = początek ważności, skrót manifestu i schemat klucza — zmiana schematu
 * identyfikatorów jest widoczna w wersji feedu (6.3, F8).
 */
export const feedVersionOf = (manifest) => `${manifest.valid_from}-${shortHash(canonicalJson(manifest))}-${manifest.key_scheme}`;

/** Nazwa wydawcy w `feed_info.txt`: przy `official: false` z dopiskiem z marki, jeśli nazwa go nie niesie (12). */
export function publisherName(brand) {
  const name = brand.feed_publisher_name;
  const note = brand.texts?.unofficial_note;
  if (brand.official || !note || name.toLowerCase().includes(note.toLowerCase())) return name;
  return `${name} — ${note}`;
}

/**
 * Wiersze `stop_times` jednego kursu: rekordy z Modelu, sklejenie słupka powtórzonego pod rząd
 * (7.2 reguła 5 — gdyby Model go jeszcze niósł) i typy wsiadania/wysiadania (reguła 6).
 */
function stopTimesOf(trip, findings) {
  const rows = [];
  for (const s of trip.stops) {
    const last = rows.at(-1);
    if (last && last.stop_id === s.stopId) {
      // Dwa identyczne stop_id pod rząd są błędem walidatora; to postój wyrównawczy.
      last.departure_secs = s.dep;
      last.timepoint = Math.min(last.timepoint, s.timepoint ?? 1);
      findings.push({ rule: '7.2/5', severity: 'info', message: `${trip.key}: słupek ${s.stopId} dwa razy pod rząd — jeden rekord z postojem`, data: { trip: trip.key, stop: s.stopId, arr: formatHms(last.arrival_secs), dep: formatHms(s.dep) } });
      continue;
    }
    rows.push({ stop_id: s.stopId, arrival_secs: s.arr, departure_secs: s.dep, timepoint: s.timepoint ?? 1 });
  }
  return rows.map((r, i) => ({
    trip_id: trip.key,
    arrival_time: formatHms(r.arrival_secs),
    departure_time: formatHms(r.departure_secs),
    stop_id: r.stop_id,
    stop_sequence: i + 1,
    // Na pierwszym słupku nikt nie wysiada, z krańca nikt nie odjeżdża (reguła 6) — bez tego
    // przyjazd na kraniec wyglądał w silniku tras jak odjazd.
    pickup_type: i === rows.length - 1 ? 1 : 0,
    drop_off_type: i === 0 ? 1 : 0,
    timepoint: r.timepoint,
  }));
}

/**
 * @param {{model: object, registers: object, profile: object, brand: object, programVersion: string}} p
 * @returns {{files: {name: string, data: string}[], zip: Buffer, counts: object, feedVersion: string,
 *   manifest: object, findings: object[], validFrom: string, validTo: string, release: object}}
 */
export function buildGtfs({ model, registers, profile, brand, programVersion }) {
  const findings = [];
  const finding = (rule, severity, message, data = {}) => findings.push({ rule, severity, message, data });
  const trips = [...model.trips].sort((a, b) => byCodeUnits(a.key, b.key));
  const stopsReg = effectiveStops(registers);
  const agencyId = profile.agency.id;

  // --- kursy
  const tripRows = [];
  const stopTimeRows = [];
  const usedStops = new Set();
  const usedLines = new Set();
  const usedShapes = new Set();
  const usedServices = new Set();
  const byDayType = {};
  const byService = {};
  const byLine = {};
  const byDirection = { 0: 0, 1: 0 };
  let withOperatorId = 0;
  let withBlock = 0;
  for (const trip of trips) {
    const line = registers.lines.get(trip.line);
    if (!line) finding('8.2', 'error', `kurs ${trip.key}: linii ${trip.line} nie ma w rejestrze linii`, { trip: trip.key, line: trip.line });
    const service = serviceOfTrip(registers.calendar, { dayType: trip.dayType, school: trip.school, startSecs: trip.stops[0].dep });
    if (!service) finding('8.3', 'error', `kurs ${trip.key}: brak usługi dla typu dnia ${trip.dayType}${trip.school ? ' (szkolnej)' : ''}`, { trip: trip.key });
    const shape = registers.shapes.get(trip.variantId);
    if (!shape) finding('8.2', 'warning', `kurs ${trip.key}: wariant ${trip.variantId} bez przebiegu w rejestrze`, { trip: trip.key, variant: trip.variantId });
    const variant = registers.variants.get(trip.variantId);
    if (trip.ownVariant) finding('6.4', 'warning', `kurs ${trip.key}: wariant nieustalony z zakresu własnego — sygnał do sprawdzenia`, { trip: trip.key });
    // Numer przewoźnika i brygada tylko z wpisu aktywnego: zastąpiony klucz oddał je następcy (6.6).
    const reg = registers.trips.get(trip.key);
    const active = reg && reg.status === 'aktywny' ? reg : null;
    if (active?.operator_trip_id) withOperatorId++;
    if (active?.block_id) withBlock++;
    if (line) usedLines.add(trip.line);
    if (shape) usedShapes.add(shape.variant);
    if (service) usedServices.add(service.id);
    byDayType[trip.dayType] = (byDayType[trip.dayType] ?? 0) + 1;
    if (service) byService[service.id] = (byService[service.id] ?? 0) + 1;
    byLine[trip.line] = (byLine[trip.line] ?? 0) + 1;
    byDirection[trip.direction] = (byDirection[trip.direction] ?? 0) + 1;
    tripRows.push({
      route_id: line?.route_id ?? '',
      service_id: service?.id ?? '',
      trip_id: trip.key,
      trip_headsign: trip.headsign ?? variant?.destination ?? '',
      direction_id: trip.direction,
      block_id: active?.block_id ?? '',
      shape_id: shape?.shape_id ?? '',
      operator_trip_id: active?.operator_trip_id ?? '',
    });
    for (const row of stopTimesOf(trip, findings)) {
      usedStops.add(row.stop_id);
      stopTimeRows.push(row);
    }
  }

  // --- słupki: tylko używane, z poprawkami ręcznymi; pochodzenie zostaje w rejestrze
  const stopRows = [];
  for (const id of [...usedStops].sort(byCodeUnits)) {
    const s = stopsReg.get(id);
    if (!s) {
      finding('8.1', 'error', `słupka ${id} nie ma w rejestrze przystanków — nie ma pozycji`, { stop: id });
      continue;
    }
    if (s.corrections.length) finding('7.1', 'info', `słupek ${id}: poprawka ręczna (${s.corrections.map((c) => c.reason).join('; ')})`, { stop: id, corrections: s.corrections });
    if (s.status === 'sporny') finding('7.1', 'info', `słupek ${id}: pozycja sporna, bez zmian (${s.note})`, { stop: id });
    stopRows.push({
      stop_id: s.stop_id,
      stop_code: s.stop_code,
      stop_name: s.stop_name,
      stop_lat: Number(s.stop_lat).toFixed(6),
      stop_lon: Number(s.stop_lon).toFixed(6),
      location_type: s.location_type,
      parent_station: s.parent_station,
    });
  }

  // --- linie
  const routeRows = [...usedLines].sort(naturalCompare).map((id) => {
    const l = registers.lines.get(id);
    return {
      route_id: l.route_id,
      agency_id: agencyId,
      route_short_name: l.line,
      route_long_name: l.name,
      route_type: l.route_type,
      route_color: l.color,
      route_text_color: l.text_color,
    };
  });

  // --- przebiegi
  const shapeRows = [];
  for (const s of [...usedShapes].map((v) => registers.shapes.get(v)).sort((a, b) => byCodeUnits(a.shape_id, b.shape_id))) {
    s.points.forEach(([lat, lon], i) => shapeRows.push({ shape_id: s.shape_id, shape_pt_lat: lat, shape_pt_lon: lon, shape_pt_sequence: i }));
  }

  // --- kalendarz
  const cal = calendarFiles(registers.calendar, { serviceIds: [...usedServices] });

  // --- wydawca i przewoźnik (12)
  const manifest = buildManifest({ model, registers, profile, brand, programVersion });
  const feedVersion = feedVersionOf(manifest);
  const { start, end } = registers.calendar.window;
  const agency = [{
    agency_id: agencyId,
    agency_name: profile.agency.name,
    agency_url: profile.agency.url,
    agency_timezone: profile.agency.timezone,
    agency_lang: profile.agency.lang,
    ...(profile.agency.phone ? { agency_phone: profile.agency.phone } : {}),
  }];
  const feedInfo = [{
    feed_publisher_name: publisherName(brand),
    feed_publisher_url: brand.url,
    feed_lang: profile.agency.lang,
    feed_start_date: start.replaceAll('-', ''),
    feed_end_date: end.replaceAll('-', ''),
    feed_version: feedVersion,
    feed_contact_url: brand.contact_url,
    ...(brand.contact_email ? { feed_contact_email: brand.contact_email } : {}),
  }];
  const attributions = [
    { attribution_id: 'operator', organization_name: profile.attribution?.name ?? profile.agency.name, is_producer: 0, is_operator: 1, is_authority: 0, attribution_url: profile.attribution?.url ?? profile.agency.url },
    // Producent to wydawca pod nazwą, pod którą go cytujemy (`name`); `full_name` bywa opisem instancji.
    { attribution_id: 'producer', organization_name: brand.name, is_producer: 1, is_operator: 0, is_authority: 0, attribution_url: brand.url },
  ];

  const csv = (name, rows, extra = []) => toCsv(rows, [...COLUMNS[name], ...extra.filter((c) => rows.some((r) => r[c] !== undefined))]);
  const byName = {
    'agency.txt': csv('agency.txt', agency, ['agency_phone']),
    'attributions.txt': csv('attributions.txt', attributions),
    'calendar.txt': cal.files['calendar.txt'],
    'calendar_dates.txt': cal.files['calendar_dates.txt'],
    'feed_info.txt': csv('feed_info.txt', feedInfo, ['feed_contact_email']),
    'routes.txt': csv('routes.txt', routeRows),
    'shapes.txt': csv('shapes.txt', shapeRows),
    'stop_times.txt': csv('stop_times.txt', stopTimeRows),
    'stops.txt': csv('stops.txt', stopRows),
    'trips.txt': csv('trips.txt', tripRows),
  };
  // Stała kolejność plików: po nazwie, porządkiem kodów znaków.
  const files = Object.keys(byName).sort(byCodeUnits).map((name) => ({ name, data: byName[name] }));
  const zip = writeZip(files, { date: start });

  const timepoint0 = stopTimeRows.filter((r) => r.timepoint === 0);
  const counts = {
    trips: tripRows.length,
    trips_by_day_type: byDayType,
    trips_by_service: byService,
    trips_by_line: Object.fromEntries(Object.keys(byLine).sort(naturalCompare).map((k) => [k, byLine[k]])),
    trips_by_direction: byDirection,
    stop_times: stopTimeRows.length,
    stops: stopRows.length,
    routes: routeRows.length,
    services: cal.calendar.length,
    calendar_dates: cal.calendarDates.length,
    calendar_exceptions: cal.stats,
    shapes: usedShapes.size,
    shape_points: shapeRows.length,
    timepoint0: timepoint0.length,
    with_operator_trip_id: withOperatorId,
    with_block_id: withBlock,
    registers: { stops: registers.stops.size, variants: registers.variants.size, unused_stops: [...registers.stops.keys()].filter((id) => !usedStops.has(id)) },
  };
  return {
    files,
    zip,
    counts,
    feedVersion,
    manifest,
    findings,
    validFrom: start,
    validTo: end,
    // Liczby w kształcie indeksu wydań pierwszej implementacji (`releases.json`, pole `liczby`).
    release: { przystankow: stopRows.length, linii: routeRows.length, kursow: tripRows.length, odjazdow: stopTimeRows.length, uslug: cal.calendar.length, ksztaltow: usedShapes.size },
  };
}
