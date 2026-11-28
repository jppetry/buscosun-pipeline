# Abweichungen R2-Linie ↔ alte Linie

Regel: `CLAUDE.md` Nr. 13. Jede Abweichung, die die Ausgabe ändert (b), steht hier und ist in
`products/<p>.json` unter `compareAllow` freigegeben. Reine Transport-/Effizienzänderungen (a)
stehen hier nur zur Nachvollziehbarkeit.

## (b) Ausgabe geändert

In `compare` freigegeben über `volatile` in `products/<p>.json`.

| Produkt | Was | Alt | Neu | Warum | Wirkung auf die App |
|---|---|---|---|---|---|
| radar | `radar/status.json` und `road/v1/status.json` werden nicht hochgeladen, wenn sich nur `updatedAt` geändert hat | jeder Push (≈ 1 060/Tag) schreibt beide neu | nur bei Änderung außerhalb `updatedAt`; `updatedAt` in R2 kann dann älter sein als der letzte Lauf | reine Zeitstempel-Schreibvorgänge, ≈ 30 k Class A/Monat | keine: die App liest beide nicht (`roadClient.ts`: „status.json is for the external watch only“; radar status = Telemetrie, D-NP0-3). `health-manifests.mjs` nutzt `updatedAt` nur im Hinweistext, geprüft werden `recent`/`lastPublishedSlot` |
| obs | `obs/v1/stations.json` nicht hochladen, wenn sich nur `builtAt` geändert hat; ebenso `obs/v1/status.json` bei nur `updatedAt` | jede Speicherung (≈ 19/h × 0,63 MB) | nur bei Änderung des Katalogs | Hauptanteil des „1,4 GB/Tag“-Neuschreibens | keine: die App prüft die Frische nur an `latest.json.builtAt` (`OBS_PRODUCT_MAX_AGE_MS`), `latest.json` wird weiter bei jeder Änderung geschrieben. Geprüft (28.11.): ruc (`ruc-build.mjs`) und glacier-stations (`stations.mjs`) lesen `builtAt` des Katalogs nicht |
| glacier-melt | R2 hält `glacier/v1/melt/<run>.json`, `melt/wx/<run>.json` und `melt/wx/<run>/` 72 h (E-R2-3), danach gelöscht (`r2Retention` in `products/glacier-melt.json`, angewandt nach dem unveränderten `glacier-publish.mjs`) | `glacier-publish.mjs` löscht unter `melt/` nie (Inventur E(1)): 170 Läufe seit 12.10., ≈ + 50 MB/Tag | Soll-Aufbewahrung des Producers: `GLACIER_MELT_KEEP_MS` = 72 h (`src/glacier/glacierContract.ts`); `melt.mjs` trägt selbst nur diese Läufe weiter | Speicher (8-GB-Gate), Class A beim Seed | keine: die App lädt nur den Lauf, den `index.json` nennt (`loadMelt(run)`, `loadWeather(run)`), älter als 30 h ist „Keine Daten“ (`GLACIER_MELT_MAX_AGE_MS`). Ältere Läufe liegen im Archiv (glacier-archiv). `compare` gibt die Läufe > 72 h über `compareAllow` frei |
| build, point | `index.json` (Repack) und `point/index.json`: Feld `commit` nennt einen Commit des lokalen Hilfs-Repos der R2-Linie, nicht von buscosun-data | SHA des Daten-Commits in buscosun-data | SHA im Wegwerf-Remote (`bin/local-remote.mjs`); `publishedAt` ebenso eigene Uhrzeit | die Producer pushen unverändert, nur in ein lokales Remote | **heute keine** (die App liest die alte Linie). **Vor dem Umschalten der App:** `repackSource.ts` (`${base}@${commit}/…`) und `cubePoint.ts` bauen jsDelivr-URLs aus `commit`; auf R2 muss die App `commit` ignorieren und `cdn.buscosun-data.com/<pfad>` lesen. In `compare` über `compareIgnore` (`commit`, `publishedAt`) als Uhr-/Transportfeld behandelt |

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
| precipsum, radiosonde, atmo, ruc, sea | Muster W: Speicher aus R2, Producer unverändert, statt `*-publish.mjs` lädt `bin/publish.mjs` hoch — mit demselben Kopierfilter (`*.tmp`, `.build/`) und bei sea derselben Regel „status.json nur mit `updatedAt/job/textPass` geändert ⇒ kein Publish, zusammen mit echten Änderungen schon“ (`volatileAlone`) | kein Eingriff in buscosun-web |
| road-fc, road-vs, build, point, glacier ×5 | Producer, die selbst per Git veröffentlichen (`--publish`, `publish-repack.mjs`, `publish-point.mjs`, `glacier-publish.mjs`), laufen **unverändert** gegen ein lokales Wegwerf-Remote, das den R2-Stand hält (`bin/local-remote.mjs`, `bin/glacier-publish-r2.mjs`); was sie pushen, geht mit `bin/publish.mjs` nach R2. Merge-Patch von `glacier/v1/{index,status}.json` bleibt beim Producer, der Upload geht mit `If-Match` (412 ⇒ neu lesen, Publisher erneut, ≤ 6×) | kein Producer-Zweig nötig (Muster S entfällt für diese), Bytes kommen aus dem Producer-Code selbst |
| alle Muster-W-Produkte | Producer-Ref `main` (wie die alte Linie klont; `GLACIER_PRODUCER_REF`/`RS_PRODUCER_REF`/`ATMO_PRODUCER_REF`/`ROAD_VS_WEB_REF` sind dort `main` bzw. leer = `main`) | gleiche Producer-Stände in beiden Linien; `feat/r2-publish` brauchen nur radar und obs |
| alle | HTTP-Querlesungen der Producer (`raw.githubusercontent.com/…/buscosun-data/…`, `cdn.jsdelivr.net/gh/…/buscosun-data@…`) gehen auf R2, sobald das gelesene Produkt live ist (`lib/data-base.mjs`, Liste `products/live.json`); Git-Eingänge über `bin/inputs.mjs` (R2 wenn live, sonst alte Linie, im Manifest unter `inputs`) | E-R2-4 ohne Producer-Änderung |
| point, build, ruc | keine jsDelivr-Purges und Warm-ups: `POINT_CDN_SYNC=0`, `REPACK_NO_PURGE=1`/`REPACK_NO_WARM=1`, `ruc-publish.mjs` entfällt; der eine verbleibende Purge von point (`@main/point/index.json`) wird im Preload abgefangen (synthetische 200) | die R2-Linie fasst den CDN-Cache der alten Linie nie an (design §5.3); feste Pfade auf R2 haben `max-age=30` |
| glacier, atmo, ruc, point, road-fc, road-vs | Bäume zwischen Läufen in `actions/cache` (gespeichert nur nach einem Publish), beim Start gegen das Manifest geprüft, Fehlendes per GET, Veraltetes gelöscht (`--prune`) | Class B: ohne Cache ≈ 5 Mio. GETs/Monat allein für glacier |
| glacier ×6 | ein Schalter `GLACIER_R2` für alle Gletscher-Workflows; Bootstrap aller Linien beim ersten Lauf | die Linien lesen einander (melt liest season, feed liest melt …); einzeln umgestellt läse eine R2-Linie eine veraltete Nachbarlinie |
| road-vs | keine Pfade `immutable` | ein späterer Lauf derselben Modellstunde schreibt `<run>/c`, `<run>/s`, `shadow/<run>` mit neueren Messungen neu (im Trockenlauf gesehen) |

