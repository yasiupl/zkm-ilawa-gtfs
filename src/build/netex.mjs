// NeTEx (CEN/TS 16614) — profil minimalny (SPEC 9.1), wyprowadzony z paczki GTFS.
//
// Nakładka nie jest źródłem prawdy: wszystko bierze z plików GTFS tej samej budowy (rdzeń),
// a z rejestrów tylko nazwę wariantu dla przebiegu (`shape_id` → wariant). Wyłączenie modułu nic
// w rdzeniu nie zmienia.
//
// Zakres: przewoźnik, słupki (`StopPlace` i `ScheduledStopPoint` z przypisaniem), linie, trasy
// (`Route` z punktami), wzorce przejazdu, kalendarz (`DayType` z przypisaniem do okresu
// i do dat), bloki i kursy z czasami. Identyfikatory według 6.5: `[codespace]:[Typ]:[id z GTFS]`.
//
// **Każde odwołanie wskazuje obiekt zdefiniowany w tym samym dokumencie** — w pierwszej
// implementacji 391 odwołań do słupków, 345 do typów dni i 26 do tras nie miało definicji.
// Dlatego dokument składamy z jednego zbioru definicji, a `danglingRefs` liczy odwołania bez
// definicji (test i raport budowy).
//
// Znacznik publikacji = dzień ważności rozkładu (10.2): ten sam rozkład daje ten sam dokument.
import { parseCsv } from '../lib/csv.mjs';
import { shortHash } from '../lib/hash.mjs';
import { parseHms, formatHms } from '../lib/time.mjs';
import { writeZip } from '../lib/zip.mjs';
import { netexId } from '../key.mjs';

export const NETEX_FILE = 'netex.xml';

