# Claude-Nutzung in OpenCode – Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lokales OpenCode-TUI-Plugin, das das Claude-Abo-Limit (5 Std / Woche) in der rechten Leiste zeigt und per `/usage-claude` ein Detailfenster öffnet.

**Architecture:** Reine Logik (Parsen, Formatieren, Balken, Warnschwellen, Login lesen, Abfrage) in `usage.ts`, mit `bun test` getestet. `tui.tsx` ist das Plugin: hält den Zustand, plant Aktualisierungen, rendert Leisten-Abschnitt und Dialog und registriert den Slash-Befehl. Geladen über `~/.config/opencode/cli.json`.

**Tech Stack:** OpenCode V2 TUI-Plugin-API (`@opencode/plugin/tui`), Solid + OpenTUI (`/** @jsxImportSource @opentui/solid */`, zur Laufzeit von OpenCode bereitgestellt), Bun 1.4 (`bun test`), git im Plugin-Ordner.

**Spec:** `/root/.config/opencode/tui-plugins/claude-usage/DESIGN.md`

## Global Constraints
- Login nur lesen: `~/.claude/.credentials.json` (bzw. `$CLAUDE_CONFIG_DIR/.credentials.json`), Feld `claudeAiOauth`; **nie** refreshen oder schreiben, Token nie loggen/anzeigen.
- Endpunkt: `GET https://api.anthropic.com/api/oauth/usage`, Header `Authorization: Bearer <accessToken>`, `anthropic-beta: oauth-2025-04-20`; Timeout 10 s.
- Keine Modell-Anfragen.
- Farben: `< 50` → `theme.text.feedback.success.base`, `50–79` → `…warning.base`, `≥ 80` → `…error.base`; Spur `theme.text.muted`.
- Aktualisierung: Start, alle 5 min, nach `session.execution.succeeded` (max. 1×/min), beim Öffnen des Dialogs, `r` im Dialog.
- Warnung: Toast bei Überschreiten von 80 % und 95 % je Fenster, einmal pro Reset-Zeitraum.
- Zeitzone: Plugin-Option `timeZone`, Standard `Europe/Berlin`. Texte deutsch.
- Ablage: `/root/.config/opencode/tui-plugins/claude-usage/` (`usage.ts`, `usage.test.ts`, `tui.tsx`), Plugin-ID `claude-usage`.

## Review Focus
1. Login fehlt oder abgelaufen (`expiresAt` in der Vergangenheit, HTTP 401) → klarer Hinweis statt leerer Leiste; letzte Werte bleiben sichtbar.
2. Netz weg / HTTP 5xx / kaputtes JSON → letzte Werte bleiben, Altersangabe wächst, kein Absturz.
3. Fenster `null` oder `resets_at: null` → Zeile entfällt bzw. ohne Reset-Text.
4. `utilization > 100` (Limit gerissen) → Balken voll, echte Prozentzahl, rot.
5. Mehrere Aktualisierungen kurz hintereinander → keine parallelen Abfragen, keine doppelten Toasts.

---

### Task 1: Logik-Modul `usage.ts`

**Files:**
- Create: `usage.ts`, `usage.test.ts`

**Interfaces – Produces:**
```ts
type Level = "ok" | "warn" | "high"
type Window = { percent: number; resetsAt: Date | null }
type Snapshot = {
  plan: string                       // "Pro", "Max", … aus subscriptionType, sonst "Claude"
  session: Window | null             // five_hour
  week: Window | null                // seven_day
  weekModels: { label: string; window: Window }[]   // seven_day_opus/_sonnet, nur vorhandene
  breakdown: { label: string; percent: number }[]   // seven_day_breakdown.rows (display_name, percent)
  extra: { enabled: boolean; used: string; limit: string } | null  // extra_usage, Beträge formatiert
  fetchedAt: Date
}
type Creds = { token: string; expiresAt: number; plan: string }
type FetchResult = { ok: true; snapshot: Snapshot } | { ok: false; reason: "no-login" | "expired" | "network" | "http"; detail?: string }

level(percent: number): Level
bar(percent: number, width: number): { fill: string; track: string }   // fill.length + track.length === width
formatReset(at: Date, now: Date, tz: string, style: "short" | "long"): string
formatAge(at: Date, now: Date): string
formatMoney(amountMinor: number, currency: string, decimals: number): string
parseUsage(json: unknown, plan: string, now: Date): Snapshot
loadCredentials(path?: string): Creds | null
fetchUsage(creds: Creds, now: Date, fetchFn?: typeof fetch): Promise<FetchResult>
type WarnState = Record<string, { resetsAt: string | null; notified: number }>
nextWarnings(state: WarnState, snap: Snapshot): { state: WarnState; messages: string[] }
```

