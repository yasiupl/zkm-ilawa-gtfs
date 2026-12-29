// Zapis atomowy i blokada jednego pisarza (zasada 9).
//
// Zapis: plik tymczasowy w tym samym katalogu, fsync, zmiana nazwy — czytelnik widzi
// starą albo nową treść, nigdy połowę.
//
// Blokada: plik `O_EXCL` z pid, hostem i czasem odświeżenia. Pisarz odświeża ją
// co cykl (`touch`). Blokada jest „martwa”, gdy jej właściciel na tym samym hoście
// nie żyje albo nie odświeżał jej dłużej niż `staleMs` (inny kontener, inny host).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export const writeJsonAtomic = (file, value) => writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

export function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (fallback !== undefined && (e.code === 'ENOENT')) return fallback;
    throw e;
  }
}

export class LockError extends Error {}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * Bierze blokadę jednego pisarza. Rzuca `LockError`, gdy żywy pisarz już ją ma.
 * @returns {{ touch(): void, release(): void, path: string }}
 */
export function acquireLock(file, { what = 'pisarz', staleMs = 60000, now = () => Date.now() } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const me = { pid: process.pid, host: os.hostname(), what, since: now() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, JSON.stringify(me));
      fs.closeSync(fd);
      return {
        path: file,
        touch() {
          const t = new Date(now());
          try { fs.utimesSync(file, t, t); } catch { /* skasowana z zewnątrz — zauważy kolejny start */ }
        },
        release() {
          try {
            const held = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (held.pid === me.pid && held.host === me.host) fs.unlinkSync(file);
          } catch { /* nie ma czego zwalniać */ }
        },
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let held = null;
      try { held = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* uszkodzona — traktujemy jak martwą */ }
      const age = now() - fs.statSync(file).mtimeMs;
      const sameHost = held && held.host === os.hostname();
      const alive = held && (sameHost ? pidAlive(held.pid) : age < staleMs);
      if (alive) {
        throw new LockError(`Blokada ${path.basename(file)} jest zajęta: ${held.what} (pid ${held.pid} na ${held.host}) — drugi pisarz nie startuje`);
      }
      // Martwa blokada: przejmujemy ją jawnie (zmiana nazwy jest atomowa).
      try { fs.renameSync(file, `${file}.martwa`); } catch { /* ktoś był szybszy */ }
    }
  }
  throw new LockError(`Nie udało się wziąć blokady ${file}`);
}
