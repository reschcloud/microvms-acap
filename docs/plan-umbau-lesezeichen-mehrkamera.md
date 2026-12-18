# Plan: Umbau – Kamera-Dienst, Lesezeichen, Mindestversion, Mehrkamera

**Status:** Etappen 0–3 umgesetzt (2026-12-17), siehe ADR 0032–0035. Etappe 4
(verschlüsselter Export) und Etappe 5 (Mehrkamera, siehe
[`plan-externe-kameras.md`](plan-externe-kameras.md)) werden in einem eigenen
Plan weitergeführt.

**Ergebnis Etappe 0** (AXIS Q2101-TE, AXIS OS 12.11.77, ohne SD/NAS):

- FastCGI über `httpConfig` funktioniert; der Webserver prüft die Rolle pro CGI
  (Betrachter 401 auf `operator`-CGI, anonym 401). `REMOTE_USER`/`USER_GROUPS`
  kommen an. `localdata` ist beschreibbar und übersteht App-Updates.
- Virtuellen Eingang auslösen darf ein Operator; Aktionsregeln lesen/ändern nur
  ein Admin. Regel „virtueller Eingang → `fixed.recording.storage`“ lässt sich
  anlegen; ob tatsächlich aufgenommen wird, ist mangels Speicher ungeprüft.
- Keines der v0.15.1-Pakete installiert auf 12.11.77: `_all` verlangt
  12.11.147+, `_os11` scheitert an Embedded Development 2.18 < 3.0, `_os9` am
  Shell-Hauptprogramm (`elflibcheck`). Ein mit Native SDK 1.15 gebautes Paket
  läuft. Daher: ein Paket je Architektur mit SDK 1.15 (ADR 0033) statt
  `_all` + `_os11`.
- Abweichungen vom Plan: Aufräumen erledigt der Browser eines Bedieners (der
  Dienst hat keine VAPIX-Zugangsdaten); Begriff in der UI „Markierung“.

**Grundlage:** `docs/backlog.md`, ADR 0001 (Browser-only), ADR 0011
(Aufnahmen gehören AXIS OS), ADR 0019/0031 (Legacy-Pakete), ADR 0002 (absolute
Zeit und Kamera-Uhr), ADR 0025 (anonymes Betrachten), ADR 0030 (Archiv folgt dem
Speicher).

## 1. Ziel

Der Umbau hat vier Stränge:

1. **Kamera-Rahmen öffnen:** Die App darf eigene Daten auf der Kamera ablegen und
   Aufgaben auf der Kamera ausführen. Die Aussage „nichts auf der Kamera
   speichern/ausführen“ entfällt als Leitplanke.
2. **Legacy-Rückbau:** Keine Unterstützung für AXIS OS 8/9 mehr; die App setzt
   eine noch festzulegende Mindestversion (AXIS OS 10 oder 11) voraus.
3. **Lesezeichen:** Zeitpunkt mit optionalem Text anlegen, in Live und Archiv
   unterschiedlich bedienen, auf der Kamera speichern, nach der
   Speicher-Aufbewahrungsfrist aufräumen, suchen und vor-/zurückspringen. Ein
   Lesezeichen in Live startet sofort eine manuelle Aufzeichnung, die nach einem
   einstellbaren Zeitraum endet.
4. **Perspektive Mehrkamera:** Weitere Kameras sollen sich wie die lokale Kamera
   nutzen lassen. Die App-Konfiguration wird verschlüsselt exportier- und
   importierbar.

Nicht zu verwechseln mit dem bestehenden „Lesezeichen“-Begriff im Browser
(Bookmarks der Weboberfläche). Die neuen Lesezeichen sind Zeitmarken in der
Aufzeichnung.

## 2. Leitentscheidungen und offene Punkte

### 2.1 Empfohlene Leitentscheidungen