- [ ] **Step 1: Tests schreiben** (`usage.test.ts`, alle `expect` mit diesen Werten)
  - `level`: 0→ok, 49.9→ok, 50→warn, 79→warn, 80→high, 130→high
  - `bar(2, 20)`: `fill === "▍"` (2 % von 20 = 0,4 Zellen → 3/8), Gesamtlänge 20, Spur aus `─`; `bar(0,20).fill === ""`; `bar(100,20).fill === "█".repeat(20)`; `bar(130,20)` wie 100; `bar(12,20).fill === "██▍"`
  - `formatReset`, `now = 2026-11-30T12:44Z`, tz `Europe/Berlin`:
    - `2026-11-30T17:40Z` short → `"18:40 · in 4 h 56"`, long → `"heute 18:40 · in 4 h 56 min"`
    - `2026-12-05T02:00Z` short → `"Sa 03:00 · in 4 T"`, long → `"Sa 5.12. 03:00 · in 4 T 13 h"`
    - `2026-12-01T05:00Z` long → `"morgen 06:00 · in 16 h 16 min"`
    - `2026-11-30T12:50Z` short → `"13:50 · in 6 min"`
  - `formatAge`: 20 s → `"gerade eben"`, 90 s → `"vor 1 min"`, 2 h 5 min → `"vor 2 h"`
  - `formatMoney(0,"EUR",2) === "0,00 €"`, `formatMoney(2000,"EUR",2) === "20,00 €"`
  - `parseUsage` mit dem echten Antwortbeispiel (in den Test kopieren, gekürzt): `session.percent === 2`, `week.percent === 12`, `weekModels` leer, `breakdown[0] = {label:"Claude Code", percent:69}`, `extra = {enabled:false, used:"0,00 €", limit:"20,00 €"}`; mit `five_hour: null` → `session === null`; mit `resets_at: null` → `resetsAt === null`; mit `{}` → alles leer, kein Throw
  - `loadCredentials`: nicht vorhandene Datei → `null`; Temp-Datei mit `claudeAiOauth` → `{token, expiresAt, plan:"Pro"}` (`subscriptionType "pro"` → `"Pro"`, `"max"` → `"Max"`)
  - `fetchUsage` mit Fake-`fetchFn`: abgelaufen (`expiresAt < now`) → `reason "expired"` ohne Aufruf; 401 → `"expired"`; 500 → `"http"`; Throw → `"network"`; 200 → `ok` und Header enthalten `anthropic-beta: oauth-2025-04-20`
  - `nextWarnings`: Woche 79 → keine Meldung; dann 81 → 1 Meldung `"Claude Woche: 81 % verbraucht"`; erneut 85 → keine; 96 → 1 Meldung; anderes `resetsAt` und 81 → wieder 1 Meldung
- [ ] **Step 2:** `bun test` → FAIL (Modul fehlt)
- [ ] **Step 3: `usage.ts` implementieren.** Balken: Achtel-Zeichen `▏▎▍▌▋▊▉`, voll `█`, Spur `─`, Zellen = clamp(percent,0,100)/100·width, Rest auf Achtel runden. Zeiten über `Intl.DateTimeFormat("de-DE", {timeZone})`-Teile; Wochentage `So Mo Di Mi Do Fr Sa`; „heute/morgen“ nach Kalendertag in `tz`.
- [ ] **Step 4:** `bun test` → alle PASS
- [ ] **Step 5:** `git init && git add usage.ts usage.test.ts DESIGN.md PLAN.md && git commit -m "feat: Logik für Claude-Nutzung"`

### Task 2: Plugin `tui.tsx` + Einbindung + Sichtprüfung

**Files:**
- Create: `tui.tsx`
- Create/Modify: `/root/.config/opencode/cli.json` → `{"plugins": ["/root/.config/opencode/tui-plugins/claude-usage"]}`

**Interfaces – Consumes:** alles aus Task 1.

- [ ] **Step 1: `tui.tsx`** – `export default Plugin.define({ id: "claude-usage", setup(context) })`:
  - Zustand: `context.storage.store("data", {initial:{snapshot:null, error:null, warn:{}}})` (Snapshot als JSON, Datum als ISO-String) und `store("view", {initial:{open:true}})`
  - `refresh(force)`: kein Parallel-Lauf (laufendes Promise wiederverwenden), ohne `force` höchstens 1×/min; bei Fehler `snapshot` behalten, `error` setzen; danach `nextWarnings` → `context.ui.toast.show({title:"Claude", message, variant:"warning"})`
  - Timer 5 min + `context.data.on("session.execution.succeeded", …)`; Sekundentakt nur für Altersanzeige (60 s); Cleanup gibt alles frei
  - Slot `append: "sidebar.content"`: Layout wie DESIGN.md (Kopf fett + Pfeil + rechts Alter; eingeklappt Kurzform; Zeilen Label/Balken/Prozent + gedämpfte Reset-Zeile; Fehlerzeile gedämpft bzw. `warning`-Farbe); `onMouseUp` auf Kopf klappt, auf Inhalt öffnet Dialog
  - Befehl via `context.keymap.layer`: `id "claude-usage.show"`, `title "Claude-Nutzung anzeigen"`, `group "Claude"`, `palette: true`, `slash: {name: "usage-claude"}`, `run: openDialog`
  - Dialog via `context.ui.dialog.show` (Größe `medium`), Inhalt wie DESIGN.md, Taste `r` → `refresh(true)` über eine Keymap-Layer im Dialog-Component
