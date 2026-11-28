# Micro VMS (`microvms-acap`) – ACAP für Axis-Kameras

Ein kleines VMS direkt in der Weboberfläche der Kamera:

- **Live-Ansicht** (H.264 über RTSP-over-WebSocket → HTML5-Video/MSE) als 1er-, 2er-, 4er- oder 6er-Raster. Der Standard richtet sich nach der Zahl der aktiven Kanäle; leere Kacheln bleiben sichtbar und sind frei belegbar. Jede Kachel hat ein eigenes Lautsprecher-Icon; mehrere Kacheln können gleichzeitig Ton haben.
- **Mehrere Kanäle/Sensoren** (Multisensor-Kameras, Encoder, View Areas, Quad-Ansicht): Jede Kachel hat ein eigenes Menü für Kanal, Streamprofil und Auflösung (`Properties.Image.NbrOfViews`, Namen aus `Image.I#.Name`, deaktivierte Kanäle sind nicht auswählbar). Bei mehr als sechs Kanälen liegen die ersten sechs auf den Kacheln, der Rest ist über das Kachelmenü erreichbar. PTZ, Inspector und Schnappschuss beziehen sich auf die aktive (angeklickte) Kachel. Die Timeline zeigt alle sichtbaren Kanäle; der Export folgt den Kanal-Chips in der Auswahlleiste.
- **Stream-Profile**: Auswahl der auf der Kamera angelegten Profile (`streamprofile.cgi`) pro Kachel, H.264 wird dabei erzwungen. Automatisch: Live fragt die App pro Kachel die kleinste Kamera-Auflösung an, die das Bild scharf füllt (Kachelbreite in Gerätepixeln, `resolution=BxH` in der Anfrage, nichts wird auf der Kamera gespeichert). Es gibt nur wenige Stufen, damit die Kamera gleiche Streams teilen kann. Ändert sich die Kachelgröße, wechselt die Stufe nach 2 s Stabilität. Ohne Auflösungsliste gilt die alte Regel (bis zwei Streams größtes, ab drei kleinstes Profil). Eine manuelle Wahl pro Kanal hat Vorrang.
- **Clip-Sprung:** Neben ±30 s springen ⏮/⏭ (Tasten P/N) zum vorherigen bzw. nächsten Clip der sichtbaren Kanäle; ist man schon mehr als 3 s in einem Clip, führt ⏮ zu dessen Anfang. Die App fragt dafür die Aufnahmeliste der Kamera ab, nicht nur den sichtbaren Timeline-Ausschnitt.
- **Diagnose** (in den Einstellungen einschaltbar): Pro Kachel stehen im Bild Auflösung, Bildrate, Codec mit H.264-Profil, Bitrate, Stream-Profil und Tonformat, je in einer eigenen Zeile. Darunter zeigt die App Verbindung (Ping, Bandbreite; nur bei eingeschalteter Diagnose abgefragt) und die Auslastung der Kamera: CPU und RAM als Verlauf über 3 Minuten, dazu Load, Temperatur und ausgehenden Netzverkehr. Diese Werte liest der App-Prozess alle 3 s aus `/proc` und legt sie im RAM ab (`/tmp/microvms/stats.json`, verlinkt als `html/stats.json`). Das Kachelformat folgt dem Seitenverhältnis des Streams (16:9, solange es unbekannt ist).
- **Zweisprachig (Deutsch/English)**: automatisch nach Browsersprache, umschaltbar in der Werkzeug-Sidebar (Auswahl wird gemerkt).
- **Aufgeräumte Oberfläche**: schmale Topbar mit Layout-Segmenten und einer einzigen Werkzeug-Sidebar statt Menü-Popover und fester Seitenleiste. Oben in der Sidebar stehen immer Ping und Bandbreite, darunter der SD-Füllstand mit Verschlüsselungs-Schloss; Video und Timeline nutzen die volle Breite. Dunkles Graphit, ein Blau als Akzent, sichtbare Fokusringe und Tooltips mit Tastenkürzen.
- **Timeline** der Edge-Storage-Aufzeichnungen (SD-Karte / NAS) mit Kalendertagen, Zoom (Mausrad/Pinch), direkter Manipulation und „Zeit“-Popover für exakte Sprünge
  - Eine Spur pro sichtbarem Kanal, immer synchron: Blau für alle Aufzeichnungen, Gelb für Ereignisse (Überlappung bleibt gelb); mehrdeutige Aufnahmen als graue Leiste.
  - Zeitlineal ziehen = Bereich wählen; in einer Spur ziehen = verschieben; Klick = springen und Auswahl löschen; Alt+Ziehen = immer verschieben. Eine Auswahl öffnet die Exportleiste mit Kanal-Chips (Standard alle an).
  - Ein Klick auf die Zeitachse spielt alle Kacheln ab diesem Zeitpunkt; ein Klick auf einen gelben Ereignisabschnitt öffnet genau diesen Clip, die anderen Kacheln springen auf dieselbe Zeit.
  - ±30 s, −5 s, Pause (Pause im Live-Modus = Timeshift: „Weiter“ spielt ab dem Pausenzeitpunkt aus der Aufzeichnung); Bedienelemente mit Inline-SVG-Icons
