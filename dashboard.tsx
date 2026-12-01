/** @jsxImportSource @opentui/solid */
// Vollbild-Dashboard für /usages: Limits, Tokens pro Tag, Gesamtsummen, API-Gegenwert, Anbieter und Modelle.
// Logik (getestet): ./stats.ts · Spec: DESIGN.md › Dashboard
import { homedir } from "node:os"
import { join } from "node:path"
import { createEffect, createMemo, createSignal, ErrorBoundary, For, on, Show } from "solid-js"
import { loadClaudeEntries } from "./transcripts"
import { bar, formatClock, formatReset, type Meter } from "./usage"
import {
  bucket,
  bucketSize,
  claudeRows,
  columns,
  dayWindows,
  formatTokens,
  formatUSD,
  groupFor,
  GROUPS,
  openCodeRows,
  priceFor,
  priceIndex,
  priceKeys,
  runs,
  shortDate,
  shouldFetchPrices,
  subscriptionCost,
  summarize,
  worthIt,
  type Group,
  type Price,
  type Row,
  type Subscription,
} from "./stats"

const MODELS_DEV = "https://models.dev/api.json"
const DAY = 86_400_000
const RANGES = [7, 30, 90]
const PANEL = "usages.dashboard"
const CHART_HEIGHT = 8
const AXIS = 7 // Breite der y-Beschriftung

export type DashboardProvider = { id: string; name: string; meters: Meter[]; note: string | null; loading: boolean }
export type DashboardDeps = {
  tz: string
  subscriptions: Subscription[]
  providers: () => DashboardProvider[]
  color: (percent: number) => unknown
  refreshLimits: () => void
}