- [ ] **Step 2: Einbinden** – `cli.json` anlegen/ergänzen (bestehende Einträge erhalten)
- [ ] **Step 3: Sichtprüfung in tmux** – Wegwerf-Session per API anlegen, `opencode -s <id>` in `tmux` (160×45), `capture-pane`:
  Erwartet: Abschnitt „Claude Pro“ mit zwei Balken und Reset-Zeilen in der Leiste; `/usage` zeigt `usage-claude` in den Vorschlägen; Enter öffnet Dialog mit Aufteilung + Extra-Guthaben; `r` aktualisiert „Stand“; `esc` schließt. Log ohne Fehler: `grep -i claude-usage ~/.local/share/opencode/log/opencode.log`
- [ ] **Step 4:** Wegwerf-Session löschen, tmux beenden
- [ ] **Step 5:** `git add tui.tsx && git commit -m "feat: Leiste und /usage-claude"`

---

## Erweiterung „Usages“ (Spec: DESIGN.md › Erweiterung „Usages“)

Zusätzliche Global Constraints: Go-Daten nur über OpenCodes Server (`client.experimental.usage.limits`), kein
Schlüssel-Zugriff; Slot `sidebar.footer` (prepend) statt `sidebar.content`; Plugin-ID und Ordner `usages`.

Review Focus (zusätzlich): Go ohne Abo (`data.go` fehlt / `data: null`) → „nicht verbunden“ statt Absturz;
gleichnamige Fenster zweier Anbieter (beide „Woche“) dürfen sich bei Warnungen nicht gegenseitig stummschalten.

### Task 3: Logik für mehrere Anbieter (`usage.ts`)

**Interfaces – Produces:**
```ts
type Meter = { key: string; label: string; window: Window }   // key stabil (für Warnungen)
claudeMeters(s: Snapshot): Meter[]        // session→{key:"session",label:"5 Std"}, week→{key:"week",label:"Woche"},
                                          // weekModels→{key:`week-${label}`, label:`Woche ${label}`}
parseGoLimits(json: unknown): Meter[] | null  // json = data von /usage/limits; go.rolling→"5 Std", weekly→"Woche",
                                              // monthly→"Monat"; resetsAt (ms) → Date; ohne go → null
summary(meters: Meter[]): string          // "2 % · 20 % · 22 %", leer → ""
nextWarnings(state: WarnState, provider: { id: string; name: string }, meters: Meter[]): { state: WarnState; messages: string[] }
                                          // Schlüssel `${provider.id}:${meter.key}`, Text `${name} ${label}: ${p} % verbraucht`
```
- [ ] **Step 1: Tests** – `claudeMeters(parseUsage(SAMPLE))` → keys `["session","week"]`, labels `["5 Std","Woche"]`;
  `parseGoLimits` mit echter Antwort (rolling 2 / weekly 20 / monthly 22, `resetsAt: 1796054965000`) → 3 Meter,
  `resetsAt` als `Date`; `parseGoLimits({workspace:{}, budgets:[]})` und `parseGoLimits(null)` → `null`;
  `summary` → `"2 % · 20 % · 22 %"` bzw. `""`; `nextWarnings`-Tests auf neue Signatur (`{id:"claude",name:"Claude"}`,
  Text bleibt `"Claude Woche: 81 % verbraucht"`), dazu: Go-Woche 81 nach Claude-Woche 81 → eigene Meldung
  `"OpenCode Go Woche: 81 % verbraucht"`
- [ ] **Step 2:** `bun test` → FAIL
- [ ] **Step 3:** umsetzen
- [ ] **Step 4:** `bun test` → PASS
- [ ] **Step 5:** commit `feat: Logik für mehrere Anbieter`

### Task 4: Plugin `usages` mit Anbieter-Untermenüs

**Files:** Ordner `claude-usage` → `usages` umbenennen; `tui.tsx` (ID `usages`); `/root/.config/opencode/cli.json` (Pfad)