- **Clip exportieren**: Zeitraum auf der Timeline wählen, **Sichern** – der Download beginnt sofort, ohne Zwischendialog. Optionen (Name, exakte Zeiten, Zusammenfügen, Passwort, Audio) liegen hinter „Optionen“. Aufnahmelücken und Fortschritt stehen in der Auswahlleiste; die Dateien starten direkt als Download. Die Kamera kann Ausschnitte am vorherigen Keyframe beginnen; exportiertes Material kann daher vor dem gewählten Start liegen.
  - Liegt der Zeitraum über mehreren Aufzeichnungen (Unterbrechung, Neustart, Ereignisaufzeichnungen), lädt der Browser die Teil-Exporte nacheinander und fügt sie ohne Neukodierung zu einer Datei zusammen (`html/mkvconcat.js`): fortlaufende Zeitstempel, Lücken übersprungen, mit Dauer, Aufnahmedatum und Index (Cues) → in VLC & Co. normal spulbar
  - Fortschrittsanzeige und Abbrechen
  - Fallback auf Einzeldateien, wenn sich die Videoparameter zwischen den Aufzeichnungen unterscheiden (z. B. Auflösung geändert)
  - Optional passwortgeschützt als ZIP (AES-256) – dann allerdings als Einzeldateien, weil verschlüsselte ZIPs nicht zusammengefügt werden können
  - Mehrkanal: Die Chips in der Auswahlleiste bestimmen die Kanäle; pro Kanal entsteht eine eigene Datei (`…_ch<N>_…mkv`). Wegen Browser-Downloadlimits wird die erste Datei automatisch gestartet, weitere stehen als Links bereit.
  - „Audio einschließen“ ist standardmäßig an. Ohne Audio werden gemergte Exporte und unverschlüsselte Einzeldateien im Browser ohne Neukodierung neu gemuxt (Audiospur entfernt); bei passwortgeschützten ZIPs wird die Kombination abgelehnt.
- **Ton pro Kachel**: Lautsprecher-Icon in jeder Kachel, mehrere gleichzeitig möglich. AAC über MSE; die Wahl wird pro Kanal gemerkt, startet nach einem Reload aber erst nach der ersten Nutzergeste hörbar. Wiedergabe mit Ton nur bei Aufnahmen, die eine Tonspur enthalten.
- **Schnappschuss**: Live als JPEG über die Kamera-API; in Wiedergabe und Pause als Frame des sichtbaren Bildes mit Zeitstempel im Dateinamen.
- **Netz- und Speicherstatus in der Sidebar**: Ping zur Kamera (alle 5 s, pausiert im Hintergrund-Tab), eingehende Stream-Bandbreite (Summe aller Kacheln) und ein Füllbalken des SD-Speichers; ein grünes Schloss markiert verschlüsselten Speicher.
- **PTZ-Steuerung** – erscheint nur, wenn die Kamera PTZ kann (`Properties.PTZ.PTZ=yes`) **und** der angemeldete Benutzer PTZ-Rechte hat (Gruppe `ptz` bzw. Admin, ermittelt über `/axis-cgi/usergroup.cgi`)
  - Steuerkreuz und Zoom (gedrückt halten), Geschwindigkeit, Home, Presets anfahren
  - Klick ins Livebild zentriert, Mausrad zoomt auf die Mausposition; Tastatur: Alt+Pfeiltasten, Alt+ + / − (normale Pfeile gehören der Timeline)
  - Nur in der Live-Ansicht aktiv und folgt der aktiven Kachel; als kompakte Glasfläche über dem Bild, bei Fokusverlust/Tabwechsel wird jede Bewegung sofort gestoppt
  - Bedienelemente, die das Gerät laut `ptz.cgi?info=1` nicht kann, werden ausgeblendet