| Thema | Empfehlung |
|---|---|
| Mindestversion | **AXIS OS 12.11** oder **11.11** (siehe 2.2). Nur 12.11 vereinfacht den Build wirklich: dann bleibt allein `_all`, `build-legacy.sh`/`Dockerfile.legacy`/`legacy/` entfallen. Bei 11.11 entfällt nur `_os9` (Gate 2.12, AXIS OS 9.70–11.10, ADR 0031); die SDK-3.1-Pipeline bleibt für `_os11` bestehen. Bei 10.12/11.0 ändert sich an der Matrix nichts, weil `_os9` diese Versionen schon abdeckt. |
| Kamera-Ablage | App-eigenes `localdata`-Verzeichnis mit atomaren JSON-Dateien; Zugriff über einen kleinen Dienst auf der Kamera (FastCGI über den vorhandenen Apache oder Reverse Proxy). Keine Direktschreibzugriffe auf die SD-Karte. Alternative ohne Binary in Etappe 0 prüfen: app-eigene Parameter (`paramConfig`), Grenze ist die Größe. |
| Rechte | Über getrennte `httpConfig`-Einträge statt im Dienst: Lesen mit `access: "viewer"`, Schreiben mit `access: "operator"`. Der Kamera-Apache prüft, die App muss keine Benutzer auswerten (passt zu ADR 0025). |
| Aufbewahrung | Ein Lesezeichen wird gelöscht, wenn es älter ist als die älteste vorhandene Aufnahme seines Kanals – und nur, wenn alle beteiligten Datenträger `ok` melden. Das deckt `cleanupmaxage`, FIFO bei voller Karte, mehrere Datenträger und NAS ab, ohne `cleanuppolicy` auszuwerten. Ohne Aufnahmen oder bei unbekanntem Speicher wird nichts gelöscht. |
| Lesezeichen-Modell | Ein Lesezeichen gehört zu einem Kanal (aktive Kachel) und hat UTC-Zeitpunkt, optionalen Text, Ersteller/Zeit der Anlage, ID. Zeitbezug ist die Kamera-Uhr (ADR 0002). |
| Manuelle Aufzeichnung | Bevorzugt über einen **virtuellen Eingang** (`virtualinput.cgi`) und eine von der App angelegte **Aktionsregel** „Video aufzeichnen“ mit Vorpuffer und fester Nachlaufzeit. Die Kamera beendet die Aufnahme selbst; kein App-Timer, kein Risiko, fremde Aufnahmen zu stoppen, überlebt Browser- und App-Neustart. `record.cgi` (in AXIS OS 13 entfernt) nur als dokumentierter Fallback oder gar nicht. Ersetzt den Aufnahme-Teil von ADR 0011. |
| Live-Lesezeichen | Klick/Taste legt das Lesezeichen am Zeitstempel des **angezeigten Bildes** an (nicht „jetzt“ – sonst um die Stream-Latenz zu spät) und startet die Aufzeichnung; dank Vorpuffer ist auch der Moment vor dem Klick aufgezeichnet. Ein kleines Textfeld erlaubt anschließend die Info. |
| Begriff | In der UI „Markierung“ (DE) / „Marker“ (EN), um Verwechslung mit Browser-Lesezeichen zu vermeiden (README nutzt „Lesezeichen“ bereits so). Im Plan bleibt „Lesezeichen“. |
| Archiv-Lesezeichen | Klick/Taste legt an der Playhead-Zeit einen **Entwurf** an. Der Playhead bleibt verschiebbar, der Entwurf bleibt an seiner Zeit. Erst **Speichern** schreibt das Lesezeichen. |
| Konfigurations-Export | Versionierte JSON-Konfiguration, immer verschlüsselt (AES-GCM, Schlüssel aus Passphrase); kein Klartext-Export. Geheimnisse (Kamera-Zugangsdaten) verlassen die Kamera nur innerhalb dieses verschlüsselten Exports. |
| Mehrkamera | Die Kamera mit der App wird zum Hub: Browser spricht weiter nur mit der eigenen Origin, der Hub vermittelt VAPIX und Streams zu den anderen Kameras. |

### 2.2 Vor der Umsetzung zu klären

1. **Mindestversion:** AXIS OS 12.11 oder 11.11? Bei 12.11 entfällt der ganze
   Legacy-Pfad, und ein Dienst-Binary muss nur gegen ein SDK gebaut werden. Bei
   11.11 bleibt die SDK-3.1-Pipeline für `_os11`; ein C-Dienst müsste dann gegen
   SDK 3.1 und 12.11 je für armv7hf und aarch64 gebaut werden. 10.12/11.0 als
   Untergrenze ändert an den Paketen nichts (das deckt `_os9` schon ab).
2. **Mehrkanal:** Gehört ein Lesezeichen im Mehrkanal-Bild nur zum aktiven Kanal
   oder zur ganzen Kamera/allen sichtbaren Kanälen? Empfehlung: aktiver Kanal;
   die Suche kann kanalübergreifend filtern.
3. **Aufzeichnung:** Nur den aktiven Kanal aufzeichnen oder alle sichtbaren? Was
   passiert, wenn bereits eine manuelle oder Daueraufzeichnung läuft? Soll die
   App dafür die Aufzeichnungskonfiguration der Kamera ändern (Profil
   anlegen/entfernen) oder nur eine kurzlebige Aufnahme starten?
4. **Archiv-Entwurf:** Soll sich der Zeitpunkt des Entwurfs mit dem Playhead
   verschieben, solange nicht gespeichert ist, oder am ursprünglichen Playhead
   stehen bleiben? Empfehlung: stehen bleiben; Verschieben nur durch Verwerfen
   und Neuanlegen.
5. **Export:** Sollen Zugangsdaten der eingebundenen Kameras im verschlüsselten
   Export enthalten sein (Empfehlung: ja, optional pro Kamera), und sollen
   Lesezeichen mit exportiert werden oder nur Einstellungen/Kameras?
