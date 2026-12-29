// Geometria na odległościach miejskich: płaskie przybliżenie wokół punktu (błąd < 0,1%
// na kilku kilometrach), bez bibliotek. Punkty jako pary `[lat, lon]` — tak jak w rejestrze
// przebiegów — albo obiekty `{lat, lon}`.

const R_EARTH = 6371000;
const RAD = Math.PI / 180;

const lat = (p) => (Array.isArray(p) ? p[0] : p.lat);
const lon = (p) => (Array.isArray(p) ? p[1] : p.lon);

/** Odległość w metrach. */
export function distanceM(a, b) {
  const dx = (lon(b) - lon(a)) * RAD * Math.cos(((lat(a) + lat(b)) / 2) * RAD);
  const dy = (lat(b) - lat(a)) * RAD;
  return Math.hypot(dx, dy) * R_EARTH;
}

/** Rzut punktu na odcinek `a–b`: `{distance, t, point}`, `t` ∈ [0, 1] wzdłuż odcinka. */
export function projectOnSegment(p, a, b) {
  const k = Math.cos(lat(a) * RAD);
  const ax = lon(a) * k;
  const ay = lat(a);
  const bx = lon(b) * k - ax;
  const by = lat(b) - ay;
  const px = lon(p) * k - ax;
  const py = lat(p) - ay;
  const len2 = bx * bx + by * by;
  const t = len2 > 0 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
  const point = [lat(a) + (lat(b) - lat(a)) * t, lon(a) + (lon(b) - lon(a)) * t];
  return { distance: distanceM(p, point), t, point };
}

/** Kierunek jazdy `a → b` w stopniach od północy, zgodnie ze wskazówkami zegara. */
export function bearingDeg(a, b) {
  const dx = (lon(b) - lon(a)) * Math.cos(((lat(a) + lat(b)) / 2) * RAD);
  const dy = lat(b) - lat(a);
  return ((Math.atan2(dx, dy) / RAD) + 360) % 360;
}

/** Różnica dwóch kierunków w stopniach, 0…180. */
export function angleDiff(x, y) {
  const d = Math.abs(x - y) % 360;
  return d > 180 ? 360 - d : d;
}

/** Długość łamanej w metrach. */
export function lengthM(points) {
  let s = 0;
  for (let i = 1; i < points.length; i++) s += distanceM(points[i - 1], points[i]);
  return s;
}

/** Najmniejsza odległość punktu od łamanej. */
export function distanceToPolylineM(p, points) {
  if (!points.length) return Infinity;
  if (points.length === 1) return distanceM(p, points[0]);
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    const d = projectOnSegment(p, points[i - 1], points[i]).distance;
    if (d < best) best = d;
  }
  return best;
}

/**
 * Położenie punktu na łamanej, szukane od indeksu `from` w przód: `{index, t, along, distance}`
 * — `index` to numer odcinka, `along` metry od początku łamanej. Przebieg mija słupki po kolei,
 * więc szukanie w przód nie myli pętli (ten sam punkt w drodze tam i z powrotem).
 */
export function locateOnPolyline(p, points, { from = 0, fromT = 0 } = {}) {
  let best = null;
  let along = 0;
  for (let i = 1; i < points.length; i++) {
    const segLen = distanceM(points[i - 1], points[i]);
    if (i - 1 >= from) {
      const pr = projectOnSegment(p, points[i - 1], points[i]);
      const t = i - 1 === from ? Math.max(pr.t, fromT) : pr.t;
      const d = t === pr.t ? pr.distance : distanceM(p, [lat(points[i - 1]) + (lat(points[i]) - lat(points[i - 1])) * t, lon(points[i - 1]) + (lon(points[i]) - lon(points[i - 1])) * t]);
      if (!best || d < best.distance - 1e-9) best = { index: i - 1, t, along: along + segLen * t, distance: d };
    }
    along += segLen;
  }
  return best;
}

/** Fragment łamanej między dwoma położeniami z `locateOnPolyline`. */
export function slicePolyline(points, start, end) {
  const at = (loc) => {
    const a = points[loc.index];
    const b = points[Math.min(loc.index + 1, points.length - 1)];
    return [lat(a) + (lat(b) - lat(a)) * loc.t, lon(a) + (lon(b) - lon(a)) * loc.t];
  };
  const out = [at(start)];
  for (let i = start.index + 1; i <= end.index; i++) out.push([lat(points[i]), lon(points[i])]);
  out.push(at(end));
  return out.filter((p, i) => i === 0 || p[0] !== out[i - 1][0] || p[1] !== out[i - 1][1]);
}

/** Punkty co najwyżej co `stepM` metrów wzdłuż łamanej (do porównań punkt–łamana). */
export function densify(points, stepM = 10) {
  if (points.length < 2) return points.map((p) => [lat(p), lon(p)]);
  const out = [[lat(points[0]), lon(points[0])]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const n = Math.max(1, Math.ceil(distanceM(a, b) / stepM));
    for (let k = 1; k <= n; k++) out.push([lat(a) + ((lat(b) - lat(a)) * k) / n, lon(a) + ((lon(b) - lon(a)) * k) / n]);
  }
  return out;
}

/**
 * Odległość Hausdorffa dwóch łamanych (metry): największe odejście jednej od drugiej,
 * w obie strony — „o ile ten odcinek wyszedłby inaczej”.
 */
export function hausdorffM(a, b, stepM = 10) {
  if (a.length < 2 || b.length < 2) return Infinity;
  const one = (x, y) => {
    let worst = 0;
    for (const p of densify(x, stepM)) {
      const d = distanceToPolylineM(p, y);
      if (d > worst) worst = d;
    }
    return worst;
  };
  return Math.max(one(a, b), one(b, a));
}

/** Mediana liczb (pusta lista → `null`). */
export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export const round = (x, digits = 0) => (Number.isFinite(x) ? Number(x.toFixed(digits)) : x);
