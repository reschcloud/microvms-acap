# Plan: Einbindung externer Kameras

**Status:** In Umsetzung (2026-12-18), siehe ADR 0038. Die offenen Punkte aus
Abschnitt 4 sind entschieden: nur AXIS OS 11.11+, maximal 8 Quellen und 6
Streams, Medienströme direkt vom Browser zur Kamera (nicht über den Hub),
Rechte wie lokal, Remote-Konto beim Anlegen mit einmaligen Root-Zugangsdaten
erzeugen, Aufnahme bei Live-Markierung auch extern, Markierungen nur lokal im
Hub, Hub als einziger NTP-Server der hinzugefügten Kameras (ADR 0040). Umgesetzt sind Quellen-/Secret-Speicher, VAPIX-Proxy,
Konto-Einrichtung, NTP-Konfiguration und SNTP-Server (NTP-Fehler blockieren das
Hinzufügen nicht und werden mit Grund angezeigt, ADR 0039), Kamera-Erkennung per SSDP und mDNS im separaten Hub-Menü (Suche nur manuell), direkte Streams mit
Token, Quellen-Fassade und Quellenverwaltung, Kanäle/Timeline/Export/PTZ/
Markierungen pro Quelle, Stream-Diagnose im App-Log und ws/wss-Fallback
(ADR 0041). Offen bleiben Kameratest, TLS-Pinning,
verschlüsselter Konfigurations-Export und optionale Gruppenfreigabe pro Quelle.
Dieser Plan führt die Perspektive „Mehrkamera (Hub)“ aus
[`plan-umbau-lesezeichen-mehrkamera.md`](plan-umbau-lesezeichen-mehrkamera.md)
(Abschnitt 8) fort.

**Grundlage:** ADR 0001 (Browser-only, Kamera als Backend), ADR 0002 (absolute Zeit
und Kamera-Uhr), ADR 0006 (Mehrfachansicht mit gemeinsamer Zeit), ADR 0025
(anonymes Betrachten), ADR 0032 (Kamera-Dienst und app-eigener Zustand), ADR
0034/0035/0037 (Markierungen und Aufnahme bei Live-Markierung),
[`docs/backlog.md`](backlog.md).

## 1. Ziel

Die lokale Kamera mit installiertem Micro VMS wird zum **Hub**: In derselben
Oberfläche lassen sich zusätzlich externe Axis-Kameras anzeigen und bedienen –
Livebild, Archiv mit Timeline, Export, PTZ, Audio, Schnappschuss und
Markierungen. Der Browser spricht weiterhin **nur mit der lokalen Origin**; der
Kamera-Dienst auf dem Hub vermittelt alle Aufrufe und Ströme zu den anderen
Kameras.

Nicht Teil dieses Plans:

- Nicht-Axis-Kameras über ONVIF/RTSP allgemein (später denkbar, eigene
  Quellen-Adapter; die Quellen-Abstraktion soll es nicht verbauen).
- Ein zentraler VMS-Server, eine Cloud oder eine App auf dem Handy.
- Kameraübergreifende Daueraufnahmen, kanalübergreifende Bildsynchronität im
  Millisekundenbereich und serverseitiges Transcoding.
- Verschlüsselter Konfigurations-Export/Import (eigener Plan, baut auf der
  Quellenliste und dem Secret-Speicher auf).

## 2. Begriffe

| Begriff | Bedeutung |
|---|---|
| **Quelle** | Eine Kamera als Ganzes. Die lokale Kamera ist Quelle `local`; jede weitere ist eine externe Quelle mit eigener ID. |
| **Kanal** | Ein Kanal/Sensor/View-Area innerhalb einer Quelle, weiterhin 1-basiert wie VAPIX `camera=N`. Intern adressiert als `(sourceId, channel)`. |
| **Hub** | Die lokale Kamera mit Micro VMS und dem erweiterten Kamera-Dienst. |
| **Gateway** | Der Teil des Hub-Dienstes, der VAPIX-Aufrufe und Medienströme zu externen Quellen vermittelt. |
| **Capability** | Eine Fähigkeit einer Quelle (z. B. `archive`, `ptz`, `audio`, `bookmarks`), die beim Anlegen erkannt und gecacht wird. |

