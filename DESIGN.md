# Claude-Nutzung in OpenCode – Design

Stand: 2026-11-30 · Größe: kleine Änderung (ein lokales TUI-Plugin)

## Ziel
Jederzeit sehen, wie viel vom Claude-Abo-Limit (5-Stunden-Fenster und Woche) verbraucht ist – dauerhaft
in der rechten Leiste von OpenCode und ausführlich per `/usage-claude`. Ohne OpenCode zu verlassen und
ohne dafür selbst Modell-Limit zu verbrauchen.

- **Nicht-Ziele:** keine Token-/Kostenrechnung pro Session (zeigt OpenCode schon unter „Context“),
  keine Einstellungen ändern (z. B. Extra-Guthaben).
- **Anti-Ziele:** den Claude-Login nie erneuern oder verändern (würde Claude Code ausloggen);
  den Token nie anzeigen oder loggen; keine Anfragen ans Modell.

## Ansätze
| Ansatz | Bewertung |
|---|---|
| **TUI-Plugin (gewählt)** | Slot `sidebar.content` + Slash-Befehl, läuft lokal im Terminal, kein Modell beteiligt |
| Markdown-Command mit Shell-Block | läuft übers Modell → kostet selbst Limit, keine Leiste → verworfen |
| Server-Plugin + RPC + TUI | unnötig, TUI und Claude-Login liegen auf demselben Gerät → verworfen |

## Datenquelle
`GET https://api.anthropic.com/api/oauth/usage` mit `Authorization: Bearer <accessToken>` und
`anthropic-beta: oauth-2025-04-20` – derselbe Endpunkt wie `/usage` in Claude Code.
Token und Abo-Typ (`subscriptionType`) aus `~/.claude/.credentials.json`, bei jeder Abfrage frisch gelesen.
Genutzte Felder: `five_hour`, `seven_day`, `seven_day_opus`/`seven_day_sonnet` (nur wenn vorhanden),
`seven_day_breakdown.rows`, `extra_usage`.
Token abgelaufen (`expiresAt`) oder HTTP 401 → Hinweis „Login abgelaufen – kurz `claude` starten“, kein eigener Refresh.

## Aktualisierung
- beim Start und alle 5 Minuten
- nach jeder fertigen Antwort, höchstens 1× pro Minute
- beim Öffnen von `/usage-claude` und mit `r` im Fenster
- bei Fehlern bleiben die letzten Werte stehen; die Altersangabe zeigt, wie frisch sie sind

## Leiste (`sidebar.content`, nach Context/MCP)
```
▼ Claude Pro                   vor 1 min
  5 Std  ▍──────────────────────    2 %
         Reset 18:40 · in 4 h 56
  Woche  ██▋────────────────────   12 %
         Reset Sa 03:00 · in 4 T
```
- Überschrift fett wie „Context“/„MCP“, Zusatzinfos gedämpft
- Balken mit Achtel-Auflösung; Farbe nach Stand: < 50 % grün, 50–79 % gelb, ≥ 80 % rot (Theme-Farben)
- einklappbar (▼/▶, Zustand wird gespeichert); eingeklappt: `▶ Claude Pro (2 % · 12 %)`
- Klick auf den Abschnitt öffnet das Detailfenster

## `/usage-claude` (Slash-Befehl, auch in der Befehlspalette)
```
 Claude-Nutzung                                Pro

 Sitzung · 5 Std                               2 %
 ▍─────────────────────────────────────────────
 Reset heute 18:40 · in 4 h 56 min

 Woche · alle Modelle                         12 %
 █████▏────────────────────────────────────────
 Reset Sa 5.12. 03:00 · in 4 T 13 h

 Woche nach Nutzung
 Claude Code   ████████████████▍───────    69 %
 Cowork        ███████▍────────────────    31 %
 Chats         ────────────────────────     0 %

 Extra-Guthaben   aus · 0,00 € von 20,00 €

 Stand 13:46                     r neu · esc zu
```

## Warnung (Vorschlag)
Einmaliger Hinweis (Toast), wenn ein Fenster 80 % überschreitet, und nochmal bei 95 %;
wird nach dem jeweiligen Reset wieder scharf geschaltet.

## Zeiten
PRoot läuft auf UTC → Anzeige in `Europe/Berlin` (als Plugin-Option `timeZone` änderbar).

## Ablage
`~/.config/opencode/tui-plugins/claude-usage/`, geladen über `~/.config/opencode/cli.json`
(TUI-only-Plugins gehören laut Doku dorthin). `cc-sync` fasst diesen Ordner nicht an.

## Dem Umsetzer überlassen
JSX-Setup für lokale TUI-Plugins, exakte Event-Namen, Fenstergröße, Formatierung von Restzeiten.

---

## Erweiterung „Usages“ (freigegeben 2026-11-30)

Ein Abschnitt **Usages** unten in der rechten Leiste (Slot `sidebar.footer`, vor dem Projektpfad), darunter je
Anbieter ein einklappbares Untermenü im Stil des Claude-Teils:

