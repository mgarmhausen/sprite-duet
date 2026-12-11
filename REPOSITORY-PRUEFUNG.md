# Scratch Live: Repository-Prüfung und Umsetzungsvorschlag

Stand: 15. November 2026. Ziel: zwei Kinder bearbeiten ein privates Scratch-Projekt im Browser und sehen Mausbewegungen sowie laufende Ziehbewegungen des anderen.

## Geprüfte Quellen und Grenzen

Beide öffentlichen Repositories wurden lokal mit `git clone --depth 1` heruntergeladen und ihr Quellcode untersucht:

| Repository | Branch | Geprüfter Commit |
| --- | --- | --- |
| scratchfoundation/scratch-editor | develop | `ee8bd63153def348c3e481220589f47089050960` |
| BlockliveScratch/Blocklive | master | `b0f478cce7a095ede374dff2139dace0caec5000` |

Lokale Kopien: `research/scratch-editor` und `research/Blocklive`. Das zweite Repository bezeichnet sich im README als LiveScratch und ist eine Abspaltung des ursprünglichen Blocklive.

Dies ist eine statische Codeprüfung. Keine Abhängigkeiten installiert, kein Editor oder Backend gestartet, keine bestehende Online-Instanz ausprobiert. Vorhandener Code ist damit belegt; seine Funktionsfähigkeit mit dem aktuellen Scratch-Editor ist noch nicht belegt. Zeitangaben unten sind eigene technische Schätzungen für eine erfahrene Person, keine gemessenen Ergebnisse.

## Ergebnis

| Funktion | Scratch-Editor | Blocklive/LiveScratch |
| --- | --- | --- |
| Gemeinsame Blockänderungen | Keine fertige Implementierung gefunden | Ereignisübertragung und Anwendung implementiert |
| Figuren, Kostüme, Klänge gemeinsam ändern | Lokale Bearbeitungsfunktionen | Mehrere VM-Funktionen werden abgefangen und übertragen |
| Online-Teilnehmer anzeigen | Keine passende Implementierung gefunden | Vorhanden |
| Aktuelle Figur, Tab, Zoom und Scrollposition mitteilen | Lokaler Zustand | Vorhanden, Übertragung alle 2,5 Sekunden |
| Zur Ansicht des anderen springen | Keine passende Implementierung gefunden | Teilnehmer anklicken übernimmt verfügbaren Ansichtsstand |
| Bearbeitete Blöcke markieren | Keine entfernte Präsenz gefunden | Hervorhebung nach empfangenen Änderungen implementiert |
| Flüssige entfernte Mauszeiger | Keine Implementierung gefunden | Keine vollständige Implementierung gefunden |
| Bewegten Block während des Ziehens sehen | Keine entfernte Vorschau gefunden | Kein eigener kontinuierlicher Vorschaukanal gefunden |
| Eigene Webseite ohne Erweiterung und Scratch-Konto | Editor als Grundlage nutzbar | Umbau erforderlich |

## Fundstellen im Scratch-Editor

- `packages/scratch-gui/src/containers/blocks.jsx:330`: `attachVM()` verbindet die lokalen Workspace-Ereignisse mit `vm.blockListener`. Das ist ein sinnvoller Einstieg für einen eigenen Kollaborationsadapter.
- `packages/scratch-vm/src/virtual-machine.js:1201`: `blockListener()` reicht Ereignisse an die Blöcke der aktuell ausgewählten Figur weiter. Hier steckt keine Netzwerksynchronisation.
- `packages/scratch-gui/src/containers/blocks.jsx:442`: `onWorkspaceUpdate()` lädt den Workspace aus XML neu; ab Zeile 489 wird der Undo-Zustand geleert. Deshalb keine vollständigen Workspace-Neuladungen für jede Mausbewegung oder jede entfernte Änderung verwenden.
- `packages/scratch-gui/src/lib/cloud-provider.ts:19`: Der CloudProvider verbindet Scratch-Cloudvariablen mit einem Server. Das ist keine gemeinsame Bearbeitung des Editors.
- `packages/scratch-gui/package.json:175`: Scratch Blocks ist eine externe Abhängigkeit, hier Version `2.2.10`. Deren konkrete Drag- und Koordinaten-APIs müssen im Machbarkeitstest geprüft werden.

