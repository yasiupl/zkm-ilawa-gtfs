// Kalendarz przewoźnika (8.3): typ dnia na każdą dobę, odczytany z odpowiedzi
// `departures/date/{c}/{słupek}/{RRRRMMDD}` systemu tablic zapisanych w archiwum.
//
// To wejście kontrolne: budowa go nie używa, serwer wiąże nim dane bieżące (6.7), a rozbieżność
// z rejestrem kalendarza idzie do raportu i do metryki. Liczy go zadanie nocne z archiwum, bez
// sieci. Nie zgadujemy (zasada 4): doba, dla której odpowiedzi podają różne typy dnia, nie
// dostaje typu — trafia do `findings`; typ spoza profilu zostaje (alarm rozbieżności ma go
// zobaczyć), ale też idzie do `findings`.
//
// Adapter zgodności: pierwsza implementacja zapisywała `departures/date` do archiwum strumienia,
// nie do magazynu dokumentów (pomiar na `surowe-zywe/2026-12-08.jsonl`: 798 odpowiedzi, typ dnia
// dla 45 dób od 8.12.2026 do 21.01.2027, bez sprzeczności). `streamDayTypeObservations` czyta je
// stamtąd i podaje do `carrierCalendar` jako `observations`.
import { addDays, dateRange, expandDate } from './lib/time.mjs';
import { epasazerUrl } from './adapters/epasazer/fetch.mjs';
import { SOURCE, legacyErrorOf, parseDeparturesDate, sourceProfile } from './adapters/epasazer/parse.mjs';

const DEPARTURES_RE = /(?:^|\/)departures\/date\/([^/?#]+)\/([^/?#]+)\/(\d{8})$/;

/** Doba zapytania `departures/date` (`YYYY-MM-DD`) z adresu albo ścieżki; `null` dla innych adresów i przewoźników. */
export function departuresDateOf(urlOrPath, carrier) {
  const m = DEPARTURES_RE.exec(String(urlOrPath ?? '').replace(/[?#].*$/, ''));
  if (!m || decodeURIComponent(m[1]) !== String(carrier)) return null;
  const date = expandDate(m[3]);
  return Number.isNaN(Date.parse(`${date}T00:00:00Z`)) ? null : date;
}

function observationOf({ date, url, sha, body, archive, fetched }, profile) {
  const { dayType, dayTypes, departures } = parseDeparturesDate(body, profile, { date });
  return { date, dayType, dayTypes, departures: departures.length, url, sha, archive, fetched };
}

const isOkRecord = (r) => r.zrodlo === SOURCE && r.sha && !r.blad
  && (r.status === undefined || r.status === null || r.status === 200);

/**
 * @param {object|null} documents magazyn dokumentów (`archiveFor(...).documents`) albo `null`
 * @param {{from: string, to: string, scanFrom?: string, observations?: object[]}} range
 *   doby kalendarza `from…to`; spisy dokumentów czytamy od `scanFrom` (domyślnie `from` minus
 *   `departures_days_ahead` z profilu i jeden dzień — o dalsze doby nikt nie pytał);
 *   `observations` — dodatkowe obserwacje (adapter zgodności strumienia)
 * @returns {{days: Object<string,string>, sources: {day, url, sha, archive?}[], findings: object[], missing: string[], stats: object}}
 */
export function carrierCalendar(documents, { from, to, scanFrom = null, observations = [] } = {}, profile) {
  const src = sourceProfile(profile);
  const known = new Set(profile.day_types ?? []);
  const firstScan = scanFrom ?? addDays(from, -((src.departures_days_ahead ?? 0) + 1));
  const stats = { responses: 0, with_day_type: 0, empty: 0, unreadable: 0 };
  const all = [...observations];
  for (const d of documents ? documents.days() : []) {
    if (d < firstScan || d > to) continue;
    for (const r of documents.records(d).records) {
      if (!isOkRecord(r)) continue;
      const date = departuresDateOf(r.url, src.carrier);
      if (!date || date < from || date > to) continue;
      let body;
      try {
        body = JSON.parse(documents.content(r.sha).toString('utf8'));
      } catch {
        stats.unreadable++;
        continue;
      }
      all.push(observationOf({ date, url: r.url, sha: r.sha, body, archive: 'documents', fetched: d }, profile));
    }
  }

  const findings = [];
  const byDay = new Map(); // doba → Map(typ → Map(url|sha → źródło))
  const seen = new Set();
  for (const o of all) {
    if (o.date < from || o.date > to) continue;
    const key = `${o.url}|${o.sha}`;
    if (seen.has(key)) continue; // ta sama treść pod tym samym adresem to jeden dowód
    seen.add(key);
    stats.responses++;
    if (!o.dayTypes.length) {
      stats.empty++;
      continue;
    }
    stats.with_day_type++;
    if (o.dayTypes.length > 1) {
      findings.push({ kind: 'mixed_response', day: o.date, day_types: o.dayTypes, url: o.url, sha: o.sha });
      continue;
    }
    if (!byDay.has(o.date)) byDay.set(o.date, new Map());
    const types = byDay.get(o.date);
    if (!types.has(o.dayType)) types.set(o.dayType, new Map());
    types.get(o.dayType).set(key, { url: o.url, sha: o.sha, archive: o.archive });
  }

  const days = {};
  const sources = [];
  for (const [date, types] of [...byDay].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (types.size > 1) {
      findings.push({
        kind: 'conflict',
        day: date,
        observations: [...types].sort().map(([dayType, m]) => ({ day_type: dayType, sources: [...m.values()].map(({ url, sha }) => ({ url, sha })) })),
      });
      continue;
    }
    const [[dayType, m]] = [...types];
    days[date] = dayType;
    for (const s of [...m.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0))) {
      sources.push({ day: date, url: s.url, sha: s.sha, ...(s.archive === 'documents' ? {} : { archive: s.archive }) });
    }
    if (!known.has(dayType)) findings.push({ kind: 'unknown_day_type', day: date, day_type: dayType });
  }
  const missing = from && to && from <= to ? dateRange(from, to).filter((d) => !(d in days)) : [];
  return { days, sources, findings, missing, stats };
}

/**
 * Adapter zgodności: obserwacje typu dnia z odpowiedzi `departures/date` w archiwum strumienia
 * (format pierwszej implementacji). Nieudane odpowiedzi — także zapisane po staremu jako treść
 * `{blad, tresc}` — pomija.
 * @param {object} stream magazyn strumienia (`archiveFor(...).stream`)
 * @param {{days?: string[], from?: string, to?: string}} [opts] doby archiwum do przeczytania (domyślnie wszystkie)
 */
export async function streamDayTypeObservations(stream, { days = null, from = null, to = null } = {}, profile) {
  const src = sourceProfile(profile);
  const out = [];
  for (const day of days ?? stream.days()) {
    for await (const r of stream.read(day)) {
      if (!r.ok || r.source !== SOURCE || typeof r.path !== 'string') continue;
      const date = departuresDateOf(r.path, src.carrier);
      if (!date || (from && date < from) || (to && date > to) || legacyErrorOf(r.body)) continue;
      out.push(observationOf({ date, url: epasazerUrl(profile, r.path), sha: r.sha, body: r.body, archive: 'stream', fetched: day }, profile));
    }
  }
  return out;
}
