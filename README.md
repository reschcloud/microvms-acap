# Micro VMS (`microvms-acap`) – ACAP für Axis-Kameras

Ein kleines VMS direkt in der Weboberfläche der Kamera: Livebild, Archiv mit Timeline, Export und PTZ, ohne eigenen Server und ohne Zusatzsoftware.

### Funktionen

- **Live und Archiv** (H.264 über RTSP-over-WebSocket → HTML5-Video/MSE) als 1er-, 2er-, 4er- oder 6er-Raster oder automatisch nach der Zahl der aktiven Kanäle. Alle Kacheln laufen immer im selben Modus und zur selben Zeit; der Schalter **Live | Archiv** rechts in der Bedienleiste wechselt für alle. Eine gemeinsame Uhr steht links in der Bedienleiste; eine Kachel zeigt ihre eigene Zeit nur, wenn sie kurz abweicht.
- **Kacheln**: Jede Kachel übernimmt das Seitenverhältnis ihres Streams. Links unter dem Bild steht der Kanalname mit Statuspunkt (grün live, rot live mit laufender Aufnahme, blau Archiv, gelb verbindet), rechts ein Reiter mit Schnappschuss, Ton, PTZ und dem Kachelmenü „···“ (Kanal, Stream, Auflösung). Ton- und PTZ-Knopf erscheinen nur, wo die Kamera Ton bzw. PTZ bietet. Leere Kacheln bieten „Kanal wählen“. Doppelklick vergrößert eine Kachel auf das ganze Raster und zurück, ohne den Stream neu zu laden.
- **Mehrere Kanäle** (Multisensor-Kameras, Encoder, View Areas): Kanäle aus `Properties.Image.NbrOfViews`, Namen aus `Image.I#.Name`, deaktivierte Kanäle sind nicht wählbar. Bei mehr als sechs Kanälen liegen die ersten sechs auf den Kacheln, der Rest ist über das Kachelmenü erreichbar.
- **Automatische Bildgröße**: Steht der Stream auf „Automatisch“, fragt die App live die kleinste Kamera-Auflösung an, die die Kachel scharf füllt (in Gerätepixeln, `resolution=BxH`, in der Kamera wird nichts gespeichert). Ändert sich die Kachelgröße, wechselt die Stufe nach 2 s. Ohne Auflösungsliste gilt: bis zwei Streams das größte, ab drei das kleinste Profil. Ein im Kachelmenü gewähltes Profil (`streamprofile.cgi`, H.264 erzwungen) oder eine feste Auflösung hat Vorrang; gibt es nur die Automatik, ist die Stream-Auswahl ausgegraut.
- **Timeline** der Edge-Storage-Aufzeichnungen (SD-Karte / NAS) mit einer Spur pro sichtbarem Kanal: Blau sind Aufzeichnungen, Gelb Ereignisse, eine graue Leiste mehrdeutige Aufnahmen ohne Kanalzuordnung. Die Enden der Aufzeichnungen sind Halbkreise, deren Mittelpunkt die gemeldete Start- bzw. Endzeit ist: Die Grenzen sind wegen Keyframes und Zipstream unscharf. Die Zukunft ist schraffiert, der Hintergrund zeigt Tag und Nacht.
  - Klick springt alle Kacheln an diese Zeit (Start am Keyframe davor); Klick auf ein gelbes Ereignis öffnet genau diesen Clip. Ziehen verschiebt, Mausrad und −/+ zoomen, Datumsfeld und die Pfeilknöpfe daneben wechseln den Tag, „Heute“ springt zurück.
  - Läuft der Abspielkopf an den rechten Rand, rückt die Timeline von selbst nach (Zoom bleibt).
