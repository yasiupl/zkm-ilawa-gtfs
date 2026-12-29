// GeoJSON (RFC 7946): `stops.geojson` — słupki, `routes.geojson` — przebiegi wariantów (SPEC 9.1).
//
// Wyprowadzone z paczki GTFS tej samej budowy (rdzeń) i z rejestru przebiegów, z którego
// pochodzi `shapes.txt`. Każdy słupek jest osobnym punktem (zasada 12). Właściwości obejmują
// pola dotychczasowych odpowiedzi (`id`, `name`, `lines`, `directions`; `line`, `color`,
// `headsigns`, `variants`, `trips`), żeby dotychczasowi odbiorcy działali bez zmian.
//
// Plik jest odtwarzalny co do bajtu (10.2): stała kolejność, znacznik publikacji = dzień
// ważności rozkładu, żadnego czasu budowy.
import { parseCsv } from '../lib/csv.mjs';
import { naturalCompare } from './gtfs.mjs';

const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isoDate = (yyyymmdd) => `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;

function read(files) {
  const get = (name) => {
    const v = files instanceof Map ? files.get(name) : files.find((f) => f.name === name)?.data;
    return v === undefined ? '' : String(v);
  };
  return {
    agency: parseCsv(get('agency.txt'))[0] ?? {},
    stops: parseCsv(get('stops.txt')),
    routes: parseCsv(get('routes.txt')),
    trips: parseCsv(get('trips.txt')),
    stopTimes: parseCsv(get('stop_times.txt')),
    shapes: parseCsv(get('shapes.txt')),
    info: parseCsv(get('feed_info.txt'))[0] ?? {},
  };
}

/** @returns {{stops: object, routes: object}} dwa obiekty FeatureCollection */
export function buildGeojson({ files, registers = null }) {
  const g = read(files);
  const meta = { feed_version: g.info.feed_version ?? null, published: g.info.feed_start_date ? isoDate(g.info.feed_start_date) : null };
  const routeById = new Map(g.routes.map((r) => [r.route_id, r]));
  const tripById = new Map(g.trips.map((t) => [t.trip_id, t]));

  // --- słupki: linie i kierunki z odjazdów (bez przyjazdu na kraniec — z niego nikt nie odjeżdża)
  const linesAt = new Map();
  const dirsAt = new Map();
  for (const st of g.stopTimes) {
    if (st.pickup_type === '1') continue;
    const t = tripById.get(st.trip_id);
    if (!t) continue;
    const line = routeById.get(t.route_id)?.route_short_name ?? t.route_id;
    if (!linesAt.has(st.stop_id)) { linesAt.set(st.stop_id, new Set()); dirsAt.set(st.stop_id, new Set()); }
    linesAt.get(st.stop_id).add(line);
    if (t.trip_headsign) dirsAt.get(st.stop_id).add(t.trip_headsign);
  }
  const regStops = registers?.stops ?? new Map();
  const stops = {
    type: 'FeatureCollection',
    properties: { ...meta, operator: g.agency.agency_name ?? null },
    features: [...g.stops].sort((a, b) => byCodeUnits(a.stop_id, b.stop_id)).map((s) => ({
      type: 'Feature',
      id: s.stop_id,
      geometry: { type: 'Point', coordinates: [Number(s.stop_lon), Number(s.stop_lat)] },
      properties: {
        id: s.stop_id,
        stop_id: s.stop_id,
        stop_code: s.stop_code,
        name: s.stop_name,
        lines: [...(linesAt.get(s.stop_id) ?? [])].sort(naturalCompare),
        directions: [...(dirsAt.get(s.stop_id) ?? [])].sort(byCodeUnits),
        terminus_only: !linesAt.has(s.stop_id),
        disputed: regStops.get(s.stop_id)?.status === 'sporny',
        operator: g.agency.agency_name ?? null,
      },
    })),
  };

  // --- przebiegi wariantów: jeden obiekt na przebieg z shapes.txt
  const points = new Map();
  for (const p of g.shapes) {
    if (!points.has(p.shape_id)) points.set(p.shape_id, []);
    points.get(p.shape_id).push([Number(p.shape_pt_sequence), Number(p.shape_pt_lon), Number(p.shape_pt_lat)]);
  }
  const variantOfShape = new Map(registers ? [...registers.shapes.values()].map((s) => [s.shape_id, s]) : []);
  const usage = new Map();
  for (const t of g.trips) {
    if (!t.shape_id) continue;
    const u = usage.get(t.shape_id) ?? { trips: 0, routeId: t.route_id, direction: t.direction_id, headsigns: new Set() };
    u.trips++;
    if (t.trip_headsign) u.headsigns.add(t.trip_headsign);
    usage.set(t.shape_id, u);
  }
  const routes = {
    type: 'FeatureCollection',
    properties: { ...meta, split: 'variant' },
    features: [...usage.keys()].filter((id) => points.has(id)).sort((a, b) => {
      const ra = routeById.get(usage.get(a).routeId)?.route_short_name ?? '';
      const rb = routeById.get(usage.get(b).routeId)?.route_short_name ?? '';
      return naturalCompare(ra, rb) || byCodeUnits(a, b);
    }).map((shapeId) => {
      const u = usage.get(shapeId);
      const r = routeById.get(u.routeId) ?? {};
      const reg = variantOfShape.get(shapeId) ?? null;
      const variant = reg ? registers.variants.get(reg.variant) : null;
      return {
        type: 'Feature',
        id: reg?.variant ?? shapeId,
        geometry: { type: 'LineString', coordinates: points.get(shapeId).sort((x, y) => x[0] - y[0]).map(([, lon, lat]) => [lon, lat]) },
        properties: {
          route_id: u.routeId,
          line: r.route_short_name ?? null,
          name: r.route_long_name || null,
          color: r.route_color ? `#${r.route_color}` : null,
          variant: reg?.variant ?? null,
          direction_id: Number(u.direction),
          basic: variant ? variant.basic : null,
          shape_id: shapeId,
          headsigns: [...u.headsigns].sort(byCodeUnits),
          variants: 1,
          trips: u.trips,
          geometry_source: reg?.source ?? null,
          osm_extract_date: reg?.fingerprint?.osm_extract?.date ?? null,
        },
      };
    }),
  };
  return { stops, routes };
}

/** Tekst pliku: JSON bez wcięć, ze stałą kolejnością kluczy (kolejność budowy obiektów). */
export const geojsonText = (fc) => `${JSON.stringify(fc)}\n`;