```
▼ Usages
  ▼ Claude Pro                  vor 1 min
    5 Std  ██▊────────────────   14 %
           Reset 18:40 · in 4 h 39
    Woche  ██▊────────────────   14 %
           Reset Sa 03:00 · in 4 T
  ▶ OpenCode Go        2 % · 20 % · 22 %
  ▶ Antigravity       nicht eingerichtet
```

- **Anbieter:** Claude (wie bisher), **OpenCode Go** (5 Std = `rolling`, Woche = `weekly`, Monat = `monthly`),
  **Antigravity** als Platzhalter „nicht eingerichtet“ – Daten werden angeschlossen, sobald es eingerichtet ist.
- **Go-Daten:** über OpenCodes eigenen Server (`GET /api/experimental/usage/limits` → `data.go`, Zeiten in ms) –
  kein eigener Schlüssel. Fehlt `go` (kein Abo/kein Login) → „nicht verbunden“.
- **Einklappen:** „Usages“ und jeder Anbieter einzeln, Zustand gespeichert; eingeklappt die Prozente als Kurzform.
- **Farben/Warnungen:** wie bei Claude (50/80 %; Toast bei 80 und 95 % je Fenster und Anbieter).
- **Befehle:** `/usages` (alle Anbieter), `/usage-claude`, `/usage-go` (Details je Anbieter); später `/usage-agy`.
- **Name:** Plugin `usages` (Ordner `~/.config/opencode/tui-plugins/usages`), ersetzt `claude-usage`.

---

## Dashboard (`/usages`, freigegeben 2026-11-30 – „mach“)

Vollbild-Seite (Plugin-Route) statt kleinem Fenster; `/usage-claude` und `/usage-go` bleiben Detailfenster.

- **Zeitraum:** 7 / 30 / 90 Tage (←/→), Tage in `Europe/Berlin`.
- **Limits:** alle Anbieter kompakt (wie Leiste).
- **Tokens pro Tag:** gestapeltes Säulendiagramm nach Anbieter (Claude, OpenCode Go, OpenAI, Kostenlos, Sonstige).
- **Gesamt:** Tokens (Eingabe, Ausgabe, Cache lesen/schreiben), API-Gegenwert, tatsächlich bezahlt, „gespart“.
- **Tabellen:** je Anbieter und je Modell (Tokens, Cache-Anteil, API-Gegenwert); Claude zusätzlich „Claude Code direkt“ vs. „über OpenCode“.
- **Quellen (jede Anfrage genau einmal):**
  - Claude: Claude-Code-Protokolle `~/.claude/projects/**/*.jsonl` (alle `entrypoint`s; dedupliziert über `message.id` + `requestId`),
    enthalten auch OpenCodes `claude-agent`-Nutzung (`entrypoint: "opencode"`).
  - Alle anderen: OpenCode-Statistik `GET /api/experimental/session/stats?from&to&timezone` je Tag, **ohne** `claude-agent`.
    Vergangene Tage werden zwischengespeichert, nur „heute“ neu abgefragt.
- **API-Gegenwert:** Listenpreise von models.dev (`https://models.dev/api.json`, 1× täglich, nur benötigte Anbieter gespeichert).
  Claude-Cache-Schreiben: 5 min = `cache_write`, 1 h = 2 × `input`. Reasoning wird zum Ausgabepreis gerechnet.
  Kontext-Staffelpreise (> 272k) werden ignoriert → Gegenwert eher etwas zu niedrig. Unbekanntes Modell → „–“.
- **Bezahlt / gespart:** Abo-Preise als Plugin-Option `subscriptions`, Standard Claude Pro 20 $/Monat (Listenpreis),
  OpenCode Go 10 $/Monat (Doku); anteilig auf den Zeitraum (Monat = 30,44 Tage); dazu tatsächliche Go-Kosten aus der Statistik.
- **Tasten:** ←/→ Zeitraum, `r` neu laden, `esc`/`q` zurück.

### Nachträge zum Dashboard (Nutzerfeedback 2026-11-30)
- **Nicht über den ganzen Bildschirm:** Dashboard als Seitenpanel (`session.panel`) neben dem Chat; `f` schaltet Vollbild,
  `esc` schließt. Ohne offene Session: großes Fenster (`xlarge`). Auf schmalen Terminals macht OpenCode das Panel selbst
  bildschirmfüllend.
- **Übersichtlicher:** abgerundete Boxen mit Titel je Bereich; Blickfang „Lohnt sich dein Abo?“ (Abo anteilig vs.
  API-Gegenwert als Balken + Faktor); Limits je Fenster eine Zeile mit Reset; „Verbrauch“ als kleine Tabelle; Anbieter und
  Modelle ab 118 Zeichen Innenbreite nebeneinander; Kopfzeile und Tastenhinweise stehen fest, nur der Inhalt scrollt.
- **Fehlergrenze:** Zeichenfehler im Dashboard werden als Text angezeigt statt die Oberfläche zu leeren.