## 3. Leitentscheidungen

| Thema | Entscheidung |
|---|---|
| Rolle des Hubs | Die lokale Kamera vermittelt; der Browser spricht nie direkt mit externen Kameras. Kein CORS, keine gemischten Inhalte, keine fremden Zertifikate im Browser. |
| Lokale Quelle | `local` ist immer vorhanden, nicht löschbar und verhält sich unverändert wie heute. Externe Quellen kommen additiv dazu. |
| Zugangsdaten | Benutzername/Passwort je externer Quelle liegen nur im Hub-Dienst (`localdata`, Rechte `0600`, Verzeichnis `0700`) und werden nie an den Browser zurückgegeben, nicht geloggt und nicht in URLs geschrieben. Der Browser sieht nur „gesetzt“. |
| Rechte | Die Kamera-Webserver-Rechte des angemeldeten lokalen Benutzers bleiben die Grundlage. Der Dienst setzt sie für die Fernaufrufe um: Betrachter lesen, Bediener steuern PTZ/bedienen Markierungen/Export, nur Administratoren verwalten Quellen und Aktionsregeln. Der Dienst prüft die Gruppen aus `USER_GROUPS`, weil der lokale Webserver nur pro CGI grob unterscheidet. |
| Quellenverwaltung | Nur Administratoren legen Quellen an, ändern sie, testen die Verbindung oder löschen sie. Alle lokalen Benutzer sehen die freigegebenen Quellen (Start: alle Quellen für alle Rollen; eine spätere Gruppenfreigabe pro Quelle ist möglich). |
| Medien | Bevorzugt laufen auch die Ströme über den Hub, damit der Browser bei einer Origin bleibt und Zertifikate/Anmeldung zentral behandelt werden. Ob und wie das mit ACAP/FastCGI geht, klärt Etappe 0 (siehe 5.2). Rückfallebene nur mit klarer Einschränkung. |
| Fehlerverhalten | Jede Quelle fällt einzeln aus. Ein Verbindungsfehler, falsches Passwort oder Zertifikatsproblem einer Quelle lässt lokale Kacheln und andere Quellen weiterlaufen; die betroffene Kachel zeigt den Grund und versucht es mit wachsendem Abstand erneut. |
| Zeit | Die gemeinsame Zeit bleibt eine absolute UTC-Zeit. Für jede Quelle wird der Uhrversatz zur Hub-Zeit gemessen und gecacht; Aufnahmezeiten und Sprünge werden in die jeweilige Kamera-Uhr umgerechnet. |
| Markierungen | Markierungen bekommen eine `sourceId` (Standard `local` für bestehende Daten). Fremde Markierungen speichert der Hub; nur wenn die ferne Kamera selbst Micro VMS mit Markierungs-API hat, kann optional dorthin geschrieben werden. Die Aufbewahrungsregel pro Quelle wird in einem eigenen ADR festgehalten. |
| Aufnahme bei Live-Markierung | Auf externen Quellen nur, wenn deren Zugangsdaten die nötigen Rechte haben und die Aktionsregel-API verfügbar ist; sonst bleibt die Markierung ohne automatische Aufnahme und die UI sagt das deutlich. |
| Feature-Matrix | Jede Funktion degradiert sichtbar pro Quelle: nicht unterstützte Aktionen sind deaktiviert oder ausgeblendet und nennen den Grund, statt still zu scheitern. |

## 4. Vor der Umsetzung zu klären

Diese Fragen bestimmen Aufwand und Sicherheitsmodell; die Empfehlung steht
jeweils dabei.

1. **Welche Kameras?** Nur Axis mit AXIS OS 11.11+ und VAPIX/RTSP-over-WebSocket
   (Empfehlung), oder auch ältere AXIS OS / Nicht-Axis über ONVIF? Die
   Quellen-Abstraktion bleibt offen, der erste Adapter ist VAPIX.
2. **Wie viele Quellen und gleichzeitige Streams?** Empfehlung für den ersten
   Wurf: bis 8 Quellen, höchstens 6 sichtbare Streams insgesamt (wie heute die
   Kacheln), Lastgrenze im Kameratest messen. Der Hub ist eine Kamera, kein
   Server; CPU/RAM/Load müssen dokumentiert und begrenzt werden.
