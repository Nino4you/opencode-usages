/** @jsxImportSource @opentui/solid */
// OpenCode-TUI-Plugin: Claude-Abo-Nutzung in der rechten Leiste und per /usage-claude.
// Design: ./DESIGN.md · Logik: ./usage.ts
import { Plugin } from "@opencode/plugin/tui"
import { createSignal, For, Show } from "solid-js"
import {
  bar,
  fetchUsage,
  formatAge,
  formatClock,
  formatReset,
  level,
  loadCredentials,
  nextWarnings,
  reviveSnapshot,
  shouldFetch,
  type FetchResult,
  type Snapshot,
  type WarnState,
  type Window,
} from "./usage"

const REFRESH_EVERY = 5 * 60_000
const TICK = 30_000
const SIDEBAR_BAR = 20
const DIALOG_BAR = 44
const SHARE_BAR = 22

type ErrorReason = Extract<FetchResult, { ok: false }>["reason"]
type Stored = {
  snapshot: unknown
  error: { reason: ErrorReason; detail?: string } | null
  warn: WarnState
  lastAttemptAt: string | null // gemeinsam für alle OpenCode-Fenster
  blockedUntil: string | null // nach HTTP 429 (Retry-After)
}

const ERROR_TEXT: Record<ErrorReason, string> = {
  "no-login": "Nicht bei Claude angemeldet",
  expired: "Login abgelaufen – kurz `claude` starten",
  network: "Offline – zeige letzten Stand",
  http: "Abfrage fehlgeschlagen – zeige letzten Stand",
  "rate-limit": "Zu viele Abfragen – zeige letzten Stand",
}

const toDate = (iso: string | null | undefined) => (iso ? new Date(iso) : null)

