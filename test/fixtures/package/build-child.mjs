// Proces potomny testów determinizmu (10.2, 13.1, NF9): budowa z Modelu syntetycznego przy
// strefie procesu z `TZ`, zegarze przesuniętym o `FAKE_SHIFT_MS` i — gdy `NO_NETWORK=1` — z siecią
// odciętą przed pierwszym importem budowy. Wypisuje skróty paczki i plików pochodnych.
const shift = Number(process.env.FAKE_SHIFT_MS || 0);
if (shift) {
  const RealDate = Date;
  class ShiftedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + shift);
      else super(...args);
    }
    static now() {
      return RealDate.now() + shift;
    }
  }
  globalThis.Date = ShiftedDate;
}

const { forbidNetwork } = await import('../../../src/lib/nonet.mjs');
let networkBlocked = null;
if (process.env.NO_NETWORK === '1') {
  forbidNetwork('budowa (test)');
  try {
    await fetch('http://127.0.0.1:9/');
    networkBlocked = false;
  } catch (e) {
    networkBlocked = e.constructor.name === 'NetworkForbidden';
  }
}

const fs = await import('node:fs');
const path = await import('node:path');
const S = await import('./synthetic.mjs');
const { loadRegisters } = await import('../../../src/registers/load.mjs');
const { runBuild } = await import('../../../src/build/index.mjs');
const { createLogger } = await import('../../../src/lib/log.mjs');
const { sha256 } = await import('../../../src/lib/hash.mjs');

const dir = S.tmpDir('gtfs-package-child-');
const cfg = S.makeInstance(dir);
S.seedPages(cfg);
const registers = loadRegisters(cfg.operators.get(S.SLUG).registersDir);
const model = S.syntheticModel(registers);
const r = await runBuild({
  cfg,
  slug: S.SLUG,
  today: '2026-12-09',
  log: createLogger('test', { quiet: true, sink: () => {} }),
  deps: { assemble: async () => model, externalControl: S.stubExternalControl(S.departuresOf(model)) },
});
const out = path.join(cfg.dirs.out, S.SLUG);
const release = r.report.release?.name;
const digest = (p) => (fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null);
process.stdout.write(`${JSON.stringify({
  code: r.code,
  result: r.report.result,
  networkBlocked,
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  year: new Date().getFullYear(),
  release,
  feed_version: r.report.feed_version,
  zip: digest(path.join(cfg.dirs.releases, S.SLUG, 'releases', `${release}.zip`)),
  netex: digest(path.join(out, 'derived', release, 'netex.zip')),
  stops: digest(path.join(out, 'derived', release, 'stops.geojson')),
  routes: digest(path.join(out, 'derived', release, 'routes.geojson')),
})}\n`);
fs.rmSync(dir, { recursive: true, force: true });