6. **Rechte:** Wer darf Lesezeichen sehen/ändern/löschen? Empfehlung: Lesen wie
   Betrachter, Ändern/Löschen wie Operator/Admin; anonyme Betrachter sehen nur,
   was die Kamera anonym erlaubt.
7. **Live ohne Text:** Bleibt ein Live-Lesezeichen bestehen, wenn das Textfeld
   ohne Speichern geschlossen wird? Empfehlung: ja, mit leerem Text.
8. **Mehrkamera:** Hub/Gateway (Empfehlung) oder direkte Browser-Verbindung zu
   jeder Kamera? Wird im eigenen Mehrkamera-Plan entschieden.

## 3. Etappe 0: API- und Machbarkeitsprüfung

Vor Codeänderungen auf einer Zielkamera (AXIS OS 11.11/12.11+) prüfen und im
Plan/ADR festhalten:

- **Eigener HTTP-Endpunkt:** FastCGI- oder Reverse-Proxy-Dienst unter
  `/local/microvms/...` mit derselben Kamera-Anmeldung. Prüfen: Welche
  Umgebungsvariablen/Benutzerinformationen liefert der Dienst? Funktionieren
  getrennte `httpConfig`-Einträge (`viewer` für Lesen, `operator` für
  Schreiben) für FastCGI/Reverse Proxy? Wie verhält sich das im anonymen Modus?
- **Ablage ohne Binary:** Reichen app-eigene Parameter (`paramConfig`,
  `param.cgi`) für Lesezeichen? Größenlimit pro Parameter, Schreibrechte,
  Verhalten bei App-Update. Falls ja, bleibt die App ohne Dienst-Binary und
  architekturunabhängig.
- **Persistentes Schreiben:** `localdata` ist beschreibbar und bleibt bei
  App-Updates erhalten. Kein Schreiben in das Paketverzeichnis, nicht auf die SD,
  nicht in `/tmp` für dauerhafte Daten. Atomar schreiben (temp + rename),
  Dateirechte prüfen.
- **Aufzeichnung starten/stoppen:** VAPIX-Wege vergleichen:
  - **Bevorzugt:** virtueller Eingang (`/axis-cgi/virtualinput/activate.cgi`)
    plus Aktionsregel „Video aufzeichnen“ (Event-API `action1`/`event1`,
    Vorpuffer, feste Nachlaufzeit). Prüfen: Regel einmal anlegen und an
    eigenem Namen wiedererkennen, Dauer ändern, Verhalten bei erneutem
    Auslösen während laufender Aufnahme, Kanal pro Regel, Rechte (Operator?).
  - `/axis-cgi/record/record.cgi` + `/axis-cgi/record/stop.cgi`: einfach, aber in
    AXIS OS 13 entfernt und bereits abgekündigt.
  - `/axis-cgi/record/continuous/addconfiguration.cgi` +
    `/removeconfiguration.cgi`: nicht abgekündigt, ändert aber die
    Aufzeichnungskonfiguration der Kamera.
  - Event/Action- oder Recording-Group-API: zukunftssicher, aber mehr Aufwand
    und Rechtefragen.
  - Ergebnis: Adapter mit Capability-Erkennung, bevorzugt nicht abgekündigter
    Weg; Fallback dokumentieren. Auf keinen Fall eine bestehende Aufnahme
    stoppen, die nicht von der App gestartet wurde.
- **Aufbewahrung:** `disks/list.cgi` liefert `cleanuppolicy` und
  `cleanupmaxage`; Verhalten bei `none`, `0`, mehreren Datenträgern, NAS ohne
  SD-Karte und fehlenden Rechten dokumentieren.
- **Aufzeichnungsliste:** Prüfen, ob laufende manuelle Aufnahmen in
  `record/list.cgi` sofort mit ID/Status erscheinen und ob die Aufnahme nach dem
  Stoppen wie gewohnt in Timeline/Export auftaucht.
- **Streaming/Proxy:** Für die Mehrkamera-Perspektive prüfen, ob der Hub
  RTSP-over-WebSocket und VAPIX-Aufrufe zu einer zweiten Kamera vermitteln kann
  (TLS, Digest/Basic, Zertifikate, CORS, Last).

## 4. Etappe 1: Kamera-Rahmen, Legacy-Rückbau, Mindestversion

### 4.1 Dokumentation und ADRs

- Neues ADR (z. B. 0032) **„Allow app-owned state and scheduled actions on the
  camera“**: löst die Teile von ADR 0001/0011 ab, die eigene Speicherung und
  Prozesse ausschließen. Der Browser bleibt die Oberfläche; der Kamera-Dienst
  ergänzt sie um lokale Ablage. ADR 0011 legt ausdrücklich fest, dass die App
  keine Aufnahmen anlegt; dieser Teil wird mit einem eigenen ADR (Aufnahme per
  virtuellem Eingang und Aktionsregel) ausdrücklich ersetzt.
