# SpriteDuet

A live coding playground for two, built on the open-source Scratch editor. Repository name: `sprite-duet`.

Zwei getrennte Browser-Sitzungen bearbeiten ein privates Projekt mit dem echten Scratch-Editor. Farbige Mauszeiger und eine halbtransparente Vorschau zeigen laufende Ziehbewegungen. Abgelegte Blockänderungen und bestätigte Feldänderungen werden geteilt und auf dem lokalen Server gespeichert.

## Starten

Voraussetzungen: Node.js 24, npm und Git. Für Browser-Tests wird Google Chrome verwendet.

```powershell
npm ci
npm run setup
npm start
```

Anschließend `http://127.0.0.1:4173` öffnen. `npm run setup` lädt den unten genannten Scratch-Stand, installiert dessen Abhängigkeiten und baut den Editor. Auf diesem Rechner sind Installation und Build bereits ausgeführt; zum erneuten Start reicht `npm start`.

1. „Gemeinsames Projekt starten“ anklicken und Spitznamen eingeben.
2. „Freund einladen“ kopiert den privaten Raumlink.
3. Den Link in einem zweiten Browserfenster oder auf einem zweiten Rechner öffnen und einen anderen Spitznamen wählen.
4. Blöcke verschieben, aus der Palette ziehen oder Zahlen verändern. Die andere Sitzung sieht Maus und Vorschau bereits während des Ziehens. Die grüne Flagge startet das Programm jeweils lokal.
5. Über „↓ .sb3“ eine normale Scratch-Projektdatei herunterladen.

Für zwei Rechner im selben vertrauenswürdigen WLAN den Server explizit im Netzwerk verfügbar machen:

```powershell
$env:HOST='0.0.0.0'
npm start
```

Auf beiden Rechnern `http://<LAN-IP-des-Serverrechners>:4173` verwenden. Auf einem anderen Rechner bezeichnet `127.0.0.1` dessen eigenen Rechner. Windows kann beim ersten Netzwerkstart nach einer Firewallfreigabe fragen. Für Nutzung über verschiedene Haushalte ist noch ein Server mit HTTPS erforderlich; der Prototyp wurde nicht öffentlich bereitgestellt.

Optional setzt `$env:PORT='4180'` einen anderen Port. Standardmäßig bindet der Server ausschließlich an `127.0.0.1`.

## Enthalten

- Startseite, Einladungsdialog und Scratch-Editor auf Deutsch und Englisch. SpriteDuet startet auf Deutsch, wenn der Browser Deutsch bevorzugt, und sonst auf Englisch. Die Sprachauswahl merkt sich die Einstellung im Browser. Beim Wechsel im Editor wird derselbe Raum nach dem Speichern neu geladen.
- Private Räume mit zufälligen 144-Bit-Links und höchstens zwei gleichzeitig verbundenen Sitzungen.
- Mauszeiger mit Name und Teilnehmerfarbe, bis zu 25 Übertragungen pro Sekunde bei Bewegung.
- Mitbewegte Blockvorschau inklusive neuer Blöcke aus der Palette; SVG-Inhalte werden vor Anzeige auf erlaubte Elemente und Attribute beschränkt.
- Workspace-Koordinaten für verschiedene Zoomstufen und Scrollpositionen; optionales Folgen der Ansicht.
- Kurzlebige serverseitige Reservierung der bearbeiteten Figur; Freigabe nach Bearbeitung, Trennung oder Ablauf.
- Geordnete Blockereignisse, Bestätigung nach Dateispeicherung und Erkennung erneut gesendeter Operationen.
- Wiederherstellung aus Startprojekt und Ereignisprotokoll nach Neuladen, Wiederverbinden oder Serverneustart.
- Lokaler `.sb3`-Export und Download des zugehörigen Quellcodes.

## Bewusster Umfang

Dieser Prototyp erprobt gemeinsames Programmieren im Codebereich der vorhandenen Figur. Kostüm-/Klangbearbeitung, weitere Figuren, Umbenennen, Projektimport, Erweiterungen und die üblichen Scratch-Kontofunktionen werden nicht angeboten. Die entsprechenden Oberflächenelemente sind ausgeblendet bzw. deaktiviert. Bühnenauswahl ist im Prototyp deaktiviert.