### Nur Zeitverhalten (Bytes gleich)

| Produkt | Was | Warum |
|---|---|---|
| radar | INCA `/metadata` alle 45 s wie die alte Linie, aber erst ab 28 min nach dem zuletzt gesehenen Lauf (`GEOSPHERE_INCA_WINDOW_MIN`, `lib/fetch-meter.mjs`; vorher kann kein neuer Lauf da sein — Veröffentlichung gemessen R+16…21 min); zusätzlich Deckel `GEOSPHERE_MAX_PER_H` und Pause nach 429 | beide Linien zusammen unter 200 GeoSphere-Abrufe/h (Limit 240/h). **Verlauf:** bis zum radar-Job ab ≈ 17:00 UTC 28.11. galt pauschal 120 s. Das war schlechter als die alte Linie: R2 holte INCA-Läufe 40–130 s später (gemessen 13:15 / 13:30), und weil die Ableitung schon vergangene Leads weglässt, fehlten z. B. in `inca-5m/20261128T1245` f015–f025 und f030–f050 hatten andere Bytes. Mit Fenster + 45 s gleicher Takt wie alt bei ≈ 24 statt ≈ 80 Abrufen/h |
| radar (inca, inca-5m) | Die Bilder eines INCA-Laufs hängen vom Zeitpunkt der Ableitung ab (vergangene Leads fallen weg) | auch bei gleichem Takt können die Linien um einen Lead auseinanderliegen, wenn eine 45-s-Abfrage knapp vor, die andere knapp nach einer Lead-Grenze ableitet; `compare` zählt das als Timing nur, wenn die gemeinsamen Leads byte-gleich sind |
| radar | Eingänge `road/fc/v1`, `index.json`, `runs/` aus der alten Linie höchstens alle 120 s aufgefrischt (alte Linie: bei jedem Push) | ≈ 1 060 Fetches/Tag weniger gegen GitHub; Eingänge ändern sich stündlich bis 3-stündlich |
| radar | Gelöscht wird erst 300 s (ein Slot), nachdem eine Datei aus dem Bestand gefallen ist | CLAUDE.md Regel 9 (ein Slot Puffer) |
| road-fc | Laufordner heißen nach der Minute des Laufs (`roadFcStamp`), die Linien starten Sekunden bis Minuten auseinander ⇒ gleiche Läufe unter benachbarten Namen | `compare` paart die Läufe nach Rang (`compareRunPairs`) und vergleicht Inhalt ohne Uhrfelder |
| radiosonde | `state.json.processed` = DWD-Listing im Moment des Laufs | interne Buchführung, die App liest sie nicht; `compareAllow` |
| point | Die Cube-Chunks eines Laufs hängen davon ab, welche Quelldateien beim Lauf schon veröffentlicht sind (`run.json` `tiers[].net`: Dateien/fehlend je Quelle). 28.11. t1 `2026112815`: R2 war schneller (Discover 95 s statt 135 s) und fand 60 ICON-D2-Dateien noch nicht, dafür 308 statt 295 ICON-CH1-Dateien | `compare` (`compareBinInputs`) erklärt Chunks nur bei verschiedenen Quellbeständen; gleiche Bestände mit anderen Bytes wären ein Fehler. t2 `2026112812` mit gleichen Beständen: 3 509/3 516 byte-gleich, Rest Uhrfelder |
| point | `point/static/{z0mod,hmodel}` baut der Producer neu, wenn seine Prüfung eine Schwelle reißt (z0mod > 1 % der Landzellen, sonst monatlich). Mit anderen Quellbeständen reißt sie in einer Linie und in der anderen nicht (28.11.: R2 2,3 % → neu gebaut, alt 0,79 % → behalten) | gleicht sich beim nächsten Neubau der anderen Linie an; `compareAllow`. Wirkung auf die App heute keine |
| road-fc | `computePoint()` rechnet mit der Minute des Laufs (`nowMs`): gleiche Eingänge, zwei Minuten Abstand ⇒ einzelne Werte runden anders (28.11.: 3 Werte um 1 in 916 Dateien) | dazu Eingänge: R2 hat Radar etwa 1 min früher, nimmt also oft den neueren Nowcast-Slot (`compareInputs` `engine.runs`) und den neueren point-Lauf (`compareUpstream`) |
| road-vs | R2 `road/v1` ist bei gleicher Cron-Minute oft einen Messslot frischer ⇒ anderer `engine.obsSlot`, danach `state.json.gz`, `shadow/*`, `index.json.coupled` | `compareInputs`/`compareAllow` |
| glacier-stations | aus `obs/v1` übernommene Stationen (at:, de:, ch:) lesen je Linie das eigene obs ⇒ ab und zu ein Slot Abstand (28.11.: 4 von 352) | `compareAllow`; Tirol, Bozen, IMIS gleich |
| glacier-sat | `season/<y>/<region>/<stamp>.json` heißt nach der Minute des Scans; Listen in den Kacheldateien in Abschlussreihenfolge (3 parallel) | `compareRunPairs`, `compareUnordered`; Inhalt gleich |
| sea | DMI EDR antwortet mit 429, wenn beide Linien in derselben Minute fragen; `sea-dmi.mjs` versucht 3× (8 s/16 s Pause) und nennt den Spot in `failed` (nächster Lauf fragt neu). 28.11.: R2 bekam in 2 von 7 Läufen 10×429, die alte Linie ihre Werte. **Seit 29.11.:** (1) R2-Cron `6,21,36,51` = alte Linie + 2 min, nur sea, solange beide Linien laufen (Ausnahme von Regel 6 „gleiche Minuten“, Jan 29.11.); die Dateinamen `dmi/<YYYYMMDDHHmm>.json`, `wtemp/<…>.json` tragen damit die R2-Minute, `compare` paart sie nach Rang (`compareRunPairs`). (2) `lib/fetch-meter.mjs` wiederholt im DMI-Schritt eine 429-Antwort nach `Retry-After` (sonst 10 s × Versuch, ≤ 30 s, bis 3×; `RETRY_429_HOSTS`), bevor der Producer sie sieht | **Quellengrenze (Regel 6):** der zweite Anfrager derselben Minute bekommt 429; versetzt fragt R2 nach der alten Linie, die App-Linie bleibt unberührt. Nach dem Umschalten auf R2 (alte Linie aus): Versatz zurücknehmen |
| radiosonde | `index.json` schneidet bei 96 h im Moment des Laufs ⇒ am Rand ein Aufstieg mehr oder weniger | `compareAllow` |
| cron-Produkte | Läufe zur selben Cron-Minute, aber zwei Runner: GitHub startet die Jobs mit unterschiedlicher Verspätung | Dateien mit Uhrzeit im Inhalt unterscheiden sich in Zeitfeldern; `compare` vergleicht sie ohne `updatedAt`/`builtAt`/`generated…` (`compareIgnore`) |

