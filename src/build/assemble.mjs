// Składanie modelu rozkładu (SPEC 7, CONTRACTS §8): strony Rozkładu7xp z archiwum jednej doby
// + rejestry → kursy z kluczami i lista ustaleń do raportu budowy.
//
// Podział pracy między źródłami (7.1, 7.2 reguła 1): **ciąg słupków daje rejestr wariantów,
// godziny — Rozkład7xp**. Strona `rozQR` pokazuje odjazdy ze słupka razem z przebiegiem kursu:
// godzinę przy każdym przystanku i samą nazwę, bez numeru słupka. Przebieg przypinamy do wariantu
// po nazwach (słupki dopasowujemy po numerze z wariantu, nigdy po nazwie z wykazu — 8.1), a numer
// słupka bliźniaczego bierzemy z wariantu (reguła 4). Rozkłady przystankowe `r7xp` są dowodem,
// który słupek ma odjazd o danej godzinie: po nich rozpoznajemy wiersze przebiegu, którym źródło
// nie umie nadać nazwy, i liczymy, ile razy wariant poprawił słupek bliźniaczy.
//
// Budowa nie wychodzi do sieci i nie czyta wyników poprzednich budów — wejście to wyłącznie strony
// z archiwum tej doby i rejestry, więc dwie budowy z tych samych wejść dają ten sam model.
import { makeKey } from '../key.mjs';
import { localParts, formatHm } from '../lib/time.mjs';
import { pageOf, stopsLatLng, linie, rozQR, r7xp, nameKey, dayTypeOfLpDay, sourceOf } from '../adapters/rozklad7xp/parse.mjs';
import { departuresOfPage, eventIndex, matchDepartures, twinIndex } from '../adapters/rozklad7xp/control.mjs';

const MIN = 60;
/** Reguła 3: fragment to ten sam przejazd, gdy godziny zgadzają się co do minuty (±1 min). */
const FRAGMENT_TOLERANCE_S = 60;
/** Reguły 2 i 11: na końcu kursu dokładamy najwyżej dwa słupki (kraniec i jeden przed nim). */
const MAX_TERMINAL_STOPS = 2;
/** Ile przykładów niesie wpis raportu — reszta jest w liczniku. */
const EXAMPLES = 12;

/** Porządek po jednostkach kodu — niezależny od ustawień regionalnych procesu (10.2). */
const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hm = (secs) => formatHm(secs);

/** Mediana z listy liczb; przy parzystej liczbie — wyższa ze środkowych, jak w sprawdzonej pierwszej implementacji. */
function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// Ustalenia o jednym kursie niosą `trip` (klucz kursu), żeby raport różnic łączył je z kursem.
// Klucz powstaje dopiero na końcu składania, więc przykład trzyma odnośnik (pole symbolowe —
// kopiuje się przy `{ ...ex }`, a JSON go pomija) i klucz wpisujemy przy wypisaniu listy.
const COURSE = Symbol('course');
function withTrip(example) {
  if (!example || typeof example !== 'object' || !example[COURSE]) return example;
  const { [COURSE]: ref, ...rest } = example;
  return ref.key ? { trip: ref.key, ...rest } : rest;
}

/** Zbieracz ustaleń: jeden wpis raportu na regułę i rodzaj, z licznikiem i przykładami. */
class Findings {
  constructor() {
    this.groups = new Map();
    this.single = [];
  }

  add(rule, kind, severity, message, example, extra = null) {
    const id = `${rule}|${kind}`;
    let g = this.groups.get(id);
    if (!g) {
      g = { rule, kind, severity, message, count: 0, examples: [], byLine: {}, extra: {} };
      this.groups.set(id, g);
    }
    g.count++;
    if (rank(severity) > rank(g.severity)) g.severity = severity;
    if (example?.line !== undefined) g.byLine[example.line] = (g.byLine[example.line] ?? 0) + 1;
    if (g.examples.length < EXAMPLES) g.examples.push(example);
    if (extra) Object.assign(g.extra, extra);
  }

  /** Wpis pojedynczy (kolizja kluczy, podsumowanie) — bez zwijania. */
  push(rule, severity, message, data) {
    this.single.push({ rule, severity, message, data });
  }

  list() {
    const out = [...this.single];
    for (const g of this.groups.values()) {
      const data = { kind: g.kind, count: g.count, ...g.extra, examples: g.examples.map(withTrip) };
      if (Object.keys(g.byLine).length) data.by_line = sortObject(g.byLine);
      out.push({ rule: g.rule, severity: g.severity, message: `${g.message}: ${g.count}`, data });
    }
    return out.sort((a, b) => byCodeUnits(a.rule, b.rule) || rank(b.severity) - rank(a.severity) || byCodeUnits(a.data?.kind ?? '', b.data?.kind ?? '') || byCodeUnits(a.message, b.message));
  }
}
const rank = (s) => ({ info: 0, warning: 1, error: 2 })[s] ?? 0;
const sortObject = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => byCodeUnits(a, b)));

/** Doba archiwum stron, gdy wołający jej nie podał: data lokalna najpóźniejszego odczytu. */
function dayOfDocuments(documents, tz) {
  let max = null;
  for (const { record } of documents.values()) {
    const t = record?.t_ms;
    if (Number.isFinite(t) && (max === null || t > max)) max = t;
  }
  return max === null ? null : localParts(max, tz).date;
}

// ---------------------------------------------------------------------------------------------
// Strony

/**
 * Czyta wszystkie strony doby. Każda nieczytelna strona to wpis w raporcie, nie przerwanie budowy.
 */
