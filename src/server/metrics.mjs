// `metrics` — jeden cel zbierania na instancję (13.5).
//
// Źródła: rejestr procesu serwera (`gtfs_errors_total`), rejestr silnika RT każdego
// przewoźnika, pliki stanu pobieraczy (`<raw>/<slug>/stan/pobieracz-*.json`) i zadania nocnego
// (`<out>/<slug>/state/nightly.json`) oraz to, co serwer wie sam (wydanie, migawka, archiwum
// surowe). Rodzinę, którą wystawia już silnik, bierzemy od silnika — serwer jej nie dubluje.
// Wszystko z pamięci albo z małych plików czytanych po zmianie: `metrics` jest bez
// uwierzytelnienia, więc nie może niczego przeliczać (NF7).
import fs from 'node:fs';
import path from 'node:path';
import { processRegistry, labelKey, renderFamilies } from '../lib/metrics.mjs';
import { engineStats } from './views.mjs';

export const METRICS_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const HELP = {
  gtfs_build_info: 'Wydanie serwowane przez instancję (stała 1): feed_version i wydawca',
  gtfs_release_info: 'Bieżące wydanie GTFS (stała 1)',
  gtfs_gate_passed: 'Czy ostatnia budowa przeszła bramkę (1) czy została odrzucona (0)',
  gtfs_gate_findings: 'Błędy i ostrzeżenia bramki w ostatniej budowie',
  gtfs_build_age_seconds: 'Czas od końca ostatniej budowy, z dowolnym wynikiem',
  gtfs_snapshot_age_seconds: 'Czas od ostatniego udanego pobrania strumienia pojazdów',
  gtfs_raw_archive_bytes: 'Rozmiar archiwum surowego',
  gtfs_raw_archive_last_write_age_seconds: 'Czas od ostatniego zapisu do archiwum surowego',
  gtfs_vehicles: 'Pojazdy w kanałach: związane z kursem i bez wiązania',
  gtfs_binding_vehicles: 'Pojazdy według poziomu wiązania z kursem',
  gtfs_binding_conflicts_total: 'Dwa pojazdy na jednym wykonaniu kursu',
  gtfs_calendar_mismatch: 'Typ dnia przewoźnika inny niż w wydaniu dla doby bieżącej (1)',
  gtfs_delay_seconds: 'Odchyłka floty od rozkładu',
  gtfs_punctuality_ratio: 'Udział punktualnych przejazdów ostatniej zamkniętej doby',
};

const HISTORY_SCAN_TTL_MS = 60000;
const punctualityCache = new Map(); // slug → {atMs, value}

/** Udział punktualnych przejazdów z `punctuality.json` doby — kilka znanych nazw pola (pytanie w `.praca`). */
function ratioOf(v) {
  if (!v || typeof v !== 'object') return null;
  for (const k of ['punctual_ratio', 'ratio', 'punctuality_ratio']) {
    for (const where of [v, v.razem, v.summary, v.total]) {
      if (Number.isFinite(where?.[k])) return where[k];
    }
  }
  // Kształt dotychczasowy: `razem.punktualnosc` w procentach.
  if (Number.isFinite(v.razem?.punktualnosc)) return v.razem.punktualnosc / 100;
  return null;
}

/** Ostatnia zamknięta doba z plikiem punktualności (zadanie nocne) — katalog przeglądany najwyżej raz na minutę. */
function lastPunctuality(op, nowMs, log) {
  const hit = punctualityCache.get(op.slug);
  if (hit && nowMs - hit.atMs < HISTORY_SCAN_TTL_MS) return hit.value;
  let value = null;
  const dir = path.join(op.dirs.out, 'history');
  try {
    const today = op.serviceDay(nowMs);
    const days = fs.readdirSync(dir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d < today).sort().reverse();
    for (const d of days) {
      const file = path.join(dir, d, 'punctuality.json');
      if (!fs.existsSync(file)) continue;
      value = ratioOf(JSON.parse(fs.readFileSync(file, 'utf8')));
      break;
    }
  } catch (e) {
    if (e.code !== 'ENOENT') log?.error('metrics-punctuality', e);
  }
  punctualityCache.set(op.slug, { atMs: nowMs, value });
  return value;
}

const SERVER_OWNED = new Set(['gtfs_build_info', 'gtfs_release_info', 'gtfs_build_age_seconds']);