- AGENTS.md: Regel „app/microvms POSIX sh with builtins only“ anpassen, falls
  ein Dienst-Binary dazukommt.
- Neues ADR (z. B. 0033) **„Minimum AXIS OS and package matrix“**: ersetzt
  ADR 0019/0031 für die unterstützten Pakete. Alte ADRs nur als superseded
  markieren, nicht umschreiben.
- README, AGENTS, `docs/backlog.md`, Release Notes und Kameratest anpassen:
  Aussagen „Die App speichert keine eigenen Daten auf der Kamera“,
  „kein eigener Server/Dienst“ und die Legacy-Paketauswahl entfernen bzw.
  präzisieren.
- `REUSE.toml`/Lizenzhinweise prüfen, wenn neue C- oder Hilfsdateien
  hinzukommen.

### 4.2 Build und Pakete

- Paketmatrix nach Entscheidung aus 2.2 reduzieren:
  - Bei Mindestversion 11.11: `_all` (12.11+) und `_os11` (11.11–12.10);
    `_os9`/ACAP-2 entfällt.
  - Bei Mindestversion 10.12/11.0: zusätzlich ein Paket mit passendem
    `REQEMBDEVVERSION` für die 10er/11er-Runtime; 9.x und 8.x werden nicht mehr
    unterstützt.
- `build-legacy.sh`, `Dockerfile.legacy`, `legacy/` nur behalten, soweit das
  `_os11`-Paket sie braucht; andernfalls entfernen. Release-Workflow,
  `scripts/release.sh`, Release-Notes-Tabelle und README-Paketliste anpassen.
- Wenn der Kamera-Dienst als kompiliertes Binary gebaut wird, ist
  `architecture: "all"` nicht mehr möglich: getrennte Builds für `armv7hf` und
  `aarch64`, Dockerfile(s) entsprechend erweitern, Manifest/Version-Cache
  weiterhin beachten. Bleibt `_os11`, muss das Binary zusätzlich mit SDK 3.1
  gebaut werden (der No-op-`legacy/Makefile` wird dann echt).
- Tests für den Build-Aufruf und die Paketmatrix aktualisieren.

## 5. Etappe 2: Kamera-Dienst und Lesezeichen-Speicher

### 5.1 Bausteine

- **Kleiner Hintergrunddienst** auf der Kamera (FastCGI/Reverse Proxy), der
  - Lesezeichen liest/schreibt,
  - die Aufbewahrungsfrist prüft und abgelaufene Einträge löscht,
  - manuelle Aufzeichnungen mit Frist startet/stoppt und den Zustand nach einem
    Neustart wiederherstellt,
  - später als Gateway für weitere Kameras dient.
- Der bestehende Shell-Prozess `app/microvms` bleibt vorerst für den
  Running-Status und `stats.json` erhalten; ob er in den Dienst integriert wird,
  entscheidet Etappe 0 (Ziel: ein Prozess, der auch bei App-Neustart aufräumt).
- **Ablage:** `localdata/bookmarks.json` (Schema versioniert, z. B.
  `{"version":1,"bookmarks":[...]}`), atomar schreiben, begrenzte Textlänge
  (z. B. 500–2000 Zeichen), Obergrenze für Anzahl/Größe, Schutz vor
  ungültigem JSON. Schreiben nur bei Änderungen, nicht im Polling.

### 5.2 Datenmodell Lesezeichen

```json
{
  "id": "uuid",
  "sourceId": "local",
  "channel": 1,
  "time": 1790000000000,
  "text": "optionaler Text",
  "createdAt": 1790000000100,
  "updatedAt": 1790000000100,
  "createdBy": "optional Benutzername",
  "recording": {
    "recordingId": "optional",
    "startedAt": 1790000000000,
    "stopAt": 1790000300000
  }
}
```

- `time` ist Kamera-UTC in Millisekunden; Anzeige in Browser-Zeitzone.
- `sourceId` ist für die spätere Mehrkamera vorbereitet (`local` ist die Kamera,
  auf der die App läuft).
- `text` ist optional; leere Info ist erlaubt.
- Lesezeichen sind unabhängig von einer konkreten Aufnahme-ID, weil die
  Timeline Aufnahmen später neu laden/neu zuschneiden kann. Optional kann die
  beim Anlegen laufende Aufnahme als Hinweis gespeichert werden.

### 5.3 HTTP-API (gleiche Origin, Kamera-Anmeldung)

Vorschlag, endgültige Pfade nach Etappe 0:

