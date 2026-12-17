# Ideen / Backlog

Keine Zusagen, nur gesammelte Vorschläge mit dem nötigen Kontext.

## App per API steuerbar machen (Idee, 2026-12-14)

Stand: Micro VMS ist eine reine Browser-App ohne eigenen Server (ADR 0001). Der
Zustand – Raster, Kanal, Live/Archiv, gewählte Zeit, PTZ-Sitzung – lebt in einem
Browser-Tab; andere Systeme können ihn nicht auslesen oder setzen. Wer die App
auf einem Wanddisplay, in einer Leitstelle oder per Skript steuern will, müsste
im Browser klicken.

Ziel: eine kleine, dokumentierte Steuerfläche, ohne den Browser-only-Ansatz
aufzugeben. Wichtig ist die Unterscheidung:

- **Ansicht steuern** (Raster, Kanal, Live/Archiv, Zeit): Das ist App-Zustand,
  den nur die geöffnete Seite kennt.
- **Kamera steuern** (PTZ, Aufnahme, Export): Das kann die Kamera bereits über
  VAPIX (`ptz.cgi`, `record/…`); dafür braucht es die App nicht als Vermittler.

Mögliche Wege, vom kleinen zum großen Schritt:

- **Deep Link / URL-Parameter:** `index.html#layout=4&channel=2&time=…&ptz=1`
  öffnet die App in einer definierten Ansicht. Löst „Wanddisplay soll morgens
  Kanal 2 im 4er-Raster zeigen“, braucht keinen Server und keine neuen Rechte.
  Kein Laufzeit-Kanal: Änderungen müssen neu geladen werden.
- **Kamera-Parameter als Befehlskanal:** Die App deklariert eine eigene
  `paramConfig`-Gruppe (z. B. `root.microvms`). Externe Systeme schreiben
  `action=…`, `layout=…`, `channel=…`, `time=…` per `param.cgi`; die offene Seite
  pollt die Gruppe und führt den letzten Befehl aus. Nutzt die Kamera-Anmeldung,
  kein zusätzlicher Prozess. Achtung: Parameter sind persistente Konfiguration
  (Flash-Verschleiß bei häufigen Kommandos), und mehrere offene Tabs müssten
  sich auf „einer führt aus“ einigen.
- **Begleitdienst in der App:** Ein kleiner HTTP-/WebSocket-Dienst als ACAP
  Native Service, den die Seite abonniert. Das wäre die saubere API, verletzt
  aber den Kern von ADR 0001 (kein eigener Server) und braucht ein neues Paket
  mit SDK-Binary – nur wenn der Bedarf wirklich dauerhaft ist.
- **postMessage/iframe:** Eingebettet in ein Dashboard kann die Elternseite
  Befehle senden. Einfach, aber auf Einbettung beschränkt; die App wird sonst
  direkt geöffnet.

Offene Fragen vor der Umsetzung:

- **Wer steuert?** Ein einzelner Bediener (ein Tab) oder mehrere Betrachter? Das
  entscheidet, ob ein Kamera-Parameter alle oder nur den nächsten Tab betrifft.
- **Sicherheit:** Kommandos laufen über die Kamera-Anmeldung; ein Betrachter
  ohne Schreibrechte darf keine Ansicht umschalten. Rechte und Zielgruppe klären.
- **Semantik:** „Letzter Befehl gewinnt“, Idempotenz, Zeitzonen und die
  gemeinsame Uhr (ADR 0006); ein Zeitsprung muss wie ein Klick auf die Timeline
  wirken.
- **Rückmeldung:** Soll die App ihren Zustand zurückschreiben (Status-Parameter)?
  Das erhöht die Schreiblast; ohne Rückmeldung weiß der Aufrufer nur, dass der
  Befehl angekommen ist.
- **Flash:** Häufige Parameter-Schreibvorgänge vermeiden; Kommandos bündeln und
  nur bei echter Automatisierung schreiben, nicht im Sekundentakt.

Empfehlung für einen ersten Schritt: Deep Links für „öffne in Ansicht X“; erst
wenn ein System wirklich laufend umschalten muss, den Parameter-Kanal bauen.

## Diagnose-Schema: ruhigere Animationen und „gesamter Verkehr“ (offen, 2026-12-01)