3. **Ströme über den Hub oder direkt?** Empfehlung: über den Hub, wenn Etappe 0
   einen tragfähigen Weg findet; sonst direkte Browser-Verbindung nur als
   ausdrücklich markierte Einschränkung (siehe 5.2).
4. **Welche Rechte bekommen externe Quellen?** Reicht die Abbildung der lokalen
   Rollen (Betrachter/Bediener/Admin), oder braucht es pro Quelle eigene
   Sichtrechte? Empfehlung: zuerst globale Abbildung, Datenmodell mit optionaler
   Gruppenliste vorbereiten.
5. **Welches Konto auf der fernen Kamera?** Empfehlung: dediziertes Konto mit
   minimal nötigen Rechten; Admin nur, wenn Aufnahme-Regeln oder PTZ es
   verlangen. Die UI erklärt das bei der Einrichtung.
6. **Aufnahme bei Live-Markierung auf externen Kameras?** Empfehlung: ja, wenn
   die ferne Kamera es kann (dieselbe Regel wie lokal); sonst Markierung ohne
   Aufnahme. Keine manuellen Aufnahmen über veraltete `record.cgi`-Pfade.
7. **Markierungen fremder Kameras auch dort ablegen?** Empfehlung: nein im
   ersten Wurf, zentral im Hub mit `sourceId`; optionale Weitergabe an eine
   ferne Micro-VMS-Installation später.
8. **Uhrzeit:** Reicht gemessener Versatz über `/axis-cgi/time.cgi` bzw.
   HTTP-`Date` mit periodischer Nachmessung, oder muss die lokale Zeit streng
   synchron sein? Empfehlung: messen, anzeigen und bei großer Abweichung warnen;
   keine Uhr der fernen Kamera verstellen.

## 5. Architektur

### 5.1 Bausteine

```
Browser (nur Hub-Origin)
  │  index.html, app.js, markers.js, ptz.js …
  │  Quellen-Fassade: api(sourceId).get(path) / stream(sourceId, …)
  ▼
Hub-Webserver (AXIS OS, gleiche Origin, Rechte pro CGI)
  │
  ├── sources.cgi         viewer    Quellenliste ohne Geheimnisse
  ├── sources-edit.cgi    admin     anlegen/ändern/löschen/testen
  ├── vapix-proxy.cgi     viewer/   VAPIX-Aufrufe mit Rechteprüfung
  │                       operator  (nur erlaubte Pfade/Methoden)
  ├── media.cgi           viewer    Ströme/Exporte (Weg aus Etappe 0)
  ├── bookmarks.cgi       viewer    Markierungen inkl. sourceId
  └── bookmarks-edit.cgi  operator  Markierungen inkl. sourceId
        │
        ▼
  microvms (C-Dienst)
  ├── Quellen-Registry  localdata/sources.json (versioniert, atomar)
  ├── Secret-Speicher   Zugangsdaten nur im Dienst, 0600
  ├── VAPIX-Client      TLS-Prüfung, Auth, Timeouts, Whitelist, Backoff
  ├── Capability-Cache  erkannt beim Anlegen/Test, regelmäßig aufgefrischt
  ├── Medien-Brücke     RTSP-over-WebSocket/Export-Streaming (Etappe 0)
  └── Markierungsspeicher  sourceId-Erweiterung, Migration v1 → v2
```

Der Dienst ist heute ein einzelner FastCGI-Accept-Loop, der Anfragen nacheinander
bearbeitet (`app/service/main.c`). Für den Gateway-Betrieb reicht das nicht:
Ein langsamer Fernaufruf oder ein laufender Stream darf andere Anfragen nicht
blockieren. Der Dienst braucht deshalb eine klare Nebenläufigkeitsgrenze
(z. B. ein Accept-Thread plus begrenzter Worker-Pool bzw. nicht blockierende
Verbindungen) und harte Obergrenzen pro Verbindung (Größe, Zeit, gleichzeitige
Aufträge). Die Markierungsdatei bleibt dabei serialisiert wie heute.

### 5.2 Medienweg (kritischer Punkt, Etappe 0)