- **Aufnahmestatus**: Der Statuschip meldet, wenn die Kamera für den aktiven Kanal eine laufende Aufnahme meldet. Daueraufnahmen werden in dieser App nicht mehr eingerichtet oder beendet – dafür dient AXIS OS (Aufzeichnungen bzw. Aufzeichnungsgruppen).

### Bedienung

- **Desktop-Tastatur:** `Space` Pause, `L` Live, `←/→` ±5 s, `Shift+←/→` ±30 s, `1/2/4/6` Raster, `A` Auto-Layout, `F` Vollbild/Theater, `S` Schnappschuss, `E` Auswahl sichern, `?` Hilfe, `Esc` schließt Menü/Inspector/Auswahl/Theater. In Eingabefeldern sind Shortcuts aus.
- **Vollbild/Theater:** `F` oder das Vollbild-Icon; Topbar und Inspector verschwinden, die Timeline bleibt als schmale Glasleiste mit der aktiven Kanalspur. Die Transportleiste blendet nach 2,5 s Ruhe aus und erscheint bei Bewegung oder Tastatur.
- **Pause und Aufnahme:** Eine pausierte Kachel fragt die Kamera nach der Aufnahme an der Pause-Zeit. Existiert eine (auch eine folgende), bleibt das Bild normal; nur ohne jede Aufnahme wird es abgedunkelt und mit „Keine Aufzeichnung“ markiert.
- **Kachel-Zoom:** Doppelklick auf eine Kachel in der Mehrfachansicht zeigt nur diese Kachel; erneuter Doppelklick kehrt zur vorherigen Mehrfachansicht zurück.
- **Hover-Hilfe:** Einheitliche Tooltips an Buttons, inklusive Kürzel; `?` öffnet die vollständige Hilfe.
- **Mobil:** Einzelkachel mit Pager, feste Transportleiste unten, Inspector als Vollfläche, Timeline bleibt direkt darunter; Touch-Ziele sind größer.

Kein eigener Server-Prozess: Die Oberfläche spricht direkt die VAPIX-APIs der Kamera an (gleiche Origin, die Anmeldung an der Kamera wird mitverwendet).

| Funktion | API |
|---|---|
| Live / Wiedergabe | `/rtsp-over-websocket` → `rtsp://…/axis-media/media.amp?…` (`recordingid=` + `Range: npt=` für Wiedergabe) |
| Timeline | `/axis-cgi/record/list.cgi` |
| Export | `/axis-cgi/record/export/exportrecording.cgi` |
| Kanäle | `param.cgi?…Properties.Image.NbrOfViews`, `param.cgi?…group=Image` → `camera=N` |
| Stream-Profile | `/axis-cgi/streamprofile.cgi` (`list`) → `streamprofile=…` |
| Speicher | `/axis-cgi/disks/list.cgi` |
| PTZ | `/axis-cgi/com/ptz.cgi`, Rechte: `/axis-cgi/usergroup.cgi`, `param.cgi?…Properties.PTZ.PTZ` |
| Netzstatus | `ping.txt` (statisch, HTTP-Rundlauf), `pipeline.bitrate` der media-stream-library |

Das Streaming nutzt Axis' MIT-lizenzierte [media-stream-library-js](https://github.com/AxisCommunications/media-stream-library-js) (v13.3.3, im Paket enthalten unter `html/vendor/`).

## Bauen

Voraussetzung: Docker.

```sh
./build.sh
```

Ergebnis: `build/Micro_VMS_<version>_all.eap` (Punkte der Version als Unterstriche, z. B. `Micro_VMS_0_5_2_all.eap`) – ein Paket für **armv7hf und aarch64** (reine Web-/Shell-App, kein Kompilieren nötig).

Gemockte Tests ohne npm-Abhängigkeiten: `node --test tests/app.test.cjs` (Node 22).

## Release

Ein gepushtes Tag `v<version>` baut das Paket in GitHub Actions und legt den
Release mit angehängtem `.eap` an (`.github/workflows/release.yml`). Der
Workflow bricht ab, wenn Tag und `version` in `app/manifest.json` nicht
übereinstimmen:

```sh
./release.sh 0.2.4     # Version setzen, committen, taggen, pushen
```

Für ein bereits vorhandenes Tag ohne Release: Actions → **Release** →
**Run workflow** mit dem Tag als Eingabe.

## Installieren

1. Kamera-Weboberfläche → **Apps** → **Add app** → `.eap` hochladen
   (bei signierten Firmwares ggf. vorher *Allow unsigned apps* aktivieren)
2. App starten → **Open**
   bzw. direkt: `http(s)://<kamera>/local/microvms/index.html`

Die frühere App-ID `minivms` wird nicht aktualisiert: AXIS OS behandelt `microvms` als neue App. Alte Lesezeichen müssen auf die neue URL zeigen; Browsereinstellungen bleiben beim Wechsel auf derselben Kamera-Origin erhalten.

Für Aufzeichnungen muss eine SD-Karte/NAS eingerichtet und eine Aufzeichnung in AXIS OS konfiguriert sein (Kamera → *Aufzeichnungen* bzw. *System → Speicher*). Die App startet oder beendet keine Daueraufnahme.

### Kameratest

1. Paket installieren, App öffnen und mit eingesetzter SD-Karte die Speicheranzeige prüfen. Falls noch nichts aufzeichnet: eine Daueraufnahme in AXIS OS einrichten. Prüfen, dass die App erst bei laufender Aufnahme „Aufnahme läuft“ meldet.
2. Eine bekannte Uhrzeit in der Timeline oder per Datumsfeld öffnen. Direkt danach **Zurück zu Live** wählen. Eine verspätete Suche darf nicht zurück in die Wiedergabe wechseln.
   Falls Treffer keinem Kanal eindeutig zugeordnet werden können, die graue Spur anklicken und die Aufnahme unter dem Videobild auswählen. Der anschließende Clip-Export verwendet in diesem Modus nur diese eine Aufnahme.
3. Einen Bereich wählen, pro Kanal den Export-Haken prüfen und **Export starten**. Datei(en), Bildinhalt, Zeitraum und Spulbarkeit kontrollieren. Bei mehreren Kanälen entsteht pro Kanal eine Datei; weitere Downloads über die Links starten. Falls möglich, einen Export über eine Aufnahmelücke testen.
4. Audio: Lautsprecher-Icon in einer Kachel aktivieren, dann in mehreren Kacheln gleichzeitig. Live und Wiedergabe prüfen; bei einer Aufnahme ohne Tonspur muss das Bild stumm weiterlaufen. Nach einem Reload die gemerkte Tonwahl und die erste Nutzergeste prüfen.
5. Export mit und ohne Audio testen (gemergt und als Einzeldateien). Ohne Audio muss die resultierende Datei in VLC/ffprobe nur die Videospur enthalten; ein passwortgeschützter ZIP-Export ohne Audio muss mit Hinweis abbrechen.
6. Wiedergabe pausieren und Schnappschuss speichern; Dateiname und Bildinhalt prüfen. Dasselbe während laufender Wiedergabe.
7. Mehrfachansicht prüfen: 2er/4er/6er wählen, leere Kacheln und freie Kanalwahl im Kachelmenü testen. Bei bis zu zwei belegten Kacheln muss automatisch das größte, ab drei das kleinste auflösbare Streamprofil verwendet werden. PTZ folgt der angeklickten Kachel.
8. Netzanzeige oben rechts: Ping und Bandbreite plausibel; im Hintergrund-Tab darf der Ping pausieren.
9. Als Betrachter prüfen, dass Livebild und Timeline weiterhin nutzbar sind, auch wenn der Speicherstatus nicht gelesen werden darf. Nach einem Kameraneustart Livebild, laufende Aufnahme und alte Aufnahmen erneut prüfen.

## Projektstruktur

```
microvms-acap/
├── Dockerfile               # ACAP Native SDK 12.11 Build-Container
├── build.sh
└── app/
    ├── manifest.json        # schemaVersion 2.2.0, architecture "all", settingPage index.html
    ├── microvms             # Platzhalter-Prozess (hält die App im Status "Running")
    ├── LICENSE              # AGPL-3.0 (wird ins .eap gepackt; Kopie im Wurzelverzeichnis)
    └── html/
        ├── index.html
        ├── style.css
        ├── i18n.js          # Übersetzungen DE/EN
        ├── app.js           # Hauptlogik
        ├── ptz.js           # PTZ-Steuerung (nur mit Rechten sichtbar)
        ├── mkvconcat.js     # Matroska-Zusammenfügen/Entfernen der Tonspur im Browser (ohne Neukodierung)
        ├── ping.txt         # winzige statische Datei für die Ping-Anzeige
        └── vendor/media-stream-library.min.js
```