Stand: Das Schema in den Einstellungen zeigt Kamera, Browser und zwei grüne
Verbindungen; die Striche laufen mit einer Geschwindigkeit, die dem gleitenden
Mittelwert der letzten 60 s folgt (0 still, bis 1 Mbit/s langsam, 1–20 Mbit/s linear, darüber schnell). Die zweite Verbindung
trägt den gesamten ausgehenden Verkehr der Kamera (`/proc/net/dev`, tx), nicht
mehr nur den Rest nach Abzug der Browser-Streams.

Stand 2026-12-09: Die beiden Anzeigen (Browser-Bitrate und gesamter ausgehender
Verkehr der Kamera) sind Mittel der letzten 15 s. Die rechte Animation zeigt wieder
den Rest nach Abzug der Browser-Streams, damit sie NAS und andere Betrachter abbildet
und nicht die bereits empfangenen Streams doppelt zählt (ADR 0024).

Stand 2026-12-02 nach Handskizze umgesetzt: Beide Leitungen starten nebeneinander
unter der Kamera. Die linke läuft zum Browser (dort Bitrate und Ping), die rechte
zweigt mit einer weichen Kurve nach rechts ab und endet am Netzwerk-Symbol; der
Gesamtwert steht mittig am unteren Rand der Kamera-Karte. Beide Leitungen sind ein SVG in CSS-Pixeln, die
Striche laufen über `stroke-dashoffset`. Die Geschwindigkeit führt eine
rAF-Schleife mit 0,45 s Zeitkonstante an den 60-s-Mittelwert heran (0 still, bis
1 Mbit/s langsam, 1–20 Mbit/s linear, darüber schnell); ein neuer Bitratenwert
ruckt dadurch nicht mehr. Das Striche-Raster ist von 26 auf 12 px
verkleinert.

Offene Punkte:

- **Netzwerk-Symbol prüfen:** Ob das Symbol (drei verbundene Knoten) auf der
  Zielhardware verständlich ist oder eher ein NAS-/Port-Symbol passt, zeigt der
  Kameratest.

## PTZ: mehrere Home-Positionen

Stand: `ptz.js` bietet genau einen Home-Button, der `move=home` an
`/axis-cgi/com/ptz.cgi` sendet. Das ist die eine, in AXIS OS hinterlegte
Home-Position des Geräts. Presets der Kamera (`gotoserverpresetname`) sind
bereits auswählbar.

Idee: mehrere eigene Home-Positionen speichern und gezielt anfahren, z. B.
„Einfahrt“, „Tür“, „Hof“ – ohne die Preset-Liste der Kamera zu belegen.

Offene Punkte vor der Umsetzung:

- **Speicherort:** Browser (`localStorage`, wie `minivms.*`) oder Kamera
  (Presets mit Namenspräfix). Kamera-Presets überleben einen Browserwechsel und
  sind für andere Clients sichtbar, verändern aber die Preset-Liste in AXIS OS.
- **Position ermitteln und anfahren:** aktuelle Werte über `ptz.cgi?query=position`
  lesen; zum Wiederherstellen reicht `continuouspantiltmove` mit 0 nicht aus,
  es braucht absolute Werte (`pan`/`tilt`/`zoom`) – auf der Ziel-Firmware prüfen.
- **Bezug:** pro Kamera oder pro Kanal (View Areas teilen sich teils den PTZ-Antrieb).
- **Rechte:** PTZ-Bedienung braucht die Gruppe `ptz` bzw. Admin; Speichern im
  Browser funktioniert auch ohne, das Anfahren nicht.
- **UI:** Home-Button mit kleiner Auswahl (Dropdown oder Presets-Zeile),
  bestehende Bedienung darf nicht enger werden.

## Kachelanzahl nach verfügbaren Kanälen (Idee, 2026-11-28)

Stand: Die Auswahl zeigt immer Auto, 1, 2, 4 und 6. Bei einer Kamera mit zwei
Kanälen bleiben in der 4er- und 6er-Ansicht Kacheln leer.

Idee: nur die Stufen anbieten, die die Kanäle füllen können (2 Kanäle: Auto, 1,
2; 3–4 Kanäle: bis 4; ab 5: alle).

Offene Punkte vor der Umsetzung:

- Bisher darf ein Kanal in mehreren Kacheln laufen (freie Kanalwahl, z. B. zwei
  Ausschnitte oder Profile). Wer das nutzt, verliert mit der Begrenzung die
  größeren Raster. Entweder bewusst so entscheiden oder die Begrenzung nur auf
  Stufen über der Kanalzahl × 1 anwenden.
- Eine gespeicherte Wahl (z. B. 6), die nicht mehr angeboten wird, auf die
  größte erlaubte Stufe zurückfallen lassen.
