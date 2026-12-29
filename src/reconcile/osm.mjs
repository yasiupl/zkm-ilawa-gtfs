// Wycinek OpenStreetMap jako wejście uzgadniacza (SPEC 4.2, 8.1, 8.2, zasada 8).
//
// Mapa zmienia się pod nami (precedens: zamknięty most), więc każdy wynik, który z niej
// powstaje, niesie wersję wycinka — skrót SHA-256 pliku i datę stanu mapy z jego treści.
// Uzgadniacz nie pyta Overpassa ani publicznego trasownika: wycinek jest plikiem, a trasowanie
// liczy się na nim lokalnie, więc ten sam wycinek daje zawsze ten sam przebieg.
//
// Obsługiwane postaci: odpowiedź Overpass w JSON i OSM XML (Overpass, osmium, JOSM).
// PBF trzeba wcześniej przyciąć i przepisać do XML (`osmium extract -b … -o wycinek.osm`).
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../lib/hash.mjs';
import { angleDiff, bearingDeg, distanceM, projectOnSegment } from './geo.mjs';

/** Obiekty z tym samym numerem bliżej niż tyle metrów to jeden słupek (pozycja zatrzymania i peron). */
export const SAME_STOP_M = 30;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1)));
  return ENTITIES[e] ?? m;
});
const attrs = (s) => {
  const out = {};
  for (const m of s.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = decode(m[2] ?? m[3]);
  return out;
};

function parseXml(text) {
  const nodes = new Map();
  const ways = [];
  let date = null;
  let maxStamp = null;
  const stamp = (a) => {
    if (a.timestamp && (!maxStamp || a.timestamp > maxStamp)) maxStamp = a.timestamp;
  };
  const meta = /<meta\b([^>]*)\/?>/.exec(text);
  if (meta) date = attrs(meta[1]).osm_base ?? null;
  const root = /<osm\b([^>]*)>/.exec(text);
  if (!date && root) date = attrs(root[1]).timestamp ?? null;
  const re = /<(node|way)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g;
  for (const m of text.matchAll(re)) {
    const a = attrs(m[2]);
    stamp(a);
    const tags = {};
    const body = m[4] ?? '';
    for (const t of body.matchAll(/<tag\b([^>]*)\/?>/g)) {
      const ta = attrs(t[1]);
      if (ta.k !== undefined) tags[ta.k] = ta.v ?? '';
    }
    if (m[1] === 'node') {
      const lat = Number(a.lat);
      const lon = Number(a.lon);
      if (Number.isFinite(lat) && Number.isFinite(lon)) nodes.set(String(a.id), { id: String(a.id), lat, lon, tags });
    } else {
      const refs = [...body.matchAll(/<nd\b([^>]*)\/?>/g)].map((n) => String(attrs(n[1]).ref));
      ways.push({ id: String(a.id), nodes: refs, tags });
    }
  }
  return { nodes, ways, date: date ?? maxStamp, dateSource: date ? 'osm_base' : maxStamp ? 'max_timestamp' : null };
}

function parseOverpassJson(json) {
  const nodes = new Map();
  const ways = [];
  let maxStamp = null;
  for (const e of json.elements ?? []) {
    if (e.timestamp && (!maxStamp || e.timestamp > maxStamp)) maxStamp = e.timestamp;
    if (e.type === 'node' && Number.isFinite(e.lat) && Number.isFinite(e.lon)) nodes.set(String(e.id), { id: String(e.id), lat: e.lat, lon: e.lon, tags: e.tags ?? {} });
    else if (e.type === 'way') ways.push({ id: String(e.id), nodes: (e.nodes ?? []).map(String), tags: e.tags ?? {} });
  }
  const base = json.osm3s?.timestamp_osm_base ?? null;
  return { nodes, ways, date: base ?? maxStamp, dateSource: base ? 'osm_base' : maxStamp ? 'max_timestamp' : null };
}

/**
 * Wczytuje wycinek. `date` — data stanu mapy z treści pliku (nie z czasu modyfikacji pliku,
 * który zmienia się przy kopiowaniu); `dateOverride` z polecenia, gdy plik jej nie niesie.
 */
export function readOsmExtract(file, { dateOverride = null } = {}) {
  const buf = fs.readFileSync(file);
  const head = buf.subarray(0, 64).toString('utf8').trimStart();
  let parsed;
  let format;
  if (head.startsWith('{')) {
    format = 'overpass-json';
    parsed = parseOverpassJson(JSON.parse(buf.toString('utf8')));
  } else if (head.startsWith('<')) {
    format = 'osm-xml';
    parsed = parseXml(buf.toString('utf8'));
  } else {
    throw new Error(`Nieznana postać wycinka OSM (${path.basename(file)}): obsługiwane są OSM XML i JSON z Overpassa; PBF przepisz do XML`);
  }
  const date = dateOverride ?? (parsed.date ? String(parsed.date).slice(0, 10) : null);
  return {
    format,
    fingerprint: { file: path.basename(file), date, sha256: sha256(buf), bytes: buf.length },
    dateSource: dateOverride ? 'polecenie' : parsed.dateSource,
    nodes: parsed.nodes,
    ways: parsed.ways,
  };
}

/** Czy przebieg powstał z tego samego wycinka (pierwsza implementacja zapisywała 16 znaków skrótu). */
export function sameExtract(fingerprint, extract) {
  const old = fingerprint?.osm_extract?.sha256;
  return Boolean(old && old.length >= 16 && extract.fingerprint.sha256.startsWith(old));
}

// ------------------------------------------------------------------ słupki po numerze (8.1)

const STOP_TAGS = (t) => t.highway === 'bus_stop' || t.public_transport === 'platform' || t.public_transport === 'stop_position' || t.amenity === 'bus_station';

/** Numer z tagu `ref` w postaci kanonicznej rejestru (`02401` → `024-01` według wzorca z profilu). */
export function canonicalRef(ref, profile, knownIds) {
  const s = String(ref).trim();
  if (knownIds?.has(s)) return s;
  const cfg = profile.sources?.epasazer?.stop_id;
  if (cfg?.pattern) {
    const compact = s.replace(/[^0-9A-Za-z]/g, '');
    const re = new RegExp(cfg.pattern, 'u');
    if (re.test(compact)) return compact.replace(re, cfg.format);
  }
  return s;
}

/** Obiekty przystankowe wycinka według numeru słupka. */
export function stopsByRef(extract, profile, knownIds) {
  const out = new Map();
  // `tag` — wartość tagu w całości (np. `005-01;005-02`), `ref` — jeden numer z niej.
  const add = (ref, obj) => {
    for (const part of String(ref).split(';')) {
      if (!part.trim()) continue;
      const id = canonicalRef(part, profile, knownIds);
      if (!out.has(id)) out.set(id, []);
      out.get(id).push({ ...obj, ref: part.trim(), tag: String(ref) });
    }
  };
  for (const n of extract.nodes.values()) {
    if (n.tags.ref && STOP_TAGS(n.tags)) add(n.tags.ref, { type: 'node', id: n.id, lat: n.lat, lon: n.lon, kind: n.tags.public_transport ?? n.tags.highway ?? null, name: n.tags.name ?? null });
  }
  for (const w of extract.ways) {
    if (!w.tags.ref || !STOP_TAGS(w.tags)) continue;
    const pts = w.nodes.map((id) => extract.nodes.get(id)).filter(Boolean);
    if (!pts.length) continue;
    add(w.tags.ref, { type: 'way', id: w.id, lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length, lon: pts.reduce((s, p) => s + p.lon, 0) / pts.length, kind: w.tags.public_transport ?? w.tags.highway ?? null, name: w.tags.name ?? null });
  }
  return out;
}

/** Grupy obiektów z jednym numerem: obiekty dalej niż `SAME_STOP_M` od siebie to różne miejsca. */
export function placesOf(objects) {
  const places = [];
  for (const o of objects) {
    const p = places.find((pl) => pl.some((x) => distanceM(x, o) <= SAME_STOP_M));
    if (p) p.push(o);
    else places.push([o]);
  }
  return places;
}

// ------------------------------------------------------------------ trasowanie

/** Klasy dróg przejezdnych dla autobusu i prędkość do wag (km/h) — wybór najszybszej drogi jak w trasownikach samochodowych. */
const SPEED = {
  motorway: 90, trunk: 70, primary: 50, secondary: 50, tertiary: 40, unclassified: 30, residential: 30,
  living_street: 10, service: 15, road: 20, busway: 40, bus_guideway: 40,
  motorway_link: 50, trunk_link: 40, primary_link: 40, secondary_link: 40, tertiary_link: 30,
};

function busAllowed(t) {
  if (t.area === 'yes') return false;
  const yes = (v) => v === 'yes' || v === 'designated' || v === 'permissive';
  const no = (v) => v === 'no' || v === 'private';
  if (yes(t.bus) || yes(t.psv)) return true;
  if (no(t.access) || no(t.motor_vehicle) || no(t.vehicle) || no(t.bus) || no(t.psv)) return false;
  return SPEED[t.highway] !== undefined;
}

function speedOf(t) {
  const m = /^(\d+)/.exec(String(t.maxspeed ?? ''));
  const max = m ? Number(m[1]) : null;
  const base = SPEED[t.highway] ?? 20;
  return max ? Math.min(base, max) || base : base;
}

/** Kierunki jazdy autobusu po drodze: `[naprzód, wstecz]`. */
function directionsOf(t) {
  const busBoth = ['no'].includes(t['oneway:bus']) || ['no'].includes(t['oneway:psv']) || t.busway === 'opposite_lane';
  const ow = t.oneway;
  if (ow === '-1' || ow === 'reverse') return [busBoth, true];
  if (ow === 'yes' || ow === 'true' || ow === '1' || (t.junction === 'roundabout' && ow !== 'no')) return [true, busBoth];
  return [true, true];
}

/**
 * Graf dróg przejezdnych z wycinka. Krawędź niesie czas przejazdu w sekundach i długość.
 * @returns {{adj: Map<string, {to, s, m}[]>, edges: object[], index: Map<string, number[]>, nodes: Map}}
 */
export function buildRoadGraph(extract) {
  const adj = new Map();
  const edges = [];
  const link = (a, b, s, m) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push({ to: b, s, m });
  };
  for (const w of extract.ways) {
    if (!w.tags.highway || !busAllowed(w.tags)) continue;
    const [fwd, bwd] = directionsOf(w.tags);
    const v = (speedOf(w.tags) * 1000) / 3600;
    for (let i = 1; i < w.nodes.length; i++) {
      const a = extract.nodes.get(w.nodes[i - 1]);
      const b = extract.nodes.get(w.nodes[i]);
      if (!a || !b) continue;
      const m = distanceM(a, b);
      const s = m / v;
      if (fwd) link(a.id, b.id, s, m);
      if (bwd) link(b.id, a.id, s, m);
      edges.push({ a: a.id, b: b.id, fwd, bwd, s, m, way: w.id });
    }
  }
  // Siatka ~200 m na indeks krawędzi — dociąganie słupka do najbliższej drogi.
  const index = new Map();
  const cell = (lat, lon) => `${Math.floor(lat / 0.002)}|${Math.floor(lon / 0.003)}`;
  edges.forEach((e, i) => {
    const a = extract.nodes.get(e.a);
    const b = extract.nodes.get(e.b);
    const cells = new Set([cell(a.lat, a.lon), cell(b.lat, b.lon), cell((a.lat + b.lat) / 2, (a.lon + b.lon) / 2)]);
    for (const c of cells) {
      if (!index.has(c)) index.set(c, []);
      index.get(c).push(i);
    }
  });
  return { adj, edges, index, nodes: extract.nodes, cell };
}