Während einer Bearbeitung ist zunächst die gesamte Figur kurz reserviert. Beide Kinder können abwechselnd ohne manuelle Übergabe arbeiten und die laufende Arbeit des anderen sehen. Freies gleichzeitiges Umbauen desselben Blockstapels ist noch kein Bestandteil.

Das Ausführen über die grüne Flagge erfolgt pro Browser. Laufzeit, Tastatureingaben, Bühnenpositionen und Zufallswerte werden nicht zwischen den Browsern synchronisiert. Feldwerte werden beim Bestätigen geteilt; einzelne noch unbestätigte Tastendrücke sind kein gemeinsamer Texteditor.

Bei Verbindungsverlust pausiert die Bearbeitung; nach Wiederverbindung wird der bestätigte Serverstand geladen. Eine noch nicht bestätigte Aktion kann dabei entfallen. Es gibt keinen Offline-Mehrbenutzerbetrieb und keine Versionsauswahl zum Wiederherstellen alter Stände. Lokale Rückgängig-Aktionen verwenden Scratchs Undo; beliebige konkurrierende Undo-Konflikte sind nicht abschließend gelöst.

Raumlinks geben Zugang zum jeweiligen Projekt. Für diesen privaten Prototyp existieren noch keine Elternverwaltung, keine widerrufbaren Einladungen und keine produktionsreife Betriebs- oder Lastabsicherung. Raumdateien liegen unter `data/`; sie werden nicht an Drittanbieter geschickt. Der Scratch-Editor enthält jedoch weiterhin Ressourcen und Funktionen seines Upstreams; dies ist keine zugesicherte vollständig netzunabhängige Anwendung.

## Architektur

- `server/index.mjs`: HTTP-Dateiauslieferung, Raumerstellung und WebSocket-Endpunkt mit Prüfung der Browser-Origin.
- `server/rooms.mjs`: Teilnehmer, Reservierungen, Präsenzweiterleitung, Ereignisprotokoll und atomar ersetzte JSON-Dateien.
- `public/app.js`: Einbettung der offiziellen Standalone-GUI und deutschsprachige Raumoberfläche.
- `public/live-client.js`: Editoradapter, Ereignisanwendung, Mauszeiger, SVG-Vorschau und Wiederverbinden.
- `scripts/build-editor.mjs`: reproduzierbare Workspace-Anbindung und Browser-Build; `scripts/package-source.mjs`: Quellcodearchiv ohne Raumdaten.

Die Präsenz läuft getrennt von den gespeicherten Projektänderungen. Mausbewegungen werden nicht in der Projektgeschichte abgelegt und nicht nach einer Trennung erneut abgespielt. Die Vorschau verändert beim Empfänger noch keine echten Blöcke. Erst bestätigte Scratch-Ereignisse ändern das Projekt.

Mauszeiger und Blockvorschau werden zwischen empfangenen Positionen zeitbasiert geglättet. Die Position eines gezogenen Blocks wird nach den Blockly-Mausereignissen abgetastet, damit Zeiger und Block denselben Zustand zeigen. Die SVG-Vorschau bleibt während des Ziehens bestehen und erhält eine Zeichenfläche in tatsächlicher Blockgröße mit festem Transformationsursprung.

Automatische Kollisionskorrekturen von Blockly werden nur vom bearbeitenden Browser bestimmt. Beim Anwenden fremder Ereignisse werden ausstehende Render-Vorgänge synchron mit deaktivierter Kollisionskorrektur abgeschlossen. Sonst kann insbesondere das Herausziehen eines verschachtelten Blocks im zuschauenden Browser ein verzögertes `bump`-Ereignis auslösen: Dieses würde als eigene Änderung abgelehnt und eine Rücksetzschleife erzeugen. Die vorübergehend angepassten Blockmethoden werden unmittelbar danach wiederhergestellt.

Scratch serialisiert einfache Zahlenfelder normalerweise ohne feste Schattenblock-IDs. Das Startprojekt verwendet daher explizite Schattenblock-IDs, damit beide Browser dieselben Feldänderungen adressieren. Neue Blöcke erhalten ihre gemeinsamen IDs aus den übertragenen Erstellungsereignissen.

## Editor-Build