function readPages(documents, profile, findings) {
  const out = { inputs: [], stops: [], patterns: [], observations: [], timetables: [] };
  const urls = [...documents.keys()].sort(byCodeUnits);
  for (const url of urls) {
    const { record, text } = documents.get(url);
    const page = pageOf(url);
    if (!page.kind) {
      findings.add('4.2', 'unknown_page', 'warning', 'Strona spoza znanych rodzajów Rozkładu7xp — pominięta', { url });
      continue;
    }
    out.inputs.push({ url, sha: record?.sha ?? null });
    let parsed;
    try {
      if (page.kind === 'stopsLatLng') parsed = stopsLatLng(text);
      else if (page.kind === 'linie') parsed = linie(text);
      else if (page.kind === 'rozQR') parsed = rozQR(text, profile);
      else parsed = r7xp(text, profile);
    } catch (err) {
      findings.add('4.2', 'unreadable_page', 'error', 'Strona nieczytelna dla parsera', { url, error: String(err?.message ?? err) });
      continue;
    }
    for (const p of parsed.problems) findings.add('4.2', p.kind, p.severity, PROBLEM_TITLES[p.kind] ?? `Problem strony (${p.kind})`, { url, ...p.data, message: p.message });

    if (page.kind === 'stopsLatLng') out.stops = parsed.stops;
    else if (page.kind === 'linie') out.patterns = parsed.patterns;
    else if (page.kind === 'r7xp') out.timetables.push({ url, stopId: page.params.stopId, line: page.params.line, page: parsed });
    else {
      // Typ dnia: etykieta wybranego przycisku na stronie; `LpDay` z adresu jest kontrolą.
      const fromLp = dayTypeOfLpDay(page.params.lpDay, profile);
      const dayType = parsed.dayType ?? fromLp;
      if (parsed.dayType && fromLp && parsed.dayType !== fromLp) {
        findings.add('4.2', 'day_type_mismatch', 'error', 'Typ dnia na stronie inny niż w zapytaniu (LpDay)', { url, page: parsed.dayType, query: fromLp });
      }
      if (!dayType) {
        findings.add('4.2', 'day_type_unknown', 'error', 'Strona odjazdów bez rozpoznanego typu dnia — odjazdy pominięte', { url });
        continue;
      }
      for (const d of parsed.departures) {
        out.observations.push({ url, dayType, line: d.line, stopId: page.params.stopId, time: d.time, letters: d.letters, direction: d.direction, run: d.run });
      }
    }
  }
  return out;
}

const PROBLEM_TITLES = {
  unknown_day_label: 'Nieznana etykieta typu dnia (brak w profilu przewoźnika)',
  broken_page: 'Strona uszkodzona',
  missing_timetable: 'Źródło nie ma rozkładu słupka (strona „Brak rozkładu”)',
  letter_without_legend: 'Litera przy minutach bez wpisu w legendzie strony',
  unrecognized_letter: 'Litera legendy bez znaczenia rozpoznanego przez profil',
  broken_run_row: 'Wiersz przebiegu kursu bez godziny',
  departure_mismatch: 'Godzina odjazdu w nagłówku inna niż w pierwszym wierszu przebiegu',
  broken_departure: 'Odjazd bez linii albo bez komórek nagłówka',
  truncated_name: 'Nazwa słupka urwana w środku encji — nazwa z rejestru przystanków',
  unnamed_run_row: 'Wiersze przebiegu z godziną, bez nazwy przystanku',
  departure_without_run: 'Odjazd bez przebiegu (przyjazd na kraniec)',
  terminal_page_broken: 'Strona krańca uszkodzona (pusty „Kierunek”, błąd PHP)',
  broken_row: 'Nieczytelny wiersz rozkładu przystankowego',
};

// ---------------------------------------------------------------------------------------------
// Dowody: który słupek ma odjazd linii o danej godzinie

/**
 * Indeks dowodów z rozkładów przystankowych (`r7xp`, w tym strony krańców z godzinami przyjazdu)
 * i z samych stron odjazdów (`rozQR` — słupek, o który pytano, jest znany z adresu).
 */
function evidenceIndex(timetables, observations) {
  const idx = new Map();
  const add = (dayType, line, stopId, time) => {
    const k = `${dayType}|${line}|${stopId}`;
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push(time);
  };
  for (const t of timetables) {
    if (t.page.missing) continue;
    for (const [dayType, list] of Object.entries(t.page.days)) for (const d of list) add(dayType, t.line, t.stopId, d.time);
  }
  for (const o of observations) add(o.dayType, o.line, o.stopId, o.time);
  const stopsOf = new Map();
  for (const k of idx.keys()) {
    const [dayType, line, stopId] = k.split('|');
    const g = `${dayType}|${line}`;
    if (!stopsOf.has(g)) stopsOf.set(g, []);
    stopsOf.get(g).push(stopId);
  }
  for (const list of stopsOf.values()) list.sort(byCodeUnits);
  return {
    has(dayType, line, stopId, time, tol) {
      const list = idx.get(`${dayType}|${line}|${stopId}`);
      return !!list && list.some((t) => Math.abs(t - time) <= tol);
    },
    /** Słupki, na których linia ma jakikolwiek odjazd w tym typie dnia. */
    stopsOf: (dayType, line) => stopsOf.get(`${dayType}|${line}`) ?? [],
  };
}

/** Legendy: litera → wpis, osobno dla strony (słupek + linia) i zbiorczo dla linii. */
function legendIndex(timetables, findings) {
  const atStop = new Map();
  const byLine = new Map();
  for (const t of timetables) {
    if (!t.page.legend.length) continue;
    const m = new Map(t.page.legend.map((e) => [e.letter, e]));
    atStop.set(`${t.stopId}|${t.line}`, m);
    if (!byLine.has(t.line)) byLine.set(t.line, new Map());
    const lm = byLine.get(t.line);
    for (const e of t.page.legend) {
      const prev = lm.get(e.letter);
      if (!prev) lm.set(e.letter, e);
      else if (prev.text !== e.text) {
        findings.add('7.2/13', 'legend_conflict', 'warning', 'Ta sama litera z innym opisem na różnych stronach linii', { line: t.line, letter: e.letter, a: prev.text, b: e.text, url: t.url });
      }
    }
  }
  return {
    entry(line, stopId, letter) {
      return atStop.get(`${stopId}|${line}`)?.get(letter) ?? byLine.get(line)?.get(letter) ?? null;
    },
    byLine,
  };
}

// ---------------------------------------------------------------------------------------------
// Nazwy