- **Transport**: Pause (live = Timeshift ab dem Pausenzeitpunkt), −5 s, ±30 s, vorheriger / nächster Clip über alle sichtbaren Kanäle (ist man mehr als 3 s in einem Clip, führt „vorheriger“ zu dessen Anfang).
- **Export**: „Export“ legt einen gelben Rahmen ±1 min um den Abspielkopf; Kanten ziehen ändert den Bereich, den Rahmen ziehen verschiebt ihn. Neben den Spuren wählt man die Kanäle, dann **Auswahl exportieren**. Unter „Optionen“: exakte Zeiten, Dateiname, Zusammenfügen, Audio, Passwort.
  - Über mehrere Aufzeichnungen (Unterbrechung, Neustart, Ereignisse) lädt der Browser die Teile nacheinander und fügt sie ohne Neukodierung zu einer Matroska-Datei zusammen (`html/mkvconcat.js`): fortlaufende Zeitstempel, Lücken übersprungen, mit Dauer und Index, in VLC & Co. spulbar. Unterscheiden sich die Videoparameter, entstehen Einzeldateien.
  - Pro Kanal eine Datei (`…_ch<N>_…mkv`); die erste startet sofort, weitere stehen als Links bereit. Fortschritt und Abbrechen in der Auswahlleiste; lange Exporte werden vorher angekündigt.
  - Optional als passwortgeschütztes ZIP (AES-256), dann als Einzeldateien. Ohne Audio wird die Tonspur im Browser ohne Neukodierung entfernt; bei passwortgeschützten ZIPs geht das nicht.
- **Ton pro Kachel**: mehrere Kacheln gleichzeitig möglich, die Wahl wird pro Kanal gemerkt und ist nach einem Reload ab der ersten Nutzergeste hörbar. Der Knopf erscheint nur, wenn die Kamera Ton meldet (`Properties.Audio.Audio=yes`) oder eine Aufnahme des Kanals eine Tonspur hat, und nicht bei stummen Clips.
- **PTZ** – der PTZ-Knopf im Reiter einer Kachel erscheint nur, wenn die Kamera PTZ kann (`Properties.PTZ.PTZ=yes`), der Benutzer PTZ-Rechte hat (Gruppe `ptz` oder Admin, `usergroup.cgi`) und der Kanal der Kachel PTZ-Befehle anbietet (`ptz.cgi?info=1`).
  - Er öffnet über dem Reiter Steuerkreuz und Zoom (gedrückt halten), Geschwindigkeit, Home und Presets; was der Kanal nicht kann, ist ausgeblendet.
  - Solange die Steuerung offen ist, zentriert ein Klick ins Bild und das Mausrad zoomt auf die Mausposition. Alt+Pfeile und Alt+ + / − steuern die aktive Live-Kachel.
  - Nur live aktiv; bei Fokusverlust oder Tabwechsel stoppt jede Bewegung sofort.
- **Schnappschuss**: live als JPEG über die Kamera-API, im Archiv und in Pause als Frame des sichtbaren Bildes mit Zeitstempel im Dateinamen.
- **Einstellungen** (Regler-Symbol oben rechts, anheftbar): Darstellung (automatisch, hell, dunkel), Sprache (Deutsch/English, sonst nach Browsersprache), Speicher mit Füllstand und Schloss für verschlüsselte Karten, Gerät (Modell, Seriennummer, Firmware, Adressen und Uhrzeit-Abweichung), Tastatur und Bedienung, Diagnose, Version.
- **Diagnose** (in den Einstellungen): pro Kachel Auflösung, Bildrate, Codec mit H.264-Profil, Bitrate, Stream-Profil und Tonformat im Bild; dazu Ping, Bandbreite und die Auslastung der Kamera (CPU und RAM als Verlauf über 3 Minuten, Load, Temperatur, Netzverkehr). Diese Werte liest der App-Prozess alle 3 s aus `/proc` und hält sie im RAM (`/tmp/microvms/stats.json`, verlinkt als `html/stats.json`).
- **Vollbild**: Topbar und Einstellungen verschwinden, die Bedienung blendet nach 2,5 s Ruhe aus und kommt bei Bewegung, Tippen oder Taste zurück; ✕ oben rechts oder `Esc` beendet.
- **Handy** (bis 760 px Breite): eine Kachel mit Pager, nur ihr Stream läuft; Transportleiste fest unten, Einstellungen als Vollfläche, ohne Rasterwahl, Zoomknöpfe und Clip-Sprünge.

### Tastatur

| Taste | Aktion |
|---|---|
| `Space` / `K` | Pause / Weiter |
| `J` / `L`, `←` / `→` | 5 s zurück / vor |
| `Shift` + `J` / `L` / `←` / `→` | 30 s zurück / vor |
| `P` / `N` | vorheriger / nächster Clip |
| `1` `2` `4` `6`, `A` | Raster, Auto-Layout |
| `F` | Vollbild |
| `S` | Schnappschuss der aktiven Kachel |
| `E` | Export: Bereich wählen / Auswahl exportieren |
| `T` | heute |
| `+` / `-` | Timeline zoomen |
| `Alt` + Pfeile, `Alt` + `+` / `-` | PTZ |
| `?` | Hilfe |
| `Esc` | schließt Hilfe, Auswahl, Vollbild |

