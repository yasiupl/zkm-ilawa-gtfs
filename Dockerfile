# zkm-ilawa-gtfs: jeden obraz, polecenie wybiera proces — `serwer` (domyślnie), `pobieracz`,
# `nocne`, `budowa`, `pobierz-rozklad`, `wydania-import`, `odtworz`, `uzgadniacz`,
# `podazanie`, `konfiguracja`. Konfiguracja: GTFS_CONFIG wskazuje instance.json instancji.
#
# W czasie działania program nie ma zależności poza Node i jego biblioteką standardową;
# `npm ci --omit=dev` jest po to, żeby obraz nie rozjechał się z package.json, gdy dojdą.
FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY bin ./bin
COPY src ./src
COPY schemas ./schemas
COPY proto ./proto
COPY operators ./operators

# Bez roota: uid 1000 jest właścicielem katalogów danych na hoście.
USER 1000:1000
EXPOSE 8742
# Kontrolę zdrowia (`status`) definiuje usługa w instancji, nie obraz.
ENTRYPOINT ["node", "/app/bin/zkm.mjs"]
CMD ["serwer"]