export function renderMetrics({ cfg, operators, nowMs, log }) {
  const families = new Map();

  const family = (name, help, type) => {
    let f = families.get(name);
    if (!f) {
      f = { name, help: help ?? HELP[name] ?? name, type, samples: new Map() };
      families.set(name, f);
    }
    return f;
  };
  const add = (name, labels, value, type = 'gauge', help = undefined) => {
    if (value === null || value === undefined || Number.isNaN(value)) return;
    const f = family(name, help, type);
    const k = labelKey(labels);
    const prev = f.samples.get(k);
    // Ten sam licznik z dwóch plików stanu (np. dwa uruchomienia) — sumujemy; miernik — ostatni.
    if (prev && f.type === 'counter') prev.value += Number(value);
    else f.samples.set(k, { labels, value: Number(value) });
  };
  const addFamilies = (list, extra) => {
    for (const f of list ?? []) {
      if (!f?.name || !Array.isArray(f.samples)) continue;
      for (const s of f.samples) add(f.name, { ...extra, ...(s.labels ?? {}) }, s.value, f.type === 'counter' ? 'counter' : 'gauge', f.help);
    }
  };
  const age = (ms) => (Number.isFinite(ms) ? Math.max(0, (nowMs - ms) / 1000) : Infinity);

  addFamilies(processRegistry.toFamilies(), {});

  for (const op of operators.values()) {
    const L = { operator: op.slug };
    // Najpierw statystyki silnika: to one ustawiają jego mierniki w rejestrze — czytane później
    // byłyby o jedno odpytanie spóźnione, a w pierwszym puste.
    const stats = engineStats(op, nowMs, log);
    addFamilies(op.registry.toFamilies(), L);
    // Własną próbkę dokładamy tylko, gdy silnik nie dał jej dla tego przewoźnika (np. NaN przed
    // pierwszą zamkniętą dobą — wtedy wskaźnik z zestawienia nocnego).
    const mine = (name) => ![...(families.get(name)?.samples.values() ?? [])].some((s) => s.labels.operator === op.slug);

    // wydanie i budowa
    const nightly = op.nightly();
    const feedVersion = op.release?.feedVersion ?? nightly?.feed_version ?? null;
    if (feedVersion) add('gtfs_build_info', { ...L, feed_version: feedVersion, publisher: cfg.brand.name }, 1);
    if (op.release) add('gtfs_release_info', { ...L, release: op.release.name }, 1);
    if (nightly && typeof nightly.gate_passed === 'boolean') add('gtfs_gate_passed', L, nightly.gate_passed ? 1 : 0);
    for (const [severity, n] of Object.entries(nightly?.findings ?? {})) {
      if (Number.isFinite(n)) add('gtfs_gate_findings', { ...L, severity }, n);
    }
    add('gtfs_build_age_seconds', L, age(nightly?.build_end_ms));
    // Informacje o wydaniu podaje serwer według tego, co faktycznie wydaje (budowa mogła odrzucić
    // paczkę albo wydanie czeka na wczytanie); pozostałe rodziny procesu budowy — z pliku stanu.
    addFamilies((nightly?.families ?? []).filter((f) => !SERVER_OWNED.has(f?.name)), L);

    // migawka i silnik RT
    const snapshotAge = op.snapshotAgeS(nowMs);
    if (mine('gtfs_snapshot_age_seconds')) add('gtfs_snapshot_age_seconds', L, snapshotAge === null ? Infinity : snapshotAge);
    if (stats) {
      if (mine('gtfs_vehicles') && stats.vehicles) {
        for (const state of ['bound', 'unbound']) add('gtfs_vehicles', { ...L, state }, stats.vehicles[state] ?? 0);
      }
      if (mine('gtfs_binding_vehicles') && stats.levels) {
        for (const level of ['1', '2', '3', 'none']) add('gtfs_binding_vehicles', { ...L, level }, stats.levels[level] ?? 0);
      }
      if (mine('gtfs_binding_conflicts_total') && Number.isFinite(stats.conflicts_total)) add('gtfs_binding_conflicts_total', L, stats.conflicts_total, 'counter');
      if (mine('gtfs_calendar_mismatch') && stats.calendar_mismatch !== undefined && stats.calendar_mismatch !== null) add('gtfs_calendar_mismatch', L, Number(stats.calendar_mismatch));
      if (mine('gtfs_delay_seconds') && stats.delay) {
        for (const stat of ['median', 'p90', 'min', 'max']) {
          if (Number.isFinite(stats.delay[stat])) add('gtfs_delay_seconds', { ...L, stat }, stats.delay[stat]);
        }
      }
    }
    if (mine('gtfs_punctuality_ratio')) {
      const ratio = lastPunctuality(op, nowMs, log);
      if (ratio !== null) add('gtfs_punctuality_ratio', L, ratio);
    }

    // archiwum surowe (A): `source` = magazyn — strumień albo dokumenty
    const raw = op.rawArchiveStats(nowMs);
    for (const source of ['stream', 'documents']) {
      const s = raw[source];
      if (!s) continue;
      add('gtfs_raw_archive_bytes', { ...L, source }, s.bytes ?? 0);
      add('gtfs_raw_archive_last_write_age_seconds', { ...L, source }, age(s.lastWriteMs));
    }

    // pobieracze: rodziny z ich plików stanu (m.in. gtfs_source_requests_total)
    for (const st of op.fetcherStates()) addFamilies(st.value.families, L);
  }

  return renderFamilies([...families.values()].map((f) => ({ name: f.name, help: f.help, type: f.type, samples: [...f.samples.values()] })));
}