| Methode | Pfad | Zweck |
|---|---|---|
| `GET` | `/local/microvms/api/bookmarks` | Liste (optional Filter `from`, `to`, `channel`, `q`) |
| `POST` | `/local/microvms/api/bookmarks` | Anlegen; bei Live-Lesezeichen optional Aufzeichnung mit `recordSeconds` starten |
| `PATCH` | `/local/microvms/api/bookmarks/<id>` | Text ändern |
| `DELETE` | `/local/microvms/api/bookmarks/<id>` | Löschen |
| `GET` | `/local/microvms/api/bookmarks/recording` | Laufende App-Aufzeichnungen/Fristen (oder Teil der Liste) |
| `GET` | `/local/microvms/api/config` / `POST` | Konfiguration lesen/importieren (Etappe 4) |

- Schreibende Aufrufe nur mit ausreichenden Rechten; Lesen gemäß
  Kamera-Rechten/anonymem Modus. Fehler als JSON mit Code, die UI zeigt eine
  verständliche Meldung.
- Mehrere Browser-Tabs: Schreiben ist serverseitig serialisiert; nach einer
  Änderung aktualisiert die Seite die Liste. Im sichtbaren Tab regelmäßig
  (z. B. alle 30 s) lesen, um Änderungen anderer Nutzer zu sehen.
- Kein `localStorage` als Wahrheit für Lesezeichen; nur UI-Präferenzen bleiben
  im Browser.

### 5.4 Aufbewahrung und Löschen

- Beim Lesen/Schreiben und zusätzlich periodisch (z. B. stündlich) abgelaufene
  Lesezeichen entfernen; kein häufiges Schreiben, wenn nichts abgelaufen ist.
- Regel: Ein Lesezeichen ist abgelaufen, wenn sein Zeitpunkt vor dem Beginn der
  ältesten vorhandenen Aufnahme seines Kanals liegt (`record/list.cgi`). Damit
  folgen Lesezeichen automatisch `cleanupmaxage`, FIFO bei voller Karte,
  mehreren Datenträgern und NAS – ohne `cleanuppolicy` auswerten zu müssen.
  (Nebenbei: `cleanupmaxage` wirkt nach bisherigem Verständnis unabhängig von
  `cleanuppolicy`; in Etappe 0 bestätigen.)
- Schutz: Nur löschen, wenn alle Datenträger `ok` melden und der Kanal
  mindestens eine Aufnahme hat. Ein Kanal ganz ohne Aufnahmen löscht nichts.
- Fällt die SD-Karte aus oder ist sie nicht lesbar, werden Lesezeichen **nicht**
  sofort gelöscht; die UI kann den Status anzeigen (z. B. „Aufbewahrung
  unbekannt“). Wird die Karte später wieder erkannt, greift die Frist erneut.
- Lesezeichen werden nicht auf die SD-Karte geschrieben. Die SD bleibt allein
  AXIS OS für Aufnahmen vorbehalten (Formatierung, Verschlüsselung, Sperren,
  Cleanup).

## 6. Etappe 3: Lesezeichen-Bedienung und manuelle Aufzeichnung

### 6.1 Bedienung

- **Anlegen:**
  - **Live:** Schaltfläche „Lesezeichen“ in den Wiedergabebedienungen oder
    Taste `B` (nicht in Eingabefeldern) legt am Zeitstempel des angezeigten
    Bildes sofort ein Lesezeichen an und startet die manuelle Aufzeichnung für den
    aktiven Kanal. Ein kleines Feld direkt am Lesezeichen erlaubt den optionalen
    Text; **Speichern** aktualisiert den Text, Schließen ohne Speichern lässt das
    Lesezeichen mit leerem Text bestehen (zu klären, siehe 2.2).
  - **Archiv:** Schaltfläche/Taste legt an der Playhead-Zeit einen Entwurf an;
    am Playhead erscheint eine Info-Karte mit Textfeld (optional) und
    **Speichern** / **Verwerfen**. Der Playhead bleibt währenddessen per Timeline,
    Tastatur und Transport verschiebbar; der Entwurf behält seinen Zeitpunkt.
    Erst **Speichern** schreibt ihn auf die Kamera. Esc/Verwerfen verwirft den
    Entwurf; ein offener Entwurf darf andere Kürzel nicht blockieren.
- **Timeline:** Lesezeichen als eigene Markierung (z. B. Fähnchen/Symbol am
  Zeitpunkt, nicht mit Aufnahme-/Ereignisfarben verwechselbar) auf der
  Kanalspur bzw. am Zeitlineal. Tooltip mit Zeit und Text, Klick öffnet
  Bearbeiten/Löschen; bei dicht liegenden Lesezeichen Mindesttrefferfläche oder
  Zusammenfassung.
- **Suche:** Schaltfläche „Lesezeichen suchen“ öffnet ein Suchfeld mit
  Ergebnisliste (Zeit, Datum, Kanal, Text). Groß-/Kleinschreibung ignorieren,
  optional Datums-/Kanal-Filter. Klick springt zum Zeitpunkt (Live → Archiv,
  wenn nötig) und zeigt das Lesezeichen; Ergebnisliste bleibt per Tastatur
  bedienbar.