**Interfaces – Consumes:** Task 1–3.

- [ ] **Step 1: `tui.tsx` umbauen** – Speicher `data`: `{ claude: {snapshot,error,lastAttemptAt,blockedUntil}, go: {meters,fetchedAt,error,lastAttemptAt}, warn }`,
  `view`: `{ usages:true, claude:true, go:false, agy:false }`; Go-Abfrage über `context.client.experimental.usage.limits({ location })`
  mit `shouldFetch` (eigener `lastAttemptAt`); Slot `prepend: "sidebar.footer"` mit Kopf „Usages“ und drei Untermenüs
  (Claude, OpenCode Go, Antigravity „nicht eingerichtet“); Befehle `/usages` (Übersicht), `/usage-claude`, `/usage-go`
- [ ] **Step 2: Umbenennen + cli.json** – Pfad auf `/root/.config/opencode/tui-plugins/usages`
- [ ] **Step 3: Sichtprüfung tmux** – Erwartet: „Usages“ unten über dem Pfad; Claude offen mit 2 Balken; Go eingeklappt
  mit drei Prozentwerten; Antigravity „nicht eingerichtet“; `/usage-go` zeigt 3 Fenster mit Reset-Zeiten; `/usages` zeigt
  alle Anbieter; Context/MCP-Abschnitte unverändert; Log ohne Fehler
- [ ] **Step 4:** commit `feat: Usages mit Claude, OpenCode Go, Antigravity`

---

## Dashboard (Spec: DESIGN.md › Dashboard)

Review Focus (zusätzlich): Sommer-/Winterzeit-Tage (23/25 h) im Zeitraum; doppelte Protokollzeilen derselben Antwort;
Modell ohne Preis; leerer Zeitraum (keine Nutzung) → Diagramm leer statt Absturz; große Protokolle (131 MB) dürfen die
Oberfläche nicht minutenlang blockieren.

### Task 5: Statistik-Logik (`stats.ts`, `stats.test.ts`)

**Interfaces – Produces:**
```ts
type Tokens = { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }
type Price = { input: number; output: number; cacheRead: number; cacheWrite: number }   // $ pro 1 Mio.
type Row = { date: string; group: Group; source: "claude-code" | "opencode"; provider: string; model: string; tokens: Tokens; cost: number }
type Group = "Claude" | "OpenCode Go" | "OpenAI" | "Kostenlos" | "Sonstige"
dayWindows(now: Date, days: number, tz: string): { date: string; from: number; to: number }[]   // ältester zuerst, lokale Mitternacht
parseTranscript(text: string): ClaudeEntry[]          // nur assistant-Zeilen mit usage; id = `${message.id}:${requestId}`
claudeRows(entries: ClaudeEntry[], tz: string): Row[] // dedupliziert (größte output_tokens je id), je Tag+Modell+Quelle
openCodeRows(date: string, statsData: unknown): Row[]  // ohne providerID "claude-agent"
priceIndex(catalog: unknown): Record<string, Price>   // Schlüssel "provider/model"
priceFor(row: Row, index): Price | null                // Claude → "anthropic/<model>", sonst "<provider>/<model>", "-free" → 0
apiValue(t: Tokens, p: Price): number                  // $; 1h-Cache = 2 × input, reasoning zum output-Preis
summarize(rows: Row[], index, dates: string[]): Summary   // Summen gesamt, je Gruppe, je Modell, je Tag×Gruppe, Claude je Quelle
columns(values: number[][], height: number): (number | null)[][]   // gestapelte Säulen → Zeilen (oben→unten) mit Gruppen-Index je Zelle
formatTokens(n: number): string                        // 950 → "950", 1234 → "1,2 k", 42_800_000 → "42,8 M", 289_600_000 → "290 M"
formatUSD(n: number): string                            // 0.9032 → "0,90 $", 214.4 → "214 $"
```
- [ ] Tests zuerst (inkl. DST: `dayWindows` um 2026-10-25 → 25-h-Tag; doppelte Protokollzeilen; Modell ohne Preis → `null`), dann umsetzen, `bun test` grün, commit.

### Task 6: Dashboard-Seite + Datenladen (`dashboard.tsx`, `tui.tsx`)

- Route `usages.dashboard` (`ui.router.register`), `/usages` navigiert dorthin und merkt sich die vorherige Route; Tasten ←/→/r/esc/q.
- Laden: Statistik je Tag über `context.client.experimental.session.stats` (vergangene Tage im Speicher `days`), Protokolle
  dateiweise mit `await` zwischen Dateien (Cache nach Pfad+Größe+mtime), models.dev 1×/Tag (Speicher `prices`).
- Abschnitte laut DESIGN.md; Sichtprüfung in tmux; commit.
