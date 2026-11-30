/** @jsxImportSource @opentui/solid */
// OpenCode-TUI-Plugin „usages“: Abo-Limits je Anbieter unten in der rechten Leiste und per /usages.
// Design: ./DESIGN.md · Logik (getestet): ./usage.ts
import { Plugin } from "@opencode/plugin/tui"
import { createSignal, For, Show } from "solid-js"
import {
  bar,
  claudeMeters,
  fetchUsage,
  formatAge,
  formatClock,
  formatReset,
  level,
  loadCredentials,
  nextWarnings,
  parseGoLimits,
  reviveSnapshot,
  shouldFetch,
  summary,
  type FetchResult,
  type Meter,
  type Snapshot,
  type WarnState,
  type Window,
} from "./usage"

const REFRESH_EVERY = 5 * 60_000
const TICK = 30_000
const SIDEBAR_BAR = 18
const DIALOG_BAR = 44
const OVERVIEW_BAR = 30
const SHARE_BAR = 22

type ProviderID = "claude" | "go" | "agy"
type ErrorReason = Extract<FetchResult, { ok: false }>["reason"]
type Stored = {
  claude: {
    snapshot: unknown
    error: { reason: ErrorReason; detail?: string } | null
    lastAttemptAt: string | null // gemeinsam für alle OpenCode-Fenster
    blockedUntil: string | null // nach HTTP 429 (Retry-After)
  }
  go: { raw: unknown; fetchedAt: string | null; error: string | null; lastAttemptAt: string | null }
  warn: WarnState
}
type ProviderView = {
  id: ProviderID
  name: string
  meters: Meter[]
  fetchedAt: Date | null
  note: string | null // Fehler oder Status, z. B. „nicht eingerichtet“
  loading: boolean
}

const CLAUDE_ERRORS: Record<ErrorReason, string> = {
  "no-login": "Nicht bei Claude angemeldet",
  expired: "Login abgelaufen – kurz `claude` starten",
  network: "Offline – zeige letzten Stand",
  http: "Abfrage fehlgeschlagen – zeige letzten Stand",
  "rate-limit": "Zu viele Abfragen – zeige letzten Stand",
}
const LONG_TITLES: Record<string, string> = {
  session: "Sitzung · 5 Std",
  week: "Woche · alle Modelle",
  rolling: "5 Std",
  weekly: "Woche",
  monthly: "Monat",
}
const toDate = (iso: string | null | undefined) => (iso ? new Date(iso) : null)

