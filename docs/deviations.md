# Abweichungen R2-Linie ↔ alte Linie

Regel: `CLAUDE.md` Nr. 13. Jede Abweichung, die die Ausgabe ändert (b), steht hier und ist in
`products/<p>.json` unter `compareAllow` freigegeben. Reine Transport-/Effizienzänderungen (a)
stehen hier nur zur Nachvollziehbarkeit.

## (b) Ausgabe geändert

Keine.

## (a) Transport/Effizienz, Ausgabe gleich

| Produkt | Was | Warum |
|---|---|---|
| alle | Upload nur bei geändertem sha256 gegenüber dem Manifest; ändert sich gar nichts, kein PUT (auch kein Manifest) | spart Class A; die alte Linie committet ohnehin nur Änderungen |
| alle | Eigener Produktbaum kommt aus R2 (Manifest, sha-geprüft) statt aus dem Git-Checkout | kein Git als Speicher; bei citytemp 2 GETs |
| alle | Feste Pfade inkl. `*/static/**` mit `max-age=30` statt der in `design.md` §6 genannten 300 s | `CLAUDE.md` Regel 8 kennt nur 30 s und immutable; pfad-eindeutige Builds (`glacier/v1/static/<build>/**`, `glacier/v1/snow/static/{cells,clim}/<build>…`) sind immutable |
| alle | GET/HEAD gegen R2 mit `Accept-Encoding: identity` | R2 komprimiert sonst on-the-fly (schwaches ETag, kein `Content-Length`); gespeichert wird ohnehin unkomprimiert, wie die alte Linie ausliefert |
| seed | `sea/v1/static/gauges.json` nicht im Seed | wird von sea neu geschrieben (Bootstrap von sea) |
| citytemp | Producer läuft ohne `--publish` mit `--out=<baum>/citytemp/v1/latest.json`; Eingänge point, radar/img, ruc, obs aus der alten Linie (E-R2-4) | Muster W, kein Eingriff in buscosun-web |

## Auch für die alte Linie

Noch nichts.