FastCGI kann keine WebSocket-Verbindung aufwerten. Der bestehende Player
(`media-stream-library`) verbindet sich per WebSocket zum Hub
(`ws(s)://<origin>/rtsp-over-websocket`, `tokenUri` für das Token) und spricht
darüber RTSP. Für externe Quellen sind drei Wege denkbar:

1. **Hub vermittelt WebSocket (bevorzugt):** Der Hub-Dienst stellt einen
   WebSocket-Endpunkt auf der Hub-Origin bereit und verbindet ihn nach innen mit
   der fernen Kamera (deren `/rtsp-over-websocket`). Zu prüfen ist, ob der
   lokale Axis-Webserver einen WebSocket-Upgrade an die App weiterreichen kann
   (Reverse-Proxy/`httpConfig`-Möglichkeit in Schema 2) oder ob der ACAP-Dienst
   einen eigenen lokalen Port binden darf und wie dieser in AXIS OS erreichbar,
   absicherbar und update-fest ist. Alternativ: ein FastCGI-Endpunkt liefert
   einen rohen Bytestrom, und die Quellen-Fassade speist ihn in einen eigenen
   Transport statt in `WebSocket` ein. Auch das braucht einen Machbarkeitstest.
2. **Direkt vom Browser zur fernen Kamera:** Einfacher Dienst, aber der Browser
   braucht Netzwerkzugang zur fernen Kamera, vertraut deren (oft selbstsigniertem)
   TLS-Zertifikat, muss gemischte Inhalte (HTTPS-Hub → HTTP-Kamera) vermeiden und
   bekommt Zugangsdaten oder ein Token. Nur akzeptabel, wenn die Kamera im
   selben sicheren Netz liegt und die Einschränkungen dokumentiert sind;
   niemals Standard.
3. **Kein Bild über den Hub, nur VAPIX:** Nicht sinnvoll als Zielbild, weil ohne
   Stream die Kernfunktion fehlt; höchstens Zwischenstand für Listen/Export.

In Etappe 0 wird auf einer echten Kamera geprüft: WebSocket-Durchleitung oder
eigener Port, ein Live-Stream und eine Wiedergabe von einer zweiten Axis-Kamera
über den Hub, CPU/RAM/Load des Hubs bei 2 und 6 Streams, Abbruch/Neustart,
Export-Download eines großen Clips ohne vollständiges Puffern im RAM. Das
Ergebnis wird in einem ADR festgehalten, bevor die UI anfängt.

### 5.3 Quellenmodell

`localdata/sources.json`, versioniert und atomar geschrieben wie die
Markierungsdatei. Nur Metadaten und Secret-Referenzen; Passwörter liegen getrennt
(z. B. `localdata/sources-secrets.json` oder Felder in derselben Datei mit
`0600`, nie in Antworten). Beispiel:

```json
{
  "version": 1,
  "sources": [
    {
      "id": "s_7f3a…",
      "name": "Einfahrt",
      "baseUrl": "https://192.0.2.20",
      "tls": { "mode": "pinned", "sha256": "…" },
      "credentials": { "username": "microvms", "passwordSet": true },
      "model": "AXIS P3265-LVE",
      "firmware": "11.11.77",
      "channels": 1,
      "capabilities": {
        "live": true, "archive": true, "export": true, "ptz": true,
        "audio": true, "snapshot": true, "storage": true,
        "bookmarks": false, "recordingRule": true
      },
      "clockOffsetMs": 420,
      "lastOk": 1797500000000,
      "lastError": null
    }
  ]
}
```

- Die lokale Quelle `local` ist virtuell und steht nicht in der Datei.
- IDs sind zufällig und bleiben stabil; Umbenennen ändert nur `name`. Gelöschte
  IDs werden nicht wiederverwendet, damit alte Markierungen nicht auf einer
  anderen Kamera landen.
- `credentials.passwordSet` ist die einzige Passwort-Information für den
  Browser; ein leeres Passwortfeld beim Bearbeiten bedeutet „unverändert“.
- Grenzen: endliche Anzahl Quellen (z. B. 32), begrenzte Feldlängen, feste
  erlaubte URL-Schemata (`http`, `https`, nur Host/Pfad ohne Query/Fragment).

### 5.4 Gateway-API und Rechte

