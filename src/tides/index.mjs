// Wejście zadania nocnego (`src/nightly.mjs`): paczka TIDES zamkniętej doby z archiwum RT
// (klasa C) i wydania obowiązującego w tej dobie (klasa B). Zapis do `history/<doba>/tides.zip`
// (klasa D) robi zadanie nocne.
import { readClosedDay } from '../rt/punctuality.mjs';
import { loadSchedule } from '../rt/schedule.mjs';
import { buildTidesPackage } from './package.mjs';

export { buildTidesPackage, tidesSpec, tidesTables, validateTable } from './package.mjs';

/**
 * @param {{day: string, rtDir: string, releaseZip: Buffer|null, release: string|null, profile: object, brand?: object}} p
 * @returns {{zip: Buffer, counts: object}|null} `null`, gdy doba nie ma zamkniętego archiwum RT
 */
export function buildTidesDay({ day, rtDir, releaseZip, release = null, profile, brand = null }) {
  const rows = readClosedDay(rtDir, day);
  if (!rows) return null;
  const schedule = releaseZip ? loadSchedule(releaseZip, profile) : null;
  const { zip, counts } = buildTidesPackage({ day, rows, schedule, profile, brand, release });
  return { zip, counts };
}