## Vorübergehend (bis zur Portierung des Eigentümers)

| Pfad | Stand in R2 | Warum | Wirkung auf die App |
|---|---|---|---|
| `point/static/{hmodel,z0mod}/v1/**` | **erledigt 28.11. 16:31:** point ist live und schreibt sie selbst (Bootstrap aus der alten Linie, danach eigener Neubau) | Der Seed listet sie weiter (`ownedBy` point); `materialize --skip-owned` und `bin/inputs.mjs` nehmen sie nur aus dem point-Manifest | keine |

## Auch für die alte Linie

| Was | Warum | Wo |
|---|---|---|
| `GLACIER_POLICIES.melt` um `melt/` und `melt/wx/` (72 h, `GLACIER_MELT_KEEP_MS`) ergänzen | `glacier/v1/melt` wächst in buscosun-data unbegrenzt (≈ + 50 MB/Tag, Inventur E(1)); die R2-Linie hält schon 72 h | `scripts/glacier/glacier-publish.mjs` |
| `radar/status.json`, `road/v1/status.json`, `obs/v1/{stations,status}.json` nicht neu committen, wenn sich nur der Zeitstempel ändert | ≈ 1 060 + 450 Commits/Tag ohne Inhalt | `radar-mirror.mjs`, `obs-mirror.mjs` (sea-publish macht es schon so) |
| `radar.yml`-Vorlage auf `RADAR_HD250_SRC: 'hx'` bringen | Einsatz ist der Vorlage voraus (Inventur §9) | `scripts/radar-mirror/workflow-radar.yml` |
| Producer-Ref-Vorgabe `feat/gletscher` → `main` | der Zweig steht seit 15.11. still; fällt die Variable weg, liefe ein alter Stand | glacier-feed/melt/sat/static.yml, glacier-archiv.yml |