export default Plugin.define({
  id: "claude-usage",
  setup(context) {
    const tz: string = typeof context.options.timeZone === "string" ? context.options.timeZone : "Europe/Berlin"
    const credentialsPath: string | undefined =
      typeof context.options.credentialsPath === "string" ? context.options.credentialsPath : undefined
    const theme = context.theme

    const [data, setData] = context.storage.store<Stored>("data", {
      initial: { snapshot: null, error: null, warn: {}, lastAttemptAt: null, blockedUntil: null },
    })
    const [view, setView] = context.storage.store("view", { initial: { open: true } })
    const [now, setNow] = createSignal(new Date())
    const [loading, setLoading] = createSignal(false)

    const snapshot = (): Snapshot | null => reviveSnapshot(data.snapshot)
    const errorText = () => {
      const e = data.error
      if (!e) return null
      const blocked = toDate(data.blockedUntil)
      if (e.reason === "rate-limit" && blocked) return `Zu viele Abfragen – wieder ab ${formatClock(blocked, tz)}`
      return e.reason === "http" && e.detail ? `${ERROR_TEXT.http} (${e.detail})` : ERROR_TEXT[e.reason]
    }
    const color = (percent: number) => {
      const l = level(percent)
      if (l === "high") return theme.text.feedback.error.base
      if (l === "warn") return theme.text.feedback.warning.base
      return theme.text.feedback.success.base
    }

    // ---------- Aktualisierung ----------
    let inflight: Promise<void> | null = null
    const refresh = (force = false): Promise<void> => {
      if (inflight) return inflight
      const start = new Date()
      const allowed = shouldFetch({
        now: start,
        force,
        lastAttemptAt: toDate(data.lastAttemptAt),
        blockedUntil: toDate(data.blockedUntil),
      })
      if (!allowed) return Promise.resolve()
      setLoading(true)
      inflight = (async () => {
        await setData((d) => {
          d.lastAttemptAt = start.toISOString()
        })
        const creds = loadCredentials(credentialsPath)
        const result: FetchResult = creds ? await fetchUsage(creds, new Date()) : { ok: false, reason: "no-login" }
        if (result.ok) {
          const warnings = nextWarnings(data.warn, result.snapshot)
          const stored = JSON.parse(JSON.stringify(result.snapshot))
          await setData((d) => {
            d.snapshot = stored
            d.error = null
            d.warn = warnings.state
            d.blockedUntil = null
          })
          for (const message of warnings.messages) {
            context.ui.toast.show({ title: "Claude", message, variant: "warning", duration: 8000 })
          }
        } else {
          await setData((d) => {
            d.error = { reason: result.reason, detail: result.detail }
            if (result.reason === "rate-limit") {
              d.blockedUntil = new Date(Date.now() + (result.retryAfterMs ?? 5 * 60_000)).toISOString()
            }
          })
        }
      })()
        .catch((err) => console.error("claude-usage: Aktualisierung fehlgeschlagen", err))
        .finally(() => {
          inflight = null
          setLoading(false)
          setNow(new Date())
        })
      return inflight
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

    const SidebarRow = (props: { label: string; window: Window }) => (
      <box>
        <box flexDirection="row" gap={1}>
          <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
            {props.label.padEnd(5)}
          </text>
          <Bar percent={props.window.percent} width={SIDEBAR_BAR} />
          <text fg={color(props.window.percent)} wrapMode="none" flexShrink={0}>
            {`${String(props.window.percent).padStart(3)} %`}
          </text>
        </box>
        <Show when={props.window.resetsAt}>
          {(at) => (
            <box paddingLeft={6}>
              <text fg={theme.text.muted} wrapMode="none" truncate>
                {`Reset ${formatReset(at(), now(), tz, "short")}`}
              </text>
            </box>
          )}
        </Show>
      </box>
    )

    const Sidebar = () => {
      const header = () => {
        const s = snapshot()
        return `Claude ${s?.plan ?? ""}`.trim()
      }
      const summary = () => {
        const s = snapshot()
        if (!s) return ""
        return ` (${[s.session, s.week].filter(Boolean).map((w) => `${w!.percent} %`).join(" · ")})`
      }
      return (
        <box>
          <box
            flexDirection="row"
            justifyContent="space-between"
            onMouseUp={() => void setView((v) => void (v.open = !v.open))}
          >
            <text fg={theme.text.base} wrapMode="none">
              {view.open ? "▼ " : "▶ "}
              <b>{header()}</b>
              <Show when={!view.open}>
                <span style={{ fg: theme.text.muted }}>{summary()}</span>
              </Show>
            </text>
            <Show when={view.open}>
              <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
                {loading() ? "lädt…" : snapshot() ? formatAge(snapshot()!.fetchedAt, now()) : ""}
              </text>
            </Show>
          </box>
          <Show when={view.open}>
            <box paddingLeft={2} onMouseUp={openDialog}>
              <Show when={snapshot()}>
                {(s) => (
                  <>
                    <Show when={s().session}>{(w) => <SidebarRow label="5 Std" window={w()} />}</Show>
                    <Show when={s().week}>{(w) => <SidebarRow label="Woche" window={w()} />}</Show>
                    <For each={s().weekModels}>{(m) => <SidebarRow label={m.label} window={m.window} />}</For>
                  </>
                )}
              </Show>
              <Show when={errorText()}>
                <text fg={theme.text.feedback.warning.base}>{errorText()}</text>
              </Show>
              <Show when={!snapshot() && !errorText()}>
                <text fg={theme.text.muted}>lädt…</text>
              </Show>
            </box>
          </Show>
        </box>
      )
    }

    const DialogWindow = (props: { title: string; window: Window }) => (
      <box>
        <box flexDirection="row" justifyContent="space-between">
          <text fg={theme.text.base}>{props.title}</text>
          <text fg={color(props.window.percent)}>
            <b>{`${props.window.percent} %`}</b>
          </text>
        </box>
        <Bar percent={props.window.percent} width={DIALOG_BAR} />
        <Show when={props.window.resetsAt}>
          {(at) => <text fg={theme.text.muted}>{`Reset ${formatReset(at(), now(), tz, "long")}`}</text>}
        </Show>
      </box>
    )

    const UsageDialog = () => {
      context.keymap.layer(() => ({
        mode: "global",
        priority: 100,
        commands: [{ title: "Neu laden", bind: "r", run: () => void refresh(true) }],
      }))
      return (
        <box gap={1} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <box flexDirection="row" justifyContent="space-between">
            <text fg={theme.text.base}>
              <b>Claude-Nutzung</b>
            </text>
            <text fg={theme.text.muted}>{snapshot()?.plan ?? ""}</text>
          </box>
          <Show when={snapshot()} fallback={<text fg={theme.text.muted}>{errorText() ?? "lädt…"}</text>}>
            {(s) => (
              <>
                <Show when={s().session}>{(w) => <DialogWindow title="Sitzung · 5 Std" window={w()} />}</Show>
                <Show when={s().week}>{(w) => <DialogWindow title="Woche · alle Modelle" window={w()} />}</Show>
                <For each={s().weekModels}>{(m) => <DialogWindow title={`Woche · ${m.label}`} window={m.window} />}</For>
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
          <box flexDirection="row" justifyContent="space-between">
            <text fg={errorText() ? theme.text.feedback.warning.base : theme.text.muted}>
              {loading()
                ? "lädt…"
                : errorText() && snapshot()
                  ? errorText()!
                  : snapshot()
                    ? `Stand ${formatClock(snapshot()!.fetchedAt, tz)}`
                    : ""}
            </text>
            <text fg={theme.text.muted}>r neu · esc zu</text>
          </box>
        </box>
      )
    }

    function openDialog() {
      context.ui.dialog.show(() => <UsageDialog />)
      context.ui.dialog.set({ size: "medium" })
      void refresh(true)
    }

    // ---------- Einhängen ----------
    context.ui.slot({ append: "sidebar.content", render: () => <Sidebar /> })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "claude-usage.show",
          title: "Claude-Nutzung anzeigen",
          group: "Claude",
          palette: true,
          slash: { name: "usage-claude" },
          run: () => openDialog(),
        },
      ],
    }))

    const stopEvent = context.data.on("session.execution.succeeded", () => void refresh())
    const refreshTimer = setInterval(() => void refresh(), REFRESH_EVERY)
    const tickTimer = setInterval(() => setNow(new Date()), TICK)
    void refresh() // gespeicherter Stand ist sofort sichtbar; abgefragt wird nur, wenn er alt genug ist

    return () => {
      stopEvent()
      clearInterval(refreshTimer)
      clearInterval(tickTimer)
    }
  },
})