/**
 * Najbliższa krawędź do punktu (w promieniu `maxM`). Z kierunkiem `bearing` (stopnie) wybieramy
 * drogę, po której da się jechać mniej więcej w tę stronę: inaczej punkt przy drodze
 * dwujezdniowej trafiałby na przeciwną jezdnię, a trasa — w zawracanie przez pół miasta.
 * `dirs` — dozwolone kierunki jazdy po wybranej krawędzi (`fwd`: a → b, `bwd`: b → a).
 */
export function snap(graph, point, { maxM = 100, bearing = null } = {}) {
  const [lat, lon] = point;
  const c0 = graph.cell(lat, lon).split('|').map(Number);
  const candidates = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (const i of graph.index.get(`${c0[0] + dy}|${c0[1] + dx}`) ?? []) {
        const e = graph.edges[i];
        const a = graph.nodes.get(e.a);
        const b = graph.nodes.get(e.b);
        const pr = projectOnSegment(point, a, b);
        if (pr.distance > maxM) continue;
        const dirs = { fwd: e.fwd, bwd: e.bwd };
        if (bearing !== null) {
          const along = bearingDeg(a, b);
          dirs.fwd = e.fwd && angleDiff(along, bearing) <= 90;
          dirs.bwd = e.bwd && angleDiff((along + 180) % 360, bearing) <= 90;
        }
        candidates.push({ edge: i, t: pr.t, point: pr.point, distance: pr.distance, dirs, fits: dirs.fwd || dirs.bwd });
      }
    }
  }
  const better = (x, y) => x.distance < y.distance - 1e-9 || (Math.abs(x.distance - y.distance) <= 1e-9 && x.edge < y.edge);
  let best = null;
  for (const c of candidates) if (c.fits && (!best || better(c, best))) best = c;
  if (best) return best;
  // Żadna droga w pobliżu nie prowadzi w tę stronę — bierzemy najbliższą, jak bez kierunku.
  for (const c of candidates) if (!best || better(c, best)) best = c;
  if (best) best.dirs = { fwd: graph.edges[best.edge].fwd, bwd: graph.edges[best.edge].bwd };
  return best;
}

