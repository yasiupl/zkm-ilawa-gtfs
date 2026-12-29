// Budowa nie wychodzi do sieci (NF1, 13.1). Infrastruktura uruchamia ją bez sieci;
// ten bezpiecznik sprawia, że także na stacji roboczej każda próba połączenia jest błędem,
// a nie cichym pobraniem — pierwsza implementacja co noc wołała Overpassa i publiczny OSRM.
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';

export class NetworkForbidden extends Error {}

let installed = false;

export function forbidNetwork(what = 'budowa') {
  if (installed) return;
  installed = true;
  const deny = (name) => () => { throw new NetworkForbidden(`${what} nie może łączyć się z siecią (${name})`); };
  globalThis.fetch = async () => { throw new NetworkForbidden(`${what} nie może łączyć się z siecią (fetch)`); };
  net.connect = deny('net.connect');
  net.createConnection = deny('net.createConnection');
  http.request = deny('http.request');
  http.get = deny('http.get');
  https.request = deny('https.request');
  https.get = deny('https.get');
  dns.lookup = deny('dns.lookup');
}
