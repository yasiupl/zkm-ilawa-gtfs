// Próg regresji (SPEC 10.1 pkt 2): spadek liczby kursów, odjazdów albo słupków o więcej niż
// próg z profilu wobec **bieżącego wydania z archiwum wydań** blokuje wydanie.
//
// Baza progu pochodzi z archiwum wydań (klasa B), nie z katalogu wyników — po skasowaniu wyników
// pierwsza budowa dalej ma z czym porównać (10.3). Liczby bazy liczymy z samej paczki wydania,
// a nie z indeksu: wpis indeksu bywał niezgodny z plikiem (`2026-09-01-62b38ce967`).
import { readZip } from '../lib/zip.mjs';
import { packageCounts } from './validate.mjs';

export const REGRESSION_FIELDS = [
  ['trips', 'kursów'],
  ['stop_times', 'odjazdów'],
  ['stops', 'słupków'],
];

/** Liczby paczki wydania z jej pliku `.zip`. */
export const countsOfZip = (zip) => packageCounts(readZip(zip));

/**
 * @param {object} current   liczby nowej paczki (`packageCounts`)
 * @param {{name: string, zip?: Buffer, counts?: object}|null} previous  bieżące wydanie
 * @param {{ratio: number}} opts  próg z profilu (`thresholds.regression_ratio`)
 * @returns {{findings: object[], baseline: object|null, drops: object[]}}
 */
export function regressionCheck(current, previous, { ratio }) {
  if (!previous) {
    return {
      findings: [{ check: 'regression', severity: 'warning', message: 'brak bieżącego wydania — próg regresji nie ma bazy (przejmij wydania przed pierwszą budową, 13.2)', data: {} }],
      baseline: null,
      drops: [],
    };
  }
  const baseline = previous.counts ?? countsOfZip(previous.zip);
  const drops = [];
  for (const [field, label] of REGRESSION_FIELDS) {
    const was = Number(baseline[field] ?? 0);
    const now = Number(current[field] ?? 0);
    if (!was) continue;
    const drop = (was - now) / was;
    drops.push({ field, label, was, now, drop: Math.round(drop * 10000) / 10000 });
  }
  const findings = drops.filter((d) => d.drop > ratio).map((d) => ({
    check: 'regression',
    severity: 'error',
    message: `spadek liczby ${d.label}: ${d.was} → ${d.now} (−${(d.drop * 100).toFixed(1)}%, próg ${(ratio * 100).toFixed(0)}%) wobec wydania ${previous.name}`,
    data: { ...d, release: previous.name, ratio },
  }));
  return { findings, baseline: { release: previous.name, ...baseline }, drops };
}
