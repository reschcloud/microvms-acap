# Micro VMS (`microvms-acap`) – ACAP für Axis-Kameras

Ein kleines VMS direkt in der Weboberfläche der Kamera: Livebild, Archiv mit Timeline, Export, PTZ und Markierungen, ohne eigenen Server und ohne Zusatzsoftware. Bis zu acht externe Axis-Kameras (AXIS OS 11.11+) lassen sich über den Hub einbinden. Kein offizielles Produkt von Axis Communications.

![Live-Ansicht im 2er-Raster mit Bedienleiste und Timeline](docs/screenshots/live-2er-raster.png)

<p>
  <img src="docs/screenshots/archiv-export.png" width="49%" alt="Archiv mit aufgezogenem Exportbereich in der Timeline">
  <img src="docs/screenshots/diagnose.png" width="49%" alt="Einstellungen mit Diagnose: Kamera-Auslastung, Speicher und Verbindungen">
</p>

## Schnellstart

Voraussetzung: eine Axis-Kamera mit AXIS OS 11.11 oder neuer und für Aufzeichnungen eine
eingerichtete SD-Karte oder NAS-Freigabe. Für AXIS OS 9.70–11.10 bleibt Version 0.15.x.

1. Das passende `.eap` von der [Release-Seite](https://github.com/reschcloud/microvms-acap/releases) herunterladen.
2. Kamera-Weboberfläche → **Apps** → **Add app** → `.eap` hochladen
   (bei signierten Firmwares ggf. vorher *Allow unsigned apps* aktivieren).
3. App starten → **Open**, bzw. direkt `http(s)://<kamera>/local/microvms/index.html` öffnen.

| AXIS OS | 64-Bit (aarch64, z. B. ARTPEC-8/-9, CV25) | 32-Bit (armv7hf, z. B. ARTPEC-6/-7) |
| --- | --- | --- |
| 12.10 und neuer, auch 13 | `Micro_VMS_<version>_aarch64.eap` | `Micro_VMS_<version>_armv7hf.eap` |
| 11.11–12.9 | `Micro_VMS_<version>_aarch64_os11.eap` | `Micro_VMS_<version>_armv7hf_os11.eap` |

Welche Architektur eine Kamera hat, steht in ihrem Datenblatt oder unter
`param.cgi?action=list&group=Properties.System.Architecture`; ein falsches Paket lehnt der
Installer ab. `os11` ist ein Firmware-Ziel, keine Versionsstelle. Vor einem Firmware-Update
auf AXIS OS 13 muss ein `_os11`-Paket durch das Paket ohne Zusatz ersetzt werden, sonst
bricht das Firmware-Update ab. AXIS OS 13 installiert nur signierte Apps; ein unsigniertes
Paket braucht dort den Entwicklermodus.

## Update

Das neue `.eap` von der Release-Seite herunterladen und in Axis Apps wie bei der
Installation hochladen. Einstellungen im Browser und Aufzeichnungen in AXIS OS bleiben
erhalten.

Die App prüft höchstens einmal pro Tag im Browser, ob auf GitHub eine neuere Version
veröffentlicht ist, und zeigt dann einen Punkt am Regler-Symbol und einen Hinweis mit Link
zu den Release Notes. Sie installiert nichts automatisch; ohne Internet bleibt der Hinweis
still. Die Release Notes nennen unter „Beim Update beachten“, was vor einem Update zu tun
ist.

Zurück auf eine ältere Version: das vorherige `.eap` genauso hochladen.

## Funktionen

- **Live und Archiv** (H.264 über RTSP-over-WebSocket → HTML5-Video/MSE) als 1er-, 2er-, 4er- oder 6er-Raster oder automatisch nach der Zahl der aktiven Kanäle. Alle Kacheln laufen immer im selben Modus und zur selben Zeit; der Schalter **Live | Archiv** rechts in der Bedienleiste wechselt für alle. Eine gemeinsame Uhr steht links in der Bedienleiste; eine Kachel zeigt ihre eigene Zeit nur, wenn sie kurz abweicht. Die Uhr folgt der Kamera-Zeit: Der Browser misst den Versatz zur Kamera und rechnet ihn auf Live-Zeit, Archiv-Einstieg und Zukunftsgrenzen; so passen Bildstempel, Timeline und Sprungziele zusammen. Weicht die Kamera-Uhr stark ab, steht das in den Einstellungen.
- **Kacheln**: Jede Kachel übernimmt das Seitenverhältnis ihres Streams. Unter dem Bild steht mittig ein Reiter: links der Kanalname mit Statuspunkt (grün live, rot live mit laufender Aufnahme, blau Archiv, gelb verbindet), rechts Schnappschuss, Ton, PTZ (gelb = PTZ aktiviert) und das Kachelmenü „···“ (Kanal, Stream, Auflösung). Ton- und PTZ-Knopf erscheinen nur, wo die Kamera Ton bzw. PTZ bietet. Leere Kacheln bieten „Kanal wählen“. Doppelklick vergrößert eine Kachel auf das ganze Raster und zurück, ohne den Stream neu zu laden.
- **Mehrere Kanäle** (Multisensor-Kameras, Encoder, View Areas): Kanäle aus `Properties.Image.NbrOfViews`, Namen aus `Image.I#.Name`, deaktivierte Kanäle sind nicht wählbar. Bei mehr als sechs Kanälen liegen die ersten sechs auf den Kacheln, der Rest ist über das Kachelmenü erreichbar.
- **Automatische Bildgröße**: Steht der Stream auf „Automatisch“, fragt die App live die kleinste Kamera-Auflösung an, die die Kachel scharf füllt (in Gerätepixeln, `resolution=BxH`, in der Kamera wird nichts gespeichert). Ändert sich die Kachelgröße, wechselt die Stufe nach 2 s. Ohne Auflösungsliste gilt: bis zwei Streams das größte, ab drei das kleinste Profil. Ein im Kachelmenü gewähltes Profil (`streamprofile.cgi`, H.264 erzwungen) oder eine feste Auflösung hat Vorrang; gibt es nur die Automatik, ist die Stream-Auswahl ausgegraut.
- **Markierungen**: Die Fahne links in der Bedienleiste oder `B` markiert einen Zeitpunkt auf dem Kanal der aktiven Kachel. Im Livebild entsteht die Markierung sofort, auf dem gezeigten Bild (nicht „jetzt“); darunter lässt sich eine Notiz eintragen. Hat ein Administrator in den Einstellungen „Aufnahme bei Live-Markierung“ gewählt, nimmt die Kamera den Kanal dann für die gewählte Dauer auf, mit 10 s Vorlauf. Im Archiv entsteht zuerst ein Entwurf am Abspielkopf; der Abspielkopf bleibt frei, erst **Speichern** schreibt die Markierung. Markierungen stehen als Fahnen in der Timeline (Klick öffnet sie), die Pfeil-Fahnen springen zur vorherigen bzw. nächsten, die Lupe sucht nach Text, Datum oder Kanal. Markierungen liegen in der Kamera und sind für alle Benutzer gleich; setzen und ändern dürfen Bediener und Administratoren, Betrachter sehen sie nur. Ist eine Markierung älter als die älteste Aufnahme ihres Kanals, wird sie entfernt. Auf dem Handy sind die Markierungs-Knöpfe noch ausgeblendet.
- **Timeline** der Edge-Storage-Aufzeichnungen (SD-Karte / NAS) mit einer Spur pro sichtbarem Kanal: Blau sind Aufzeichnungen, Gelb Ereignisse, eine graue Leiste mehrdeutige Aufnahmen ohne Kanalzuordnung. Die Enden der Aufzeichnungen sind Halbkreise, deren Mittelpunkt die gemeldete Start- bzw. Endzeit ist: Die Grenzen sind wegen Keyframes und Zipstream unscharf. Die Zukunft ist schraffiert, der Hintergrund zeigt Tag und Nacht.
  - Klick springt alle Kacheln an diese Zeit (Start am Keyframe davor); Klick auf ein gelbes Ereignis öffnet genau diesen Clip. Ziehen verschiebt, Mausrad und −/+ zoomen, Datumsfeld und die Pfeilknöpfe daneben wechseln den Tag, „Heute“ springt zurück.
  - Läuft der Abspielkopf an den rechten Rand, rückt die Timeline von selbst nach (Zoom bleibt). Liegt er außerhalb des gezeigten Zeitraums (z. B. nach dem Wechsel auf einen anderen Tag), weisen animierte rote Pfeile am linken bzw. rechten Rand die Richtung; ein Klick springt auf den Tag des Abspielkopfs.
- **Transport**: Pause (live = Timeshift ab dem Pausenzeitpunkt), ein Bild zurück / vor (im Archiv, auch mit ← / →), ±30 s, vorheriger / nächster Clip über alle sichtbaren Kanäle (ist man mehr als 3 s in einem Clip, führt „vorheriger“ zu dessen Anfang). Findet die Timeline im geladenen Zeitfenster keine Aufzeichnung, sind die Wiedergabetasten und der Archiv-Umschalter ausgegraut, und auch die Tastatur (J/K/L, Space) löst dann nichts aus. Meldet die Kamera gar keinen Speicher (keine SD-Karte und kein NAS), verschwinden Timeline und Wiedergabetasten; der Archiv-Knopf bleibt sichtbar, aber ausgegraut und nennt den Grund im Tooltip.
- **Export**: „Export“ schaltet den Exportmodus ein, ohne die Timeline zu verschieben. Danach zieht man den Bereich mit der Maus auf; Kanten ziehen ändert ihn, den Rahmen ziehen verschiebt ihn. Die Leiste nennt Anzahl und Gesamtdauer der Aufnahmen. Neben den Spuren wählt man die Kanäle, dann **Auswahl exportieren**. Unter „Optionen“: exakte Zeiten, Dateiname, Audio. Jede Datei trägt den Hostnamen der Kamera im Namen, z. B. `<host>_<name>_ch<N>_<Zeit>.mkv`.
  - Über mehrere Aufzeichnungen (Unterbrechung, Neustart, Ereignisse) lädt der Browser die Teile nacheinander und fügt sie ohne Neukodierung zu einer Matroska-Datei zusammen (`html/mkvconcat.js`): fortlaufende Zeitstempel, Lücken übersprungen, mit Dauer und Index, in VLC & Co. spulbar. Aufzeichnungen mit unterschiedlichen Videoparametern landen in getrennten Dateien – eine pro Format, nicht eine pro Clip. Lässt sich ein Teil nicht laden, bleiben die übrigen erhalten; die Auswahlleiste nennt, was fehlt.
  - Pro Kanal und Videoformat entsteht eine Datei (`…_ch<N>_p<N>_…mkv`); die Downloads starten nacheinander. Fortschritt und Abbrechen in der Auswahlleiste; lange Exporte werden vorher angekündigt. Eine Liste einzelner Clips gibt es nicht, nur Aufnahmeanzahl, Gesamtdauer und Dateien.
  - Ohne Audio wird die Tonspur im Browser ohne Neukodierung entfernt.
- **Ton pro Kachel**: mehrere Kacheln gleichzeitig möglich, die Wahl wird pro Kanal gemerkt und ist nach einem Reload ab der ersten Nutzergeste hörbar. Der Knopf erscheint nur, wenn die Kamera Ton meldet (`Properties.Audio.Audio=yes`) oder eine Aufnahme des Kanals eine Tonspur hat, und nicht bei stummen Clips.
- **PTZ** – der PTZ-Knopf im Reiter einer Kachel erscheint nur, wenn der Benutzer PTZ-Rechte hat (Gruppe `ptz` oder Admin, `usergroup.cgi`) und der Kanal der Kachel PTZ-Befehle anbietet (`ptz.cgi?info=1`).
  - Ein Klick aktiviert PTZ für diese Kachel – der Knopf bleibt gelb – und öffnet über dem Reiter Steuerkreuz und Zoom (gedrückt halten), Geschwindigkeit, Home, Presets und **PTZ beenden**; was der Kanal nicht kann, ist ausgeblendet. Ein Klick auf den offenen Knopf klappt die Steuerung ein, der nächste öffnet sie wieder.
  - Tasten, Mausrad und Joystick steuern die aktivierte Kachel auch ohne offene Steuerung: `W` `A` `S` `D` und die Pfeiltasten schwenken, `Q` / `E` zoomen, das Mausrad zoomt auf die Stelle unter dem Zeiger. Gehaltene Tasten senden die Richtung alle 200 ms neu, weil die Kamera einen einzelnen Dauerbefehl sonst nicht offen hält (der Joystick ebenso). Ein Klick ins Bild zentriert und ein aufgezogener Rahmen zoomt auf die Fläche, solange die Steuerung offen ist.
  - Die Steuerung stört das Bild nicht: Jeder Klick außerhalb, jede PTZ-Taste, das Mausrad im Bild, eine Joystick-Bewegung oder `Esc` klappt sie ein; die Sitzung läuft weiter.
  - Die Sitzung endet nur über **PTZ beenden** in der Steuerung, durch Aktivieren von PTZ auf einer anderen Kachel oder wenn die Kachel ihr PTZ verliert (ausgeblendet, leerer oder anderer Kanal ohne PTZ, fehlende Rechte). Die Kachelauswahl darf wechseln: Tasten, Rad und Joystick steuern weiter die gelb markierte Kachel, auch wenn eine andere gewählt ist.
  - Jede erkannte PTZ-Eingabe – Taste, Rad, Joystick, Preset – lässt das PTZ-Symbol dieser Kachel und die passende Schaltfläche im Steuerfenster (Richtung, Zoom, Home) als farbigen Rahmen leuchten (blau; auf dem blauen Reiter der selektierten Kachel und der geöffneten Schaltfläche weiß). Die Markierung bleibt, solange Eingaben kommen, und fadet 500 ms nach der letzten aus; der gelbe Grund des aktivierten Knopfes bleibt.
  - USB-Joystick oder Gamepad (z. B. Axis TU9001/TU9002) steuert die aktivierte Kachel: Stock schwenkt, Drehgriff (oder rechter Stick bei Standard-Gamepads) zoomt. Der Browser zeigt einen Controller erst nach dem ersten Tastendruck darauf; erkannt wird das erste angeschlossene Gerät.
  - Nur live aktiv; im Archiv bleibt die Sitzung aktiviert (gelb), steuert aber nicht. Bei Fokusverlust und Tabwechsel stoppt jede Bewegung sofort, ein offener Zoomrahmen verschwindet.
- **Schnappschuss**: live als JPEG über die Kamera-API, im Archiv und in Pause als Frame des sichtbaren Bildes; der Dateiname beginnt mit dem Hostnamen der Kamera und enthält Kanal und Zeitstempel.
- **Externe Kameras**: Administratoren binden im Hub-Menü bis zu acht weitere Axis-Kameras (AXIS OS 11.11 oder neuer) ein. Die Kanäle erscheinen mit Quellenname im Kachelmenü und lassen sich mit lokalen Kanälen mischen; höchstens sechs Kacheln streamen gleichzeitig. Live- und Wiedergabeströme verbinden den Browser direkt mit der Kamera (der Hub stellt nur ein kurzlebiges WebSocket-Token aus), damit Latenz und Netzwerklast des Hubs klein bleiben. VAPIX-Steuerung, Exportdateien und Schnappschüsse laufen über den Hub; Zugangsdaten bleiben dort. Markierungen für externe Kanäle liegen im Hub, die Aufnahme-Regel bei Live-Markierungen kann pro Kamera eingerichtet werden.
- **Einstellungen** (Regler-Symbol oben rechts, anheftbar): Darstellung (automatisch, hell, dunkel), Sprache (Deutsch/English, sonst nach Browsersprache), Gerät (Modell und Hostname; Seriennummer, Firmware, Adressen und Uhrzeit-Abweichung erst mit eingeschalteter Diagnose), Tastatur und Bedienung, Diagnose, Version. Ist auf GitHub eine neuere Version veröffentlicht, zeigt ein Punkt am Regler-Symbol und ein Hinweis unten im Blatt darauf (höchstens eine Abfrage pro Tag; ohne Internet bleibt es still, installiert wird weiter über Axis Apps).
- **Diagnose** (in den Einstellungen): pro Kachel Auflösung, Bildrate, Codec mit H.264-Profil, Bitrate, Stream-Profil und Tonformat im Bild. Darunter zeigt ein kleines Schema die Kamera mit Temperatur, CPU, RAM und Load (CPU und RAM als Verlauf über 3 Minuten), eine nach unten laufende Verbindung zum Browser mit Ping und eingehender Bitrate und eine zweite, seitlich ins Netzwerk abzweigende Verbindung, deren Striche den verbleibenden ausgehenden Verkehr nach Abzug der Kachel-Streams zeigen und die am Netzwerk-Symbol endet. Der gesamte ausgehende Verkehr der Kamera steht mittig am unteren Rand des Kamera-Kastens. Eingehende Bitrate und gesamter ausgehender Verkehr sind Mittel der letzten 15 Sekunden. Die eingehende Bitrate umfasst die Streams der sichtbaren Kacheln und die Datei-Downloads von der Kamera (Exporte, Schnappschüsse). Sie laufen durch die Seite, damit ihre Bytes mitzählen; ein Export wird dafür im Seitenspeicher zusammengesetzt, bevor der Browser ihn als Datei speichert. Beide Verbindungen sind grün; ihre Laufgeschwindigkeit folgt dem gleitenden Mittelwert der letzten 60 Sekunden (links eingehend, rechts der Rest): ohne Verkehr steht sie, bis 1 Mbit/s läuft sie langsam, zwischen 1 und 20 Mbit/s wird sie linear schneller, darüber bleibt sie schnell; neue Werte werden weich nachgezogen. Der Speicher steht als weitere Zeile im selben Kasten, mit Füllstand, Balken und Schloss (grün bei verschlüsselter, orange bei unverschlüsselter Karte; steckt keine SD-Karte, steht dort ein Hinweis statt Balken). Die Punkte neben Temperatur, CPU, RAM, Load und Speicher sind grün, orange nahe der Grenze oder rot darüber; fehlt ein Wert, bleiben sie grau. Ein Ping über 250 ms zeigt ein Warnsymbol am Einstellungs-Symbol, am Diagnose-Schalter und an der Ping-Anzeige. Diese Werte liest der App-Prozess alle 3 s aus `/proc` und hält sie im RAM (`/tmp/microvms/stats.json`, verlinkt als `html/stats.json`).
- **Vollbild**: Topbar und Einstellungen verschwinden, die Bedienung blendet nach 2,5 s Ruhe aus und kommt bei Bewegung, Tippen oder Taste zurück; ✕ oben rechts oder `Esc` beendet.
- **Handy** (bis 760 px Breite): eine Kachel mit Pager, nur ihr Stream läuft; Transportleiste fest unten, Einstellungen als Vollfläche, ohne Rasterwahl, Zoomknöpfe und Clip-Sprünge.

### Tastatur

| Taste | Aktion |
|---|---|
| `Space` / `K` | Pause / Weiter |
| `←` / `→` | ein Bild zurück / vor (Archiv) |
| `J` / `L` | 30 s zurück / vor |
| `B` | Markierung setzen (live sofort, im Archiv als Entwurf) |
| `1` `2` `4` `6` | Raster |
| `+` / `-` | Timeline zoomen |
| `Esc` | PTZ einklappen; sonst Hilfe, Auswahl, Vollbild schließen bzw. Kachel abwählen |
| `?` | Hilfe |
| `W` `A` `S` `D`, Pfeile | PTZ schwenken (aktivierte Kachel, live) |
| `Q` / `E` | PTZ-Zoom aus / ein |
| Mausrad im Bild | PTZ-Zoom auf die Stelle |
| USB-Joystick / Gamepad | Stock schwenkt, Drehgriff zoomt |

In Eingabefeldern sind die Kürzel aus. Tooltips nennen, was ein Klick bewirkt (z. B. „Ton einschalten“); die Kürzel stehen in der Hilfe. Wiedergabe-Kürzel lassen ihre Schaltfläche kurz aufleuchten. Die PTZ-Tasten und der Joystick greifen nur, wenn PTZ auf einer Kachel aktiviert ist (gelber Knopf); ohne Sitzung bleiben sie stumm.

Die Oberfläche spricht direkt die VAPIX-APIs der Kamera an (gleiche Origin, die Anmeldung an der Kamera wird mitverwendet). Nur die Markierungen speichert ein kleiner Dienst der App in der Kamera.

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
| Markierungen | `/local/microvms/bookmarks.cgi` (lesen, Betrachter), `bookmarks-edit.cgi` (ändern, Bediener) |
| Externe Kameras | `/local/microvms/sources.cgi` (Betrachter), `sources-edit.cgi` (Admin), `discover.cgi` (Admin), `vapix.cgi` (Whitelist-Proxy), `stream-token.cgi` (Betrachter), `client-log.cgi` (Betrachter, Stream-Ereignisse ins App-Log); Medienströme direkt vom Browser zur Kamera |
| Aufnahme bei Markierung | `/vapix/services` (Aktionsregeln, Administrator), `/axis-cgi/virtualinput/activate.cgi` |

Das Streaming nutzt Axis' MIT-lizenzierte [media-stream-library-js](https://github.com/AxisCommunications/media-stream-library-js) (v13.3.3, im Paket enthalten unter `html/vendor/`).

## Konfiguration

Die App hat keine eigene Konfigurationsdatei; sie nutzt die Einstellungen der Kamera.

- **Aufzeichnungen:** SD-Karte/NAS in AXIS OS einrichten und eine Aufzeichnung
  konfigurieren (Kamera → *Aufzeichnungen* bzw. *System → Speicher*). Die App startet oder
  beendet keine Daueraufnahme.
- **Aufnahme bei Live-Markierung:** Als Administrator in den Einstellungen eine Dauer wählen.
  Die App legt dann je Kanal eine Aktionsregel „Micro VMS marker ch N“ an: virtueller
  Eingang 33 − N (Kanal 1 = Eingang 32) startet eine Aufnahme mit 10 s Vorlauf und der
  gewählten Dauer. „Keine“ entfernt diese Regeln wieder; andere Regeln fasst die App nicht an.
  Wer die virtuellen Eingänge ab 32 abwärts selbst nutzt, sollte das berücksichtigen.
- **Zugriff:** Die Seite ist für alle angemeldeten Kamera-Benutzer erreichbar (ab der Rolle
  Betrachter); Aufzeichnungen werden in AXIS OS verwaltet. Ist in AXIS OS anonymes Betrachten erlaubt, öffnet sich die
  App auch ohne Anmeldung und zeigt, was die Kamera anonym erlaubt: immer das Livebild,
  Archiv und Export nur, wenn die Kamera Aufzeichnungen anonym herausgibt. Die App schützt
  dabei nichts selbst; wer Aufzeichnungen nicht öffentlich will, muss das an der Kamera
  einschränken. **Anmelden** öffnet den Login-Dialog des Browsers und lädt die App danach
  mit den Rechten des Benutzers neu.
- **PTZ:** Der PTZ-Knopf erscheint nur mit PTZ-Rechten (Gruppe `ptz` oder Admin) und auf
  Kanälen, die PTZ anbieten.
- **Externe Kameras:** Alles dazu liegt im separaten **Hub**-Menü (Symbol oben rechts,
  nur für Administratoren). Der Hub sucht Axis-Kameras im selben Netz automatisch per
  SSDP/UPnP und Bonjour/mDNS und zeigt neue Funde an; „Übernehmen“ füllt Name und URL
  (ohne Schema wird `https://` ergänzt), dann fehlen nur die einmaligen Root-Zugangsdaten.
  Die Suche startet nur auf Klick auf „Suchen“, nicht beim Öffnen des Hub-Menüs. Alternativ lässt sich URL und Root-Zugangsdaten von Hand eintragen. Kameras lassen sich im Hub-Menü jederzeit umbenennen. Der Hub prüft AXIS OS
  ab 11.11, legt auf der Kamera ein eigenes Konto an (`microvms` plus sechs Zeichen, die zu diesem Hub gehören;
  vor Version 0.17 eingebundene Kameras behalten `microvms`; das Passwort bleibt im Hub und
  wird nicht wieder angezeigt), trägt den Hub als NTP-Server der Kamera ein (ersetzt deren bisherige
  NTP-Einstellung). Scheitert die
  NTP-Einrichtung (z. B. weil UDP 123 nicht gebunden werden kann oder die Kamera die
  NTP-Einstellungen ablehnt), wird die Kamera trotzdem hinzugefügt und der Grund in der
  Quellenliste angezeigt. Das Root-Passwort wird nicht gespeichert; die Zugangsdatenfelder
  sind nicht als Login-Formular für Passwortmanager markiert und ihr Inhalt bleibt bei einem
  Fehler stehen. Der Browser muss die externe Kamera direkt erreichen und (bei HTTPS) ihrem
  Zertifikat vertrauen, weil Live/Wiedergabe direkt dorthin streamen; der Knopf
  „Öffnen“ in der Quellenliste öffnet die Kamera zum Akzeptieren des Zertifikats. Meldet eine Kachel
  einen Streamfehler, stehen Quelle, Kanal, Schema (ws/wss) und Fehlerstelle im
  App-Log der Kamera (zusätzlich zu den Proxy- und Token-Ereignissen des Hub-Dienstes). Maximal 8 Quellen, 6
  sichtbare Streams; Exporte und Schnappschüsse laufen über den Hub, höchstens zwei Exporte
  gleichzeitig. „Testen“ liest Kanäle und Funktionen neu und holt eine fehlgeschlagene
  NTP-Einrichtung nach. Beim Entfernen bleibt
  das Konto auf der fernen Kamera bestehen; Zugangsdaten liegen in
  `localdata/sources.json` (0600).
- **Darstellung und Sprache:** automatisch/hell/dunkel und Deutsch/English in den
  Einstellungen; ohne Auswahl folgt die App dem System bzw. der Browsersprache.
- **Diagnose:** optional in den Einstellungen; sie liest Kamera-Auslastung und
  Speicherstatus und braucht keine zusätzliche Freigabe.
- **Internet:** Nur der Browser fragt für den Update-Hinweis `api.github.com` ab
  (höchstens einmal pro Tag). Ohne Internet ist die App voll nutzbar.
- **Umstieg von `minivms`:** Die frühere App-ID `minivms` wird nicht aktualisiert; AXIS OS
  behandelt `microvms` als neue App. Alte Lesezeichen müssen auf die neue URL zeigen;
  Browsereinstellungen bleiben beim Wechsel auf derselben Kamera-Origin erhalten.

## Betrieb

Aufzeichnungen und Speicher verwaltet AXIS OS. Die App speichert in der Kamera nur die
Markierungen (`localdata/bookmarks.json` im App-Verzeichnis, nicht auf der SD-Karte; höchstens
2000, geschrieben nur bei einer Änderung). Sie bleiben bei einem App-Update erhalten und
verschwinden beim Deinstallieren. Die Einstellungen der Oberfläche liegen im Browser
(`localStorage`).

- Zeiten werden in der Zeitzone des Browsers angezeigt; die Kamera arbeitet intern mit UTC. „Jetzt“ (Live-Zeit, Grenze Live/Archiv, Zukunft in der Timeline) kommt von der Uhr des Computers. Die App vergleicht sie beim Start und alle 30 Minuten mit der Kamera (`time.cgi`, sonst HTTP-`Date`) und warnt, wenn die Abweichung sicher mehr als 1 s beträgt. Das Ergebnis steht unter „Gerät“, in ganzen Sekunden (die Kamera meldet ihre Zeit nur sekundengenau).
- Beim zusammengefügten Export entsteht die Datei im Browser. Sehr lange Zeiträume (viele GB) brauchen entsprechend Platz; Chrome/Edge lagern große Dateien auf die Festplatte aus. Der Zusammenfüger wurde mit echten H.264-MKV-Dateien getestet (lückenlose Zeitstempel, Dekodieren und Spulen per ffmpeg geprüft), aber noch nicht mit echten Axis-Exporten.
- Exportformat ist Matroska (`.mkv`, z. B. VLC). MP4-Export wird nicht von allen Geräten unterstützt.
- Audio: Die App fragt zuerst AAC an (`audio=1&audiocodec=aac`, Wiedergabe über MSE). Lehnt die Kamera das ab, wie Axis-Intercoms, nimmt sie den in der Kamera eingestellten Codec. G.711 dekodiert die App selbst und spielt es über Web Audio ab; Opus, G.726 und LPCM werden nicht abgespielt. Viele Kameras brauchen ein Mikrofonmodul oder eine aktivierte Audioquelle. Aufnahmen enthalten nur dann Ton, wenn die Kamera sie mit Tonspur aufzeichnet. Wird Audio von der Kamera nicht akzeptiert, fällt die App automatisch auf stummes Video zurück.
- Mehrfachansicht: Sechs gleichzeitige Streams können je nach Kamera das Verbindungslimit erreichen. Die Automatik nimmt ab drei Streams deshalb das kleinste auflösbare Profil; im Kachelmenü lässt sich pro Kanal ein größeres wählen.
- Die Timeline zählt separat gemeldete Ereignisclips, nicht einzelne Auslösungen innerhalb einer gruppierten Daueraufnahme. Wenn AXIS OS mehrere Aktionen in einer Aufnahme zusammenfasst und dafür keine separaten Clips meldet, lassen sich daraus keine Ereigniszeitpunkte ableiten.
- PTZ steuert die Kachel, auf der es aktiviert wurde (gelber Knopf), bis die Sitzung beendet oder die Kachel verdeckt bzw. auf einen Kanal ohne PTZ gewechselt wird. Falls `usergroup.cgi` fehlt, prüft die App die Berechtigung ersatzweise per Positionsabfrage für Kanal 1. Je nach Firmware kann dabei einmal ein Anmeldedialog erscheinen.
- Mehrkanal: Nummerierte Quellen werden nur zugeordnet, wenn die Antwort Hinweise auf 0- oder 1-basierte Nummerierung liefert. `Quad` und mehrdeutige Quellen werden nicht als Aufnahmen eines nummerierten Kanals ausgegeben.

## Entwicklung

Anweisungen für Entwicklung und Coding-Agenten stehen in [AGENTS.md](AGENTS.md),
Entscheidungen mit Begründung in [docs/adr/](docs/adr/README.md).

### Bauen

Voraussetzung: Docker.

```sh
./build.sh
```

Ergebnis je Architektur: `build/Micro_VMS_<version>_<arch>.eap` (Manifest-Schema 2.2.0, AXIS OS
12.10+ einschließlich 13) und `build/Micro_VMS_<version>_<arch>_os11.eap` (Schema 1.7.0, AXIS OS
11.11–12.9). Beide enthalten dasselbe Programm, kompiliert mit dem ACAP Native SDK 1.15; das
Hauptpaket verpackt das SDK 12.11.1. Punkte der Version werden zu Unterstrichen, z. B.
`Micro_VMS_0_16_0_aarch64.eap`.

### Tests

Gemockte Tests ohne npm-Abhängigkeiten: `node --test tests/app.test.cjs` (Node 22).
Der Markierungsspeicher des Kamera-Dienstes: `make -C tests/service` (C-Compiler des Hosts).

### Release

Ein gepushtes Tag `v<version>` baut die Pakete in GitHub Actions und legt den
Release mit allen angehängten `.eap`-Dateien an (`.github/workflows/release.yml`). Der
Workflow bricht ab, wenn Tag und `version` in `app/manifest.json` nicht
übereinstimmen:

```sh
./scripts/release.sh X.Y.Z     # Version setzen, committen, taggen, pushen
```

Für ein bereits vorhandenes Tag ohne Release: Actions → **Release** →
**Run workflow** mit dem Tag als Eingabe.

### Kameratest

1. Paket installieren, App öffnen und mit eingesetzter SD-Karte die Speicheranzeige prüfen. Falls noch nichts aufzeichnet: eine Daueraufnahme in AXIS OS einrichten. Prüfen, dass die App erst bei laufender Aufnahme „Aufnahme läuft“ meldet. Karte ziehen: Die Einstellungen zeigen „Keine SD-Karte erkannt“ statt Schloss und Füllstandsbalken; Timeline und Wiedergabetasten verschwinden, der Archiv-Knopf bleibt ausgegraut und nennt den Grund im Tooltip. Diagnose einschalten und mit einem künstlich langsamen Netz einen Ping über 250 ms prüfen (Warnsymbol am Regler, am Diagnose-Schalter und an der Ping-Anzeige).
2. Eine bekannte Uhrzeit in der Timeline oder per Datumsfeld öffnen. Direkt danach **Zurück zu Live** wählen. Eine verspätete Suche darf nicht zurück in die Wiedergabe wechseln.
   Falls Treffer keinem Kanal eindeutig zugeordnet werden können, die graue Spur anklicken und die Aufnahme unter dem Videobild auswählen. Der anschließende Clip-Export verwendet in diesem Modus nur diese eine Aufnahme.
3. **Export** wählen, den Bereich in der Timeline aufziehen, pro Kanal den Export-Haken prüfen und **Auswahl exportieren**. Datei(en), Bildinhalt, Zeitraum und Spulbarkeit kontrollieren. Bei mehreren Kanälen entsteht pro Kanal eine Datei, bei mehreren Videoformaten je Format eine. Falls möglich, einen Export über eine Aufnahmelücke testen.
4. Audio: Der Lautsprecher erscheint nur bei Kameras mit Ton. In einer Kachel aktivieren, dann in mehreren Kacheln gleichzeitig. Live und Wiedergabe prüfen; bei einer Aufnahme ohne Tonspur muss das Bild stumm weiterlaufen. Nach einem Reload die gemerkte Tonwahl und die erste Nutzergeste prüfen.
5. Export mit und ohne Audio testen. Ein Zeitraum über mehrere Aufzeichnungen muss als eine Datei ankommen, nicht als Liste einzelner Clips. Ohne Audio muss die resultierende Datei in VLC/ffprobe nur die Videospur enthalten.
6. Wiedergabe pausieren und Schnappschuss speichern; Dateiname und Bildinhalt prüfen. Dasselbe während laufender Wiedergabe.
7. Mehrfachansicht prüfen: 2er/4er/6er wählen, leere Kacheln und freie Kanalwahl im Kachelmenü testen. Mit Diagnose prüfen, dass die automatische Auflösung der Kachelgröße folgt. Bei einer PTZ-Kamera erscheint der PTZ-Knopf nur auf PTZ-Kanälen; ein Klick aktiviert PTZ (Knopf bleibt gelb) und öffnet die Steuerung über dem Reiter dieser Kachel. `W` `A` `S` `D` / Pfeile, `Q` / `E`, Mausrad und – falls vorhanden – den Axis-Joystick prüfen; ein aufgezogener Rahmen zoomt auf die Fläche. Die Steuerung muss bei einem Klick außerhalb, bei einer PTZ-Taste, beim Mausrad im Bild und mit `Esc` einklappen, während der Knopf gelb bleibt und die Tasten weiter steuern. Eine andere Kachel wählen: Die Tasten steuern weiter die gelbe Kachel. **PTZ beenden** in der Steuerung beendet die Sitzung; danach dürfen die PTZ-Tasten die Kamera nicht mehr bewegen. PTZ auf einer zweiten Kachel aktivieren: Die erste Sitzung endet, ihr Knopf wird wieder normal. Ein Wechsel in das Archiv lässt die Sitzung aktiviert, beendet aber laufende Bewegungen.
8. Diagnose in den Einstellungen: Ping, Bandbreite und Auslastung plausibel; im Hintergrund-Tab darf der Ping pausieren.
9. Als Betrachter prüfen, dass Livebild und Timeline weiterhin nutzbar sind, auch wenn der Speicherstatus nicht gelesen werden darf. Nach einem Kameraneustart Livebild, laufende Aufnahme und alte Aufnahmen erneut prüfen.
10. Markierungen: Als Bediener live `B` drücken; die Markierung erscheint sofort, Notiz eintragen und speichern. Als Administrator im Hub-Menü „Aufnahme bei Live-Markierung“ auf 1 Minute stellen, live markieren und prüfen, dass eine Aufnahme mit Vorlauf in der Timeline erscheint und von selbst endet, auch wenn der Browser geschlossen wird. Im Archiv `B` drücken, den Abspielkopf verschieben (der Entwurf bleibt stehen), speichern. Vor/Zurück und Suche prüfen. Als Betrachter: Markierungen sichtbar, Fahne ausgegraut. App aktualisieren: Markierungen bleiben.
11. Anonymes Betrachten in AXIS OS erlauben und die App in einem privaten Fenster ohne Anmeldung öffnen: Es darf kein Login-Dialog erscheinen. Livebild, Mehrfachansicht und Schnappschuss funktionieren; Archiv und Export erscheinen genau dann, wenn die Kamera-Oberfläche die Aufzeichnungen ebenfalls ohne Login zeigt. **Anmelden** wählen und abbrechen: Die App bleibt anonym. Erneut wählen und anmelden: Die App lädt neu, der Knopf ist weg. Im angemeldeten Fenster über *Apps → Öffnen* muss die App sofort vollständig erscheinen.
12. Externe Kamera (AXIS OS 11.11+): Als Admin das **Hub**-Menü öffnen; die automatische Suche (SSDP/mDNS) muss eine Kamera im selben Netz finden, „Übernehmen“ Name und `https://…` füllen. Einmalig die Root-Zugangsdaten angeben. Prüfen, dass auf der fernen Kamera das Konto `microvms…` mit Admin-/Operator-/Viewer-/PTZ-Rechten entsteht, die NTP-Einstellungen als einzigen Server den Hub zeigen und das Root-Passwort danach in der App nicht mehr steht. Wenn UDP 123 nicht gebunden oder NTP abgelehnt wird, muss die Kamera trotzdem hinzugefügt werden und die Quellenliste den Grund anzeigen. Kanal im Kachelmenü wählen: Livebild, Wiedergabe, Ton, PTZ, Schnappschuss, Timeline/Export und Markierung (inkl. Aufnahme-Regel) prüfen; im Browser-Netzwerkmeter muss der Stream direkt zur fernen Kamera gehen (Hub nur `vapix.cgi`/`stream-token.cgi`). Falsches Passwort, falsche Firmware (< 11.11), offline geschaltete Kamera und Entfernen der Quelle prüfen; lokale Kacheln laufen dabei weiter. Browser ohne Zertifikatsvertrauen zur fernen Kamera muss den Verbindungsfehler verständlich zeigen.

### Projektstruktur

```
microvms-acap/
├── Dockerfile               # SDK 1.15 kompiliert; Pakete für 12.10+ (Schema 2) und 11.11–12.9 (_os11)
├── packaging/
│   └── manifest-os11.py     # erzeugt das Schema-1.7-Manifest für _os11
├── build.sh
├── scripts/
│   ├── release.sh           # Version setzen, committen, taggen, pushen
│   └── github-settings.sh   # Dependabot-Alerts und Security-Updates einschalten
├── docs/
│   ├── adr/                 # Architekturentscheidungen
│   └── release-notes/       # vX.Y.Z.md je Release
├── tests/
│   ├── app.test.cjs         # Browser-Logik mit gemockter Kamera
│   └── service/             # Host-Tests von Markierungs-/Quellenspeicher, NTP, Erkennung
└── app/
    ├── manifest.json        # schemaVersion 2.2.0, FastCGI-Einträge für Markierungen und externe Kameras
    ├── Makefile             # baut den Kamera-Dienst (acap-build, libcurl für den VAPIX-Proxy)
    ├── service/             # Kamera-Dienst: FastCGI, Markierungsspeicher, Quellen/NTP, Erkennung (C)
    ├── microvms-stats       # Auslastung für die Diagnose (vom Dienst gestartet)
    ├── LICENSE              # EUPL-1.2 (wird ins .eap gepackt; Kopie im Wurzelverzeichnis)
    └── html/
        ├── index.html
        ├── style.css
        ├── i18n.js          # Übersetzungen DE/EN
        ├── app.js           # Hauptlogik
        ├── ptz.js           # PTZ-Steuerung im Kachel-Reiter (nur mit Rechten und auf PTZ-Kanälen)
        ├── markers.js       # Markierungen: setzen, Notiz, Suche, Vor/Zurück, Aufnahme-Regel
        ├── mkvconcat.js     # Matroska-Zusammenfügen/Entfernen der Tonspur im Browser (ohne Neukodierung)
        ├── ping.txt         # winzige statische Datei für die Ping-Anzeige
        └── vendor/media-stream-library.min.js
```

## Lizenz

Micro VMS steht unter der [European Union Public Licence v. 1.2](LICENSE) (`EUPL-1.2`). Wer die App verändert und die veränderte Fassung weitergibt, muss sie unter derselben Lizenz veröffentlichen. Die Lizenz ist mit der MIT-Lizenz der mitgelieferten Bibliothek kompatibel. Frühere Releases bis 0.7.3 stehen unter der AGPL-3.0-only; ab 0.7.4 gilt die EUPL-1.2.

Die mitgelieferte [media-stream-library](app/html/vendor/media-stream-library.LICENSE.txt) von Axis Communications AB steht unter der MIT-Lizenz; ihre Lizenzdatei bleibt im Paket (`html/vendor/media-stream-library.LICENSE.txt`). Alle mitgelieferten fremden Komponenten und ihre Lizenzen stehen in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Weitere fremde Komponenten enthält das `.eap` nicht: Die Oberfläche, `mkvconcat.js`, der Kamera-Dienst `microvms` und `microvms-stats` sind eigene Dateien, die Icons sind eigene Zeichnungen. Der Dienst nutzt die FastCGI-Bibliothek (`libfcgi`), libcurl und deren Firmware-Bibliotheken; sie sind nicht im Paket enthalten. Das Build-Image der ACAP Native SDK wird nur zum Bauen verwendet und nicht mitgeliefert.