function nameTools(registers, stops, profile) {
  const keyCache = new Map();
  const keyOf = (name) => {
    if (!keyCache.has(name)) keyCache.set(name, nameKey(name, profile));
    return keyCache.get(name);
  };
  // Nazwa słupka pochodzi z rejestru przystanków (4.2); wykaz źródła tylko wtedy, gdy rejestr
  // słupka nie zna — wtedy i tak trafi to do raportu, bo kurs wypadnie z wariantu.
  const fromSource = new Map(stops.filter((s) => s.name && !s.nameTruncated).map((s) => [s.id, s.name]));
  const stopKey = (stopId) => {
    const name = registers.stops.get(stopId)?.stop_name ?? fromSource.get(stopId);
    return name ? keyOf(name) : null;
  };
  const byKey = new Map();
  for (const id of [...registers.stops.keys()].sort(byCodeUnits)) {
    const k = stopKey(id);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(id);
  }
  /** Słupki rejestru o tej nazwie — tylko dla kursów spoza rejestru wariantów. */
  const stopsByKey = (k) => byKey.get(k) ?? [];
  /** Wiersz przebiegu ↔ słupek: `null` dla wiersza bez nazwy (o nim decyduje pozycja i dowód). */
  const rowMatchesStop = (row, stopId) => {
    if (!row.name) return null;
    const sk = stopKey(stopId);
    if (!sk) return false;
    const rk = keyOf(row.name);
    if (rk === sk) return true;
    // Nazwa urwana w środku encji („…(obok kościo”) — znany defekt źródła: wystarczy początek.
    return !!row.nameTruncated && rk.length >= 3 && sk.startsWith(rk);
  };
  /** Dwa wiersze przebiegów (reguła 3): ta sama nazwa albo któryś bez nazwy. */
  const rowsSameName = (a, b) => {
    if (!a.name || !b.name) return true;
    const ka = keyOf(a.name);
    const kb = keyOf(b.name);
    if (ka === kb) return true;
    if (a.nameTruncated && kb.startsWith(ka)) return true;
    return !!b.nameTruncated && ka.startsWith(kb);
  };
  return { keyOf, stopKey, stopsByKey, rowMatchesStop, rowsSameName };
}

// ---------------------------------------------------------------------------------------------
// Reguła 3: fragmenty i powtórzone odjazdy

/** Sygnatura odjazdu — ten sam odjazd na dwóch stronach (zachodzące okna) liczymy raz. */
const signature = (o) => `${o.dayType}|${o.line}|${o.stopId}|${o.time}|${o.letters.join('')}|${o.direction}|${o.run.map((r) => `${r.name}@${r.time}${r.letters.join('')}`).join('>')}`;

/**
 * Czy odjazd `f` jest fragmentem kursu `c` (reguła 3): ta sama linia i typ dnia, każdy wiersz
 * fragmentu ma w kursie wiersz o tej samej nazwie z godziną ±1 min, w tej samej kolejności,
 * a ostatni słupek fragmentu leży na kursie. Zwraca indeks wiersza kursu, od którego fragment
 * się zaczyna, albo -1.
 */
function fragmentStart(f, c, names, isSchool) {
  if (f.line !== c.line || f.dayType !== c.dayType || f.run.length > c.run.length) return -1;
  // Kurs codzienny nie jest fragmentem szkolnego, nawet gdy jedzie z nim co do minuty: w ferie
  // szkolny nie wyjeżdża, a ten tak. Dwa zapisy różne tylko dniami nauki to dwa autobusy.
  if (isSchool(f) !== isSchool(c)) return -1;
  const agree = (a, b) => Math.abs(a.time - b.time) <= FRAGMENT_TOLERANCE_S && names.rowsSameName(a, b);
  for (let k0 = 0; k0 < c.run.length; k0++) {
    if (!agree(f.run[0], c.run[k0])) continue;
    let k = k0 + 1;
    let ok = true;
    for (let i = 1; i < f.run.length; i++) {
      while (k < c.run.length && !agree(f.run[i], c.run[k])) k++;
      if (k >= c.run.length) {
        ok = false;
        break;
      }
      k++;
    }
    if (ok) return k0;
  }
  return -1;
}

/**
 * Odjazdy → przejazdy. Najdłuższy przebieg pierwszy: każdy przejazd widać ze wszystkich słupków,
 * które obsługuje, a dopiero odjazd z jego pierwszego słupka ma pełny przebieg. Krótszy odjazd,
 * który jest fragmentem przyjętego, to ten sam przejazd i wypada (reguła 3).
 *
 * `isSchool(odjazd)` — czy odjazd jest tylko w dni nauki szkolnej (litera z legendy).
 */
function discoverRuns(observations, names, isSchool) {
  const unique = new Map();
  for (const o of observations) {
    const s = signature(o);
    if (!unique.has(s)) unique.set(s, o);
  }
  const list = [...unique.values()].sort((a, b) => b.run.length - a.run.length
    || byCodeUnits(a.dayType, b.dayType) || byCodeUnits(a.line, b.line) || a.time - b.time
    || byCodeUnits(a.stopId, b.stopId) || byCodeUnits(a.letters.join(''), b.letters.join('')) || byCodeUnits(signature(a), signature(b)));

  const runs = [];
  const orphans = [];
  const byGroup = new Map();
  for (const o of list) {
    const group = `${o.dayType}|${o.line}`;
    const candidates = byGroup.get(group) ?? [];
    let host = null;
    let at = -1;
    for (const c of candidates) {
      at = fragmentStart(o, c.obs, names, isSchool);
      if (at >= 0) {
        host = c;
        break;
      }
    }
    if (!host && o.run.length < 2) {
      // Jeden wiersz to przyjazd na kraniec widziany ze strony krańca, a nie kurs.
      orphans.push(o);
      continue;
    }
    if (!host) {
      const run = { obs: o, firstStop: [o], sightings: [] };
      runs.push(run);
      if (!byGroup.has(group)) byGroup.set(group, []);
      byGroup.get(group).push(run);
      continue;
    }
    if (at === 0 && o.run.length === host.obs.run.length && o.stopId === host.obs.stopId) {
      // Ten sam odjazd z tego samego słupka drugi raz, z innymi literami („08:16” i „08:16s”).
      host.firstStop.push(o);
    } else {
      host.sightings.push({ obs: o, at });
    }
  }
  return { runs, orphans, unique: unique.size };
}