## Hinweise / Grenzen

- **Ungetestet auf echter Hardware.** Die UI wurde gegen gemockte VAPIX-Antworten getestet; Streaming und Export konnten ohne Kamera nicht geprüft werden. Am ehesten anzupassen: Wiedergabe-Offset (`npt`) und Zeitzuordnung (`onSync`) bei manchen Firmwares.
- Zeiten werden in der Zeitzone des Browsers angezeigt; die Kamera arbeitet intern mit UTC. „Jetzt“ (Live-Zeit, Grenze Live/Archiv, Zukunft in der Timeline) kommt von der Uhr des Computers. Die App vergleicht sie beim Start und alle 30 Minuten mit der Kamera (`time.cgi`, sonst HTTP-`Date`) und warnt, wenn die Abweichung sicher mehr als 1 s beträgt; das Ergebnis steht unter „Gerät“.
- Beim zusammengefügten Export entsteht die Datei im Browser. Sehr lange Zeiträume (viele GB) brauchen entsprechend Platz; Chrome/Edge lagern große Dateien auf die Festplatte aus. Der Zusammenfüger wurde mit echten H.264-MKV-Dateien getestet (lückenlose Zeitstempel, Dekodieren und Spulen per ffmpeg geprüft), aber noch nicht mit echten Axis-Exporten.
- Exportformat ist Matroska (`.mkv`, z. B. VLC). MP4-Export wird nicht von allen Geräten unterstützt.
- Audio: Die App fragt zuerst AAC an (`audio=1&audiocodec=aac`, Wiedergabe über MSE). Lehnt die Kamera das ab, wie Axis-Intercoms, nimmt sie den in der Kamera eingestellten Codec. G.711 dekodiert die App selbst und spielt es über Web Audio ab; Opus, G.726 und LPCM werden nicht abgespielt. Viele Kameras brauchen ein Mikrofonmodul oder eine aktivierte Audioquelle. Aufnahmen enthalten nur dann Ton, wenn die Kamera sie mit Tonspur aufzeichnet. Wird Audio von der Kamera nicht akzeptiert, fällt die App automatisch auf stummes Video zurück.
- Mehrfachansicht: Sechs gleichzeitige Streams können je nach Kamera das Verbindungslimit erreichen. Die Automatik nimmt ab drei Streams deshalb das kleinste auflösbare Profil; im Kachelmenü lässt sich pro Kanal ein größeres wählen.
- Die Timeline zählt separat gemeldete Ereignisclips, nicht einzelne Auslösungen innerhalb einer gruppierten Daueraufnahme. Wenn AXIS OS mehrere Aktionen in einer Aufnahme zusammenfasst und dafür keine separaten Clips meldet, lassen sich daraus keine Ereigniszeitpunkte ableiten.
- Zugriff: Die Seite ist für angemeldete Kamera-Benutzer erreichbar; Aufzeichnungen werden in AXIS OS verwaltet.
- PTZ folgt dem gewählten Kanal. Falls `usergroup.cgi` fehlt, prüft die App die Berechtigung ersatzweise per Positionsabfrage für Kanal 1. Je nach Firmware kann dabei einmal ein Anmeldedialog erscheinen.
- Mehrkanal: Nummerierte Quellen werden nur zugeordnet, wenn die Antwort Hinweise auf 0- oder 1-basierte Nummerierung liefert. `Quad` und mehrdeutige Quellen werden nicht als Aufnahmen eines nummerierten Kanals ausgegeben.
- Die `vendorId` im Manifest ist ein Platzhalter.

## Lizenz

Micro VMS steht unter der [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). Wer die App verändert und anderen über das Netzwerk bereitstellt, muss ihnen den Quellcode der veränderten Fassung zugänglich machen.

Die mitgelieferte [media-stream-library](app/html/vendor/media-stream-library.LICENSE.txt) von Axis steht unter der MIT-Lizenz.