- **Vor/Zurück:** Zwei neue Schaltflächen in den Play-Controls springen zum
  nächsten bzw. vorherigen Lesezeichen relativ zum Playhead (über alle
  sichtbaren/gefilterten Kanäle; Sortierung nach Zeit). Am Rand deaktiviert mit
  Tooltip. Nur Schaltflächen, kein eigenes Kürzel: `Shift+←/→` kollidiert mit
  Frame-Schritt/PTZ (`resolveShortcut` prüft Shift nicht), `[`/`]` brauchen auf
  deutscher Tastatur AltGr und werden als Ctrl+Alt verworfen. Einziges neues
  Kürzel ist `B` (Ziel: weniger Kürzel).
- **Hilfe/README/i18n:** Neue Texte in DE und EN, Tastaturtabelle, Tooltips,
  Kameratest-Checkliste. Darstellung nach ADR 0023 (eine Schriftgröße, Tokens
  für beide Themes, keine Fremdressourcen).

### 6.2 Manuelle Aufzeichnung nach Live-Lesezeichen

- Einstellung in den Einstellungen: Dauer z. B. **1–240 Minuten**, Standard
  **5 Minuten**; Wert wird mit dem Live-Lesezeichen an den Dienst übergeben und
  dort gespeichert.
- Ablauf: Die App legt pro Kanal einmal eine eigene, am Namen erkennbare
  Aktionsregel an (virtueller Eingang → „Video aufzeichnen“, Vorpuffer z. B.
  10 s, Nachlaufzeit = eingestellte Dauer). Ein Live-Lesezeichen löst den
  virtuellen Eingang aus; die Kamera beendet die Aufnahme selbst. Ändert sich
  die Dauer, passt die App die eigene Regel an. Fremde Regeln und Aufnahmen
  fasst sie nie an.
- Mehrere Live-Lesezeichen während einer laufenden App-Aufzeichnung: erneutes
  Auslösen verlängert die Aufnahme nach dem Verhalten der Aktionsregel (in
  Etappe 0 prüfen und dokumentieren). Laufende
  Aufnahme in der Kachel weiterhin über den roten Punkt sichtbar machen;
  Fehler (keine Rechte, kein Speicher, Aufzeichnung nicht möglich) als Hinweis,
  das Lesezeichen bleibt gespeichert.
- Nach App-/Kameraneustart: nichts zu tun, die Kamera führt die Regel selbst
  aus. Nur der Fallback über `record.cgi` bräuchte einen Timer im Dienst.
- Kameratest: Aufnahme in Timeline/Export sichtbar, Ende nach Frist, Verhalten
  bei Browser-Schließen und Kameraneustart.

## 7. Etappe 4: Konfiguration und verschlüsselter Export

### 7.1 Konfiguration

- Versioniertes JSON-Schema für app-eigene Konfiguration, z. B.:
  - UI-/Darstellungspräferenzen (Theme, Sprache, Layoutvorgaben),
  - Aufnahmedauer nach Live-Lesezeichen,
  - Kameras/Quellen (lokale Kamera + später weitere),
  - pro Kamera/Quelle erlaubte Funktionen und Anzeigenamen.
- Lesezeichen bleiben getrennte Daten (Kamera-Ablage), nicht Teil der
  Konfiguration; ein optionaler Export von Lesezeichen wäre eine eigene
  Entscheidung.
- Zugangsdaten für weitere Kameras gehören nicht in `localStorage`, sondern in
  den Kamera-Dienst (geschützt in `localdata`, nicht im Klartext an den Browser
  zurück). Der Export enthält sie nur verschlüsselt und optional.

### 7.2 Verschlüsselter Export/Import

- Format: JSON-Hülle mit Kennung/Version, KDF-Parametern (Salz, Iterationen),
  AES-256-GCM mit zufälligem IV und authentifiziertem Chiffrat; z. B.
  `microvms-config`/`version:1`. Passphrase wird nie gespeichert oder geloggt.
- Empfehlung: Verschlüsselung im Kamera-Dienst durchführen, damit Geheimnisse
  nie im Browser im Klartext liegen; der Browser sendet die Passphrase nur über
  dieselbe Origin (HTTPS) und erhält die fertige Datei. Alternativ
  Browser-WebCrypto, wenn der Export keine Geheimnisse enthält – dann muss die
  Entscheidung in 2.2 geklärt sein.
- **HTTPS ist Voraussetzung:** WebCrypto (`crypto.subtle`) gibt es nur im
  sicheren Kontext, und eine Passphrase über HTTP ginge im Klartext übers Netz.
  Über HTTP sind Export und Import deaktiviert, mit Hinweis.
