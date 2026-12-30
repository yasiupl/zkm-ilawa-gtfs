// Polecenie `serwer` (13.1): jeden proces dla wszystkich przewoźników instancji.
//
// Czyta migawkę pobieracza (A), archiwum wydań (B), pliki pochodne i stany procesów (D);
// pisze wyłącznie klasę C, przez silnik RT. Nie otwiera żadnych połączeń wychodzących
// i nie odpytuje źródeł — dane bieżące są tylko z migawki na dysku (13.1, 13.3).
// SIGTERM/SIGINT: zamknięcie nasłuchu, domknięcie plików doby przez silnik, kod wyjścia 0.
import http from 'node:http';
import { adminToken as envAdminToken } from '../config.mjs';
import { createOperator } from './operator.mjs';
import { createApp } from './app.mjs';

/**
 * Pierwsze człony ścieżek bez prefiksu (warstwa zgodności i instancja). Przewoźnik o takim
 * identyfikatorze zasłoniłby je albo został przez nie zasłonięty.
 */
export const RESERVED_SLUGS = new Set([
  'admin', 'api', 'assets', 'docs', 'gtfs', 'gtfs-rt', 'gtfs.zip', 'health', 'history', 'ilsip', 'index.html',
  'live.json', 'metrics', 'netex', 'netex.xml', 'netex.zip', 'openapi.yaml', 'openapi.yml', 'pass', 'reports',
  'routes.geojson', 'shapes.geojson', 'siri', 'status', 'stops.csv', 'stops.geojson', 'stops.json', 'trasy.geojson', 'v1',
]);

/** Prawdziwe moduły: silnik RT, indeks wydania, archiwum wydań, rejestry. */
export async function loadDeps() {
  const [rt, schedule, releases, registers, upgrade] = await Promise.all([
    import('../rt/engine.mjs'),
    import('../rt/schedule.mjs'),
    import('../releases/store.mjs'),
    import('../registers/load.mjs'),
    import('../rt/upgrade.mjs'),
  ]);
  return {
    createRtEngine: rt.createRtEngine,
    loadSchedule: schedule.loadSchedule,
    openReleases: releases.openReleases,
    loadRegisters: registers.loadRegisters,
    upgradeRtData: upgrade.upgradeRtData,
  };
}

/**
 * Uruchamia serwer. Dla testów: `deps` (zaślepki modułów), `clock`, `adminToken`, `host`/`port`
 * (port 0 = dowolny wolny) i `poll: false` (obserwacja plików tylko przez `pollOnce`).
 */
export async function startServer({ cfg, log, deps, clock = { now: () => Date.now() }, adminToken = envAdminToken, host, port, poll = true }) {
  for (const slug of cfg.operators.keys()) {
    if (RESERVED_SLUGS.has(slug)) throw new Error(`Identyfikator przewoźnika „${slug}” zasłania ścieżkę serwera — wybierz inny`);
  }
  const operators = new Map();
  for (const slug of cfg.operators.keys()) {
    const op = await createOperator({ cfg, slug, deps, log: log.child(slug), clock });
    // Najpierw wydanie i migawka z dysku, potem nasłuch: pierwsze żądanie widzi już stan.
    await op.pollOnce();
    operators.set(slug, op);
  }
  const app = createApp({ cfg, operators, log: log.child('http'), clock, adminToken });
  const server = http.createServer((req, res) => {
    app.handle(req, res).catch((e) => {
      log.error('request', e);
      res.destroy();
    });
  });
  // Za pośrednikiem połączenia bywają długie; żądanie, które nie przyszło w całości, nie wisi w nieskończoność.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 30000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port ?? cfg.instance.listen.port, host ?? cfg.instance.listen.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', (e) => log.error('listen', e));
  if (poll) for (const op of operators.values()) op.start();
  const address = server.address();
  log.info('serwer słucha', { host: address.address, port: address.port, operators: [...operators.keys()] });

  let closing = null;
  function close() {
    closing ??= (async () => {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        // Połączenia z żądaniem w toku dostają chwilę na odpowiedź.
        setTimeout(() => server.closeAllConnections?.(), 2000).unref();
      });
      for (const op of operators.values()) {
        try {
          await op.close();
        } catch (e) {
          log.error('close', e, { operator: op.slug });
        }
      }
    })();
    return closing;
  }

  return { server, app, operators, port: address.port, close };
}

/** `serwer` — działa do sygnału; zwraca 0 po uporządkowanym zatrzymaniu. */
export async function main(args, { cfg, log, deps = null, listen = {}, clock = null } = {}) {
  const srv = await startServer({ cfg, log, deps: deps ?? (await loadDeps()), ...listen, ...(clock ? { clock } : {}) });
  return new Promise((resolve) => {
    let stopping = false;
    const stop = async (signal) => {
      if (stopping) return;
      stopping = true;
      log.info('zatrzymanie', { signal });
      // Bezpiecznik: proces kończy się z kodem 0 nawet, gdy coś trzyma pętlę zdarzeń —
      // przed typowym limitem 10 s, po którym środowisko kontenera zabija proces.
      setTimeout(() => process.exit(0), 8000).unref();
      try {
        await srv.close();
      } catch (e) {
        log.error('shutdown', e);
      }
      resolve(0);
    };
    process.once('SIGTERM', () => stop('SIGTERM'));
    process.once('SIGINT', () => stop('SIGINT'));
  });
}