- Bei nur einem Kanal den ganzen Umschalter ausblenden.

## Audio in der Live-Ansicht (umgesetzt)

Stand 2026-11-28: Pro Kachel ein Lautsprecher-Icon, mehrere Kacheln gleichzeitig
möglich. AAC über die MSE-Pipeline (`audio=1&audiocodec=aac`); lehnt die Kamera
AAC ab (z. B. Intercoms), nimmt die App ihren Codec und spielt G.711 selbst über
Web Audio ab (0.5.4, ADR 0014). Tonwahl pro Kanal
in `localStorage`. Nach einem Reload bleibt die Wahl gespeichert, der Ton wird
aber erst nach der ersten Nutzergeste hörbar. Wiedergabe liefert Ton nur, wenn
die Aufnahme eine Tonspur hat. Neue Daueraufnahmen können optional mit
„Mit Ton aufzeichnen (AAC)“ angelegt werden.

G.711 auf einer AXIS I8116-E am Desktop bestätigt. Offen: Ton am iPhone,
AAC-Kamera, Mehrfach-Ton und ob Zuhören eine eigene AXIS-OS-Gruppe verlangt.

## Schnappschuss in der Wiedergabe (umgesetzt)

Stand 2026-11-26: Live weiterhin über `/axis-cgi/jpg/image.cgi`; in Wiedergabe
und Pause wird der sichtbare Frame per Canvas als JPEG gespeichert. Beim
Pausieren wird der letzte Frame vor dem Schließen der Pipeline gesichert.
Dateiname mit Kanal und Frame-Zeit. Offen: Kameratest mit echten
Wiedergabeframes und pausiertem Bild.

## Optimierungsideen aus dem Code-Review (0.5.6)

Basis: Commit `05f2004`, statisches Review. Die Node-Tests mit gemockter Kamera
waren grün (88/88); Live-Streaming, Bedienung und Last auf echten Geräten
wurden nicht gemessen.

Bewertet am 2026-11-28; erledigte Punkte sind abgehakt, angepasste Prioritäten
sind mit „war P…“ markiert.

Prioritäten: **P1** = zuerst angehen, **P2** = danach einplanen,
**P3** = bei Bedarf vertiefen. Die Prioritäten sind keine Schweregrade für
bestätigte Sicherheitslücken.

### Security