const esc = (s) => String(s ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

const WEEKDAY_NAMES = [['monday', 'Monday'], ['tuesday', 'Tuesday'], ['wednesday', 'Wednesday'], ['thursday', 'Thursday'], ['friday', 'Friday'], ['saturday', 'Saturday'], ['sunday', 'Sunday']];
const isoDate = (yyyymmdd) => `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Godzina GTFS (może być ≥ 24:00) → czas NeTEx i przesunięcie doby. */
function netexTime(gtfsTime) {
  const secs = parseHms(gtfsTime);
  const offset = Math.floor(secs / 86400);
  return { time: formatHms(secs - offset * 86400), offset };
}

/**
 * @param {object} p
 * @param {Map<string, Buffer|string>|{name, data}[]} p.files  pliki paczki GTFS
 * @param {object} p.profile
 * @param {object} p.brand
 * @param {object} [p.registers]  tylko do nazwania tras wariantami (shape_id → wariant)
 * @returns {{xml: string, counts: object}}
 */
export function buildNetex({ files, profile, brand, registers = null }) {
  const get = (name) => {
    const v = files instanceof Map ? files.get(name) : files.find((f) => f.name === name)?.data;
    return v === undefined ? '' : String(v);
  };
  const slug = profile.slug;
  const id = (type, value) => netexId(slug, type, value);
  const agency = parseCsv(get('agency.txt'))[0] ?? {};
  const stops = parseCsv(get('stops.txt'));
  const routes = parseCsv(get('routes.txt'));
  const trips = parseCsv(get('trips.txt'));
  const stopTimes = parseCsv(get('stop_times.txt'));
  const calendar = parseCsv(get('calendar.txt'));
  const calendarDates = parseCsv(get('calendar_dates.txt'));
  const info = parseCsv(get('feed_info.txt'))[0] ?? {};

  const variantOfShape = new Map(registers ? [...registers.shapes.values()].map((s) => [s.shape_id, s.variant]) : []);
  const timesOf = new Map();
  for (const st of stopTimes) {
    if (!timesOf.has(st.trip_id)) timesOf.set(st.trip_id, []);
    timesOf.get(st.trip_id).push(st);
  }
  for (const list of timesOf.values()) list.sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));

  // Trasa = wariant (przebieg kursu); bez rejestru — linia, kierunek i przebieg z paczki.
  const routeOf = (t) => variantOfShape.get(t.shape_id) ?? `${t.route_id}-${t.direction_id}-${t.shape_id || 'bez-przebiegu'}`;
  const netexRoutes = new Map();
  const patterns = new Map();
  for (const t of trips) {
    const seq = (timesOf.get(t.trip_id) ?? []).map((st) => st.stop_id);
    if (seq.length < 2) continue;
    const r = routeOf(t);
    if (!netexRoutes.has(r) || netexRoutes.get(r).stops.length < seq.length) {
      netexRoutes.set(r, { id: r, line: t.route_id, direction: t.direction_id, headsign: t.trip_headsign, stops: seq });
    }
    // Wzorzec = trasa + ciąg słupków; identyfikator zależy od treści, nie od kolejności kursów.
    const key = `${r}|${seq.join('>')}`;
    if (!patterns.has(key)) patterns.set(key, { route: r, stops: seq, pickup: [], dropOff: [] });
    t.pattern = key;
  }
  for (const p of patterns.values()) {
    const full = netexRoutes.get(p.route).stops.join('>') === p.stops.join('>');
    p.id = full ? p.route : `${p.route}-${shortHash(p.stops.join('>'), 8)}`;
  }

  const stopList = [...stops].sort((a, b) => byCodeUnits(a.stop_id, b.stop_id));
  const blocks = new Map();
  for (const t of trips) {
    if (!t.block_id) continue;
    if (!blocks.has(t.block_id)) blocks.set(t.block_id, []);
    blocks.get(t.block_id).push(t.trip_id);
  }

  const start = calendar[0]?.start_date ?? info.feed_start_date;
  const end = calendar[0]?.end_date ?? info.feed_end_date;
  const validFrom = isoDate(info.feed_start_date || start);
  const operatorRef = id('Operator', agency.agency_id);
  const note = brand.official ? '' : ` — ${brand.texts?.unofficial_note ?? ''}`;
  const out = [];
  const w = (s) => out.push(s);

  w('<?xml version="1.0" encoding="UTF-8"?>');
  w('<PublicationDelivery xmlns="http://www.netex.org.uk/netex" xmlns:gml="http://www.opengis.net/gml/3.2" version="1.0">');
  w(`  <PublicationTimestamp>${validFrom}T00:00:00</PublicationTimestamp>`);
  w(`  <ParticipantRef>${esc(slug)}</ParticipantRef>`);
  w(`  <Description>${esc(`${agency.agency_name ?? slug}: rozkład jazdy, wersja ${info.feed_version ?? ''}; opracowanie ${brand.name}${note}`)}</Description>`);
  w('  <dataObjects>');
  w(`    <CompositeFrame id="${esc(id('CompositeFrame', info.feed_version || 'rozklad'))}" version="1">`);
  w(`      <ValidBetween><FromDate>${isoDate(start)}T00:00:00</FromDate><ToDate>${isoDate(end)}T23:59:59</ToDate></ValidBetween>`);
  w(`      <codespaces><Codespace id="${esc(slug)}"><Xmlns>${esc(slug)}</Xmlns><XmlnsUrl>${esc(brand.url)}</XmlnsUrl></Codespace></codespaces>`);
  w(`      <FrameDefaults><DefaultLocale><TimeZone>${esc(agency.agency_timezone ?? profile.tz)}</TimeZone><DefaultLanguage>${esc(agency.agency_lang ?? '')}</DefaultLanguage></DefaultLocale></FrameDefaults>`);
  w('      <frames>');

  // --- przewoźnik
  w(`        <ResourceFrame id="${esc(id('ResourceFrame', 'operator'))}" version="1">`);
  w('          <organisations>');
  w(`            <Operator id="${esc(operatorRef)}" version="1">`);
  w(`              <Name>${esc(agency.agency_name)}</Name>`);
  w(`              <ContactDetails><Url>${esc(agency.agency_url)}</Url></ContactDetails>`);
  w('            </Operator>');
  w('          </organisations>');
  w('        </ResourceFrame>');

  // --- słupki jako miejsca
  w(`        <SiteFrame id="${esc(id('SiteFrame', 'stops'))}" version="1">`);
  w('          <stopPlaces>');
  for (const s of stopList) {
    w(`            <StopPlace id="${esc(id('StopPlace', s.stop_id))}" version="1">`);
    w(`              <Name>${esc(s.stop_name)}</Name>`);
    w(`              <Centroid><Location><Longitude>${esc(s.stop_lon)}</Longitude><Latitude>${esc(s.stop_lat)}</Latitude></Location></Centroid>`);
    w(`              <PublicCode>${esc(s.stop_code || s.stop_id)}</PublicCode>`);
    w('              <TransportMode>bus</TransportMode>');
    w('            </StopPlace>');
  }
  w('          </stopPlaces>');
  w('        </SiteFrame>');

  // --- sieć: punkty tras, trasy, linie, słupki rozkładowe, przypisania, wzorce
  w(`        <ServiceFrame id="${esc(id('ServiceFrame', 'network'))}" version="1">`);
  w('          <routePoints>');
  for (const s of stopList) {
    w(`            <RoutePoint id="${esc(id('RoutePoint', s.stop_id))}" version="1">`);
    w(`              <projections><PointProjection id="${esc(id('PointProjection', s.stop_id))}" version="1"><ProjectToPointRef ref="${esc(id('ScheduledStopPoint', s.stop_id))}" version="1"/></PointProjection></projections>`);
    w('            </RoutePoint>');
  }
  w('          </routePoints>');
  w('          <routes>');
  for (const r of [...netexRoutes.values()].sort((a, b) => byCodeUnits(a.id, b.id))) {
    w(`            <Route id="${esc(id('Route', r.id))}" version="1">`);
    w(`              <Name>${esc(r.headsign)}</Name>`);
    w(`              <LineRef ref="${esc(id('Line', r.line))}" version="1"/>`);
    w(`              <DirectionType>${r.direction === '1' ? 'inbound' : 'outbound'}</DirectionType>`);
    w('              <pointsInSequence>');
    r.stops.forEach((s, i) => w(`                <PointOnRoute id="${esc(id('PointOnRoute', `${r.id}-${i + 1}`))}" version="1" order="${i + 1}"><RoutePointRef ref="${esc(id('RoutePoint', s))}" version="1"/></PointOnRoute>`));
    w('              </pointsInSequence>');
    w('            </Route>');
  }
  w('          </routes>');
  w('          <lines>');
  for (const r of routes) {
    w(`            <Line id="${esc(id('Line', r.route_id))}" version="1">`);
    w(`              <Name>${esc(r.route_long_name || r.route_short_name)}</Name>`);
    w('              <TransportMode>bus</TransportMode>');
    w(`              <PublicCode>${esc(r.route_short_name)}</PublicCode>`);
    w(`              <OperatorRef ref="${esc(operatorRef)}" version="1"/>`);
    if (r.route_color) w(`              <Presentation><Colour>${esc(r.route_color)}</Colour><TextColour>${esc(r.route_text_color || 'FFFFFF')}</TextColour></Presentation>`);
    w('            </Line>');
  }
  w('          </lines>');
  w('          <scheduledStopPoints>');
  for (const s of stopList) {
    w(`            <ScheduledStopPoint id="${esc(id('ScheduledStopPoint', s.stop_id))}" version="1">`);
    w(`              <Name>${esc(s.stop_name)}</Name>`);
    w(`              <Location><Longitude>${esc(s.stop_lon)}</Longitude><Latitude>${esc(s.stop_lat)}</Latitude></Location>`);
    w(`              <PublicCode>${esc(s.stop_code || s.stop_id)}</PublicCode>`);
    w('            </ScheduledStopPoint>');
  }
  w('          </scheduledStopPoints>');
  w('          <stopAssignments>');
  stopList.forEach((s, i) => {
    w(`            <PassengerStopAssignment id="${esc(id('PassengerStopAssignment', s.stop_id))}" version="1" order="${i + 1}">`);
    w(`              <ScheduledStopPointRef ref="${esc(id('ScheduledStopPoint', s.stop_id))}" version="1"/>`);
    w(`              <StopPlaceRef ref="${esc(id('StopPlace', s.stop_id))}" version="1"/>`);
    w('            </PassengerStopAssignment>');
  });
  w('          </stopAssignments>');
  w('          <journeyPatterns>');
  const sortedPatterns = [...patterns.values()].sort((a, b) => byCodeUnits(a.id, b.id));
  for (const p of sortedPatterns) {
    w(`            <ServiceJourneyPattern id="${esc(id('ServiceJourneyPattern', p.id))}" version="1">`);
    w(`              <RouteRef ref="${esc(id('Route', p.route))}" version="1"/>`);
    w('              <pointsInSequence>');
    p.stops.forEach((s, i) => {
      // Na pierwszym słupku nikt nie wysiada, z krańca nikt nie odjeżdża (7.2 reguła 6).
      const flags = `${i === 0 ? '<ForAlighting>false</ForAlighting>' : ''}${i === p.stops.length - 1 ? '<ForBoarding>false</ForBoarding>' : ''}`;
      w(`                <StopPointInJourneyPattern id="${esc(id('StopPointInJourneyPattern', `${p.id}-${i + 1}`))}" version="1" order="${i + 1}"><ScheduledStopPointRef ref="${esc(id('ScheduledStopPoint', s))}" version="1"/>${flags}</StopPointInJourneyPattern>`);
    });
    w('              </pointsInSequence>');
    w('            </ServiceJourneyPattern>');
  }
  w('          </journeyPatterns>');
  w('        </ServiceFrame>');

  // --- kalendarz: typ dnia = usługa GTFS, przypisany do okresu ważności i do dat wyjątków
  w(`        <ServiceCalendarFrame id="${esc(id('ServiceCalendarFrame', 'calendar'))}" version="1">`);
  w('          <dayTypes>');
  for (const c of calendar) {
    const days = WEEKDAY_NAMES.filter(([k]) => c[k] === '1').map(([, n]) => n).join(' ');
    w(`            <DayType id="${esc(id('DayType', c.service_id))}" version="1">`);
    w(`              <Name>${esc(c.service_id)}</Name>`);
    if (days) w(`              <properties><PropertyOfDay><DaysOfWeek>${days}</DaysOfWeek></PropertyOfDay></properties>`);
    w('            </DayType>');
  }
  w('          </dayTypes>');
  w('          <operatingPeriods>');
  w(`            <OperatingPeriod id="${esc(id('OperatingPeriod', `${start}-${end}`))}" version="1"><FromDate>${isoDate(start)}T00:00:00</FromDate><ToDate>${isoDate(end)}T23:59:59</ToDate></OperatingPeriod>`);
  w('          </operatingPeriods>');
  w('          <dayTypeAssignments>');
  let order = 0;
  for (const c of calendar) {
    order++;
    w(`            <DayTypeAssignment id="${esc(id('DayTypeAssignment', c.service_id))}" version="1" order="${order}"><OperatingPeriodRef ref="${esc(id('OperatingPeriod', `${start}-${end}`))}" version="1"/><DayTypeRef ref="${esc(id('DayType', c.service_id))}" version="1"/></DayTypeAssignment>`);
  }
  for (const d of calendarDates) {
    order++;
    w(`            <DayTypeAssignment id="${esc(id('DayTypeAssignment', `${d.service_id}-${d.date}`))}" version="1" order="${order}"><Date>${isoDate(d.date)}</Date><DayTypeRef ref="${esc(id('DayType', d.service_id))}" version="1"/><isAvailable>${d.exception_type === '1' ? 'true' : 'false'}</isAvailable></DayTypeAssignment>`);
  }
  w('          </dayTypeAssignments>');
  w('        </ServiceCalendarFrame>');

  // --- kursy z czasami
  w(`        <TimetableFrame id="${esc(id('TimetableFrame', 'journeys'))}" version="1">`);
  w('          <vehicleJourneys>');
  let journeys = 0;
  for (const t of [...trips].sort((a, b) => byCodeUnits(a.trip_id, b.trip_id))) {
    const times = timesOf.get(t.trip_id) ?? [];
    if (!t.pattern) continue;
    const p = patterns.get(t.pattern);
    journeys++;
    w(`            <ServiceJourney id="${esc(id('ServiceJourney', t.trip_id))}" version="1">`);
    if (t.operator_trip_id) w(`              <PrivateCode>${esc(t.operator_trip_id)}</PrivateCode>`);
    w(`              <dayTypes><DayTypeRef ref="${esc(id('DayType', t.service_id))}" version="1"/></dayTypes>`);
    w(`              <ServiceJourneyPatternRef ref="${esc(id('ServiceJourneyPattern', p.id))}" version="1"/>`);
    w(`              <OperatorRef ref="${esc(operatorRef)}" version="1"/>`);
    w(`              <LineRef ref="${esc(id('Line', t.route_id))}" version="1"/>`);
    w('              <passingTimes>');
    times.forEach((st, i) => {
      const a = netexTime(st.arrival_time);
      const d = netexTime(st.departure_time);
      w(`                <TimetabledPassingTime version="1"><StopPointInJourneyPatternRef ref="${esc(id('StopPointInJourneyPattern', `${p.id}-${i + 1}`))}" version="1"/><ArrivalTime>${a.time}</ArrivalTime>${a.offset ? `<ArrivalDayOffset>${a.offset}</ArrivalDayOffset>` : ''}<DepartureTime>${d.time}</DepartureTime>${d.offset ? `<DepartureDayOffset>${d.offset}</DepartureDayOffset>` : ''}</TimetabledPassingTime>`);
    });
    w('              </passingTimes>');
    w('            </ServiceJourney>');
  }
  w('          </vehicleJourneys>');
  w('        </TimetableFrame>');

  // --- bloki (brygady), gdy migawka kursów je zna
  if (blocks.size) {
    w(`        <VehicleScheduleFrame id="${esc(id('VehicleScheduleFrame', 'blocks'))}" version="1">`);
    w('          <blocks>');
    for (const [b, list] of [...blocks].sort((x, y) => byCodeUnits(x[0], y[0]))) {
      w(`            <Block id="${esc(id('Block', b))}" version="1">`);
      w(`              <dayTypes>${[...new Set(list.map((tid) => trips.find((t) => t.trip_id === tid).service_id))].sort(byCodeUnits).map((s) => `<DayTypeRef ref="${esc(id('DayType', s))}" version="1"/>`).join('')}</dayTypes>`);
      w(`              <journeys>${list.sort(byCodeUnits).map((tid) => `<ServiceJourneyRef ref="${esc(id('ServiceJourney', tid))}" version="1"/>`).join('')}</journeys>`);
      w('            </Block>');
    }
    w('          </blocks>');
    w('        </VehicleScheduleFrame>');
  }

  w('      </frames>');
  w('    </CompositeFrame>');
  w('  </dataObjects>');
  w('</PublicationDelivery>');
  const xml = `${out.join('\n')}\n`;
  return {
    xml,
    counts: {
      stop_places: stopList.length,
      lines: routes.length,
      routes: netexRoutes.size,
      journey_patterns: patterns.size,
      day_types: calendar.length,
      service_journeys: journeys,
      blocks: blocks.size,
      dangling_refs: danglingRefs(xml).length,
    },
  };
}

/** Odwołania (`ref="…"`) bez definicji (`id="…"`) w tym samym dokumencie. */
export function danglingRefs(xml) {
  const ids = new Set([...xml.matchAll(/\sid="([^"]*)"/gu)].map((m) => m[1]));
  return [...new Set([...xml.matchAll(/\sref="([^"]*)"/gu)].map((m) => m[1]))].filter((r) => !ids.has(r));
}

/** `netex.zip` z jednym dokumentem; znacznik czasu archiwum = dzień ważności rozkładu. */
export function netexZip(netex, validFrom) {
  return writeZip([{ name: NETEX_FILE, data: netex.xml }], { date: validFrom });
}
