// Zapas na czas awarii DNS: ostatni znany adres źródła. 1.01.2027 źródło działało, a DNS nie
// odpowiadał przez 14 godzin i z tej doby brakuje pozycji. Bez sieci: DNS podstawiony,
// źródło na lokalnym serwerze HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadOperator } from '../src/config.mjs';
import { lookupWithLastKnown } from '../src/adapters/address.mjs';
import { ADDRESS_FILE, main } from '../src/fetchers/stream.mjs';

const HOST = 'zrodlo.invalid';
const A = [{ address: '192.0.2.1', family: 4 }];
const B = [{ address: '192.0.2.2', family: 4 }];
const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-adres-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const failure = () => Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' });
function captureLog() {
  const lines = [];
  const log = { info: (msg) => lines.push(msg), warn: (msg) => lines.push(msg), error: (kind, e) => lines.push(`${kind}: ${e.message}`), child: () => log };
  return { log, lines };
}
const ask = (lookup, name = HOST, options = { all: true }) => new Promise((resolve, reject) => {
  lookup(name, options, (e, ...r) => (e ? reject(e) : resolve(options.all ? r[0] : r)));
});

test('DNS ma pierwszeństwo, a przy błędzie działa ostatni znany adres, także po restarcie', async (t) => {
  const file = path.join(tmp(t), 'stan', 'adres.json');
  const { log, lines } = captureLog();
  let answer = A;
  const lookup = (_n, _o, cb) => (answer ? cb(null, answer) : cb(failure()));
  const first = lookupWithLastKnown({ host: HOST, file, log, lookup });
  assert.deepEqual(await ask(first), A);
  answer = B; // źródło się przeprowadziło
  assert.deepEqual(await ask(first), B);
  answer = null;
  assert.deepEqual(await ask(first), B);
  assert.deepEqual(await ask(first, HOST, { family: 4 }), ['192.0.2.2', 4]);
  assert.deepEqual(await ask(lookupWithLastKnown({ host: HOST, file, log: captureLog().log, lookup })), B);
  answer = A;
  assert.deepEqual(await ask(first), A);
  assert.deepEqual(lines, ['DNS nie działa, połączenie pod ostatni znany adres', 'DNS znów odpowiada'], 'jeden wpis na awarię, nie na zapytanie');
});

test('milczący DNS nie blokuje pobierania i dostaje jedno pytanie naraz', async (t) => {
  const file = path.join(tmp(t), 'adres.json');
  fs.writeFileSync(file, JSON.stringify({ host: HOST, addresses: A }));
  let questions = 0;
  const lookup = lookupWithLastKnown({ host: HOST, file, log: captureLog().log, waitMs: 20, lookup: () => { questions++; } });
  assert.deepEqual(await Promise.all([ask(lookup), ask(lookup)]), [A, A]);
  assert.deepEqual(await ask(lookup), A);
  assert.equal(questions, 1);
});

test('bez znanego adresu, przy cudzym albo uszkodzonym pliku błąd DNS pozostaje błędem', async (t) => {
  const file = path.join(tmp(t), 'adres.json');
  const lookup = (_n, _o, cb) => cb(failure());
  const make = () => lookupWithLastKnown({ host: HOST, file, log: captureLog().log, lookup });
  await assert.rejects(ask(make()), { code: 'EAI_AGAIN' });
  fs.writeFileSync(file, '{"host":');
  await assert.rejects(ask(make()), { code: 'EAI_AGAIN' });
  fs.writeFileSync(file, JSON.stringify({ host: 'inne.invalid', addresses: A }));
  await assert.rejects(ask(make()), { code: 'EAI_AGAIN' });
  fs.writeFileSync(file, JSON.stringify({ host: HOST, addresses: A }));
  await assert.rejects(ask(make(), 'inne.invalid'), { code: 'EAI_AGAIN' }, 'zapas dotyczy tylko źródła');
});

test('pobieracz przy niedziałającym DNS pobiera spod ostatniego adresu i sprząta po sobie', async (t) => {
  const hosts = [];
  const server = http.createServer((req, res) => {
    hosts.push(req.headers.host);
    res.setHeader('content-type', 'application/json');
    res.end('[]');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const systemLookup = dns.lookup;
  const broken = (_n, options, cb) => (typeof options === 'function' ? options : cb)(failure());
  dns.lookup = broken;
  t.after(() => {
    dns.lookup = systemLookup;
    server.closeAllConnections();
    server.close();
  });

  const raw = tmp(t);
  const { port } = server.address();
  const base = loadOperator('zkm-ilawa');
  const profile = {
    ...base,
    sources: { ...base.sources, epasazer: { ...base.sources.epasazer, base_url: `http://${HOST}:${port}`, http: { timeout_ms: 5000, retries: 0, backoff_ms: 0 } } },
  };
  const cfg = { operators: new Map([[base.slug, profile]]), brand: { user_agent_contact: 'https://example.invalid/kontakt' }, dirs: { raw, releases: raw, rt: raw, out: raw }, operatorsDir: raw };
  const { log } = captureLog();

  assert.equal(await main(['--once'], { cfg, log }), 1, 'bez znanego adresu awaria DNS jest nieudanym pobraniem');
  const file = path.join(raw, base.slug, ADDRESS_FILE);
  fs.writeFileSync(file, JSON.stringify({ host: HOST, addresses: [{ address: '127.0.0.1', family: 4 }] }));
  assert.equal(await main(['--once'], { cfg, log }), 0);
  assert.deepEqual(hosts, [`${HOST}:${port}`, `${HOST}:${port}`], 'nazwa źródła w zapytaniu bez zmian');
  assert.equal(dns.lookup, broken, 'po zakończeniu wraca poprzednie rozwiązywanie nazw');
});