export default Plugin.define({
  id: "usages",
  setup(context) {
    const tz: string = typeof context.options.timeZone === "string" ? context.options.timeZone : "Europe/Berlin"
    const credentialsPath: string | undefined =
      typeof context.options.credentialsPath === "string" ? context.options.credentialsPath : undefined
    const theme = context.theme

    const [data, setData] = context.storage.store<Stored>("data", {
      initial: {
        claude: { snapshot: null, error: null, lastAttemptAt: null, blockedUntil: null },
        go: { raw: null, fetchedAt: null, error: null, lastAttemptAt: null },
        warn: {},
      },
    })
    const [view, setView] = context.storage.store<Record<"usages" | ProviderID, boolean>>("view", {
      initial: { usages: true, claude: true, go: false, agy: false },
    })
    const [now, setNow] = createSignal(new Date())
    const [loading, setLoading] = createSignal<Record<ProviderID, boolean>>({ claude: false, go: false, agy: false })
    const setBusy = (id: ProviderID, busy: boolean) => setLoading((l) => ({ ...l, [id]: busy }))

    const color = (percent: number) => {
      const l = level(percent)
      if (l === "high") return theme.text.feedback.error.base
      if (l === "warn") return theme.text.feedback.warning.base
      return theme.text.feedback.success.base
    }
    const showWarnings = (messages: string[]) => {
      for (const message of messages) {
        context.ui.toast.show({ title: "Usages", message, variant: "warning", duration: 8000 })
      }
    }

    // ---------- Anbieter-Ansichten ----------
    const claudeSnapshot = (): Snapshot | null => reviveSnapshot(data.claude.snapshot)
    const claudeNote = () => {
      const e = data.claude.error
      if (!e) return null
      const blocked = toDate(data.claude.blockedUntil)
      if (e.reason === "rate-limit" && blocked) return `Zu viele Abfragen – wieder ab ${formatClock(blocked, tz)}`
      return e.reason === "http" && e.detail ? `${CLAUDE_ERRORS.http} (${e.detail})` : CLAUDE_ERRORS[e.reason]
    }
    const claudeView = (): ProviderView => {
      const s = claudeSnapshot()
      return {
        id: "claude",
        name: `Claude ${s?.plan ?? ""}`.trim(),
        meters: s ? claudeMeters(s) : [],
        fetchedAt: s?.fetchedAt ?? null,
        note: claudeNote(),
        loading: loading().claude,
      }
    }
    const goView = (): ProviderView => {
      const meters = parseGoLimits(data.go.raw)
      const fetched = toDate(data.go.fetchedAt)
      return {
        id: "go",
        name: "OpenCode Go",
        meters: meters ?? [],
        fetchedAt: fetched,
        note: data.go.error ?? (fetched && !meters ? "nicht verbunden" : null),
        loading: loading().go,
      }
    }
    const agyView = (): ProviderView => ({
      id: "agy",
      name: "Antigravity",
      meters: [],
      fetchedAt: null,
      note: "nicht eingerichtet",
      loading: false,
    })
    const providers = () => [claudeView(), goView(), agyView()]
    const providerView = (id: ProviderID) => providers().find((p) => p.id === id)!

    // ---------- Aktualisierung ----------
    let claudeInflight: Promise<void> | null = null
    const refreshClaude = (force = false): Promise<void> => {
      if (claudeInflight) return claudeInflight
      const start = new Date()
      const allowed = shouldFetch({
        now: start,
        force,
        lastAttemptAt: toDate(data.claude.lastAttemptAt),
        blockedUntil: toDate(data.claude.blockedUntil),
      })
      if (!allowed) return Promise.resolve()
      setBusy("claude", true)
      claudeInflight = (async () => {
        await setData((d) => {
          d.claude.lastAttemptAt = start.toISOString()
        })
        const creds = loadCredentials(credentialsPath)
        const result: FetchResult = creds ? await fetchUsage(creds, new Date()) : { ok: false, reason: "no-login" }
        if (result.ok) {
          const warnings = nextWarnings(data.warn, { id: "claude", name: "Claude" }, claudeMeters(result.snapshot))
          const stored = JSON.parse(JSON.stringify(result.snapshot))
          await setData((d) => {
            d.claude.snapshot = stored
            d.claude.error = null
            d.claude.blockedUntil = null
            d.warn = warnings.state
          })
          showWarnings(warnings.messages)
        } else {
          await setData((d) => {
            d.claude.error = { reason: result.reason, detail: result.detail }
            if (result.reason === "rate-limit") {
              d.claude.blockedUntil = new Date(Date.now() + (result.retryAfterMs ?? 5 * 60_000)).toISOString()
            }
          })
        }
      })()
        .catch((err) => console.error("usages: Claude-Aktualisierung fehlgeschlagen", err))
        .finally(() => {
          claudeInflight = null
          setBusy("claude", false)
          setNow(new Date())
        })
      return claudeInflight
    }

    let goInflight: Promise<void> | null = null
    const refreshGo = (force = false): Promise<void> => {
      if (goInflight) return goInflight
      const start = new Date()
      if (!shouldFetch({ now: start, force, lastAttemptAt: toDate(data.go.lastAttemptAt), blockedUntil: null })) {
        return Promise.resolve()
      }
      setBusy("go", true)
      goInflight = (async () => {
        await setData((d) => {
          d.go.lastAttemptAt = start.toISOString()
        })
        try {
          const location = context.location ?? context.data.location.default()
          const res = await context.client.experimental.usage.limits({ location: { directory: location.directory } })
          const raw = JSON.parse(JSON.stringify(res.data ?? null))
          const meters = parseGoLimits(raw)
          const warnings = meters ? nextWarnings(data.warn, { id: "go", name: "OpenCode Go" }, meters) : null
          await setData((d) => {
            d.go.raw = raw
            d.go.fetchedAt = new Date().toISOString()
            d.go.error = null
            if (warnings) d.warn = warnings.state
          })
          if (warnings) showWarnings(warnings.messages)
        } catch (err) {
          console.error("usages: Go-Abfrage fehlgeschlagen", err)
          await setData((d) => {
            d.go.error = "Abfrage fehlgeschlagen – zeige letzten Stand"
          })
        }
      })().finally(() => {
        goInflight = null
        setBusy("go", false)
        setNow(new Date())
      })
      return goInflight
    }

    const refresh = (id: ProviderID | "all", force = false) => {
      if (id === "claude" || id === "all") void refreshClaude(force)
      if (id === "go" || id === "all") void refreshGo(force)
    }

    // ---------- Bausteine ----------
    const Bar = (props: { percent: number; width: number; fg?: unknown }) => {
      const b = () => bar(props.percent, props.width)
      return (
        <text wrapMode="none" flexShrink={0}>
          <span style={{ fg: (props.fg ?? color(props.percent)) as never }}>{b().fill}</span>
          <span style={{ fg: theme.text.muted }}>{b().track}</span>
        </text>
      )
    }

    const Percent = (props: { percent: number }) => (
      <text fg={color(props.percent)} wrapMode="none" flexShrink={0}>
        {`${String(props.percent).padStart(3)} %`}
      </text>
    )

    const MeterRow = (props: { meter: Meter; width: number; labelWidth: number }) => (
      <box>
        <box flexDirection="row" gap={1}>
          <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
            {props.meter.label.padEnd(props.labelWidth)}
          </text>
          <Bar percent={props.meter.window.percent} width={props.width} />
          <Percent percent={props.meter.window.percent} />
        </box>
        <Show when={props.meter.window.resetsAt}>
          {(at) => (
            <box paddingLeft={props.labelWidth + 1}>
              <text fg={theme.text.muted} wrapMode="none" truncate>
                {`Reset ${formatReset(at(), now(), tz, "short")}`}
              </text>
            </box>
          )}
        </Show>
      </box>
    )

    const Arrow = (props: { open: boolean }) => <>{props.open ? "▼ " : "▶ "}</>

    const ProviderSection = (props: { provider: ProviderView }) => {
      const open = () => view[props.provider.id]
      const right = () => {
        const p = props.provider
        if (open()) return p.loading ? "lädt…" : p.fetchedAt ? formatAge(p.fetchedAt, now()) : ""
        return p.meters.length ? summary(p.meters) : (p.note ?? "")
      }
      return (
        <box>
          <box
            flexDirection="row"
            justifyContent="space-between"
            gap={1}
            onMouseUp={() => void setView((v) => void (v[props.provider.id] = !v[props.provider.id]))}
          >
            <text fg={theme.text.base} wrapMode="none" flexShrink={0}>
              <Arrow open={open()} />
              <b>{props.provider.name}</b>
            </text>
            <text fg={theme.text.muted} wrapMode="none" truncate>
              {right()}
            </text>
          </box>
          <Show when={open()}>
            <box paddingLeft={2} onMouseUp={() => openProvider(props.provider.id)}>
              <For each={props.provider.meters}>
                {(meter) => <MeterRow meter={meter} width={SIDEBAR_BAR} labelWidth={5} />}
              </For>
              <Show when={props.provider.note}>
                {(note) => (
                  <text fg={props.provider.meters.length ? theme.text.feedback.warning.base : theme.text.muted}>
                    {note()}
                  </text>
                )}
              </Show>
              <Show when={!props.provider.meters.length && !props.provider.note}>
                <text fg={theme.text.muted}>lädt…</text>
              </Show>
            </box>
          </Show>
        </box>
      )
    }

    const Sidebar = () => (
      <box>
        <box onMouseUp={() => void setView((v) => void (v.usages = !v.usages))}>
          <text fg={theme.text.base} wrapMode="none">
            <Arrow open={view.usages} />
            <b>Usages</b>
          </text>
        </box>
        <Show when={view.usages}>
          <box paddingLeft={2}>
            <For each={providers()}>{(p) => <ProviderSection provider={p} />}</For>
          </box>
        </Show>
      </box>
    )

    // ---------- Dialoge ----------
    const DialogFooter = (props: { provider: ProviderView | null }) => {
      const left = () => {
        const p = props.provider
        if (!p) return ""
        if (p.loading) return "lädt…"
        if (p.note && p.meters.length) return p.note
        return p.fetchedAt ? `Stand ${formatClock(p.fetchedAt, tz)}` : ""
      }
      return (
        <box flexDirection="row" justifyContent="space-between">
          <text fg={props.provider?.note && props.provider.meters.length ? theme.text.feedback.warning.base : theme.text.muted}>
            {left()}
          </text>
          <text fg={theme.text.muted}>r neu · esc zu</text>
        </box>
      )
    }

    const useReloadKey = (id: ProviderID | "all") =>
      context.keymap.layer(() => ({
        mode: "global",
        priority: 100,
        commands: [{ title: "Neu laden", bind: "r", run: () => refresh(id, true) }],
      }))

    const DialogWindow = (props: { meter: Meter }) => (
      <box>
        <box flexDirection="row" justifyContent="space-between">
          <text fg={theme.text.base}>{LONG_TITLES[props.meter.key] ?? props.meter.label}</text>
          <text fg={color(props.meter.window.percent)}>
            <b>{`${props.meter.window.percent} %`}</b>
          </text>
        </box>
        <Bar percent={props.meter.window.percent} width={DIALOG_BAR} />
        <Show when={props.meter.window.resetsAt}>
          {(at) => <text fg={theme.text.muted}>{`Reset ${formatReset(at(), now(), tz, "long")}`}</text>}
        </Show>
      </box>
    )

    const ClaudeExtras = () => (
      <Show when={claudeSnapshot()}>
        {(s) => (
          <>
            <Show when={s().breakdown.length > 0}>
              <box>
                <text fg={theme.text.base}>Woche nach Nutzung</text>
                <For each={s().breakdown}>
                  {(row) => (
                    <box flexDirection="row" gap={1}>
                      <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
                        {row.label.slice(0, 12).padEnd(12)}
                      </text>
                      <Bar percent={row.percent} width={SHARE_BAR} fg={theme.text.feedback.info.base} />
                      <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
                        {`${String(row.percent).padStart(3)} %`}
                      </text>
                    </box>
                  )}
                </For>
              </box>
            </Show>
            <Show when={s().extra}>
              {(e) => (
                <box flexDirection="row" gap={3}>
                  <text fg={theme.text.base} flexShrink={0}>
                    Extra-Guthaben
                  </text>
                  <text fg={theme.text.muted}>{`${e().enabled ? "an" : "aus"} · ${e().used} von ${e().limit}`}</text>
                </box>
              )}
            </Show>
          </>
        )}
      </Show>
    )

    const ProviderDialog = (props: { id: ProviderID }) => {
      useReloadKey(props.id)
      const p = () => providerView(props.id)
      return (
        <box gap={1} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <text fg={theme.text.base}>
            <b>{`${p().name} · Nutzung`}</b>
          </text>
          <Show when={p().meters.length} fallback={<text fg={theme.text.muted}>{p().note ?? "lädt…"}</text>}>
            <For each={p().meters}>{(meter) => <DialogWindow meter={meter} />}</For>
          </Show>
          <Show when={props.id === "claude"}>
            <ClaudeExtras />
          </Show>
          <DialogFooter provider={p()} />
        </box>
      )
    }

    const OverviewDialog = () => {
      useReloadKey("all")
      return (
        <box gap={1} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <text fg={theme.text.base}>
            <b>Usages</b>
          </text>
          <For each={providers()}>
            {(p) => (
              <box>
                <box flexDirection="row" justifyContent="space-between">
                  <text fg={theme.text.base}>
                    <b>{p.name}</b>
                  </text>
                  <text fg={theme.text.muted}>
                    {p.loading ? "lädt…" : p.fetchedAt ? `Stand ${formatClock(p.fetchedAt, tz)}` : ""}
                  </text>
                </box>
                <For each={p.meters}>{(meter) => <MeterRow meter={meter} width={OVERVIEW_BAR} labelWidth={5} />}</For>
                <Show when={p.note}>
                  {(note) => (
                    <text fg={p.meters.length ? theme.text.feedback.warning.base : theme.text.muted}>{note()}</text>
                  )}
                </Show>
              </box>
            )}
          </For>
          <box flexDirection="row" justifyContent="flex-end">
            <text fg={theme.text.muted}>r neu · esc zu</text>
          </box>
        </box>
      )
    }

    function openProvider(id: ProviderID) {
      context.ui.dialog.show(() => <ProviderDialog id={id} />)
      context.ui.dialog.set({ size: "medium" })
      if (id !== "agy") refresh(id, true)
    }
    function openOverview() {
      context.ui.dialog.show(() => <OverviewDialog />)
      context.ui.dialog.set({ size: "medium" })
      refresh("all", true)
    }

    // ---------- Einhängen ----------
    context.ui.slot({ prepend: "sidebar.footer", render: () => <Sidebar /> })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "usages.show",
          title: "Usages: alle Anbieter",
          group: "Usages",
          palette: true,
          slash: { name: "usages" },
          run: () => openOverview(),
        },
        {
          id: "usages.claude",
          title: "Usages: Claude",
          group: "Usages",
          palette: true,
          slash: { name: "usage-claude" },
          run: () => openProvider("claude"),
        },
        {
          id: "usages.go",
          title: "Usages: OpenCode Go",
          group: "Usages",
          palette: true,
          slash: { name: "usage-go" },
          run: () => openProvider("go"),
        },
      ],
    }))

    const stopEvent = context.data.on("session.execution.succeeded", () => refresh("all"))
    const refreshTimer = setInterval(() => refresh("all"), REFRESH_EVERY)
    const tickTimer = setInterval(() => setNow(new Date()), TICK)
    refresh("all") // gespeicherter Stand ist sofort sichtbar; abgefragt wird nur, wenn er alt genug ist

    return () => {
      stopEvent()
      clearInterval(refreshTimer)
      clearInterval(tickTimer)
    }
  },
})
