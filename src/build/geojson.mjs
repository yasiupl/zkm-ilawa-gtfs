// GeoJSON (RFC 7946): `stops.geojson` — słupki, `routes.geojson` — przebiegi wariantów (SPEC 9.1).
//
// Wyprowadzone z paczki GTFS tej samej budowy (rdzeń) i z rejestru przebiegów, z którego
// pochodzi `shapes.txt`. Każdy słupek jest osobnym punktem (zasada 12). Właściwości mają
// nazwy i wartości z GTFS (`stop_name`, `route_short_name`, `route_color` bez `#`); listy są
// w liczbie mnogiej (`route_ids`, `trip_headsigns`).
//
// Plik jest odtwarzalny co do bajtu (10.2): stała kolejność, znacznik = początek
// ważności rozkładu, żadnego czasu budowy.
import { parseCsv } from '../lib/csv.mjs';
import { naturalCompare } from './gtfs.mjs';

const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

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
  const meta = { feed_version: g.info.feed_version ?? null, feed_start_date: g.info.feed_start_date || null };
  const routeById = new Map(g.routes.map((r) => [r.route_id, r]));
  const tripById = new Map(g.trips.map((t) => [t.trip_id, t]));

  // --- słupki: linie i kierunki z odjazdów (bez przyjazdu na kraniec — z niego nikt nie odjeżdża)
  const routesAt = new Map();
  const headsignsAt = new Map();
  for (const st of g.stopTimes) {
    if (st.pickup_type === '1') continue;
    const t = tripById.get(st.trip_id);
    if (!t) continue;
    if (!routesAt.has(st.stop_id)) { routesAt.set(st.stop_id, new Set()); headsignsAt.set(st.stop_id, new Set()); }
    routesAt.get(st.stop_id).add(t.route_id);
    if (t.trip_headsign) headsignsAt.get(st.stop_id).add(t.trip_headsign);
  }
  const shortName = (routeId) => routeById.get(routeId)?.route_short_name ?? routeId;
  const routeOrder = (a, b) => naturalCompare(shortName(a), shortName(b)) || byCodeUnits(a, b);
  const regStops = registers?.stops ?? new Map();
  const stops = {
    type: 'FeatureCollection',
    properties: { ...meta, agency_name: g.agency.agency_name ?? null },
    features: [...g.stops].sort((a, b) => byCodeUnits(a.stop_id, b.stop_id)).map((s) => {
      const routeIds = [...(routesAt.get(s.stop_id) ?? [])].sort(routeOrder);
      return {
        type: 'Feature',
        id: s.stop_id,
        geometry: { type: 'Point', coordinates: [Number(s.stop_lon), Number(s.stop_lat)] },
        properties: {
          stop_id: s.stop_id,
          stop_code: s.stop_code,
          stop_name: s.stop_name,
          route_ids: routeIds,
          route_short_names: routeIds.map(shortName),
          trip_headsigns: [...(headsignsAt.get(s.stop_id) ?? [])].sort(byCodeUnits),
          terminus_only: !routeIds.length,
          disputed: regStops.get(s.stop_id)?.status === 'sporny',
          agency_name: g.agency.agency_name ?? null,
        },
      };
    }),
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
          route_short_name: r.route_short_name ?? null,
          route_long_name: r.route_long_name || null,
          route_color: r.route_color || null,
          variant_id: reg?.variant ?? null,
          direction_id: Number(u.direction),
          basic: variant ? variant.basic : null,
          shape_id: shapeId,
          trip_headsigns: [...u.headsigns].sort(byCodeUnits),
          variant_count: 1,
          trip_count: u.trips,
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