In Eingabefeldern sind die Kürzel aus. Tooltips nennen, was ein Klick bewirkt (z. B. „Ton einschalten“); die Kürzel stehen in der Hilfe.

Kein eigener Server-Prozess: Die Oberfläche spricht direkt die VAPIX-APIs der Kamera an (gleiche Origin, die Anmeldung an der Kamera wird mitverwendet).

| Funktion | API |
|---|---|
| Live / Wiedergabe | `/rtsp-over-websocket` → `rtsp://…/axis-media/media.amp?…` (`recordingid=` + `Range: npt=` für Wiedergabe) |
| Timeline | `/axis-cgi/record/list.cgi` |
| Export | `/axis-cgi/record/export/exportrecording.cgi` |
| Kanäle | `param.cgi?…Properties.Image.NbrOfViews`, `param.cgi?…group=Image` → `camera=N` |
| Stream-Profile | `/axis-cgi/streamprofile.cgi` (`list`) → `streamprofile=…` |
| Speicher | `/axis-cgi/disks/list.cgi` |
| Ton | `param.cgi?…Properties.Audio`, `audio=1&audiocodec=aac` (sonst Kamera-Codec, G.711 über Web Audio) |
| Uhrzeit | `/axis-cgi/time.cgi`, sonst HTTP-`Date` |
| PTZ | `/axis-cgi/com/ptz.cgi`, Rechte: `/axis-cgi/usergroup.cgi`, `param.cgi?…Properties.PTZ.PTZ` |
| Netzstatus | `ping.txt` (statisch, HTTP-Rundlauf), `pipeline.bitrate` der media-stream-library |

Das Streaming nutzt Axis' MIT-lizenzierte [media-stream-library-js](https://github.com/AxisCommunications/media-stream-library-js) (v13.3.3, im Paket enthalten unter `html/vendor/`).

## Bauen

Voraussetzung: Docker.

```sh
./build.sh
```

Ergebnis: `build/Micro_VMS_<version>_all.eap` (Punkte der Version als Unterstriche, z. B. `Micro_VMS_0_6_1_all.eap`) – ein Paket für **armv7hf und aarch64** (reine Web-/Shell-App, kein Kompilieren nötig).

Gemockte Tests ohne npm-Abhängigkeiten: `node --test tests/app.test.cjs` (Node 22).

## Release

Ein gepushtes Tag `v<version>` baut das Paket in GitHub Actions und legt den
Release mit angehängtem `.eap` an (`.github/workflows/release.yml`). Der
Workflow bricht ab, wenn Tag und `version` in `app/manifest.json` nicht
übereinstimmen:

```sh
./release.sh 0.6.1     # Version setzen, committen, taggen, pushen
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
3. **Export** wählen, den gelben Rahmen anpassen, pro Kanal den Export-Haken prüfen und **Auswahl exportieren**. Datei(en), Bildinhalt, Zeitraum und Spulbarkeit kontrollieren. Bei mehreren Kanälen entsteht pro Kanal eine Datei; weitere Downloads über die Links starten. Falls möglich, einen Export über eine Aufnahmelücke testen.
4. Audio: Der Lautsprecher erscheint nur bei Kameras mit Ton. In einer Kachel aktivieren, dann in mehreren Kacheln gleichzeitig. Live und Wiedergabe prüfen; bei einer Aufnahme ohne Tonspur muss das Bild stumm weiterlaufen. Nach einem Reload die gemerkte Tonwahl und die erste Nutzergeste prüfen.
5. Export mit und ohne Audio testen (gemergt und als Einzeldateien). Ohne Audio muss die resultierende Datei in VLC/ffprobe nur die Videospur enthalten; ein passwortgeschützter ZIP-Export ohne Audio muss mit Hinweis abbrechen.
6. Wiedergabe pausieren und Schnappschuss speichern; Dateiname und Bildinhalt prüfen. Dasselbe während laufender Wiedergabe.
7. Mehrfachansicht prüfen: 2er/4er/6er wählen, leere Kacheln und freie Kanalwahl im Kachelmenü testen. Mit Diagnose prüfen, dass die automatische Auflösung der Kachelgröße folgt. Bei einer PTZ-Kamera erscheint der PTZ-Knopf nur auf PTZ-Kanälen; die Steuerung öffnet sich über dem Reiter dieser Kachel.
8. Diagnose in den Einstellungen: Ping, Bandbreite und Auslastung plausibel; im Hintergrund-Tab darf der Ping pausieren.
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
        ├── ptz.js           # PTZ-Steuerung im Kachel-Reiter (nur mit Rechten und auf PTZ-Kanälen)
        ├── mkvconcat.js     # Matroska-Zusammenfügen/Entfernen der Tonspur im Browser (ohne Neukodierung)
        ├── ping.txt         # winzige statische Datei für die Ping-Anzeige
        └── vendor/media-stream-library.min.js
```