Zusätzlich wurden die Quellen des Monorepos nach Kollaboration, entfernten Cursorn und typischen Kollaborationsbibliotheken durchsucht. Treffer wie „Collaboration with“ in Erweiterungsbeschreibungen sind keine Editor-Zusammenarbeit. Lokale Drag-Ereignisse oder WebSockets für Geräte und Spracherkennung sind ebenfalls keine entfernte Präsenz.

## Fundstellen in Blocklive/LiveScratch

Alle folgenden Zeilen beziehen sich auf den oben genannten Commit.

### Änderungen und Wiederverbinden

- `extension/scripts/editor.js:851`: `blockListener()` fängt Blockereignisse ab; ab Zeile 932 werden Ereignis, JSON-Darstellung und Ziel-Figur zusammengeführt und danach versendet.
- `extension/scripts/editor.js:987`: `onBlockRecieve()` wendet entfernte Ereignisse an; ab Zeile 1124 läuft das rekonstruierte Blockly-Ereignis. Danach wird eine Blockhervorhebung versucht.
- `extension/background.js:334`: Die Erweiterung leitet Projektänderungen über Socket.IO weiter.
- `backend/WebSockets.js:30`: `projectChange` prüft die Authentifizierung, reicht die Änderung weiter und bestätigt die aktuelle Version.
- `backend/utils/sessionManager.js:68`: Änderungen werden aufgezeichnet und versioniert; ab Zeile 171 werden sie an die anderen Clients verteilt.
- `backend/index.js:163`: `changesSince` liefert verpasste Änderungen; `extension/scripts/editor.js:311` lädt sie nach.

Das ist eine nützliche Grundlage, aber noch kein Nachweis konfliktfreier gemeinsamer Bearbeitung. Beispielsweise werden während eines lokalen Drags entfernte Nachrichten zwischengespeichert und bestimmte Bewegungen desselben Blocks verworfen (`editor.js:344`). Einfache Serverreihenfolge ersetzt keine Strategie für konkurrierende Änderungen an Blockverbindungen, Löschungen und Undo.

### Was `setCursor` tatsächlich überträgt

- `extension/scripts/editor.js:2057`: `postCursorPosition()` erzeugt nur `{scrollX, scrollY, scale, targetName, editorTab}`. Mauskoordinaten fehlen.
- `extension/scripts/editor.js:2068`: Sendeintervall 2.500 ms.
- `backend/WebSockets.js:44`: `setCursor` aktualisiert lediglich den gespeicherten Teilnehmerzustand. Es sendet ihn hier nicht sofort an andere Teilnehmer weiter.
- `backend/utils/sessionManager.js:119`: `cursorX` und `cursorY` sind zwar im Datenmodell vorgesehen, aber im untersuchten Editorcode nicht mit Mausbewegungen verbunden.
- `backend/index.js:302`: `/active/:lsId` gibt Teilnehmer einschließlich dieses Zustands zurück.
- `extension/scripts/editor.js:3094`: `reloadOnlineUsers()` fragt den Zustand ab; auch dieses Intervall beträgt 2.500 ms (Zeile 3108).
- `extension/scripts/editor.js:3035`: Anklicken eines Teilnehmers übernimmt dessen Figur und verfügbaren Ansichtsstand. Das ist ein Sprung zur Ansicht, kein laufender Folgemodus.

Senden und Abfragen haben unabhängige Intervalle. Eine Ansichtsänderung kann deshalb im ungünstigen Fall ungefähr fünf Sekunden plus Netzlaufzeit benötigen, bis sie im anderen Browser verfügbar ist. Das ist aus dem Code abgeleitet und nicht gemessen.

### Warum die Erweiterung nicht unverändert zur eigenen Webseite wird