class Heap {
  constructor() { this.a = []; }
  push(x) {
    const a = this.a;
    a.push(x);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] < a[i][0] || (a[p][0] === a[i][0] && a[p][1] <= a[i][1])) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        const less = (x, y) => a[x][0] < a[y][0] || (a[x][0] === a[y][0] && a[x][1] < a[y][1]);
        if (l < a.length && less(l, m)) m = l;
        if (r < a.length && less(r, m)) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
  get size() { return this.a.length; }
}

/**
 * Najszybsza droga autobusu między dwoma punktami (dociągniętymi do dróg wycinka).
 * `fromBearing`/`toBearing` — kierunek jazdy w punktach (z dotychczasowego przebiegu).
 * Deterministyczna: przy równych czasach wygrywa mniejszy identyfikator węzła.
 * @returns {{points: number[][], lengthM: number, seconds: number}|{failed: 'snap'|'path'}}
 */
export function route(graph, from, to, { snapM = 100, fromBearing = null, toBearing = null } = {}) {
  const s = snap(graph, from, { maxM: snapM, bearing: fromBearing });
  const t = snap(graph, to, { maxM: snapM, bearing: toBearing });
  if (!s || !t) return { failed: 'snap' };
  const es = graph.edges[s.edge];
  const et = graph.edges[t.edge];
  // Ten sam odcinek drogi i jazda zgodna z kierunkiem — bez szukania.
  if (s.edge === t.edge && ((t.t >= s.t && s.dirs.fwd && t.dirs.fwd) || (t.t <= s.t && s.dirs.bwd && t.dirs.bwd))) {
    return { points: [s.point, t.point], lengthM: distanceM(s.point, t.point), seconds: es.s * Math.abs(t.t - s.t) };
  }
  const START = '@start';
  const END = '@end';
  const extra = new Map();
  const addExtra = (a, b, sec, m) => {
    if (!extra.has(a)) extra.set(a, []);
    extra.get(a).push({ to: b, s: sec, m });
  };
  if (s.dirs.fwd) addExtra(START, es.b, es.s * (1 - s.t), es.m * (1 - s.t));
  if (s.dirs.bwd) addExtra(START, es.a, es.s * s.t, es.m * s.t);
  if (t.dirs.fwd) addExtra(et.a, END, et.s * t.t, et.m * t.t);
  if (t.dirs.bwd) addExtra(et.b, END, et.s * (1 - t.t), et.m * (1 - t.t));
  const dist = new Map([[START, 0]]);
  const prev = new Map();
  const heap = new Heap();
  heap.push([0, START]);
  const done = new Set();
  while (heap.size) {
    const [d, u] = heap.pop();
    if (done.has(u)) continue;
    done.add(u);
    if (u === END) break;
    for (const e of [...(graph.adj.get(u) ?? []), ...(extra.get(u) ?? [])]) {
      const nd = d + e.s;
      const cur = dist.get(e.to);
      if (cur === undefined || nd < cur - 1e-9 || (Math.abs(nd - cur) <= 1e-9 && String(u) < String(prev.get(e.to)))) {
        dist.set(e.to, nd);
        prev.set(e.to, u);
        heap.push([nd, e.to]);
      }
    }
  }
  if (!prev.has(END)) return { failed: 'path' };
  const chain = [];
  for (let u = END; u !== undefined; u = prev.get(u)) chain.push(u);
  chain.reverse();
  const points = chain.map((id) => (id === START ? s.point : id === END ? t.point : [graph.nodes.get(id).lat, graph.nodes.get(id).lon]));
  let lengthM = 0;
  for (let i = 1; i < points.length; i++) lengthM += distanceM(points[i - 1], points[i]);
  return { points, lengthM, seconds: dist.get(END) };
}