## Hinweise / Grenzen

- Zeiten werden in der Zeitzone des Browsers angezeigt; die Kamera arbeitet intern mit UTC. „Jetzt“ (Live-Zeit, Grenze Live/Archiv, Zukunft in der Timeline) kommt von der Uhr des Computers. Die App vergleicht sie beim Start und alle 30 Minuten mit der Kamera (`time.cgi`, sonst HTTP-`Date`) und warnt, wenn die Abweichung sicher mehr als 1 s beträgt. Das Ergebnis steht unter „Gerät“, in ganzen Sekunden (die Kamera meldet ihre Zeit nur sekundengenau).
- Beim zusammengefügten Export entsteht die Datei im Browser. Sehr lange Zeiträume (viele GB) brauchen entsprechend Platz; Chrome/Edge lagern große Dateien auf die Festplatte aus. Der Zusammenfüger wurde mit echten H.264-MKV-Dateien getestet (lückenlose Zeitstempel, Dekodieren und Spulen per ffmpeg geprüft), aber noch nicht mit echten Axis-Exporten.
- Exportformat ist Matroska (`.mkv`, z. B. VLC). MP4-Export wird nicht von allen Geräten unterstützt.
- Audio: Die App fragt zuerst AAC an (`audio=1&audiocodec=aac`, Wiedergabe über MSE). Lehnt die Kamera das ab, wie Axis-Intercoms, nimmt sie den in der Kamera eingestellten Codec. G.711 dekodiert die App selbst und spielt es über Web Audio ab; Opus, G.726 und LPCM werden nicht abgespielt. Viele Kameras brauchen ein Mikrofonmodul oder eine aktivierte Audioquelle. Aufnahmen enthalten nur dann Ton, wenn die Kamera sie mit Tonspur aufzeichnet. Wird Audio von der Kamera nicht akzeptiert, fällt die App automatisch auf stummes Video zurück.
- Mehrfachansicht: Sechs gleichzeitige Streams können je nach Kamera das Verbindungslimit erreichen. Die Automatik nimmt ab drei Streams deshalb das kleinste auflösbare Profil; im Kachelmenü lässt sich pro Kanal ein größeres wählen.
- Die Timeline zählt separat gemeldete Ereignisclips, nicht einzelne Auslösungen innerhalb einer gruppierten Daueraufnahme. Wenn AXIS OS mehrere Aktionen in einer Aufnahme zusammenfasst und dafür keine separaten Clips meldet, lassen sich daraus keine Ereigniszeitpunkte ableiten.
- Zugriff: Die Seite ist für angemeldete Kamera-Benutzer erreichbar; Aufzeichnungen werden in AXIS OS verwaltet.
- PTZ steuert die Kachel, deren PTZ-Knopf geöffnet wurde. Falls `usergroup.cgi` fehlt, prüft die App die Berechtigung ersatzweise per Positionsabfrage für Kanal 1. Je nach Firmware kann dabei einmal ein Anmeldedialog erscheinen.
- Mehrkanal: Nummerierte Quellen werden nur zugeordnet, wenn die Antwort Hinweise auf 0- oder 1-basierte Nummerierung liefert. `Quad` und mehrdeutige Quellen werden nicht als Aufnahmen eines nummerierten Kanals ausgegeben.
- Die `vendorId` im Manifest ist ein Platzhalter.

## Lizenz

Micro VMS steht unter der [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). Wer die App verändert und anderen über das Netzwerk bereitstellt, muss ihnen den Quellcode der veränderten Fassung zugänglich machen.

Die mitgelieferte [media-stream-library](app/html/vendor/media-stream-library.LICENSE.txt) von Axis steht unter der MIT-Lizenz.