SpriteDuet basiert auf dem [Open-Source-Editor der Scratch Foundation](https://github.com/scratchfoundation/scratch-editor) in Commit `ee8bd63153def348c3e481220589f47089050960` (GUI/VM 15.3.0, Scratch Blocks 2.2.10). Die Kopie liegt unter `research/scratch-editor` und ist von diesem Repository ausgeschlossen. Sie wird bei einem neuen Setup heruntergeladen.

Der Build ergänzt an `this.attachVM()` in `packages/scratch-gui/src/containers/blocks.jsx` ein Host-Ereignis namens `scratch-live-workspace`. Es liefert Workspace, ScratchBlocks und VM direkt an die Anwendung. Es werden keine internen React-Fiber-Strukturen ausgelesen.

Die Scratch-Abhängigkeiten werden mit `--ignore-scripts` installiert, da native Grafik-Testmodule unter Windows sonst unnötig gebaut werden. Die Hardware-Firmware für micro:bit ist im Prototyp deaktiviert. Storage und Task-Herder werden aus den vorhandenen TypeScript-Quellen gebündelt; deren TS-Loader arbeitet für diesen Integrations-Build mit `transpileOnly`. Der gesamte Scratch-Monorepo-Testlauf und dessen vollständige Typprüfung sind damit nicht behauptet. Es kann eine Upstream-Warnung zu `AssetId` als reinem TypeScript-Typ erscheinen.

```powershell
npm run build
npm run source
```

`build` erzeugt `dist/editor` und anschließend `dist/source.tar.gz`. Nach Änderungen an App-Dateien genügt `npm run source`, um den Quellcodedownload zu aktualisieren. Der Server liest App-Dateien direkt; ein Browser-Neuladen übernimmt sie.

## Verifikation

```powershell
npm test
npm run test:browser
```

Die Servertests prüfen Raumbeschränkung, Reservierung, Freigabe, dauerhafte Bestätigung, doppelte Operationen und Trennung von Präsenz und Projektdaten. Die Browser-Tests verwenden zwei getrennte Chrome-Kontexte mit verschiedenen Fenstergrößen und prüfen reale Mausaktionen, gemeinsame Feldwerte und VM-Zustände, neue Palettenblöcke, Zoom, Neuladen, Wiederverbinden und Export. Ein zusätzlicher Regressionstest prüft pro Animationsframe, dass die Ziehvorschau zwischen Netzwerkpaketen weiterläuft, sichtbar bleibt und dabei nicht neu aufgebaut wird. Bildschirmaufnahmen liegen nach dem Lauf unter `test-results/`.

Drei weitere Regressionen ziehen Blöcke aus unterschiedlichen Positionen eines bestehenden Stapels, einschließlich des Schleifeninneren. Sie prüfen, dass der zuschauende Browser keine eigenen Bewegungsereignisse sendet und keinen Projektstand neu lädt. Nach Ablegen, Rollenwechsel und Neuladen werden die Blockverbindungen und Positionen beider Browser verglichen.

`npm run test:browser` startet bei Bedarf selbst einen Testserver auf Port 4173 und verwendet einen bereits laufenden Server weiter. Mit `SPRITE_DUET_TEST_PORT` kann der Testlauf einen eigenen Port verwenden.

## Lizenz und Quellen

AGPL-3.0-only, siehe `LICENSE`. Der enthaltene Scratch-Quellcode behält seine Lizenz-, Urheber- und Markenhinweise. „SpriteDuet“ ist ein unabhängiges privates Experiment und kein offizielles Scratch-Angebot. Die Dokumentation zu Scratchs Marken befindet sich im Upstream unter `TRADEMARK`.

Der laufende Server bietet unter `/source` das vollständige Quellcodearchiv einschließlich des angepassten Scratch-Editors und der Build-Anleitung zum Download an. `data/`, Git-Metadaten, erzeugte Builds und installierte Abhängigkeiten sind daraus ausgeschlossen.

## Danksagung

Danke an die Mitwirkenden von [Blocklive / LiveScratch](https://github.com/BlockliveScratch/Blocklive). Ihr Projekt diente uns als technische Referenz für die Übertragung von Scratch-Blockänderungen zwischen Browsern. Die Umsetzung in SpriteDuet ist eigenständig und enthält keinen übernommenen Blocklive-Code.