- `sources.cgi` (GET, viewer): Liste mit `id`, `name`, `online`, `channels`,
  `capabilities`, `clockOffsetMs`, `lastError` – ohne URL-Passwort, ohne
  Zugangsdaten, ohne interne Pfade.
- `sources-edit.cgi` (POST, admin, `X-Requested-With: microvms`): `op=create`,
  `update`, `delete`, `test`. Beim Anlegen/Testen wird verbunden, das Zertifikat
  geprüft, die Firmware gelesen und die Capabilities erkannt. Fehler werden als
  verständlicher Code zurückgegeben (`auth`, `tls`, `unreachable`, `timeout`),
  nie mit Passwort oder vollständiger Antwort.
- `vapix-proxy.cgi`: Der Browser nennt `source`, einen **logischen** Aufruf und
  Parameter (z. B. `op=recordings`, `op=ptz`, `op=snapshot`), nicht eine freie
  URL. Der Dienst bildet das auf erlaubte VAPIX-Pfade ab (Whitelist pro
  Operation), prüft die lokale Rolle und setzt die Fern-Anmeldung ein. Keine
  offenen Proxys, keine beliebigen Hosts, keine Weiterleitungen zu anderen
  Hosts, Begrenzung von Antwortgröße und Zeit. Für schreibende Aufrufe gilt die
  `operator`-Grenze, Quellenverwaltung und Aktionsregeln bleiben `admin`.
- `media.cgi`: Stream-/Export-Brücke gemäß Etappe 0; Abbrüche müssen die
  Upstream-Verbindung sofort schließen, damit keine Sitzungen auf der fernen
  Kamera hängen bleiben.
- Bestehende Markierungs-CGIs bleiben in Pfad und Rechten; sie bekommen
  `source` als optionales Feld (Standard `local`).

### 5.5 Quellen-Fassade im Browser

Vor der ersten externen Quelle wird der fest verdrahtete Zugriff auf
`/axis-cgi/...` in eine Fassade gezogen:

```js
MicroVms.api(sourceId).vapix(op, params)   // statt fetch('/axis-cgi/...')
MicroVms.api(sourceId).stream(params)      // statt festem /rtsp-over-websocket
MicroVms.api(sourceId).bookmarks()         // lesen/ändern mit sourceId
```

Die Fassade für `local` ruft wie bisher die lokale Origin auf und hält das
Verhalten identisch; die Tests aus `tests/app.test.cjs` bleiben mit `local`
grün. Alle Zustände, die heute kanalbezogen sind (Kachel, Aufnahme, Timeline-
Spur, Exportauswahl, PTZ-Sitzung, Audio, Markierung), werden auf
`sourceId + channel` erweitert:

- Kacheln wählen Quelle und Kanal; sichtbare Kacheln dürfen aus verschiedenen
  Quellen stammen.
- Timeline-Spuren: eine Spur pro sichtbarer Kachel, Spurlabel mit Quellenname
  bei mehreren Quellen; Aufnahmezeiten werden über den Uhrversatz in
  Hub-UTC umgerechnet.
- Gemeinsame Zeit (ADR 0006): Sprung/Pause wirken auf alle sichtbaren Kacheln;
  für jede Quelle wird `seek(t - offset)` gerechnet. Bei Quellen mit großem
  Versatz oder unbekannter Zeit zeigt die Kachel einen Hinweis, statt falsche
  Sicherheit vorzutäuschen.
- Export: pro Quelle getrennt anfragen und herunterladen, Dateinamen mit
  Quellenname; Fehler einer Quelle werden einzeln gemeldet und brechen andere
  Quellen nicht ab.
- Suche und Vor/Zurück über Markierungen berücksichtigen alle sichtbaren
  Quellen; Treffer zeigen den Quellennamen.

### 5.6 Zeit

- Beim Anlegen/Test einer Quelle wird die Uhrzeit über `/axis-cgi/time.cgi`
  (Fallback HTTP-`Date`) gegen die Hub-Uhr gemessen; der Median mehrerer
  Messungen wird `clockOffsetMs`.
- Nachmessen z. B. alle 15 Minuten und bei verdächtigen Sprüngen, nicht im
  Sekundentakt. Abweichung über Schwelle (z. B. 2 s) wird in der Quellenliste
  angezeigt; die ferne Uhr wird nicht verstellt.