- [x] **P2 (war P1) · Diagnose-Datei in einem geschützten Laufzeitverzeichnis ablegen.** Erledigt in 0.5.7: nur ein eigenes, echtes Verzeichnis (kein Symlink, eigener Besitzer), Schreiben mit `noclobber`, Veröffentlichen nur nach Erfolg. Kameratest offen. Das
  Skript übernimmt den festen Pfad unter `/tmp` ohne Prüfung und veröffentlicht
  die temporäre Datei auch nach fehlgeschlagenem Schreiben. Ein app-eigenes
  Laufzeitverzeichnis mit geeigneten Rechten verwenden, unerwartete Pfade
  ablehnen und nur nach erfolgreichem Schreiben atomar veröffentlichen.
  Ob andere lokale Prozesse den Pfad tatsächlich beeinflussen können, auf
  AXIS OS prüfen. [Initialisierung](../app/microvms-stats#L8-L33),
  [Schreibpfad](../app/microvms-stats#L90-L101)
- [ ] **P3 (war P2) · ZIP-Passwort aus Export-URLs heraushalten.** VAPIX kennt vermutlich nur den Queryparameter; realistisch bleibt Doku plus Leeren des Felds. Der Queryparameter
  kann in Kamera- oder Proxy-Logs landen, auch über HTTPS. Prüfen, ob VAPIX das
  Passwort im POST-Body akzeptiert. Falls nicht, die Einschränkung dokumentieren,
  Queryparameter in beteiligten Logs ausblenden und Passwortfeld sowie temporäre
  Download-Aktionen nach Gebrauch zurücksetzen.
  [Export](../app/html/app.js#L2427-L2466)
- [x] **P2 · PTZ-Stopp ausfallsicher machen.** Erledigt (2026-11-30): Schwenken/Neigen
  und Zoomen haben getrennte Stopp-Befehle (`stopPan`/`stopZoom`), Tastatur, Mausrad,
  Karte und Joystick teilen sich den Zustand. Fehlgeschlagene Stopps werden weiterhin
  nur gemeldet, nicht wiederholt; ein geräteseitiges Bewegungszeitlimit bleibt offen.
  [PTZ-Zustand](../app/html/ptz.js#L27-L48), [Steuerung](../app/html/ptz.js#L160-L190)
- [ ] **P3 (war P2) · MKV-Parser gegen fehlerhafte Exportdaten absichern.** Eingabe sind die eigenen Exporte der Kamera: Robustheit, kein Sicherheitsthema; Reader-Freigabe zuerst. EBML-Größen vor
  Pufferung und Allokation auf sichere Ganzzahlen, zulässige Werte und Grenzen
  des übergeordneten Elements prüfen. Größenbudgets pro Elementtyp setzen und
  den Reader bei Abbruch oder Fehler freigeben.
  [Parser](../app/html/mkvconcat.js#L45-L147)
- [ ] **P3 · Auslieferung härten.** HTTPS verbindlich empfehlen und die auf der
  Zielkamera tatsächlich ausgelieferten Header prüfen, bevor eine passende CSP
  und Einbettungsschutz festgelegt werden. Build-Image und Actions unveränderlich
  referenzieren; Herkunft, Prüfsumme und Update-Prüfung der mitgelieferten
  Medienbibliothek dokumentieren. Für EAP-Releases Signatur oder überprüfbare
  Herkunft vorsehen. [Installation](../README.md#L85-L88),
  [Build-Image](../Dockerfile#L2), [Release-Workflow](../.github/workflows/release.yml#L23-L56)

### UI/UX und Barrierefreiheit

- [ ] **P1 · Archiv ohne Maus vollständig bedienbar machen.** Das fokussierbare
  Timeline-Canvas bietet keinen Tastaturpfad zur gezielten Wahl eines Zeitpunkts
  oder einer Aufnahme. Eine Aktion „Zu Zeitpunkt springen“ und eine kompakte
  Aufnahmeliste je Spur mit Start, Ende und Typ anbieten. Nicht zugeordnete
  Aufnahmen weiterhin bewusst per ID öffnen, ohne ihnen einen Kanal zuzuweisen.
  [Canvas](../app/html/index.html#L424-L429), [Auswahl](../app/html/app.js#L2341-L2368)
- [x] **P1 · Sichtbaren Ausstieg aus Vollbild und Theatermodus anbieten.** Erledigt in 0.5.7: ✕ oben rechts, Fokus zurück zum Auslöser, Antippen holt die Bedienung zurück, Handy-Layout im Vollbild repariert. Am iPhone war das Vollbild bisher ohne Ausweg. Die
  Topbar verschwindet und der Hinweis verweist nur auf Esc. Einen sichtbaren
  Ausstieg auch ohne native Vollbild-API vorsehen, zum Auslöser zurückfokussieren
  und Transporttasten bei Tastaturfokus einblenden.
  [Theatermodus](../app/html/app.js#L3187-L3227), [Steuerleisten](../app/html/style.css#L744-L789)
- [ ] **P2 (war P1) · PTZ und Kachelwahl auf Touch und Tastatur abstimmen.** Teilweise
  erledigt (2026-11-30): PTZ ist per Tastatur, Mausrad und USB-Joystick bedienbar,
  eine Kachel lässt sich abwählen (ADR 0016). Offen: PTZ mobil bei Bedarf unter dem
  Pager ausklappen, statt ihn zu überdecken, die Kachel und ihre Einzelansicht ohne
  Doppelklick auf Touch wählen und die PTZ-Buttons im Archiv auch semantisch
  deaktivieren.
  [Pager und PTZ](../app/html/index.html#L301-L339),
  [Kachelwahl](../app/html/app.js#L1682-L1693), [PTZ-Eingaben](../app/html/ptz.js#L150-L161)
- [ ] **P2 · Timeline-Zoom auf Touch ermöglichen.** Der falsche Pinch-Hinweis ist in 0.5.7 entfernt. Die Hilfe nennt Pinch, der
  Canvas-Code behandelt aber nur einen primären Pointer und das Mausrad.
  Kompakte Zeitfenster-Presets im Archiv anbieten, ohne die mobile Hauptleiste
  zu erweitern; den Pinch-Hinweis in DE und EN bis zur Umsetzung korrigieren.
  [Eingaben](../app/html/app.js#L2310-L2381), [Hilfe](../app/html/i18n.js#L121)
- [ ] **P2 · Exportoptionen mobil erreichbar und fokussierbar halten.** Das
  Popover kann am schmalen Bildschirmrand abgeschnitten werden; ein Katalog-
  Refresh ersetzt die Kanal-Checkboxen und kann den Fokus verlieren lassen.
  Optionen mobil innerhalb der Leiste aufklappen und Checkboxen pro Kanal
  aktualisieren, statt sie neu zu erzeugen.
  [Mobiles Layout](../app/html/style.css#L861-L873), [Checkboxen](../app/html/app.js#L1867-L1893)
- [ ] **P2 · Fokusführung und Einzeltasten verbessern.** Beim Öffnen der
  überlagernden Einstellungen und der Kanalwahl den Fokus hinein- und beim
  Schließen zurückführen. Die angehefteten Einstellungen nichtmodal lassen;
  für die Kanalwahl ein natives `select` oder eine beschriftete Button-Gruppe
  statt der unvollständigen Listbox-Semantik verwenden. Globale Einzeltasten
  auf den fokussierten Bereich begrenzen oder abschaltbar machen.
  [Kanalwahl](../app/html/index.html#L68-L74), [Einstellungen](../app/html/app.js#L3099-L3107),
  [Tastenkürzel](../app/html/app.js#L3239-L3303)
- [ ] **P2 · Kontrast und Statusanzeige verbessern.** Teilweise erledigt in 0.5.7: aktiver Reiter auf `--accent-strong` (≥ 4,8:1), Ereignisorange im hellen Theme `#d66a00` (3,2:1 als Grafik). Offen: Markierung nicht nur über Farbe. Bei den aktuellen Tokens
  erreicht weißer Text auf dem aktiven Kachel-Tab im Dunkelmodus rechnerisch 3,81:1
  statt 4,5:1; der orange Ereignisbalken auf ungetöntem hellem Grund 2,15:1.
  Tokens beider Themes und die getönten Timeline-Flächen prüfen. Aufnahme und
  Ereignisse zusätzlich mit Text, Symbolen oder Mustern statt nur Farbe markieren.
  [Farben](../app/html/style.css#L23-L84), [Kachelstatus](../app/html/app.js#L1425-L1440)

### Performance

- [x] **P1 · Mobil nur die aktive Kachel streamen.** Erledigt in 0.5.7: am Handy streamt nur die aktive Kachel; der Pager übergibt den Stream zur gemeinsamen Zeit. Hintergrundton anderer Kacheln entfällt dort bewusst. CSS zeigt nur eine Kachel,
  während Live und Playback weiterhin die Pipelines der bis zu sechs belegten
  Kacheln betreiben. Logisches Layout und laufende Streams trennen. Beim Wechsel
  die alte Pipeline schließen und die neue an der gemeinsamen Zeit starten;
  ausdrücklich gewünschtes Hintergrundaudio gesondert behandeln.
  [Mobiles Layout](../app/html/style.css#L818-L820),
  [Live/Playback](../app/html/app.js#L1249-L1278), [Pager](../app/html/app.js#L1667-L1671)
- [ ] **P2 · Aufnahmeabfragen pro Aktion zusammenfassen.** Bei einem gemockten
  Seek mit sechs Kanälen gingen sechs Anfragen an dieselbe URL. Auch beim
  Export wird der paginierte Katalog je Kanal erneut geladen. Pro Seek bzw.
  Exportzeitraum einmal laden, dann lokal nach Kanal filtern; Abbruch und
  „letzte Aktion gewinnt“ erhalten.
  [Lookup](../app/html/app.js#L796-L801), [Mehrkanal-Export](../app/html/app.js#L2571-L2583)
- [ ] **P3 (war P2) · Historische Katalogfenster nicht vollständig im 30-Sekunden-Takt
  nachladen.** Mit Randbereich kann eine Sieben-Tage-Ansicht bis zu 14 Tage
  erneut abfragen. Historische Fenster mit begrenzter Gültigkeit cachen und
  manuelles Aktualisieren für Retentionsänderungen anbieten. Für aktuelle
  Fenster nur den veränderlichen Rand nachladen und überlappende Abfragen bündeln.
  [Zeitfenster](../app/html/app.js#L2188-L2196), [Refresh](../app/html/app.js#L3485-L3489)
- [ ] **P3 (war P2) · Timeline-Grundbild vom Abspielkopf trennen.** Erst bei messbarem Ruckeln. Der 250-ms-Takt
  zeichnet auch Raster und Aufnahmebalken neu. Diese Ebenen zwischenspeichern
  und nur bei Daten-, Ansichts-, Größen- oder Themeänderungen aktualisieren.
  Ziehbewegungen per `requestAnimationFrame` bündeln; dichte Ereignisse nur für
  die Darstellung verdichten, nicht für Auswahl oder Export.
  [Zeichnen](../app/html/app.js#L2034-L2112), [Takt](../app/html/app.js#L3383-L3401)
- [ ] **P2 · Exportdaten früher freigeben.** Ein Parserfehler ließ im lokalen
  Test den Eingabestream offen und den Reader gesperrt. Eingaben bei vorzeitigem
  Ende abbrechen und den Reader immer freigeben (siehe Parser-Härtung oben).
  Die vollständige zusammengeführte Ausgabe bleibt bis zum Download als Blob
  gebunden: alte Object-URLs widerrufen, sobald sie nicht mehr gebraucht werden,
  und bei großen Dateien getrennte Downloads oder direktes Schreiben in eine
  Datei anbieten, sofern der Browser es unterstützt.
  [Reader](../app/html/mkvconcat.js#L274-L295), [Blob-URLs](../app/html/app.js#L2495-L2505)
- [ ] **P2 · Verdeckte Tabs nach kurzer Karenz entlasten.** Streams und
  Aufnahmeabfragen laufen grundsätzlich auch im Hintergrund weiter. Position
  sichern, Streams und Polling pausieren und beim Zurückkehren kontrolliert
  wiederherstellen. Laufende Exporte und gewolltes Hintergrundaudio ausnehmen.
  [Sichtbarkeitswechsel](../app/html/app.js#L3410-L3415), [Polling](../app/html/app.js#L3485-L3489)

## Hinweis auf neue Version (umgesetzt, 2026-11-30)

Stand: Die App ruft beim Start höchstens einmal pro Tag
`https://api.github.com/repos/reschcloud/microvms-acap/releases/latest` im
Browser ab (nicht auf der Kamera), vergleicht das Tag numerisch mit `APP_VERSION`
aus `?v=<manifest version>` und merkt sich Antwort und Zeitpunkt in
`localStorage` (`minivms.updateLatest`, `minivms.updateChecked`). Liegt eine
höhere Version vor, zeigt der Regler-Knopf einen Punkt und unten im
Einstellungsblatt steht „Neue Version X verfügbar“ mit Link zur
GitHub-Release-Seite. Der Abruf läuft ohne Credentials und ohne Referrer; ohne
Internet, bei CORS-Sperre oder Rate-Limit bleibt es still. Ein lokaler Build
ohne `?v=` prüft nicht. Kein Auto-Update; die Installation bleibt bei Axis Apps.

Offen: auf einer Kamera ohne Internetzugang erscheint der Hinweis nie – bewusst
so, ein Proxy über VAPIX wäre eine eigene Entscheidung. Ein „jetzt prüfen“-Knopf
fehlt; er würde nur bei Bedarf nachgerüstet.

## Zeitanzeige (umgesetzt in 0.5.7)

Eine zentrale Uhr links in der Bedienleiste zeigt die gemeinsame Zeit. Eine
Kachel zeigt ihre eigene Zeit nur, wenn sie mehr als 1,5 s davon abweicht (z. B.
kurz beim Springen oder bei einer fest gewählten Aufnahme ohne Kanal). Live neben
Archiv ist seit 0.5.8 ausgeschlossen: Eine Kachel mit neuem Kanal übernimmt den
Modus der anderen, die graue Spur nimmt alle Kacheln mit. Am Handy und im Vollbild bleibt die
Zeit in der Kachel, weil dort keine zentrale Uhr sichtbar ist.

## Ruhigere Anzeige: Bitrate, aktive Kachel, Ansichtsumschalter (Idee, 2026-12-04)

- **Eingehende Bitrate glätten:** Der angezeigte Wert (`totalBitrate()` bzw.
  `pipelineBitrate()` in `app/html/app.js`, Ausgabe über `formatBitrate`) springt
  mit jedem Messwert. Idee: gleitender Mittelwert oder exponentielle Glättung,
  ähnlich wie bei der Strich-Animation im Diagnose-Schema.
- **Blauer Rahmen und Labels dezenter:** Die aktive Kachel bekommt Rahmen,
  blaues Label und blaue Werkzeugleiste (`.video-wrap.active` in
  `app/html/style.css`). Das soll unauffälliger werden. Hängt mit der offenen
  Frage zusammen, ob die Auswahl einer aktiven Kachel überhaupt nötig ist.
- **Ansichtsumschalter auf eine Seite:** Die Umschalter für die Ansicht
  (Kachelanzahl usw.) evtl. gesammelt auf eine Seite der Leiste verschieben.
