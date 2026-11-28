# Abweichungen R2-Linie ↔ alte Linie

Regel: `CLAUDE.md` Nr. 13. Jede Abweichung, die die Ausgabe ändert (b), steht hier und ist in
`products/<p>.json` unter `compareAllow` freigegeben. Reine Transport-/Effizienzänderungen (a)
stehen hier nur zur Nachvollziehbarkeit.

## (b) Ausgabe geändert

In `compare` freigegeben über `volatile` in `products/<p>.json`.

| Produkt | Was | Alt | Neu | Warum | Wirkung auf die App |
|---|---|---|---|---|---|
| radar | `radar/status.json` und `road/v1/status.json` werden nicht hochgeladen, wenn sich nur `updatedAt` geändert hat | jeder Push (≈ 1 060/Tag) schreibt beide neu | nur bei Änderung außerhalb `updatedAt`; `updatedAt` in R2 kann dann älter sein als der letzte Lauf | reine Zeitstempel-Schreibvorgänge, ≈ 30 k Class A/Monat | keine: die App liest beide nicht (`roadClient.ts`: „status.json is for the external watch only“; radar status = Telemetrie, D-NP0-3). `health-manifests.mjs` nutzt `updatedAt` nur im Hinweistext, geprüft werden `recent`/`lastPublishedSlot` |
| obs | `obs/v1/stations.json` nicht hochladen, wenn sich nur `builtAt` geändert hat; ebenso `obs/v1/status.json` bei nur `updatedAt` | jede Speicherung (≈ 19/h × 0,63 MB) | nur bei Änderung des Katalogs | Hauptanteil des „1,4 GB/Tag“-Neuschreibens | keine: die App prüft die Frische nur an `latest.json.builtAt` (`OBS_PRODUCT_MAX_AGE_MS`), `latest.json` wird weiter bei jeder Änderung geschrieben. Merkposten: ruc/glacier-stations lesen `obs/v1/stations.json` — beim Portieren prüfen, dass sie `builtAt` nicht als Frische nutzen |

## (a) Transport/Effizienz, Ausgabe gleich

| Produkt | Was | Warum |
|---|---|---|
| alle | Upload nur bei geändertem sha256 gegenüber dem Manifest; ändert sich gar nichts, kein PUT (auch kein Manifest) | spart Class A; die alte Linie committet ohnehin nur Änderungen |
| alle | Eigener Produktbaum kommt aus R2 (Manifest, sha-geprüft) statt aus dem Git-Checkout | kein Git als Speicher; bei citytemp 2 GETs |
| alle | Feste Pfade inkl. `*/static/**` mit `max-age=30` statt der in `design.md` §6 genannten 300 s | `CLAUDE.md` Regel 8 kennt nur 30 s und immutable; pfad-eindeutige Builds (`glacier/v1/static/<build>/**`, `glacier/v1/snow/static/{cells,clim}/<build>…`) sind immutable |
| radar, obs | Manifest pro Job lokal zwischengespeichert, nicht je Push neu gelesen; kein `git fetch` des ganzen Daten-Repos je Push; keine jsDelivr-Purges | Class B und GitHub-Last |
| alle | GET/HEAD gegen R2 mit `Accept-Encoding: identity` | R2 komprimiert sonst on-the-fly (schwaches ETag, kein `Content-Length`); gespeichert wird ohnehin unkomprimiert, wie die alte Linie ausliefert |
| seed | `sea/v1/static/gauges.json` nicht im Seed | wird von sea neu geschrieben (Bootstrap von sea) |
| citytemp | Producer läuft ohne `--publish` mit `--out=<baum>/citytemp/v1/latest.json`; Eingänge point, radar/img, ruc, obs aus der alten Linie (E-R2-4) | Muster W, kein Eingriff in buscosun-web |

### Nur Zeitverhalten (Bytes gleich)

| Produkt | Was | Warum |
|---|---|---|
| radar | INCA `/metadata` alle 120 s statt 45 s (`INCA_CHECK_SEC`), zusätzlich Deckel `GEOSPHERE_MAX_PER_H` und Pause nach 429 (`lib/fetch-meter.mjs`) | beide Linien zusammen unter 200 GeoSphere-Abrufe/h (Limit 240/h). INCA-Lauf kommt im Mittel ≈ 40 s später, gleiche Dateien |
| radar | Eingänge `road/fc/v1`, `index.json`, `runs/` aus der alten Linie höchstens alle 120 s aufgefrischt (alte Linie: bei jedem Push) | ≈ 1 060 Fetches/Tag weniger gegen GitHub; Eingänge ändern sich stündlich bis 3-stündlich |
| radar | Gelöscht wird erst 300 s (ein Slot), nachdem eine Datei aus dem Bestand gefallen ist | CLAUDE.md Regel 9 (ein Slot Puffer) |

## Vorübergehend (bis zur Portierung des Eigentümers)

| Pfad | Stand in R2 | Warum | Wirkung auf die App |
|---|---|---|---|
| `point/static/{hmodel,z0mod}/v1/**` | Seed-Stand `32dd53fa` | point schreibt die Dateien bei Laufwechseln neu; bis point portiert ist, hält R2 den Seed-Stand. `compare` meldet das als erwartet (`ownedBy` in `products/seed.json`), der Bootstrap von point frischt sie auf | keine, die App liest noch die alte Linie |

## Auch für die alte Linie

Noch nichts.
