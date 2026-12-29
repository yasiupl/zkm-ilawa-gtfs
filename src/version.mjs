// Wersja programu — wchodzi do manifestu wejść każdej budowy (10.2), więc zmiana kodu
// zmienia `feed_version`, nawet gdy dane wejściowe są te same.
import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const VERSION = pkg.version;
export const PROGRAM = `${pkg.name}/${pkg.version}`;
