# opencode-usages

Plugin für die Terminal-Oberfläche von [OpenCode](https://opencode.ai) (V2). Es zeigt, wie viel von deinen
Abo-Limits verbraucht ist und was dein Token-Verbrauch zu API-Listenpreisen wert wäre.

- **Seitenleiste „Usages“**: Claude (5-Stunden- und Wochenlimit), OpenCode Go (5 Std, Woche, Monat) sowie
  Verbindungsstatus für Antigravity (`antigravity-acp`; Limits lassen sich mangels öffentlicher API direkt über `agy`
  mit `/usage` prüfen). Ab 50 % färben sich die Balken gelb, ab 80 % rot, bei 80 und 95 % kommt ein Hinweis. Jeder
  Anbieter lässt sich einklappen.
- **`/usages`**: Dashboard als Seitenpanel neben dem Chat
  - „Lohnt sich dein Abo?“: API-Gegenwert gegen den anteiligen Abo-Preis
  - Tokens pro Tag als gestapeltes Diagramm nach Anbieter (7, 30 oder 90 Tage)
  - Verbrauch (Eingabe, Ausgabe, Cache), Anbieter und Modelle mit API-Gegenwert
  - Tasten: `←`/`→` Zeitraum, `r` neu laden, `f` Vollbild, `esc` schließen
- **`/usage-claude`, `/usage-go`**: Detailfenster je Anbieter

## Installation

```sh
git clone https://github.com/Nino4you/opencode-usages ~/.config/opencode/tui-plugins/usages
```

Dann den Ordner in `~/.config/opencode/cli.json` eintragen (absoluter Pfad):

```json
{
  "plugins": ["/home/du/.config/opencode/tui-plugins/usages"]
}
```

OpenCode lädt die Änderung automatisch.

## Optionen

```json
{
  "plugins": [
    {
      "package": "/home/du/.config/opencode/tui-plugins/usages",
      "options": {
        "timeZone": "Europe/Berlin",
        "subscriptions": [
          { "name": "Claude Pro", "group": "Claude", "monthlyUSD": 20 },
          { "name": "OpenCode Go", "group": "OpenCode Go", "monthlyUSD": 10 }
        ]
      }
    }
  ]
}
```

`subscriptions` bestimmt, womit der API-Gegenwert verglichen wird (anteilig auf den Zeitraum, Monat = 30,44 Tage).
Gültige Gruppen: `Claude`, `OpenCode Go`, `Antigravity`, `OpenAI`, `Kostenlos`, `Sonstige`.

## Woher die Zahlen kommen

| Was | Quelle |
| --- | --- |
| Claude-Limits | `GET https://api.anthropic.com/api/oauth/usage`, derselbe (undokumentierte) Endpunkt wie `/usage` in Claude Code |
| OpenCode-Go-Limits | OpenCodes eigener Server (`/api/experimental/usage/limits`) |
| Claude-Verbrauch | Claude-Code-Protokolle in `~/.claude/projects` (lokal; enthält auch Claude-Nutzung über OpenCode) |
| Übriger Verbrauch | OpenCodes Sitzungsstatistik (lokal, ohne `claude-agent`, damit nichts doppelt zählt) |
| Listenpreise | `https://models.dev/api.json`, höchstens einmal täglich |

- Der Claude-Login aus `~/.claude/.credentials.json` wird nur gelesen, nie erneuert oder gespeichert. Der Token geht
  ausschließlich an `api.anthropic.com`.
- Der Limit-Endpunkt ist gedrosselt. Das Plugin fragt automatisch höchstens alle 2 Minuten, manuell höchstens alle 30
  Sekunden und hält sich bei HTTP 429 an `Retry-After`. Mehrere OpenCode-Fenster teilen sich diese Bremse.
- Der API-Gegenwert ist eine Schätzung zu Listenpreisen. Staffelpreise für sehr lange Kontexte sind nicht eingerechnet,
  der echte Wert liegt also eher etwas höher.

## Voraussetzungen

- OpenCode 2.4 oder neuer (V2)
- Claude Code, angemeldet mit einem Claude-Abo (Pro oder Max), für die Claude-Anzeige
- OpenCode Go, verbunden in OpenCode, für die Go-Anzeige

## Entwicklung

```sh
bun test
```

Die Logik liegt in `usage.ts` (Limits) und `stats.ts` (Verbrauch, Preise, Diagramm), die Oberfläche in `tui.tsx`
(Leiste, Detailfenster) und `dashboard.tsx` (Dashboard). Design-Entscheidungen stehen in `DESIGN.md`.

## Lizenz

[MIT](LICENSE)