- Import: Datei auswählen, Passphrase, Entschlüsselung und Schema-Validierung,
  Vorschau (welche Kameras/Einstellungen), erst dann atomar übernehmen;
  Fehler bei falscher Passphrase oder ungültigem Format ohne Teilimport.
- Export über die Einstellungen; Dateiname z. B. `<host>_microvms-config_<datum>.json.enc`.
  Kein unverschlüsselter Export als „Fallback“.
- Tests: Roundtrip, falsche Passphrase, manipulierte Daten, Schema-Version,
  keine Passphrase in Logs/DOM.

## 8. Etappe 5: Mehrkamera (Perspektive)

Dieser Abschnitt ist die Kurzfassung der Perspektive; der ausgearbeitete Plan
für die Einbindung externer Kameras steht in
[`plan-externe-kameras.md`](plan-externe-kameras.md).

### 8.1 Architektur

- Die Kamera mit der installierten App ist der **Hub**. Der Browser spricht
  weiterhin nur mit der lokalen Origin; der Hub-Dienst vermittelt:
  - VAPIX-Aufrufe (Kanäle, Streamprofile, Aufnahmen, Export, PTZ, Festplatten,
    Uhrzeit, Aufzeichnung) an die jeweilige Kamera,
  - RTSP-over-WebSocket/Medienströme (Proxy oder direkte Quelle mit
    dokumentierter Einschränkung),
  - Authentifizierung und TLS-Prüfung pro Quelle; Zugangsdaten bleiben im Hub.
- Neue Quellenbeschreibung: `id`, Anzeigename, Basis-URL, TLS-Optionen,
  Zugangsdaten-Referenz, Modell/Firmware, Kanäle, Capabilities, Uhrzeit-Versatz.
- Refactoring in der App: alle Kamera-Aufrufe laufen über eine
  Quellen-/API-Abstraktion statt fest über `fetch('/axis-cgi/...')`. Die lokale
  Kamera ist Quelle `local` mit dem bisherigen Verhalten. Zustand, Timeline,
  Export, PTZ, Audio, Schnappschuss und Lesezeichen werden pro Quelle getrennt
  gehalten; die gemeinsame Zeit bleibt für die sichtbaren Kacheln synchron,
  Uhrzeit-Versatz und Zeitzone werden pro Quelle gemessen.
- Lesezeichen für weitere Kameras: im Hub speichern (`sourceId`), Aufbewahrung
  pro Quelle aus deren Speicherstatus oder ersatzweise Hub-Regel; falls eine
  ferne Kamera selbst Micro VMS mit Lesezeichen-API hat, kann optional dorthin
  geschrieben werden. Die genaue Regel gehört in ein ADR.

### 8.2 Etappen innerhalb der Perspektive

1. **Quellen-Abstraktion:** Lokale Kamera als einzige Quelle, Verhalten
   unverändert; Tests bleiben grün.
2. **Gateway-Grundlagen:** Konfiguration/Secret-Speicher, VAPIX-Proxy,
   Capability-Erkennung, Fehleranzeige pro Quelle.
3. **Streams/Medien:** WebSocket-/Stream-Proxy oder direkte Anbindung prüfen;
   Lastgrenzen des Hubs dokumentieren (Anzahl Streams, CPU/RAM).
4. **Funktionen:** Live/Archiv/Timeline/Export/PTZ/Audio/Schnappschuss/
   Lesezeichen pro Quelle; Feature-Matrix und klare Degradierung, wenn eine
   ferne Kamera etwas nicht kann.
5. **Mehrkamera-UI:** Kacheln/Quellen hinzufügen, entfernen, umbenennen;
   Konfigurations-Export/Import; Rechte und Datenschutz (wer darf welche
   Kamera sehen).
6. **Kameratest:** Mindestens zwei Axis-Kameras unterschiedlicher Generation,
   Netzwerkfehler, falsche Zugangsdaten, TLS, Last, Neustart.

## 9. Tests, Releases, Risiken

### 9.1 Tests

- `node --test tests/app.test.cjs` (Node 22, ohne npm): Mocks für
  Lesezeichen-API, Aufzeichnungsstart/-stopp mit Frist, Aufbewahrungsberechnung,
  Zeit-/Kanalzuordnung, Konfigurationsverschlüsselung (Roundtrip/Fehler),
  Quellen-Abstraktion.
- Shell-/Build-Tests: `sh -n`, `shellcheck`, neue Build-/Paketmatrix,
  `reuse lint`.
- Kamera-Dienst: eigene Tests (Speichern, atomares Schreiben, Grenzen,
  ungültiges JSON, Aufräumregel), die ohne Kamera laufen; `node --test` deckt
  nur den Browser-Code ab.
- Kameratest auf Zielversion(en): Lesezeichen anlegen (Live/Archiv), Text
  speichern/ändern/löschen, Playhead verschieben, Suche, Vor/Zurück,
  Aufzeichnung in Timeline/Export, Fristende, Browser schließen, Kameraneustart,
  SD-Karte ziehen/wechseln, Rechte als Betrachter/anonym, Netzwerk- und
  Serverfehler.