- Eine Aufnahmezeit der fernen Kamera ist in deren Uhr; für Timeline und Suche
  wird sie in Hub-UTC umgerechnet. Markierungen speichern weiter UTC.

### 5.7 Markierungen und Aufnahme bei Live-Markierung

- `bookmarks.json` erhält Schema-Version 2: jedes Lesezeichen bekommt
  `source` (fehlt = `local`), bestehende Daten werden beim Laden migriert.
  Suche/Prune/Liste bleiben kompatibel.
- Aufbewahrung braucht die ältesten Aufnahmen der Quelle. Der Hub-Dienst kann
  sie nicht selbst abfragen; wie heute fragt der Browser eines Bedieners die
  ältesten Aufnahmen über den Proxy ab und schickt sie an das Prune-CGI – mit
  `source` im Auftrag. Für externe Quellen gilt dieselbe Regel oder eine
  konservative Ersatzregel, wenn die Quelle keinen Speicherstatus liefert; die
  genaue Regel kommt in ein ADR.
- Markierung setzen braucht die angezeigte Bildzeit der aktiven Kachel
  (Stream-Uhr der Quelle plus Medienzeit). Das bleibt im Browser.
- Aufnahme bei Live-Markierung: Die App legt auf der fernen Kamera dieselben
  „Micro VMS marker“-Aktionsregeln an wie lokal, über den Admin-Proxy. Ohne
  Admin-Rechte auf der fernen Kamera bleibt nur die Markierung; die Einstellung
  erklärt das. Virtuelle Eingänge und Regelnamen bleiben pro Kamera getrennt;
  eine Regel auf einer Kamera betrifft nie eine andere.

## 6. Sicherheit und Datenschutz

- **Keine Geheimnisse im Browser:** Passwörter gehen nur vom Admin-Formular
  zum Hub-Dienst (gleiche Origin, HTTPS empfohlen), erscheinen nie in
  Antworten, DOM-Attributen, URLs oder Logs. Fehlermeldungen werden redigiert.
- **TLS:** Standard ist HTTPS mit Zertifikatsprüfung. Für die typischen
  selbstsignierten Axis-Zertifikate wird beim Hinzufügen der SHA-256-Fingerabdruck
  gespeichert und angezeigt („Vertrauen bei Änderung bestätigen“). HTTP nur mit
  ausdrücklicher Warnung und nur für Kameras im vertrauenswürdigen Netz.
- **Kein offener Proxy:** Nur Whitelist-Operationen, feste Hosts aus der
  Quellenliste, keine Benutzer-URLs, keine Redirects, Größen- und Zeitlimits,
  getrennte Verbindungslimits. Ein Betrachter darf keine schreibenden
  Operationen auslösen; die Rolle wird im Dienst aus `USER_GROUPS` geprüft.
- **CSRF und Origin:** Schreibende CGIs verlangen weiter
  `X-Requested-With: microvms`; der Browser spricht nur die Hub-Origin an.
- **Netz:** Der Hub braucht ausgehenden Zugriff auf die Ports der Kameras
  (typisch 80/443, Video über die WebSocket-Sitzung derselben Kamera). Keine
  ausgehenden Verbindungen zu Dritt-Orten, keine Cloud.
- **Datenschutz:** Wer die Hub-Oberfläche öffnen darf, sieht alle Quellen.
  Wenn Kameras unterschiedliche Zielgruppen haben, braucht es die optionale
  Gruppenfreigabe pro Quelle (Datenmodell vorbereiten, Umsetzung nur bei Bedarf).
- **Ressourcen:** CPU/RAM/Load des Hubs liegen im Diagnose-Schema; bei zu vielen
  Streams wird eine Kachel mit Hinweis abgelehnt, statt den Hub oder die lokale
  Kamerafunktion zu blockieren.

## 7. Fehlerverhalten und Anzeige