/** Porządek leksykograficzny ocen wariantu (reguła 9). */
function lexLess(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

// ---------------------------------------------------------------------------------------------
// Reguła 9: przypięcie przebiegu do wariantu

const better = (a, b) => (a.skN !== b.skN ? a.skN < b.skN : a.skU !== b.skU ? a.skU < b.skU : a.conf > b.conf);
const plus = (s, d) => ({ skN: s.skN + (d.skN ?? 0), skU: s.skU + (d.skU ?? 0), conf: s.conf + (d.conf ?? 0) });

/**
 * Najlepsze ułożenie wierszy przebiegu na ciągu wariantu od pozycji `p` (pierwszy wiersz to słupek,
 * o który pytano). Wiersz z nazwą może stanąć tylko na słupku o tej nazwie; wiersz bez nazwy — na
 * dowolnym, a jego godzina liczy się dopiero wtedy, gdy potwierdza ją strona tego słupka.
 * Kolejność ocen: najmniej pominiętych wierszy z nazwą, potem bez nazwy, potem najwięcej potwierdzeń
 * ze stron słupków; przy remisie — wcześniejsza pozycja.
 */
function alignRun(obs, stops, p, names, confirm) {
  const rows = obs.run;
  const n = rows.length;
  const m = stops.length;
  const compatible = (row, k) => {
    const r = names.rowMatchesStop(row, stops[k]);
    return r === null || r === true;
  };
  // g[i][j]: najlepszy wynik dla wierszy i.. na pozycjach ≥ j
  const g = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(null));
  for (let j = 0; j <= m; j++) g[n][j] = { skN: 0, skU: 0, conf: 0 };
  for (let i = n - 1; i >= 1; i--) {
    for (let j = m; j >= p + 1; j--) {
      let best = plus(g[i + 1][j], rows[i].name ? { skN: 1 } : { skU: 1 });
      for (let k = j; k < m; k++) {
        if (!compatible(rows[i], k)) continue;
        const cand = plus(g[i + 1][k + 1], { conf: confirm(rows[i], stops[k]) ? 1 : 0 });
        if (better(cand, best)) best = cand;
      }
      g[i][j] = best;
    }
  }
  const pos = new Array(n).fill(null);
  pos[0] = p;
  let ambiguous = false;
  let j = p + 1;
  for (let i = 1; i < n; i++) {
    const target = g[i][Math.min(j, m)] ?? { skN: 0, skU: 0, conf: 0 };
    let chosen = null;
    let ties = 0;
    for (let k = j; k < m; k++) {
      if (!compatible(rows[i], k)) continue;
      const cand = plus(g[i + 1][k + 1], { conf: confirm(rows[i], stops[k]) ? 1 : 0 });
      if (!better(cand, target) && !better(target, cand)) {
        ties++;
        if (chosen === null) chosen = k;
      }
    }
    if (chosen === null) continue; // wiersz pominięty
    if (ties > 1) ambiguous = true;
    pos[i] = chosen;
    j = chosen + 1;
  }
  const total = plus(g[1][p + 1], { conf: confirm(rows[0], stops[p]) ? 1 : 0 });
  return { pos, skN: total.skN, skU: total.skU, conf: total.conf, ambiguous };
}

// ---------------------------------------------------------------------------------------------
// Kontrola kierunku (7.1): `KierAB` wzorca Rozkładu7xp wobec kierunku wariantu

function lcsTable(a, b, eq = (x, y) => x === y) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) dp[i][j] = eq(a[i], b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  return dp;
}
const lcs = (a, b) => lcsTable(a, b)[0][0];

/**
 * Pary (słupek wariantu, słupek wzorca) o tej samej nazwie i innym numerze — bliźniaki wg wzorca.
 * Ułożenie ciągów woli zgodny numer (waga 2) od samej nazwy (waga 1): nazwy powtarzają się na
 * jednej trasie (trzy „Nowa Wieś” pod rząd), więc ułożenie po samych nazwach dawałoby pozorne bliźniaki.
 */
