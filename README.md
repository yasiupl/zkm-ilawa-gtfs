# zkm-ilawa-gtfs

Otwarte dane komunikacji miejskiej składane z systemów przewoźnika — stron rozkładowych
Rozkład7xp i systemu tablic przystankowych — i publikowane w standardzie **GTFS Schedule +
GTFS Realtime**, z nakładkami SIRI-Lite, NeTEx i TIDES.

Produkt „white-label”: kto publikuje (wydawca) i czyje dane (przewoźnik) — pochodzi
z konfiguracji. Pierwsza instancja: dane.14-200.pl, ZKM Iława.

Specyfikacja: [`SPEC.md`](SPEC.md). Stan wdrożenia — w issue „Stan wdrożenia”.

## Polecenia

Jeden program, jeden obraz, kilka procesów (`SPEC.md` 13.1). Każde polecenie czyta
konfigurację wyłącznie z `GTFS_CONFIG` (ścieżka do `instance.json`).

```sh
GTFS_CONFIG=/ścieżka/instance.json node bin/zkm.mjs <polecenie> [opcje]
```

| Polecenie | Co robi | Sieć |
| --- | --- | --- |
| `konfiguracja` | sprawdza konfigurację i wypisuje podsumowanie | żadna |
| `serwer` | GTFS i GTFS-RT, nakładki, własne API, portal danych; pisze archiwum RT i dziennik obserwacji | żadna |
| `pobieracz [--operator] [--interval <s>] [--once]` | jedyny pytający system tablic: strumień pojazdów i komunikatów, pobranie dobowe | tylko adresy źródła z profilu |
| `podazanie --from <katalog>` | migawka z archiwum dotychczasowego pobieracza (równoległy przebieg) | żadna |
| `pobierz-rozklad [--operator] [--max-pages <n>]` | strony Rozkładu7xp do archiwum surowego | tylko Rozkład7xp |
| `budowa [--operator] [--day] [--today] [--no-publish]` | paczka z archiwum i rejestrów → bramka jakości → wydanie | żadna |
| `nocne [--operator] [--skip-fetch] [--day]` | pobranie stron → budowa → bramka → wydanie → pliki pochodne (NeTEx, GeoJSON, TIDES, kalendarz przewoźnika) | tylko Rozkład7xp |
| `wydania-import --from <katalog>` | przejęcie wydań pierwszej implementacji (`releases.json` + pliki) | żadna |
| `odtworz --day <d> --out <katalog> [--release <zip>]` | odtworzenie archiwum RT, dziennika i punktualności doby z archiwum surowego | żadna |
| `uzgadniacz [--from] [--to] [--observations] [--osm <wycinek>]` | propozycje zmian rejestrów i raport niezgodności; `--apply` zapisuje tylko wybrane | żadna (wycinek OSM z pliku) |

Kody wyjścia: 0 — koniec, 1 — błąd, 2 — zła opcja, 3 — bramka odrzuciła paczkę, 75 — blokada
zajęta (drugi pisarz), 78 — błędna konfiguracja.

## Konfiguracja

Trzy pliki i dwie zmienne (`SPEC.md` 12), nic więcej:

- `instance.json` — przewoźnicy, katalogi czterech klas danych, moduły, adres publiczny,
- `brand.json` — wydawca: nazwa, licencja, teksty, wygląd portalu,
- `operators/<slug>/operator.json` — profil przewoźnika ze źródłami i rejestrami,
- `GTFS_CONFIG` — ścieżka do `instance.json`,
- `GTFS_ADMIN_TOKEN` — token `POST /admin/reload` (bez niego `/admin/*` odpowiada 403).

Schematy są w `schemas/`, przykład w `examples/przyklad/`. Błąd konfiguracji kończy proces
kodem 78 z komunikatem; wartości domyślnych nie ma.

## Dane

| Klasa | Katalog (`instance.json`) | Co | Kopia zapasowa |
| --- | --- | --- | --- |
| A | `dirs.raw` | archiwum surowe: strony, dokumenty i strumień systemu tablic | tak |
| B | `dirs.releases` | archiwum wydań GTFS | tak |
| C | `dirs.rt` | archiwum RT, dziennik obserwacji | nie (odtwarzalne z A) |
| D | `dirs.out` | wyniki budowy, pliki pochodne, historia dób, raporty | nie (odtwarzalne z A i B) |

Nic nie kasuje się samo (`SPEC.md` 10.4, 13.2).

## Testy

```sh
npm ci            # tylko do testów: protobufjs i yaml; program nie ma zależności
npm test          # bez sieci
```

Testy odbiorcze na archiwum przewoźnika potrzebują kopii archiwum i katalogu dotychczasowej
implementacji:

```sh
GTFS_TEST_DATA=<dane testowe> GTFS_LEGACY_DIR=<14-200.pl>/automatyzacje/zkm npm test
```

Bez tych zmiennych są pomijane.

## Obraz

```sh
docker build -t zkm-ilawa-gtfs:local .
docker run --rm -e GTFS_CONFIG=/konfiguracja/instance.json \
  -v /ścieżka/konfiguracja:/konfiguracja:ro -v /ścieżka/dane:/dane \
  -p 8742:8742 zkm-ilawa-gtfs:local serwer
```

Uruchomienie na infrastrukturze: [`docs/uruchomienie.md`](docs/uruchomienie.md).
Kontrakty modułów: [`CONTRACTS.md`](CONTRACTS.md).