- Für Mehrkamera zusätzlich: zwei Kameras, Stream/Export/PTZ/Zeitversatz,
  Zertifikatsfehler, Ausfall einer Quelle, Export/Import auf anderem Hub.

### 9.2 Releases und Kompatibilität

- Breaking Change: alte Legacy-Pakete entfallen; Release Notes nennen die neue
  Paketmatrix, die Mindestversion und was beim Update zu beachten ist
  („Beim Update beachten“).
- Bestehende Browser-Einstellungen (`minivms.*`) bleiben lesbar; neue
  Konfiguration wird versioniert migriert.
- Kameraneustart/App-Update: `localdata` bleibt erhalten; Fristen und
  Aufzeichnungsstatus werden beim Start abgeglichen.
- Versionierung erst im Release-Schritt (`scripts/release.sh`), nicht im Plan
  vorwegnehmen.

### 9.3 Risiken

- **VAPIX-Aufzeichnung:** `record.cgi`/`stop.cgi` sind abgekündigt und fallen in
  AXIS OS 13 weg; ohne belastbare Alternative auf der Zielversion ist die
  manuelle Aufzeichnung nicht zukunftssicher. Etappe 0 muss das klären.
- **Flash-Verschleiß:** Lesezeichen und Fristen nur bei Änderungen schreiben;
  keine periodischen Schreibvorgänge, Datei klein halten, atomar schreiben.
- **Rechte/anonymes Betrachten:** Schreibzugriffe auf Lesezeichen und
  Aufzeichnungssteuerung müssen serverseitig geprüft werden, nicht nur in der
  UI.
- **Kollisionen mit AXIS OS:** Bestehende Daueraufnahmen, Speicher-Cleanup,
  Kartenwechsel und gesperrte/verschlüsselte Karten dürfen nicht zu
  Datenverlust oder fremden Aufnahmen führen.
- **Mehrkamera:** CORS, gemischte HTTP/HTTPS-Inhalte, Zertifikate,
  Zugangsdaten, Zeitversatz und Ressourcenlimits des Hubs sind eigene
  Fehlerquellen; deshalb eigener ADR und gestaffelte Etappen.
- **Build:** Ein kompiliertes Dienst-Binary beendet das einfache
  architekturunabhängige Paket; Aufwand für Cross-Builds und Tests realistisch
  einplanen.

## 10. Umsetzungsreihenfolge (kompakt)

1. Rückfragen aus 2.2 klären; API-/Machbarkeitsprüfung (Etappe 0).
2. ADRs 0032/0033 schreiben; Legacy-Rückbau, Mindestversion, Build/Release/
   README/AGENTS anpassen.
3. Lesezeichen-Ablage (Dienst mit `localdata` oder App-Parameter, je nach
   Etappe 0), Aufräumregel und API umsetzen; Tests und Kameratest.
4. Aufzeichnung per virtuellem Eingang und Aktionsregel; ADR ersetzt den
   Aufnahme-Teil von ADR 0011.
5. Lesezeichen-UI (Live/Archiv, Timeline, Suche, Vor/Zurück, Einstellungen,
   `B`, i18n) integrieren.
6. Eigener Plan: Mehrkamera (Hub) und verschlüsselter Konfigurations-Export –
   der Export lohnt sich erst mit Zugangsdaten weiterer Kameras.

## 11. Offene Rückfragen an den Auftraggeber

Kurzfassung der Punkte aus 2.2:

1. Welche Mindestversion: **AXIS OS 12.11** (nur `_all`, kein Legacy-Pfad)
   oder **11.11** (`_all` + `_os11`)?
2. Gilt ein Lesezeichen pro **aktivem Kanal** oder kameraweit/alle sichtbaren
   Kanäle?
3. Live-Lesezeichen: Aufzeichnung nur für den aktiven Kanal oder alle
   sichtbaren? Darf die App dafür eigene Aktionsregeln (virtueller Eingang →
   Aufzeichnen) auf der Kamera anlegen (Empfehlung)?
4. Archiv: Soll der Entwurf am ursprünglichen Playhead bleiben (Empfehlung)
   oder dem Playhead folgen, bis gespeichert wird?
5. Verschlüsselter Export: Zugangsdaten der weiteren Kameras einschließen
   (Empfehlung: ja, optional)? Lesezeichen mit exportieren oder nur
   Einstellungen/Kameras?
6. Rechte: Lesezeichen sehen für Betrachter, ändern/löschen nur
   Operator/Admin (Empfehlung)?
7. Mehrkamera: Kamera mit App als **Hub/Gateway** (Empfehlung) oder direkte
   Browser-Verbindung zu jeder Kamera? Sollen Streams über den Hub laufen?