| Situation | Verhalten |
|---|---|
| Quelle nicht erreichbar | Kachel behält letzten Zustand mit „Quelle nicht erreichbar“, Backoff (z. B. 5 s → 15 s → 60 s), andere Kacheln laufen weiter. |
| Falsches Passwort/Rechte | Kein Retry-Sturm; Status in Quellenliste und Kachel, Admin kann Zugangsdaten korrigieren. |
| Zertifikat geändert | Verbindung blockiert, Fingerabdruck-Vergleich in der UI, Admin muss neu bestätigen. |
| Quelle ohne Archiv/PTZ/Audio | Schaltflächen aus oder deaktiviert mit Tooltip „Von dieser Quelle nicht unterstützt“; Timeline-Spur leer mit Hinweis. |
| Uhrversatz groß | Warnung in Quellenliste/Kachel; Wiedergabe nutzt gemessenen Versatz, keine stille Korrektur der fernen Uhr. |
| Stream-Limit erreicht | Neue Kachel zeigt „Zu viele Streams“, bestehende bleiben unangetastet. |
| Hub-Neustart/App-Update | Quellen und Markierungen bleiben in `localdata`; laufende Streams werden sauber abgebaut und bei Bedarf neu aufgebaut. |

## 8. Etappen

### Etappe 0: Machbarkeit und ADR (zuerst, blockiert 3)

- Zwei Axis-Kameras (verschiedene Generationen/Firmware) mit dem Hub verbinden.
- Medienweg prüfen: WebSocket-Upgrade über den lokalen Webserver oder eigener
  Port/Transport; Live und Wiedergabe über den Hub; Export-Streaming ohne
  RAM-Puffer; Abbruch schließt Upstream.
- Last messen: Hub-CPU/RAM/Load und Kamera-Last bei 1/2/6 gleichzeitigen
  Strömen; Grenzen festlegen.
- TLS mit selbstsigniertem Zertifikat, HTTP-Fallback, Auth-Verhalten (Basic/
  Digest/Token) und Uhrversatz prüfen.
- Ergebnis als ADR festhalten; erst danach mit Etappe 1/2 starten.

### Etappe 1: Quellen-Abstraktion im Browser

- Alle festen `fetch('/axis-cgi/...')`, Stream- und Markierungszugriffe über
  eine Fassade führen; `local` als einzige Quelle.
- Keine sichtbare Änderung; bestehende Tests bleiben grün, neue Tests für die
  Fassade.
- Zustände intern auf `sourceId` vorbereiten, ohne UI zu ändern.

### Etappe 2: Hub-Dienst – Quellen, Secrets, Proxy

- `sources.json`/Secret-Speicher mit atomarem Schreiben, Grenzen und
  kaputte-Datei-Verhalten wie bei Markierungen; Host-Tests in `tests/service`.
- `sources.cgi`/`sources-edit.cgi` mit Rechteprüfung und CSRF; Anlegen, Testen,
  Bearbeiten, Löschen; Zertifikats-Fingerabdruck.
- VAPIX-Proxy mit Operations-Whitelist, Auth, Timeouts, Größenlimits,
  Backoff, Capability-Erkennung und Uhrversatzmessung.
- Nebenläufigkeit im Dienst (Worker/Verbindungslimits) so weit, wie Proxy und
  Streams sie brauchen.
- Test-UI für Admins in den Einstellungen: Quelle hinzufügen, Verbindung
  testen, Status/Fehler sehen, löschen; keine Passwörter zurück.
- Markierungsspeicher um `source` erweitern (Migration, Tests).

### Etappe 3: Streams und Medien über den Hub

- Gewählten Medienweg aus Etappe 0 umsetzen: Live, Wiedergabe, Audio (AAC/G.711
  wie lokal), Schnappschuss.
- Kachel-Start über die Fassade, Fehler/Retry pro Quelle, Stream-Limit,
  Diagnose der Hub-Last.
- Kameratest: Live/Archiv/Pause/±30 s/Audio/Schnappschuss von zwei Quellen
  gleichzeitig, Netz trennen, Hub neu starten.

### Etappe 4: Funktionen pro Quelle

- Timeline und Archiv pro Quelle: Aufnahmen listen, Kanalzuordnung (ADR 0005)
  auf der fernen Kamera, Uhrversatz, Lücken, gemeinsame Zeit.
- Export pro Quelle über den Proxy/Medienweg, Fortschritt/Abbruch, Dateiname
  mit Quellenname; gemischte Auswahl über Quellen.