- `extension/manifest.json`: Content Scripts und erlaubte Hosts sind auf scratch.mit.edu ausgerichtet.
- `extension/scripts/editor.js:77`: Nachrichten laufen über einen Chrome-Runtime-Port; die eigentliche Socket.IO-Verbindung liegt im Background-Script.
- `extension/scripts/editor.js:421`: Zugriff auf ScratchBlocks erfolgt über interne React-Fiber-Strukturen; ab Zeile 456 werden interne Workspace-Strukturen benutzt.
- `backend/utils/scratch-auth.js`: Kontoprüfung und Berechtigungen bauen auf Scratch-Nutzern und Scratch-Cloudinformationen auf.
- `extension/scripts/editor.js:1786` und `:1876`: Kostümänderungen werden über die vorhandene Scratch-Assetablage gespeichert. Eine eigene Anwendung braucht eine eigene Ablage für eigene Uploads und Änderungen.

Diese Stellen sollten wir durch direkte Integration in den eigenen Editor ersetzen. Kompatibilität mit Scratch Blocks 2.2.10 ist noch offen. Die Existenz alter interner API-Aufrufe belegt ein Integrationsrisiko, aber allein noch keinen konkreten Laufzeitfehler.

## Umsetzung für das gewünschte Verhalten

### 1. Schnelle Präsenz getrennt vom gespeicherten Projekt

Ein eigener Nachrichtentyp überträgt ungefähr 20 bis 30 Mal pro Sekunde während tatsächlicher Bewegung: Teilnehmer, Sitzung, Arbeitsbereich, Figur-ID, Position, gedrückte Taste und laufende Sequenznummer. Der Server verteilt nur im berechtigten Projektraum. Alte Positionen werden durch neue ersetzt, nicht dauerhaft gespeichert oder nach einer Trennung nachgespielt.

Empfänger zeichnen einen farbigen Mauszeiger mit Namen und glätten Zwischenpositionen. Bei Tabverlust, Verlassen oder Trennung verschwindet er. Die vorhandenen 2,5-Sekunden-Abfragen werden dafür durch direkte Push-Nachrichten ersetzt.

### 2. Koordinaten pro Arbeitsbereich

Im Codebereich werden Positionen in Workspace-Koordinaten übertragen und mit dem lokalen Zoom und Scrollstand zurückgerechnet. In Bühne, Werkzeugpalette und Kostümeditor braucht es jeweils passende Koordinaten und Bereichskennungen. Rohe Browser-Pixel würden bei unterschiedlichen Fenstergrößen auf die falsche Stelle zeigen.

Wenn das andere Kind eine andere Figur bearbeitet, zeigen wir dort einen Hinweis statt eines irreführenden Cursors im eigenen Skript. Ein freiwilliger Folgemodus übernimmt Figur, Tab und Ansicht fortlaufend. Eigene Navigation beendet den Folgemodus. Keine erzwungene gemeinsame Scrollposition.

### 3. Live-Vorschau des gezogenen Blocks

Ein separater Drag-Zustand enthält Drag-ID, Figur-ID, Block-/Stapelbeschreibung, Griffpunkt und Position. Beim Start übermitteln wir genug Information für eine Vorschau, danach nur Positionen. Das muss auch für neue Blöcke aus der Palette funktionieren, die beim Empfänger noch nicht existieren.

Der andere Browser zeichnet eine halbtransparente Vorschau in einer eigenen Ebene. Erst das Ablegen ändert verbindlich das Projekt. Drop, Abbruch und Verbindungsverlust entfernen die Vorschau. Diese Nachrichten laufen unabhängig von der bestehenden Warteschlange für echte Projektänderungen; sonst würde eine eigene Ziehbewegung die entfernte Maus einfrieren.

Für den ersten parallelen Bearbeitungsmodus erhält ein Kind eine kurzlebige, serverseitig geprüfte Reservierung des bewegten Blockstapels. Verbindungen zum Zielstapel und Löschungen müssen ebenfalls geprüft werden. Andere Stapel dürfen parallel bearbeitet werden; gemeinsame Variablen und Figurenoperationen werden gesondert geordnet. Reservierungen laufen bei Trennung aus.

