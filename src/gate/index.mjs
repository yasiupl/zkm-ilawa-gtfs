// Bramka jakości (SPEC 10.1): złożenie to nie publikacja (zasada 10).
//
// Trzy warunki: walidator GTFS (zero błędów), próg regresji wobec bieżącego wydania z archiwum
// wydań i kontrola zewnętrzna — każdy odjazd z rozkładów przystankowych przewoźnika z archiwum
// tej budowy ma odpowiednik w paczce (zasada 11, N7). Do tego błędy zgłoszone przez składanie:
// strona błędu z kodem 200 nie może przejść jako „brak danych degraduje wynik”.
//
// Bramka nie poprawia paczki — tylko decyduje i podaje powód.
import { validateGtfs, filesAsText, packageCounts } from './validate.mjs';
import { regressionCheck } from './regression.mjs';

const MAX_EXAMPLES = 30;

/** Ładuje kontrolę zewnętrzną modułu składania; brak modułu to błąd bramki, nie pominięcie (fail closed). */
async function loadExternalControl() {
  try {
    const mod = await import('./external-control.mjs');
    return typeof mod.externalControl === 'function' ? mod.externalControl : null;
  } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw e;
  }
}

const listFinding = (check, severity, list, message) => ({
  check,
  severity,
  message: `${message}: ${list.length}`,
  data: { count: list.length, examples: list.slice(0, MAX_EXAMPLES) },
});

/** Wynik kontroli zewnętrznej → ustalenia bramki (10.1 pkt 3, F1). */
export function externalFindings(external) {
  const findings = [];
  if (!external) return findings;
  if (!external.departures) {
    findings.push({ check: 'external', severity: 'error', message: `kontrola zewnętrzna bez odjazdów ze stron przewoźnika (${external.pages ?? 0} stron) — nie ma czym potwierdzić paczki`, data: { pages: external.pages ?? 0 } });
  }
  // Odjazd ze strony bez odpowiednika w paczce („urwany”) blokuje wydanie.
  if (external.broken?.length) findings.push(listFinding('external_broken', 'error', external.broken, 'odjazdy ze stron przewoźnika bez odpowiednika w paczce'));
  // F1: zero nierozpoznanych odjazdów — odjazdu, którego nie umiemy przeczytać, nie da się potwierdzić.
  if (external.unrecognized?.length) findings.push(listFinding('external_unrecognized', 'error', external.unrecognized, 'nierozpoznane odjazdy na stronach przewoźnika'));
  // ±1 min na tym samym słupku i ten sam odjazd na bliźniaku — ostrzeżenia do raportu dla przewoźnika.
  if (external.offByOne?.length) findings.push(listFinding('external_off_by_one', 'warning', external.offByOne, 'odjazdy różne o ±1 min'));
  if (external.onTwin?.length) findings.push(listFinding('external_on_twin', 'warning', external.onTwin, 'odjazdy na słupku bliźniaczym'));
  return findings;
}

/**
 * @param {object} p
 * @param {{name, data}[]|Map} p.files   pliki paczki
 * @param {Buffer} p.zip                 paczka (do raportu: rozmiar)
 * @param {{name: string, zip?: Buffer, counts?: object}|null} p.previous  bieżące wydanie z archiwum wydań
 * @param {Map} p.documents              dokumenty doby z archiwum surowego (`documentsOfDay`)
 * @param {object} p.registers
 * @param {object} p.profile
 * @param {string} p.today               data bramki `YYYY-MM-DD` (strefa przewoźnika)
 * @param {object[]} [p.modelFindings]   ustalenia składania
 * @param {Function} [p.externalControl] wstrzyknięcie kontroli (testy); domyślnie moduł składania
 * @returns {Promise<{passed: boolean, findings: object[], counts: object, external: object|null, externalRaw: object|null, regression: object}>}
 */
export async function runGate({ files, zip = null, previous = null, documents = new Map(), registers, profile, today, modelFindings = [], externalControl = null }) {
  const findings = [];
  const validation = validateGtfs(files, { profile, registers, today });
  findings.push(...validation.findings);

  const counts = { ...packageCounts(files), zip_bytes: zip ? zip.length : null };
  const regression = regressionCheck(counts, previous, { ratio: profile.thresholds.regression_ratio });
  findings.push(...regression.findings);

  let external = null;
  const control = externalControl ?? await loadExternalControl();
  if (!control) {
    findings.push({ check: 'external', severity: 'error', message: 'kontrola zewnętrzna niedostępna — bramka nie przepuszcza paczki bez niej', data: {} });
  } else {
    const buffers = new Map([...filesAsText(files)].map(([n, t]) => [n, Buffer.from(t, 'utf8')]));
    try {
      external = await control({ documents, files: buffers, profile, registers });
      findings.push(...externalFindings(external));
    } catch (e) {
      // Kontrola, która się wywróciła, niczego nie potwierdziła — odrzucenie z powodem, nie pominięcie.
      external = null;
      findings.push({ check: 'external', severity: 'error', message: `kontrola zewnętrzna przerwana: ${e?.message ?? e}`, data: {} });
    }
  }

  const assemblyErrors = modelFindings.filter((f) => f.severity === 'error');
  if (assemblyErrors.length) {
    findings.push({
      check: 'assembly',
      severity: 'error',
      message: `składanie zgłosiło błędy: ${assemblyErrors.length} (${[...new Set(assemblyErrors.map((f) => f.rule))].join(', ')})`,
      data: { count: assemblyErrors.length, examples: assemblyErrors.slice(0, MAX_EXAMPLES) },
    });
  }

  const passed = !findings.some((f) => f.severity === 'error');
  return {
    passed,
    findings,
    counts,
    external: external ? summarizeExternal(external) : null,
    // Pełne listy kontroli — do przyczyn różnic w raporcie; w raporcie lądują skrócone.
    externalRaw: external,
    regression: { baseline: regression.baseline, drops: regression.drops, ratio: profile.thresholds.regression_ratio },
  };
}

/** Liczby kontroli zewnętrznej do raportu (listy skrócone do przykładów, z liczbą). */
export function summarizeExternal(e) {
  const list = (x) => ({ count: x?.length ?? 0, examples: (x ?? []).slice(0, MAX_EXAMPLES) });
  return {
    pages: e.pages ?? null,
    departures: e.departures ?? null,
    matched: e.matched ?? null,
    offByOne: list(e.offByOne),
    onTwin: list(e.onTwin),
    broken: list(e.broken),
    unrecognized: list(e.unrecognized),
    // Ten sam odjazd podany na stronie kilka razy — kontrola może go zwrócić osobno (nie jest błędem).
    ...(Array.isArray(e.duplicates) ? { duplicates: list(e.duplicates) } : {}),
  };
}

/** Powód odrzucenia w jednym zdaniu — do pliku odrzuconej paczki i do stanu. */
export function rejectionReason(findings) {
  const errors = findings.filter((f) => f.severity === 'error');
  return errors.map((f) => `[${f.check}] ${f.message}`).join('; ');
}