export function registerDashboard(context: any, deps: DashboardDeps): { open: () => void; dispose: () => void } {
  const { tz } = deps
  const [days, setDays] = context.storage.store("days", { initial: { cache: {} as Record<string, Row[]> } })
  const [prices, setPrices] = context.storage.store("prices", {
    initial: {
      fetchedAt: null as string | null,
      failedAt: null as string | null,
      providers: [] as string[],
      asked: [] as string[],
      index: {} as Record<string, Price>,
    },
  })

  async function loadOpenCode(windows: { date: string; from: number; to: number }[]): Promise<Row[]> {
    const today = windows[windows.length - 1]?.date
    const rows: Row[] = []
    const missing = windows.filter((w) => w.date === today || !days.cache[w.date])
    for (let i = 0; i < missing.length; i += 4) {
      await Promise.all(
        missing.slice(i, i + 4).map(async (w) => {
          const info = await context.client.experimental.session.stats({ from: w.from, to: w.to, timezone: tz, tools: "none" })
          const dayRows = openCodeRows(w.date, info)
          if (w.date === today) rows.push(...dayRows)
          else await setDays((d: { cache: Record<string, Row[]> }) => void (d.cache[w.date] = JSON.parse(JSON.stringify(dayRows))))
        }),
      )
    }
    for (const w of windows) {
      if (w.date !== today) rows.push(...(days.cache[w.date] ?? []).map((r) => ({ ...r, group: groupFor(r.provider, r.model) })))
    }
    return rows
  }

  async function loadPrices(rows: Row[]): Promise<Record<string, Price>> {
    const providers = new Set(rows.flatMap((r) => priceKeys(r).map((k) => k.split("/")[0])))
    // Schlüssel wie in priceFor; ein neues Modell, das beim letzten Laden noch nicht gefragt war, löst Neuladen aus
    const nonFree = rows.filter((r) => !r.model.endsWith("-free"))
    const keys = new Set(nonFree.map((r) => `${r.provider}/${r.model}`))
    const asked = new Set<string>(prices.asked)
    const complete =
      [...providers].every((p) => prices.providers.includes(p)) &&
      nonFree.every((r) => priceFor(r, prices.index) !== null || asked.has(`${r.provider}/${r.model}`))
    if (!shouldFetchPrices({ now: Date.now(), fetchedAt: prices.fetchedAt, failedAt: prices.failedAt, complete })) return prices.index
    try {
      const res = await fetch(MODELS_DEV, { signal: AbortSignal.timeout(15_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const wanted = new Set([...providers, "anthropic"])
      const index = Object.fromEntries(Object.entries(priceIndex(await res.json())).filter(([k]) => wanted.has(k.split("/")[0])))
      if (!Object.keys(index).length) throw new Error("Preisliste leer oder unbekanntes Format")
      await setPrices((d: any) => {
        d.fetchedAt = new Date().toISOString()
        d.failedAt = null
        d.providers = [...wanted]
        d.asked = [...keys]
        d.index = index
      })
      return index
    } catch (err) {
      console.error("usages: Preisliste nicht geladen", err)
      await setPrices((d: any) => void (d.failedAt = new Date().toISOString()))
      return prices.index // alte Preise sind besser als keine
    }
  }

  const Dashboard = (props: { width: () => number; close: () => void; toggleFullscreen?: () => void }) => {
    const theme = context.theme
    const groupColor: Record<Group, unknown> = {
      Claude: theme.text.feedback.warning.base,
      "OpenCode Go": theme.text.feedback.info.base,
      Antigravity: theme.text.feedback.error.base,
      OpenAI: theme.text.feedback.success.base,
      Kostenlos: theme.text.muted,
      Sonstige: theme.text.base, // text.action.primary ist keine Farbe, sondern ein Objekt (.disabled …)
    }
    const [range, setRange] = createSignal(30)
    const width = () => props.width()

    const [data, setData] = createSignal<{ rows: Row[]; prices: Record<string, Price>; dates: string[]; loadedAt: Date } | null>(null)
    const [busy, setBusy] = createSignal(false)
    const [error, setError] = createSignal<string | null>(null)
    let generation = 0
    const load = async (n: number) => {
      const gen = ++generation
      setBusy(true)
      setError(null)
      try {
        const windows = dayWindows(new Date(), n, tz)
        const dates = windows.map((w) => w.date)
        const inRange = new Set(dates)
        const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects")
        const maxRange = Math.max(...RANGES) + 2 // ältere Protokolldateien können nichts im Zeitraum enthalten
        const [entries, ocRows] = await Promise.all([
          loadClaudeEntries(projects, Date.now() - maxRange * DAY),
          loadOpenCode(windows),
        ])
        const rows = [...claudeRows(entries, tz).filter((r) => inRange.has(r.date)), ...ocRows]
        const index = await loadPrices(rows)
        if (gen === generation) setData({ rows, prices: index, dates, loadedAt: new Date() })
      } catch (err) {
        console.error("usages: Dashboard-Daten nicht geladen", err)
        if (gen === generation) setError("Laden fehlgeschlagen – zeige letzten Stand")
      } finally {
        if (gen === generation) setBusy(false)
      }
    }
    createEffect(on(range, (n) => void load(n)))
    const summary = createMemo(() => {
      const d = data()
      return d ? summarize(d.rows, d.prices, d.dates) : null
    })

    const back = () => props.close()
    const shift = (dir: number) => {
      const i = RANGES.indexOf(range())
      setRange(RANGES[Math.min(RANGES.length - 1, Math.max(0, i + dir))])
    }
    context.keymap.layer(() => ({
      mode: "global",
      priority: 100,
      commands: [
        { title: "Schließen", bind: "escape", run: back },
        { title: "Schließen", bind: "q", run: back },
        { title: "Vollbild umschalten", bind: "f", run: () => props.toggleFullscreen?.() },
        { title: "Kürzerer Zeitraum", bind: "left", run: () => shift(-1) },
        { title: "Längerer Zeitraum", bind: "right", run: () => shift(1) },
        { title: "7 Tage", bind: "1", run: () => void setRange(7) },
        { title: "30 Tage", bind: "2", run: () => void setRange(30) },
        { title: "90 Tage", bind: "3", run: () => void setRange(90) },
        {
          title: "Neu laden",
          bind: "r",
          run: () => {
            deps.refreshLimits()
            void load(range())
          },
        },
      ],
    }))

    // ---------- Bausteine ----------
    const muted = theme.text.muted
    const base = theme.text.base
    const inner = () => width() - 8 // Innenbreite einer Box: Seitenrand 2+2, Rahmen 1+1, Innenabstand 1+1
    const wide = () => inner() >= 118

    const Card = (p: { title: string; children: any; grow?: boolean }) => (
      <box
        border
        borderStyle="rounded"
        borderColor={muted}
        title={` ${p.title} `}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
        flexGrow={p.grow ? 1 : 0}
        flexBasis={p.grow ? 0 : undefined}
      >
        {p.children}
      </box>
    )
    const HBar = (p: { percent: number; width: number; fg?: unknown }) => {
      const b = () => bar(p.percent, p.width)
      return (
        <text wrapMode="none" flexShrink={0}>
          <span style={{ fg: (p.fg ?? deps.color(p.percent)) as never }}>{b().fill}</span>
          <span style={{ fg: muted }}>{b().track}</span>
        </text>
      )
    }
    const pct = (n: number) => `${String(Math.round(n)).padStart(3)} %`

    // Blickfang: lohnt sich das Abo?
    const Worth = () => {
      // Tage aus den geladenen Daten, nicht aus dem gewählten Zeitraum – sonst passt beim Umschalten nichts zusammen
      const days = () => data()?.dates.length ?? range()
      const subs = () => subscriptionCost(deps.subscriptions, days())
      const barWidth = () => Math.max(10, inner() - 16 - 11)
      return (
        <Show when={summary()}>
          {(s) => {
            const w = () => worthIt(s().groups, deps.subscriptions, days())
            const api = () => w().api
            const paid = () => w().paid
            const top = () => Math.max(api(), paid(), 0.0001)
            const verdict = () => {
              const { factor, saved } = w()
              if (factor === null || saved === null) return `${formatUSD(api())} Nutzung zu API-Listenpreisen`
              if (saved >= 0) return `${factor.toFixed(1).replace(".", ",")}× so viel genutzt wie bezahlt – ${formatUSD(saved)} gespart`
              return `Weniger genutzt als bezahlt – ${formatUSD(-saved)} nicht ausgeschöpft`
            }
            return (
              <Card title="Lohnt sich dein Abo?">
                <box flexDirection="row" gap={1}>
                  <text fg={muted} wrapMode="none" flexShrink={0}>
                    {"Abos anteilig".padEnd(15)}
                  </text>
                  <HBar percent={(paid() / top()) * 100} width={barWidth()} fg={base} />
                  <text fg={base} wrapMode="none" flexShrink={0}>
                    {formatUSD(paid()).padStart(9)}
                  </text>
                </box>
                <box flexDirection="row" gap={1}>
                  <text fg={muted} wrapMode="none" flexShrink={0}>
                    {"API-Gegenwert".padEnd(15)}
                  </text>
                  <HBar percent={(api() / top()) * 100} width={barWidth()} fg={theme.text.feedback.success.base} />
                  <text fg={theme.text.feedback.success.base} wrapMode="none" flexShrink={0}>
                    <b>{formatUSD(api()).padStart(9)}</b>
                  </text>
                </box>
                <text fg={base} paddingTop={1}>
                  <b>{verdict()}</b>
                </text>
                <text fg={muted}>
                  {subs()
                    .items.map((i) => `${i.name} ${formatUSD(i.usd)}`)
                    .join("   ") + `   (anteilig für ${days()} Tage)`}
                </text>
                <Show when={w().uncovered.length}>
                  <text fg={muted}>
                    {`Dazu ${w()
                      .uncovered.map((u) => `${u.group} ${formatUSD(u.apiValue)}`)
                      .join(", ")} bei Anbietern ohne hinterlegtes Abo (nicht verglichen).`}
                  </text>
                </Show>
                <Show when={s().total.unpricedModels.length}>
                  <text fg={muted}>{`Ohne Listenpreis, daher nicht eingerechnet: ${s().total.unpricedModels.join(", ")}`}</text>
                </Show>
              </Card>
            )
          }}
        </Show>
      )
    }

    const Limits = () => {
      const barWidth = () => Math.max(8, Math.min(28, inner() - 13 - 6 - 6 - 26 - 4))
      return (
        <Card title="Limits">
          <For each={deps.providers()}>
            {(prov) => (
              <box>
                <Show
                  when={prov.meters.length}
                  fallback={
                    <text wrapMode="none">
                      <span style={{ fg: base }}>{prov.name.padEnd(13)}</span>
                      <span style={{ fg: muted }}>{prov.note ?? ""}</span>
                    </text>
                  }
                >
                  <For each={prov.meters}>
                    {(m, i) => (
                      <box flexDirection="row" gap={1}>
                        <text fg={base} wrapMode="none" flexShrink={0}>
                          {(i() === 0 ? prov.name : "").padEnd(12)}
                        </text>
                        <text fg={muted} wrapMode="none" flexShrink={0}>
                          {m.label.padEnd(5)}
                        </text>
                        <HBar percent={m.window.percent} width={barWidth()} />
                        <text fg={deps.color(m.window.percent) as never} wrapMode="none" flexShrink={0}>
                          {pct(m.window.percent)}
                        </text>
                        <Show when={m.window.resetsAt}>
                          {(at) => (
                            <text fg={muted} wrapMode="none" truncate>
                              {`  Reset ${formatReset(at(), new Date(), tz, "short")}`}
                            </text>
                          )}
                        </Show>
                      </box>
                    )}
                  </For>
                  <Show when={prov.note}>
                    <text fg={theme.text.feedback.warning.base}>{`${"".padEnd(13)}${prov.note}`}</text>
                  </Show>
                </Show>
              </box>
            )}
          </For>
        </Card>
      )
    }

    const Chart = () => {
      const chartWidth = () => Math.max(20, inner() - AXIS - 2)
      const cols = createMemo(() => (summary() ? bucket(summary()!.perDay, chartWidth()) : []))
      const dayGroup = () => bucketSize(summary()?.perDay.length ?? 0, chartWidth())
      const totals = () => cols().map((c) => GROUPS.reduce((a, g) => a + c.byGroup[g], 0))
      const max = () => Math.max(0, ...totals())
      const layout = () => {
        const perCol = Math.max(1, Math.floor(chartWidth() / Math.max(1, cols().length)))
        return { barWidth: Math.min(6, Math.max(1, perCol - 1)), gap: perCol >= 2 ? 1 : 0 }
      }
      const grid = createMemo(() => columns(cols().map((c) => GROUPS.map((g) => c.byGroup[g])), CHART_HEIGHT))
      const plotWidth = () => {
        const n = cols().length
        return n * layout().barWidth + Math.max(0, n - 1) * layout().gap
      }
      const label = (r: number) => (r === 0 ? formatTokens(max()) : r === CHART_HEIGHT / 2 ? formatTokens(max() / 2) : "")
      const dateLine = () => {
        const c = cols()
        if (!c.length) return ""
        const w = plotWidth()
        const first = shortDate(c[0].date)
        const last = shortDate(c[c.length - 1].date)
        const mid = shortDate(c[Math.floor(c.length / 2)].date)
        const line = Array(Math.max(w, first.length + last.length + 2)).fill(" ")
        const put = (t: string, at: number) => t.split("").forEach((ch, i) => (line[at + i] = ch))
        put(first, 0)
        if (w > first.length + mid.length + last.length + 6) put(mid, Math.floor(w / 2 - mid.length / 2))
        put(last, line.length - last.length)
        return line.join("")
      }
      const used = () => GROUPS.filter((g) => summary()?.groups.some((x) => x.group === g))
      return (
        <Card title={dayGroup() > 1 ? `Tokens je ${dayGroup()} Tage` : "Tokens pro Tag"}>
          <Show
            when={max() > 0}
            fallback={<text fg={muted}>{busy() ? "Lädt …" : "Keine Nutzung in diesem Zeitraum."}</text>}
          >
            <text wrapMode="none" truncate>
              <For each={used()}>
                {(g) => (
                  <>
                    <span style={{ fg: groupColor[g] as never }}>■ </span>
                    <span style={{ fg: muted }}>{`${g}   `}</span>
                  </>
                )}
              </For>
            </text>
            <box paddingTop={1}>
              <For each={grid()}>
                {(row, r) => (
                  <text wrapMode="none">
                    <span style={{ fg: muted }}>{`${label(r()).padStart(AXIS)} ${label(r()) ? "┤" : "│"}`}</span>
                    <For each={runs(row, layout().barWidth, layout().gap)}>
                      {(run) => <span style={{ fg: (run.group === null ? muted : groupColor[GROUPS[run.group]]) as never }}>{run.text}</span>}
                    </For>
                  </text>
                )}
              </For>
              <text fg={muted} wrapMode="none">{`${"0".padStart(AXIS)} └${"─".repeat(plotWidth())}`}</text>
              <text fg={muted} wrapMode="none">{`${" ".repeat(AXIS + 2)}${dateLine()}`}</text>
            </box>
          </Show>
        </Card>
      )
    }

    const Usage = () => (
      <Show when={summary()}>
        {(s) => {
          const t = () => s().total.tokens
          const cacheShare = () => (s().total.all ? (t().cacheRead / s().total.all) * 100 : 0)
          return (
            <Card title="Verbrauch">
              <text wrapMode="none">
                <b>
                  <span style={{ fg: base }}>{`${formatTokens(s().total.all)} Tokens`}</span>
                </b>
                <span style={{ fg: muted }}>{`   davon ${Math.round(cacheShare())} % aus dem Cache`}</span>
              </text>
              <box paddingTop={1}>
                <For
                  each={[
                    ["Eingabe", t().input, "Cache lesen", t().cacheRead],
                    ["Ausgabe", t().output + t().reasoning, "Cache schreiben", t().cacheWrite5m + t().cacheWrite1h],
                  ] as const}
                >
                  {([l1, v1, l2, v2]) => (
                    <text wrapMode="none">
                      <span style={{ fg: muted }}>{l1.padEnd(10)}</span>
                      <span style={{ fg: base }}>{formatTokens(v1).padStart(8)}</span>
                      <span style={{ fg: muted }}>{`      ${l2.padEnd(17)}`}</span>
                      <span style={{ fg: base }}>{formatTokens(v2).padStart(8)}</span>
                    </text>
                  )}
                </For>
              </box>
            </Card>
          )
        }}
      </Show>
    )

    const Providers = () => (
      <Card title="Anbieter" grow={wide()}>
        <text fg={muted} wrapMode="none">{`${"".padEnd(22)}${"Tokens".padStart(8)}  ${"API-Wert".padStart(9)}  Anteil`}</text>
        <For each={summary()?.groups ?? []}>
          {(g) => (
            <box>
              <box flexDirection="row" gap={2}>
                <text wrapMode="none" flexShrink={0}>
                  <span style={{ fg: groupColor[g.group] as never }}>■ </span>
                  <span style={{ fg: base }}>{g.group.padEnd(20)}</span>
                  <span style={{ fg: base }}>{formatTokens(g.all).padStart(8)}</span>
                  <span style={{ fg: muted }}>{`  ${(formatUSD(g.apiValue) + (g.unpricedModels ? "*" : " ")).padStart(10)}`}</span>
                </text>
                <HBar percent={(g.all / (summary()?.total.all || 1)) * 100} width={10} fg={groupColor[g.group]} />
                <text fg={muted} wrapMode="none">{pct((g.all / (summary()?.total.all || 1)) * 100)}</text>
              </box>
              <Show when={g.group === "Claude"}>
                <For each={summary()?.claudeVia ?? []}>
                  {(v) => (
                    <text fg={muted} wrapMode="none">
                      {`  ${(v.via === "OpenCode" ? "über OpenCode" : "Claude Code direkt").padEnd(20)}${formatTokens(v.all).padStart(8)}  ${formatUSD(v.apiValue).padStart(9)}`}
                    </text>
                  )}
                </For>
              </Show>
            </box>
          )}
        </For>
      </Card>
    )

    const Models = () => (
      <Card title="Modelle" grow={wide()}>
        <text fg={muted} wrapMode="none">{`${"".padEnd(28)}${"Tokens".padStart(8)}  ${"Cache".padStart(5)}  ${"API-Wert".padStart(9)}`}</text>
        <For each={(summary()?.models ?? []).slice(0, 10)}>
          {(m) => (
            <text wrapMode="none" truncate>
              <span style={{ fg: groupColor[m.group] as never }}>■ </span>
              <span style={{ fg: base }}>{m.model.slice(0, 25).padEnd(26)}</span>
              <span style={{ fg: base }}>{formatTokens(m.all).padStart(8)}</span>
              <span style={{ fg: muted }}>{`  ${`${Math.round(m.cacheShare * 100)} %`.padStart(5)}  ${(m.priced ? formatUSD(m.apiValue) : "–").padStart(9)}`}</span>
            </text>
          )}
        </For>
      </Card>
    )

    const Key = (p: { k: string; label: string }) => (
      <>
        <span style={{ fg: base }}>{p.k}</span>
        <span style={{ fg: muted }}>{` ${p.label}    `}</span>
      </>
    )

    return (
      <box flexDirection="column" flexGrow={1} paddingLeft={2} paddingRight={2} paddingTop={1}>
        <box flexDirection="row" justifyContent="space-between" paddingBottom={1}>
          <text wrapMode="none">
            <b>
              <span style={{ fg: base }}>Usages</span>
            </b>
            <span style={{ fg: (error() ? theme.text.feedback.warning.base : muted) as never }}>
              {`   ${busy() ? "Lädt …" : (error() ?? (data() ? `Stand ${formatClock(data()!.loadedAt, tz)}` : ""))}`}
            </span>
          </text>
          <text wrapMode="none">
            <For each={RANGES}>
              {(n) => (
                <span style={{ fg: (n === range() ? base : muted) as never }}>{n === range() ? `[${n} Tage]  ` : `${n} Tage  `}</span>
              )}
            </For>
          </text>
        </box>
        <scrollbox flexGrow={1} focused>
          <box flexDirection="column" gap={0}>
            <Worth />
            <Limits />
            <Chart />
            <Usage />
            <box flexDirection={wide() ? "row" : "column"} gap={wide() ? 1 : 0}>
              <Show when={summary()?.groups.length}>
                <Providers />
              </Show>
              <Show when={summary()?.models.length}>
                <Models />
              </Show>
            </box>
          </box>
        </scrollbox>
        <box paddingTop={1} paddingBottom={1}>
          <text wrapMode="none" truncate>
            <Key k="←→" label="Zeitraum" />
            <Key k="r" label="Neu laden" />
            <Show when={props.toggleFullscreen}>
              <Key k="f" label="Vollbild" />
            </Show>
            <Key k="esc" label="Schließen" />
          </text>
        </box>
      </box>
    )
  }

  // Fehlergrenze: ein Zeichenfehler darf nie die ganze Oberfläche leeren
  const Guarded = (props: Parameters<typeof Dashboard>[0]) => (
    <ErrorBoundary
      fallback={(err: unknown) => (
        <text fg={context.theme.text.feedback.error.base}>{`Dashboard-Fehler: ${err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err)}`}</text>
      )}
    >
      <Dashboard {...props} />
    </ErrorBoundary>
  )

  // Seitenpanel neben dem Chat (host regelt Breite, Fokus und Vollbild)
  const unregister = context.ui.slot({
    append: "session.panel",
    render: (panel: any) => (
      <Show when={panel.name === PANEL}>
        <Guarded width={() => panel.width} close={() => panel.close()} toggleFullscreen={() => panel.toggleFullscreen()} />
      </Show>
    ),
  })

  return {
    open: () => {
      context.ui.dialog.clear()
      if (context.ui.panel.open(PANEL) !== false) return
      // keine Session offen → großes Fenster in der Mitte
      context.ui.dialog.show(() => <Guarded width={() => 108} close={() => context.ui.dialog.clear()} />)
      context.ui.dialog.set({ size: "xlarge", centered: true })
    },
    dispose: () => unregister?.(),
  }
}
