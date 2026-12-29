#!/usr/bin/env node
// Jeden program, kilka poleceń — jeden obraz, różne procesy (SPEC 13.1).
// Konfiguracja wyłącznie z GTFS_CONFIG (ścieżka do instance.json) i GTFS_ADMIN_TOKEN.
import { loadInstance, ConfigError } from '../src/config.mjs';
import { createLogger } from '../src/lib/log.mjs';

const COMMANDS = {
  serwer: ['../src/server/index.mjs', 'serwer: rdzeń GTFS/GTFS-RT, nakładki, archiwum RT'],
  pobieracz: ['../src/fetchers/stream.mjs', 'pobieracz systemu tablic (ciągły, jedyny pytający)'],
  podazanie: ['../src/fetchers/follow.mjs', 'podążanie za archiwum dotychczasowego pobieracza (równoległy przebieg, bez sieci)'],
  'pobierz-rozklad': ['../src/fetchers/pages.mjs', 'pobranie stron Rozkładu7xp do archiwum'],
  budowa: ['../src/build/index.mjs', 'budowa paczki z archiwum i rejestrów (bez sieci) + bramka + wydanie'],
  nocne: ['../src/nightly.mjs', 'zadanie nocne: pobranie Rozkładu7xp → budowa → bramka → wydanie → pliki pochodne'],
  'wydania-import': ['../src/releases/import.mjs', 'przejęcie wydań pierwszej implementacji do archiwum wydań'],
  odtworz: ['../src/replay/index.mjs', 'odtwarzacz historii: archiwum RT i dziennik obserwacji z archiwum surowego'],
  uzgadniacz: ['../src/reconcile/index.mjs', 'uzgadniacz: propozycje zmian rejestrów i raport niezgodności'],
  konfiguracja: [null, 'sprawdza konfigurację i wypisuje podsumowanie'],
};

function usage() {
  const lines = Object.entries(COMMANDS).map(([k, [, d]]) => `  ${k.padEnd(16)} ${d}`);
  process.stderr.write(`Użycie: GTFS_CONFIG=instance.json zkm <polecenie> [opcje]\n\n${lines.join('\n')}\n`);
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd || !COMMANDS[cmd]) {
  usage();
  process.exit(cmd ? 2 : 0);
}

const log = createLogger(cmd);
let cfg;
try {
  cfg = loadInstance();
} catch (e) {
  if (e instanceof ConfigError) {
    process.stderr.write(`Błąd konfiguracji: ${e.message}\n`);
    process.exit(78); // EX_CONFIG
  }
  throw e;
}

if (cmd === 'konfiguracja') {
  process.stdout.write(`${JSON.stringify({
    instance: cfg.file,
    publisher: cfg.brand.name,
    operators: [...cfg.operators.keys()],
    default_operator: cfg.instance.default_operator,
    modules: cfg.instance.modules,
    listen: cfg.instance.listen,
  }, null, 2)}\n`);
  process.exit(0);
}

const mod = await import(COMMANDS[cmd][0]);
try {
  const code = await mod.main(args, { cfg, log });
  process.exitCode = Number.isInteger(code) ? code : 0;
} catch (e) {
  log.error('fatal', e, { stack: e?.stack });
  process.exitCode = 1;
}