function twinsAgainstPattern(stopIds, pattern, names) {
  const a = stopIds.map((id) => names.stopKey(id));
  const b = pattern.stops.map((s) => names.stopKey(s.id) ?? names.keyOf(s.name));
  const weight = (i, j) => (stopIds[i] === pattern.stops[j].id ? 2 : a[i] && a[i] === b[j] ? 1 : 0);
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const w = weight(i, j);
      dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1], w ? dp[i + 1][j + 1] + w : 0);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const w = weight(i, j);
    if (w && dp[i][j] === dp[i + 1][j + 1] + w) {
      if (w === 1) out.push({ variant_stop: stopIds[i], pattern_stop: pattern.stops[j].id });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Litery (reguły 8 i 13)

/** Cel z legendy „do Długiej” wobec celu wariantu „Długa”: legenda odmienia nazwę, więc porównujemy rdzeń. */
function sameStem(a, b) {
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i >= Math.max(3, Math.min(a.length, b.length) - 3);
}

/** Tekst legendy bez słowa wstępu („do”, „przez”) i bez dopisku w ukośnikach albo nawiasie. */
function legendTarget(text) {
  return String(text ?? '').replace(/^\s*(do|przez)\s+/iu, '').split(/[/(]/)[0].trim();
}

// ---------------------------------------------------------------------------------------------

/**
 * @param {{documents: Map<string, {record: object, text: string}>, registers: object, profile: object, day?: string}} p
 * @returns {{operator: string, day: string|null, inputs: {url, sha}[], trips: object[], findings: object[]}}
 */
export function assemble({ documents, registers, profile, day = null }) {
  sourceOf(profile); // brak źródła w profilu to błąd konfiguracji, nie pusty model
  const findings = new Findings();
  const tolS = (profile.thresholds?.control_tolerance_min ?? 0) * MIN;
  const pages = readPages(documents, profile, findings);
  const names = nameTools(registers, pages.stops, profile);
  const evidence = evidenceIndex(pages.timetables, pages.observations);
  const legends = legendIndex(pages.timetables, findings);
  const schoolDayTypes = new Set((registers.calendar?.services ?? []).filter((s) => s.school_only).map((s) => s.day_type));
  const ownRange = profile.key?.own_variant_range ?? [32, 63];

  const variantsByLine = new Map();
  for (const v of [...registers.variants.values()].sort((a, b) => byCodeUnits(a.id, b.id))) {
    if (!variantsByLine.has(v.line)) variantsByLine.set(v.line, []);
    variantsByLine.get(v.line).push(v);
  }

  const isSchool = (o) => schoolDayTypes.has(o.dayType) && o.letters.some((l) => legends.entry(o.line, o.stopId, l)?.meaning === 'school');

  // --- przejazdy z odjazdów (reguła 3)
  const { runs, orphans, unique } = discoverRuns(pages.observations, names, isSchool);
  for (const o of orphans) {
    findings.add('7.2/3', 'orphan_arrival', 'warning', 'Przyjazd widziany tylko ze strony słupka, bez kursu, którego byłby końcem', { line: o.line, dayType: o.dayType, stop: o.stopId, time: hm(o.time), url: o.url });
  }

  // --- każdy przejazd: wariant (9), słupki (1, 4, 5, 10), litery (8, 13)
  const courses = [];
  for (const run of runs) {
    const o = run.obs;
    const ex = { line: o.line, dayType: o.dayType, stop: o.stopId, time: hm(o.time), [COURSE]: {} };
    const confirm = (row, stopId) => evidence.has(o.dayType, o.line, stopId, row.time, tolS);

    for (const s of run.sightings) {
      findings.add('7.2/3', 'fragment', 'info', 'Odjazdy ze środka trasy będące fragmentem dłuższego kursu — ten sam przejazd, wypadają', { ...ex, fragment: `${s.obs.stopId} ${hm(s.obs.time)}` });
      const hostLetters = o.run[s.at]?.letters ?? [];
      if (s.obs.letters.join('') !== hostLetters.join('')) {
        findings.add('7.2/13', 'fragment_letters', 'warning', 'Fragment kursu z innymi literami niż kurs na tym samym słupku', { ...ex, fragment: `${s.obs.stopId} ${hm(s.obs.time)}`, fragment_letters: s.obs.letters.join(''), course_letters: hostLetters.join('') });
      }
    }

    // Litery kursu: oznaczenia przy odjeździe z pierwszego słupka. Ten sam odjazd podany dwa razy
    // (z literą i bez) zostaje jednym kursem z literami wspólnymi obu zapisów: zapis bez litery
    // mówi, że kurs jeździ w każdy dzień tego typu. Zapisy różne dniami nauki to osobne kursy (reguła 3).
    let letters = [...o.letters];
    for (const d of run.firstStop.slice(1)) letters = letters.filter((l) => d.letters.includes(l));
    if (run.firstStop.length > 1) {
      findings.add('7.2/3', 'duplicate_departure', 'warning', 'Ten sam odjazd podany kilka razy z różnymi literami — jeden kurs z literami wspólnymi', { ...ex, variants: run.firstStop.map((d) => d.letters.join('') || '—'), letters: letters.join('') });
    }

    // Wariant (reguła 9): ciąg zawierający przebieg z najmniejszą liczbą braków; remis — krótszy,
    // potem niższy numer. Powtórzenia słupka liczą się jak osobne pozycje (`3_5_0`).
    let best = null;
    for (const v of variantsByLine.get(o.line) ?? []) {
      let starts = v.stops.flatMap((s, i) => (s === o.stopId ? [i] : []));
      const byTwin = !starts.length;
      if (byTwin) starts = v.stops.flatMap((s, i) => (names.stopKey(s) && names.stopKey(s) === names.stopKey(o.stopId) ? [i] : []));
      for (const p of starts) {
        const al = alignRun(o, v.stops, p, names, confirm);
        const aligned = al.pos.filter((x) => x !== null).length;
        const score = [al.skN, al.skU, v.stops.length - aligned, v.stops.length, v.variant_no, p];
        if (!best || lexLess(score, best.score)) best = { v, p, al, score, byTwin };
      }
    }
    if (!best || best.al.skN > 0) {
      courses.push(ownVariantCourse(run, letters, best, { names, pages, profile, ownRange, findings, ex }));
      continue;
    }
    const { v, p, al } = best;
    if (al.ambiguous) findings.add('7.2/9', 'ambiguous_alignment', 'info', 'Przebieg da się ułożyć na wariancie na kilka sposobów — wybrane ułożenie potwierdzone stronami słupków', { ...ex, variant: v.id });
    if (al.skU > 0) findings.add('7.2/1', 'unnamed_row_outside_variant', 'warning', 'Wiersz przebiegu bez nazwy poza ciągiem wariantu — pominięty', { ...ex, variant: v.id, rows: al.skU });

    // Słupki z godziną ze źródła. Wiersz bez nazwy daje godzinę tylko wtedy, gdy strona tego
    // słupka ma odjazd linii o tej godzinie — inaczej słupek jest „brakujący” (reguły 10 i 11),
    // a godzina z wiersza zostaje kontrolą wyliczenia.
    const known = new Map();
    const unconfirmed = new Map();
    al.pos.forEach((k, i) => {
      if (k === null) return;
      const row = o.run[i];
      if (i === 0 || row.name || confirm(row, v.stops[k])) known.set(k, i === 0 ? o.time : row.time);
      else unconfirmed.set(k, row.time);
    });
    const knownPos = [...known.keys()].sort((a, b) => a - b);
    const last = knownPos.at(-1);
    let end = last;
    const tail = v.stops.length - 1 - last;
    let terminal = 0;
    if (tail > 0) {
      if (p === 0 && tail <= MAX_TERMINAL_STOPS) {
        terminal = tail;
        end = v.stops.length - 1;
      } else if (p === 0) {
        findings.add('7.2/2', 'short_end', 'warning', 'Kurs kończy się przed krańcem wariantu o więcej niż dwa słupki — nie dokładamy', { ...ex, variant: v.id, missing: tail });
      } else {
        findings.add('7.2/2', 'short_course_end', 'info', 'Kurs skrócony od środka kończy się przed krańcem wariantu — nie wydłużamy', { ...ex, variant: v.id, missing: tail });
      }
    }
    if (p > 0) findings.add('7.2/2', 'short_course', 'info', 'Kurs skrócony od środka — nie wydłużamy go (brak słupków jest prawdziwy)', { ...ex, variant: v.id, from: v.stops[p] });

    const stops = [];
    for (let k = p; k <= end; k++) {
      if (known.has(k)) stops.push({ stopId: v.stops[k], arr: known.get(k), dep: known.get(k), timepoint: 1, how: 'source', pos: k });
      else stops.push({ stopId: v.stops[k], arr: null, dep: null, timepoint: 0, how: k > last ? 'terminal' : 'interpolated', pos: k, control: unconfirmed.get(k) ?? null });
    }

    // Reguła 10: słupek brakujący w środku — liniowo między sąsiadami z godziną ze źródła.
    // Zaokrąglamy do minuty: źródło podaje minuty, a dokładność co do sekundy byłaby udawana.
    for (let i = 0; i < stops.length; i++) {
      if (stops[i].how !== 'interpolated') continue;
      let a = i - 1;
      while (a >= 0 && stops[a].how !== 'source') a--;
      let b = i + 1;
      while (b < stops.length && stops[b].how !== 'source') b++;
      const ta = stops[a].dep;
      const tb = stops[b].arr;
      const t = Math.round((ta + ((tb - ta) * (i - a)) / (b - a)) / MIN) * MIN;
      stops[i].arr = t;
      stops[i].dep = t;
      findings.add('7.2/10', 'interpolated', 'info', 'Słupek wariantu brakujący w środku przebiegu — czas interpolowany, timepoint=0', { ...ex, variant: v.id, stopId: stops[i].stopId, departure_time: hm(t), unnamed_row: stops[i].control === null ? null : hm(stops[i].control) });
    }

    courses.push({ run, variant: v, p, stops, letters, terminal, ex, own: false });
  }

  // --- reguła 11: godzina na dokładanym krańcu — poprzedni słupek + mediana przejazdu odcinka
  // w innych kursach z Rozkładu7xp (tylko godziny ze źródła), co najmniej minuta.
  const segments = new Map();
  for (const c of courses) {
    for (let i = 1; i < c.stops.length; i++) {
      const a = c.stops[i - 1];
      const b = c.stops[i];
      if (a.how !== 'source' || b.how !== 'source' || a.stopId === b.stopId) continue;
      const k = `${a.stopId}>${b.stopId}`;
      if (!segments.has(k)) segments.set(k, []);
      segments.get(k).push(b.arr - a.dep);
    }
  }
  for (const c of courses) {
    for (let i = 0; i < c.stops.length; i++) {
      const s = c.stops[i];
      if (s.how !== 'terminal') continue;
      const prev = c.stops[i - 1];
      const med = median(segments.get(`${prev.stopId}>${s.stopId}`) ?? []);
      const dt = Math.max(MIN, med ?? MIN);
      s.arr = prev.dep + dt;
      s.dep = s.arr;
      findings.add('7.2/2', 'terminal_added', 'info', 'Kraniec dołożony z rejestru wariantów (kurs od pierwszego słupka), timepoint=0', { ...c.ex, variant: c.variant.id, stopId: s.stopId, arrival_time: hm(s.arr), median_s: med, unnamed_row: s.control === null ? null : hm(s.control) });
      if (med === null) findings.add('7.2/11', 'terminal_no_median', 'info', 'Odcinka do krańca nie ma w innych kursach — przyjęta minuta', { ...c.ex, variant: c.variant.id, segment: `${prev.stopId}>${s.stopId}` });
      if (s.control !== null && s.control !== s.arr) {
        findings.add('7.2/11', 'terminal_vs_source', 'info', 'Godzina wyliczona na krańcu różna od wiersza przebiegu bez nazwy', { ...c.ex, variant: c.variant.id, stopId: s.stopId, computed: hm(s.arr), row: hm(s.control) });
      }
    }
  }

  // --- reguła 5: ten sam słupek dwa razy pod rząd → jeden rekord z przyjazdem i odjazdem
  for (const c of courses) {
    const merged = [];
    for (const s of c.stops) {
      const prev = merged.at(-1);
      if (prev && prev.stopId === s.stopId) {
        prev.dep = s.dep;
        prev.visits = (prev.visits ?? 1) + 1;
        prev.timepoint = Math.min(prev.timepoint, s.timepoint);
        if (s.how !== 'source') prev.how = s.how;
        findings.add('7.2/5', 'repeated_stop', 'info', 'Słupek dwa razy pod rząd w wariancie — jeden rekord z postojem wyrównawczym', { ...c.ex, variant: c.variant?.id ?? null, stopId: s.stopId, arr: hm(prev.arr), dep: hm(prev.dep) });
        continue;
      }
      merged.push({ ...s });
    }
    c.stops = merged;
  }

  // --- kontrola kierunku: `KierAB` wzorca wobec kierunku wariantu (7.1 — wariant wygrywa)
  directionControl(courses, pages.patterns, profile, names, findings);

  // --- kursy modelu
  const trips = [];
  for (const c of courses) {
    const o = c.run.obs;
    if (c.stops.length < 2) {
      findings.add('7.2/1', 'too_short', 'error', 'Kurs krótszy niż dwa słupki — pominięty', c.ex);
      continue;
    }
    for (let i = 1; i < c.stops.length; i++) {
      if (c.stops[i].arr < c.stops[i - 1].dep) {
        findings.add('7.2/1', 'time_decreasing', 'warning', 'Godziny kursu maleją między słupkami — dane źródła bez zmian', { ...c.ex, at: c.stops[i].stopId });
        break;
      }
    }
    const school = schoolOf(c, o, legends, schoolDayTypes, findings);
    routeLetterControl(c, o, legends, names, findings);
    let key;
    try {
      key = makeKey({ scheme: profile.key.scheme, dayType: o.dayType, line: o.line, variantNo: c.variantNo ?? c.variant.variant_no, direction: c.direction ?? c.variant.direction, startSecs: c.stops[0].dep });
    } catch (err) {
      findings.add('6.3', 'key_error', 'error', 'Nie da się zbudować klucza kursu', { ...c.ex, error: String(err?.message ?? err) });
      continue;
    }
    c.ex[COURSE].key = key;
    const variantNo = c.variantNo ?? c.variant.variant_no;
    trips.push({
      key,
      dayType: o.dayType,
      line: o.line,
      variantId: c.variantId ?? c.variant.id,
      variantNo,
      direction: c.direction ?? c.variant.direction,
      school,
      letters: [...c.letters].sort(byCodeUnits),
      headsign: c.headsign ?? c.variant.destination,
      ownVariant: variantNo >= ownRange[0] && variantNo <= ownRange[1],
      stops: c.stops.map((s) => ({ stopId: s.stopId, arr: s.arr, dep: s.dep, timepoint: s.timepoint, how: s.how })),
    });
    c.trip = trips.at(-1);
    c.published = true;
  }
  // --- 6.3: kurs szkolny o cechach kursu codziennego dostaje numer 2; codzienny zostaje bez numeru.
  // Dwóch kursów, których nic nie różni, nie numerujemy: to może być jeden przejazd policzony dwa
  // razy, więc klucze się zderzą i bramka zatrzyma paczkę.
  const everyDay = new Set(trips.filter((t) => !t.school).map((t) => t.key));
  for (const c of courses) {
    const trip = c.trip;
    if (!trip?.school || !everyDay.has(trip.key)) continue;
    trip.key = makeKey({ scheme: profile.key.scheme, dayType: trip.dayType, line: trip.line, variantNo: trip.variantNo, direction: trip.direction, startSecs: trip.stops[0].dep, ordinal: 2 });
    c.ex[COURSE].key = trip.key;
    findings.add('6.3', 'second_course', 'info', 'Drugi kurs o tych samych cechach (codzienny i szkolny o tej samej minucie) — klucz z numerem', c.ex);
  }
  trips.sort((a, b) => byCodeUnits(a.key, b.key));

  // --- 6.3/6.4: każdy kurs ma inny klucz; kolizja to błąd, który zatrzymuje bramkę
  for (let i = 1; i < trips.length; i++) {
    if (trips[i].key === trips[i - 1].key) {
      findings.push('6.4', 'error', `Kolizja kluczy kursu ${trips[i].key} — dwa kursy o tej samej linii, wariancie, kierunku i minucie startu`, { key: trips[i].key });
    }
  }

  // --- reguła 4 od strony rozkładów przystankowych: odjazd, który strona słupka podaje na
  // słupku X, a wariant kładzie na bliźniaku X', zostaje na słupku z wariantu — liczymy go
  // i wypisujemy. Ta sama miara co w kontroli zewnętrznej bramki, tylko na modelu.
  const events = eventIndex();
  const tripAt = new Map(); // dzień|linia|słupek|godzina → klucz kursu (do `data.trip` ustaleń stron)
  const at = (dayType, line, stopId, time) => `${dayType}|${line}|${stopId}|${time}`;
  for (const c of courses) {
    if (!c.published) continue;
    const o = c.run.obs;
    for (const s of c.stops) {
      tripAt.set(at(o.dayType, o.line, s.stopId, hm(s.arr)), c.ex[COURSE].key);
      tripAt.set(at(o.dayType, o.line, s.stopId, hm(s.dep)), c.ex[COURSE].key);
      // Postój wyrównawczy (reguła 5) to dwa przejazdy przez słupek — strona słupka pokazuje dwa odjazdy.
      events.add(o.dayType, o.line, s.stopId, s.arr);
      if (s.dep !== s.arr || (s.visits ?? 1) > 1) events.add(o.dayType, o.line, s.stopId, s.dep);
    }
  }
  const departures = pages.timetables.flatMap((t) => departuresOfPage(t.url, t.stopId, t.line, t.page));
  const check = matchDepartures(departures, events, { tolS, twinsOf: twinIndex(registers, profile) });
  const tripOf = (stopId, d, time) => ({ trip: tripAt.get(at(d.dayType, d.line, stopId, time)) ?? null, ...d });
  for (const d of check.onTwin) findings.add('7.2/4', 'twin_corrected', 'info', 'Odjazd ze strony słupka na słupku bliźniaczym wariantu — numer słupka z wariantu', tripOf(d.twin, d, d.package_time));
  for (const d of check.duplicates) findings.add('7.2/3', 'page_duplicate', 'warning', 'Odjazd wypisany na stronie słupka dwa razy (z literą i bez) — jeden kurs', tripOf(d.stopId, d, d.time));
  for (const d of check.broken) findings.add('7.2/1', 'page_departure_without_course', 'warning', 'Odjazd ze strony słupka bez kursu w modelu (kontrola zewnętrzna uzna go za urwany)', d);
  findings.push('10.1', 'info', `Odjazdy ze stron słupków wobec modelu: ${check.departures}`, { departures: check.departures, matched: check.matched, off_by_one: check.offByOne.length, duplicates: check.duplicates.length, on_twin: check.onTwin.length, broken: check.broken.length });

  // --- słupki kursów bez strony rozkładu w archiwum (4.2: „brak strony to wpis w raporcie”) —
  // ich odjazdów kontrola zewnętrzna nie potwierdzi.
  const withPage = new Set(pages.timetables.map((t) => `${t.line}|${t.stopId}`));
  const served = new Set(trips.flatMap((t) => t.stops.map((s) => `${t.line}|${s.stopId}`)));
  for (const k of [...served].sort(byCodeUnits)) {
    if (withPage.has(k)) continue;
    const [line, stopId] = k.split('|');
    findings.add('4.2', 'no_stop_page', 'info', 'Słupek kursów bez strony rozkładu przystankowego w archiwum doby', { line, stopId });
  }

  // --- reguła 12 i podsumowanie
  const lastStart = trips.reduce((m, t) => Math.max(m, t.stops[0].dep), 0);
  const lastTime = trips.reduce((m, t) => Math.max(m, t.stops.at(-1).arr), 0);
  const overMidnight = trips.filter((t) => t.stops.at(-1).arr >= 86400).length;
  findings.push('7.2/12', 'info', `Kursy przez północ (godziny ≥ 24:00 w dobie startu): ${overMidnight}`, { count: overMidnight, last_start: trips.length ? hm(lastStart) : null, last_time: trips.length ? hm(lastTime) : null });
  findings.push('7.2/9', 'info', `Kursy według wariantów: ${trips.length}`, { count: trips.length, by_variant: countBy(trips, (t) => `${t.variantId} ${t.dayType}`), by_day_type: countBy(trips, (t) => t.dayType), by_line: countBy(trips, (t) => t.line), by_direction: countBy(trips, (t) => String(t.direction)), school: trips.filter((t) => t.school).length, observations: pages.observations.length, unique_observations: unique, runs: runs.length });

  return {
    operator: profile.slug,
    day: day ?? dayOfDocuments(documents, profile.tz ?? profile.agency?.timezone),
    inputs: pages.inputs,
    trips,
    findings: findings.list(),
  };
}

function countBy(list, fn) {
  const out = {};
  for (const x of list) out[fn(x)] = (out[fn(x)] ?? 0) + 1;
  return sortObject(out);
}

/**
 * Reguły 8 i 13: do usługi szkolnej trafia kurs typu dnia, dla którego kalendarz ma usługę
 * szkolną, z literą opisaną w legendzie jako dni nauki. Ta sama litera w innym typie dnia to
 * sprzeczność do raportu, a kurs zostaje w usłudze swojego typu dnia.
 */
function schoolOf(c, o, legends, schoolDayTypes, findings) {
  let school = false;
  for (const l of c.letters) {
    const e = legends.entry(o.line, o.stopId, l);
    if (!e) {
      findings.add('7.2/13', 'letter_unknown', 'warning', 'Litera kursu bez wpisu w legendzie żadnej strony linii', { ...c.ex, letter: l });
      continue;
    }
    if (!e.meaning) {
      findings.add('7.2/13', 'letter_unrecognized', 'warning', 'Litera kursu bez znaczenia rozpoznanego przez profil — bez wpływu na usługę', { ...c.ex, letter: l, text: e.text });
      continue;
    }
    if (e.meaning !== 'school') continue;
    if (schoolDayTypes.has(o.dayType)) school = true;
    else findings.add('7.2/13', 'school_letter_contradiction', 'warning', 'Litera dni nauki szkolnej przy kursie typu dnia bez usługi szkolnej — kurs zostaje w swoim typie dnia', { ...c.ex, letter: l, variant: c.variantId ?? c.variant.id });
  }
  if (school) findings.add('7.2/8', 'school', 'info', 'Kursy w usłudze szkolnej', { ...c.ex, variant: c.variant.id });
  return school;
}

/** Reguła 13: litery opisujące przebieg (cel skrócony, przejazd ulicą) kontrolują przypisanie do wariantu. */
function routeLetterControl(c, o, legends, names, findings) {
  if (c.own) return;
  for (const l of c.letters) {
    const e = legends.entry(o.line, o.stopId, l);
    if (!e || (e.meaning !== 'short_destination' && e.meaning !== 'via')) continue;
    const target = names.keyOf(legendTarget(e.text));
    if (e.meaning === 'short_destination') {
      const dest = names.keyOf(c.variant.destination ?? '');
      const lastStop = names.stopKey(c.variant.stops.at(-1));
      if (!sameStem(target, dest) && !sameStem(target, lastStop)) {
        findings.add('7.2/13', 'route_letter_mismatch', 'warning', 'Litera celu skróconego nie zgadza się z celem wariantu', { ...c.ex, letter: l, legend: e.text, variant: c.variant.id, destination: c.variant.destination });
      }
    } else if (!c.variant.stops.some((s) => sameStem(target, names.stopKey(s)))) {
      findings.add('7.2/13', 'route_letter_mismatch', 'warning', 'Litera przejazdu ulicą nie zgadza się z ciągiem wariantu', { ...c.ex, letter: l, legend: e.text, variant: c.variant.id });
    }
  }
}

/**
 * Kontrola kierunku (7.1): wariant wygrywa, `KierAB` wzorca Rozkładu7xp jest tylko kontrolą.
 * Przypisanie liter A/B do kierunków 0/1 pochodzi z profilu (`kier_ab`); gdy profil go nie ma,
 * wyznaczamy je z danych — to, które zgadza się z większością kursów — i mówimy o tym w raporcie.
 */
function directionControl(courses, patterns, profile, names, findings) {
  const byLine = new Map();
  for (const pt of patterns) {
    if (!byLine.has(pt.line)) byLine.set(pt.line, []);
    byLine.get(pt.line).push(pt);
  }
  const rows = [];
  for (const c of courses) {
    if (c.own) continue;
    const ids = c.stops.map((s) => s.stopId);
    let best = null;
    for (const pt of [...(byLine.get(c.run.obs.line) ?? [])].sort((a, b) => byCodeUnits(a.id, b.id))) {
      const score = lcs(ids, pt.stops.map((s) => s.id));
      if (!best || score > best.score) best = { pt, score };
    }
    if (!best || best.score === 0) continue;
    // Reguła 4 wobec wzorca: tam, gdzie wzorzec Rozkładu7xp ma słupek bliźniaczy, numer bierzemy
    // z wariantu (pierwsza implementacja składała kurs ze wzorca i dopiero potem go poprawiała).
    for (const t of twinsAgainstPattern(ids, best.pt, names)) {
      findings.add('7.2/4', 'twin_vs_pattern', 'info', 'Słupek bliźniaczy: wzorzec Rozkładu7xp ma inny numer niż wariant — numer z wariantu', { ...c.ex, variant: c.variant.id, pattern: best.pt.id, ...t });
    }
    if (best.pt.kierAB) rows.push({ c, kier: best.pt.kierAB, pattern: best.pt.id });
  }
  const configured = sourceOf(profile).kier_ab ?? null;
  let mapping = configured;
  let derived = false;
  if (!mapping) {
    const letters = [...new Set(rows.map((r) => r.kier))].sort(byCodeUnits);
    if (letters.length === 2) {
      const a = { [letters[0]]: 0, [letters[1]]: 1 };
      const b = { [letters[0]]: 1, [letters[1]]: 0 };
      const agree = (m) => rows.filter((r) => m[r.kier] === r.c.variant.direction).length;
      mapping = agree(a) >= agree(b) ? a : b;
      derived = true;
    }
  }
  if (!mapping) {
    findings.push('7.1', 'info', 'Kontrola kierunku pominięta — brak przypisania KierAB do kierunków', { patterns: patterns.length });
    return;
  }
  for (const r of rows) {
    if (mapping[r.kier] === r.c.variant.direction) continue;
    findings.add('7.1', 'kier_ab_mismatch', 'warning', 'KierAB wzorca Rozkładu7xp sprzeczny z kierunkiem wariantu — kierunek z wariantu', { ...r.c.ex, variant: r.c.variant.id, direction: r.c.variant.direction, kier_ab: r.kier, pattern: r.pattern }, { mapping, mapping_derived: derived });
  }
}

/**
 * Kurs, którego ciągu słupków nie zna żaden wariant rejestru (7.1): numer z zakresu własnego,
 * stały dla tego ciągu, i wpis w raporcie. Numery słupków: pierwszy z adresu strony, dalsze po
 * nazwie z wzorca Rozkładu7xp tej linii albo z rejestru, gdy nazwa jest w nim jednoznaczna.
 */
function ownVariantCourse(run, letters, best, { names, pages, profile, ownRange, findings, ex }) {
  const o = run.obs;
  const stops = [{ stopId: o.stopId, arr: o.time, dep: o.time, timepoint: 1, how: 'source' }];
  const patternStops = pages.patterns.filter((pt) => pt.line === o.line).flatMap((pt) => pt.stops);
  for (const row of o.run.slice(1)) {
    if (!row.name) continue;
    const k = names.keyOf(row.name);
    const fromPattern = [...new Set(patternStops.filter((s) => names.keyOf(s.name) === k).map((s) => s.id))];
    const fromRegister = [...names.stopsByKey(k)];
    const ids = fromPattern.length === 1 ? fromPattern : fromRegister;
    if (ids.length !== 1) {
      findings.add('7.1', 'own_variant_stop_unknown', 'warning', 'Kurs spoza rejestru wariantów: nazwy przystanku nie da się jednoznacznie przypisać słupkowi — wiersz pominięty', { ...ex, name: row.name });
      continue;
    }
    stops.push({ stopId: ids[0], arr: row.time, dep: row.time, timepoint: 1, how: 'source' });
  }
  const seq = stops.map((s) => s.stopId).join('>');
  let h = 0;
  for (const ch of `${o.line}|${seq}`) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  const variantNo = ownRange[0] + (h % (ownRange[1] - ownRange[0] + 1));
  findings.add('7.1', 'own_variant', 'warning', 'Kurs, którego ciągu słupków nie zna rejestr wariantów — numer z zakresu własnego', { ...ex, variant_no: variantNo, stops: seq, nearest: best?.v?.id ?? null });
  return {
    run, own: true, stops, letters, terminal: 0, ex,
    variant: { id: `${o.line}_${variantNo}_0`, stops: stops.map((s) => s.stopId), destination: o.direction || null, direction: 0, variant_no: variantNo },
    variantId: `${o.line}_${variantNo}_0`, variantNo, direction: 0, headsign: o.direction || '',
  };
}