### 4. Eigene Webanwendung

Den aktuellen Scratch-Editor direkt einbinden und Blocklives Ereignisübertragung gezielt portieren. Chrome-Nachrichten, React-Fiber-Zugriffe und Scratch-Kontoprüfung durch explizite Editor-Schnittstellen, direkten Transport und private Einladungen ersetzen. Eigene Projekt- und Assetablage ergänzen. Stabile IDs statt Figurenamen als langfristige Identität verwenden.

Vor einem offenen Konfliktalgorithmus für beliebige parallele Blockänderungen zunächst den beschriebenen Reservierungsansatz erproben. Ein CRDT für JSON allein löst die Regeln zusammenhängender Scratch-Blöcke nicht automatisch.

## Aufwand und Reihenfolge

Schätzung für eine erfahrene Person in konzentrierten Arbeitstagen. Die ersten vier Pakete bilden eine private Version für zwei Kinder auf Desktop-Browsern; die letzte Zeile ist ein optionaler Ausbau.

| Paket | Aufwand | Abnahme |
| --- | --- | --- |
| Machbarkeit und Kompatibilität | 2–3 Tage | Aktueller Editor, zwei Browser, ein übertragener Blockvorgang und eine entfernte Präsenznachricht; konkrete Integrationsprobleme dokumentiert |
| Eigene Website, Ereignisadapter, Räume, Speichern und Assetablage | 6–10 Tage | Kein Add-on nötig; zwei private Teilnehmer; Projekt samt Bildern und Klängen nach Neuladen wiederherstellbar |
| Flüssige Zeiger, Koordinaten, Namensanzeige und Folgen im Codebereich | 2–4 Tage | Bei verschiedenen Fenstergrößen, Zoom und Scrollstand korrekt; Zeiger bleibt auch bei eigenem Drag beweglich |
| Drag-Vorschau, Reservierungen und Zuverlässigkeit | 6–10 Tage | Beide können unterschiedliche Stapel bewegen; gleicher Stapel wird geschützt; Drop, Abbruch, Trennung und Undo erzeugen keinen kaputten Zustand |
| Optional: weitere Präsenzbereiche und detaillierte Zeichen-/Werkzeugvorschau | zusätzlich 3–7 Tage | Bereichsspezifische Cursors und gewünschte Vorschau in Bühne/Kostümeditor separat geprüft |

Die Kernpakete ergeben etwa 16–27 Arbeitstage; mit Integrationsreserve würde ich rund 4–7 Wochen ansetzen. Das ist keine Zusage vollständiger Miro-Funktionsgleichheit. Gleichzeitiges freies Umbauen desselben Blockstapels und gemeinsames Zeichnen am selben Kostüm sind zusätzliche Aufgaben.

Eine reine Zeiger-Erweiterung für ein bereits funktionierendes Blocklive wäre kleiner: grob 2–4 Tage für Mauszeiger im Codebereich und weitere 3–6 Tage für die Drag-Vorschau. Diese Alternative setzt funktionierendes Blocklive voraus und liefert weiterhin keine eigene Webseite ohne Erweiterung.

## Verbindlicher erster Prüfschritt

Zuerst einen vertikalen Prototyp herstellen: zwei getrennte Browser-Sitzungen, ein privates Projekt, farbiger Mauszeiger und ein halbtransparent mitbewegter Block inklusive abschließendem Ablegen. Dabei aktuelle Scratch-Blocks-APIs, Zoom-/Scrolltransformation und Abbruchverhalten prüfen. Danach Architektur und Restaufwand anhand tatsächlich laufender Integration bestätigen.

Die Erstversion ist erst bereit für die Kinder, wenn gemeinsame Änderungen nach Neuladen erhalten bleiben, Mauszeiger bei eigenem Ziehen weiterlaufen, unterbrochene Drags verschwinden und Wiederverbinden keinen alten Zustand über neuere Änderungen schreibt. Ein Ziel für die wahrgenommene Präsenzverzögerung sind unter 200 ms bei stabiler Verbindung; dies ist im Prototyp zu messen.