- PTZ/Sitzung, Rechte und Presets pro Quelle; Audio pro Kachel; Markierungen
  setzen/suchen/springen/prune mit Quellenname; optional Aufnahme-Regel auf
  ferner Kamera.
- Feature-Matrix und sichtbare Degradierung; Tests mit gemockter Fernquelle.

### Etappe 5: Mehrquellen-Bedienung und Konfiguration

- Kachelmenü: Quelle und Kanal wählen; Quellenname in Kachel, Timeline und
  Suche; Quellenübersicht mit Online-Status.
- Konfigurations-Export/Import (verschlüsselt, eigener Plan): Quellen inkl.
  Zugangsdaten optional, nie im Klartext; Roundtrip/Import auf anderem Hub.
- Optional: Gruppenfreigabe pro Quelle, Quellen umbenennen/sortieren.

### Etappe 6: Kameratest und Abnahme

- Checkliste: lokale Kamera unverändert; zwei externe Kameras
  unterschiedlicher Generation; falsche Zugangsdaten; Zertifikatswechsel;
  Netzwerkausfall einzelner Quelle; Uhrversatz; 6 Streams; Export groß/klein;
  PTZ/Rechte; Markierungen inkl. Aufnahme-Regel; Hub-Neustart/App-Update;
  anonymes Betrachten und Betrachter-Rechte; keine Geheimnisse in Antworten,
  DOM, Logs.

## 9. Tests

- `node --test tests/app.test.cjs`: Quellen-Fassade, gemischte Kacheln,
  Timeline/Uhrversatz, Export über Quellen, Markierungen mit `sourceId`,
  Fehler-/Degradierungsanzeige, lokale Regressionen unverändert.
- `make -C tests/service`: Quellen-/Secret-Speicher (atomar, Grenzen, kaputte
  Datei, keine Geheimnisse in Ausgaben), Markierungsmigration, Operations-
  Whitelist, Rechteprüfung, URL-Validierung, Redaktion von Fehlermeldungen.
- Integrationstest mit einem Mock-Fernserver (VAPIX-Antworten, Auth-Fehler,
  TLS-Fehler, Uhrversatz, Stream-Abbruch) ohne echte Kamera.
- Kameratest auf echten Kameras wie in Etappe 6; Lastwerte dokumentieren.

## 10. Risiken

- **Medienweg über ACAP:** FastCGI kann kein WebSocket; ob der lokale Webserver
  oder ein eigener Port den Upgrade zulässt, ist offen und entscheidet den
  Aufwand. Deshalb zuerst Etappe 0.
- **Ressourcen des Hubs:** Eine Kamera als Gateway für mehrere Ströme und
  Exporte kann an CPU/RAM/Load an Grenzen stoßen; harte Limits und ehrliche
  Fehlermeldungen sind Pflicht.
- **Sicherheit der Zugangsdaten:** Der Dienst muss Passwörter für den Betrieb
  entschlüsseln können; ohne Hardware-Schlüsselspeicher in ACAP bleibt
  Dateischutz (`0600`, Verzeichnis `0700`, kein Zugriff über CGI) die Grenze.
  Das muss in README/ADR klar stehen, ebenso der verschlüsselte Export.
- **TLS-Vielfalt:** Selbstsignierte Zertifikate, HTTP-Kameras, wechselnde
  Zertifikate und Firmware-Unterschiede bei Auth/Token sind häufige
  Fehlerquellen; die UI muss sie verständlich erklären.
- **Zeitversatz:** Falsch gemessene Uhren verschieben Wiedergabe und
  Markierungen; Messung, Anzeige und Warnschwelle sind Teil des Tests.
- **Komplexität im Browser:** `app.js` ist heute groß und kanalzentriert; die
  Quellen-Fassade muss vor der UI-Erweiterung sauber eingezogen werden, sonst
  wächst die Verflechtung. Keine Funktion darf dabei still ihr Verhalten
  ändern.
- **Fremde Firmware:** Externe Kameras können älter oder anders konfiguriert
  sein (Kanäle, View Areas, Codecs, Speicher). Die Feature-Matrix und
  konservative Kanalzuordnung (ADR 0005) bleiben nötig.
