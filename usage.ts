// Reine Logik für die Claude-Nutzungsanzeige: Login lesen, Nutzung abfragen, parsen, formatieren.
// Kein UI, kein OpenCode-Import – damit mit `bun test` prüfbar.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type Level = "ok" | "warn" | "high"
export type Window = { percent: number; resetsAt: Date | null }
export type Snapshot = {
  plan: string
  session: Window | null
  week: Window | null
  weekModels: { label: string; window: Window }[]
  breakdown: { label: string; percent: number }[]
  extra: { enabled: boolean; used: string; limit: string } | null
  fetchedAt: Date
}
/** Ein Limit-Fenster eines Anbieters; key ist stabil und dient als Warn-Schlüssel. */
export type Meter = { key: string; label: string; window: Window }
export type Creds = { token: string; expiresAt: number; plan: string }
export type FetchResult =
  | { ok: true; snapshot: Snapshot }
  | { ok: false; reason: "no-login" | "expired" | "network" | "http" | "rate-limit"; detail?: string; retryAfterMs?: number }
export type WarnState = Record<string, { resetsAt: string | null; notified: number }>

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
const PARTIAL = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"]
const LABELS: Record<string, string> = { Other: "Andere" }
const WEEKDAYS: Record<string, string> = { Sun: "So", Mon: "Mo", Tue: "Di", Wed: "Mi", Thu: "Do", Fri: "Fr", Sat: "Sa" }
const MINUTE = 60_000
const DEFAULT_BACKOFF = 5 * MINUTE
const MANUAL_GAP = 30_000
const AUTO_GAP = 2 * MINUTE
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export function level(percent: number): Level {
  if (percent >= 80) return "high"
  if (percent >= 50) return "warn"
  return "ok"
}

export function bar(percent: number, width: number): { fill: string; track: string } {
  const clamped = Math.min(100, Math.max(0, percent))
  const eighths = Math.round((clamped / 100) * width * 8)
  const full = Math.floor(eighths / 8)
  const rest = eighths % 8
  const fill = "█".repeat(full) + PARTIAL[rest]
  return { fill, track: "─".repeat(width - full - (rest ? 1 : 0)) }
}

type ZonedParts = { weekday: string; day: number; month: number; year: number; time: string }

function zoned(date: Date, tz: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date)
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ""
  return {
    weekday: WEEKDAYS[get("weekday")] ?? get("weekday"),
    day: Number(get("day")),
    month: Number(get("month")),
    year: Number(get("year")),
    time: `${get("hour")}:${get("minute")}`,
  }
}

function dayNumber(p: ZonedParts): number {
  return Date.UTC(p.year, p.month - 1, p.day) / DAY
}

function relative(ms: number, style: "short" | "long"): string {
  if (ms <= 0) return "jetzt"
  const totalMin = Math.floor(ms / MINUTE)
  if (totalMin < 60) return `in ${totalMin} min`
  const days = Math.floor(ms / DAY)
  const hours = Math.floor((ms % DAY) / HOUR)
  const minutes = totalMin % 60
  if (days === 0) return style === "short" ? `in ${hours} h ${String(minutes).padStart(2, "0")}` : `in ${hours} h ${minutes} min`
  if (style === "short" || hours === 0) return `in ${days} T`
  return `in ${days} T ${hours} h`
}

export function formatReset(at: Date, now: Date, tz: string, style: "short" | "long"): string {
  const a = zoned(at, tz)
  const dayDiff = dayNumber(a) - dayNumber(zoned(now, tz))
  let when: string
  if (style === "short") when = dayDiff === 0 ? a.time : `${a.weekday} ${a.time}`
  else if (dayDiff === 0) when = `heute ${a.time}`
  else if (dayDiff === 1) when = `morgen ${a.time}`
  else when = `${a.weekday} ${a.day}.${a.month}. ${a.time}`
  return `${when} · ${relative(at.getTime() - now.getTime(), style)}`
}

export function formatClock(at: Date, tz: string): string {
  return zoned(at, tz).time
}

export function formatAge(at: Date, now: Date): string {
  const ms = now.getTime() - at.getTime()
  if (ms < MINUTE) return "gerade eben"
  if (ms < HOUR) return `vor ${Math.floor(ms / MINUTE)} min`
  if (ms < DAY) return `vor ${Math.floor(ms / HOUR)} h`
  return `vor ${Math.floor(ms / DAY)} T`
}

export function formatMoney(amountMinor: number, currency: string, decimals: number): string {
  const value = amountMinor / 10 ** decimals
  try {
    return new Intl.NumberFormat("de-DE", {
      style: "currency",
      currency,
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })
      .format(value)
      .replace(/ /g, " ")
  } catch {
    return `${value.toFixed(decimals).replace(".", ",")} ${currency}`
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null

function parseDate(v: unknown): Date | null {
  if (typeof v !== "string") return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

function parseWindow(v: unknown): Window | null {
  if (!isObject(v) || typeof v.utilization !== "number") return null
  return { percent: Math.round(v.utilization), resetsAt: parseDate(v.resets_at) }
}

export function parseUsage(json: unknown, plan: string, now: Date): Snapshot {
  const j = isObject(json) ? json : {}
  const weekModels: Snapshot["weekModels"] = []
  for (const [key, label] of [
    ["seven_day_opus", "Opus"],
    ["seven_day_sonnet", "Sonnet"],
  ] as const) {
    const window = parseWindow(j[key])
    if (window) weekModels.push({ label, window })
  }

  const rows = isObject(j.seven_day_breakdown) && Array.isArray(j.seven_day_breakdown.rows) ? j.seven_day_breakdown.rows : []
  const breakdown = rows
    .filter((r): r is Record<string, unknown> => isObject(r) && typeof r.display_name === "string" && typeof r.percent === "number")
    .map((r) => ({ label: LABELS[r.display_name as string] ?? (r.display_name as string), percent: r.percent as number }))
    .sort((a, b) => b.percent - a.percent) // stabil: Gleichstand behält die API-Reihenfolge

  let extra: Snapshot["extra"] = null
  const e = j.extra_usage
  if (isObject(e) && typeof e.currency === "string") {
    const decimals = typeof e.decimal_places === "number" ? e.decimal_places : 2
    extra = {
      enabled: e.is_enabled === true,
      used: formatMoney(typeof e.used_credits === "number" ? e.used_credits : 0, e.currency, decimals),
      limit: typeof e.monthly_limit === "number" ? formatMoney(e.monthly_limit, e.currency, decimals) : "–",
    }
  }

  return {
    plan,
    session: parseWindow(j.five_hour),
    week: parseWindow(j.seven_day),
    weekModels,
    breakdown,
    extra,
    fetchedAt: now,
  }
}

function reviveWindow(v: unknown): Window | null {
  if (!isObject(v) || typeof v.percent !== "number") return null
  return { percent: v.percent, resetsAt: parseDate(v.resetsAt) }
}

/** Gegenstück zu JSON.stringify(snapshot): macht aus gespeicherten ISO-Strings wieder Datumswerte. */
export function reviveSnapshot(json: unknown): Snapshot | null {
  if (!isObject(json) || typeof json.plan !== "string") return null
  const fetchedAt = parseDate(json.fetchedAt)
  if (!fetchedAt) return null
  const models = Array.isArray(json.weekModels) ? json.weekModels : []
  return {
    plan: json.plan,
    session: reviveWindow(json.session),
    week: reviveWindow(json.week),
    weekModels: models.flatMap((m) => {
      const window = isObject(m) && typeof m.label === "string" ? reviveWindow(m.window) : null
      return window ? [{ label: (m as { label: string }).label, window }] : []
    }),
    breakdown: Array.isArray(json.breakdown) ? (json.breakdown as Snapshot["breakdown"]) : [],
    extra: isObject(json.extra) ? (json.extra as Snapshot["extra"]) : null,
    fetchedAt,
  }
}

export function defaultCredentialsPath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), ".credentials.json")
}

/** Liest den Claude-Code-Login nur aus – schreibt oder erneuert ihn nie. */
export function loadCredentials(path: string = defaultCredentialsPath()): Creds | null {
  try {
    const oauth = JSON.parse(readFileSync(path, "utf8"))?.claudeAiOauth
    if (!isObject(oauth) || typeof oauth.accessToken !== "string" || !oauth.accessToken) return null
    const sub = typeof oauth.subscriptionType === "string" ? oauth.subscriptionType : ""
    return {
      token: oauth.accessToken,
      expiresAt: typeof oauth.expiresAt === "number" ? oauth.expiresAt : Number.MAX_SAFE_INTEGER,
      plan: sub ? sub.charAt(0).toUpperCase() + sub.slice(1) : "Claude",
    }
  } catch {
    return null
  }
}

export async function fetchUsage(creds: Creds, now: Date, fetchFn: typeof fetch = fetch): Promise<FetchResult> {
  if (creds.expiresAt <= now.getTime()) return { ok: false, reason: "expired" }
  let res: Response
  try {
    res = await fetchFn(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${creds.token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (err) {
    return { ok: false, reason: "network", detail: err instanceof Error ? err.message : String(err) }
  }
  if (res.status === 401) return { ok: false, reason: "expired", detail: "HTTP 401" }
  if (res.status === 429) {
    const seconds = Number(res.headers.get("retry-after"))
    const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_BACKOFF
    return { ok: false, reason: "rate-limit", detail: "HTTP 429", retryAfterMs }
  }
  if (!res.ok) return { ok: false, reason: "http", detail: `HTTP ${res.status}` }
  let snapshot: Snapshot
  try {
    snapshot = parseUsage(await res.json(), creds.plan, now)
  } catch {
    return { ok: false, reason: "http", detail: "ungültige Antwort" }
  }
  // Undokumentierter Endpunkt: ohne beide Hauptfenster lieber Fehler melden als gute Werte überschreiben
  if (!snapshot.session && !snapshot.week) return { ok: false, reason: "http", detail: "unerwartete Antwort" }
  return { ok: true, snapshot }
}

/**
 * Darf jetzt abgefragt werden? Der Endpunkt ist rate-limitiert (HTTP 429 + Retry-After), und mehrere
 * OpenCode-Fenster teilen sich lastAttemptAt/blockedUntil über den gemeinsamen Plugin-Speicher.
 */
export function shouldFetch(input: { now: Date; force: boolean; lastAttemptAt: Date | null; blockedUntil: Date | null }): boolean {
  const { now, force, lastAttemptAt, blockedUntil } = input
  if (blockedUntil && now.getTime() < blockedUntil.getTime()) return false
  if (!lastAttemptAt) return true
  return now.getTime() - lastAttemptAt.getTime() >= (force ? MANUAL_GAP : AUTO_GAP)
}

/** Reset-Zeit auf die Minute gerundet – die API liefert schwankende Sekundenbruchteile. */
function resetKey(at: Date | null): string | null {
  return at ? new Date(Math.round(at.getTime() / MINUTE) * MINUTE).toISOString() : null
}

export function claudeMeters(s: Snapshot): Meter[] {
  const meters: Meter[] = []
  if (s.session) meters.push({ key: "session", label: "5 Std", window: s.session })
  if (s.week) meters.push({ key: "week", label: "Woche", window: s.week })
  for (const m of s.weekModels) meters.push({ key: `week-${m.label}`, label: `Woche ${m.label}`, window: m.window })
  return meters
}

/** `data` aus OpenCodes GET /api/experimental/usage/limits → Go-Fenster, oder null ohne Go-Abo. */
export function parseGoLimits(json: unknown): Meter[] | null {
  if (!isObject(json) || !isObject(json.go)) return null
  const go = json.go
  const meters: Meter[] = []
  for (const [key, label] of [
    ["rolling", "5 Std"],
    ["weekly", "Woche"],
    ["monthly", "Monat"],
  ] as const) {
    const m = go[key]
    if (!isObject(m) || typeof m.percent !== "number") continue
    const resetsAt = typeof m.resetsAt === "number" ? new Date(m.resetsAt) : null
    meters.push({ key, label, window: { percent: Math.round(m.percent), resetsAt } })
  }
  return meters.length ? meters : null
}

export function summary(meters: Meter[]): string {
  return meters.map((m) => `${m.window.percent} %`).join(" · ")
}

export function nextWarnings(
  state: WarnState,
  provider: { id: string; name: string },
  meters: Meter[],
): { state: WarnState; messages: string[] } {
  const next: WarnState = { ...state }
  const messages: string[] = []
  for (const meter of meters) {
    const key = `${provider.id}:${meter.key}`
    const resetsAt = resetKey(meter.window.resetsAt)
    const prev = state[key]
    const notified = prev && prev.resetsAt === resetsAt ? prev.notified : 0
    const percent = meter.window.percent
    const threshold = percent >= 95 ? 95 : percent >= 80 ? 80 : 0
    if (threshold > notified) {
      messages.push(`${provider.name} ${meter.label}: ${percent} % verbraucht`)
      next[key] = { resetsAt, notified: threshold }
    } else {
      next[key] = { resetsAt, notified }
    }
  }
  return { state: next, messages }
}

/** Kurzform für einen eingeklappten Anbieter; alte Werte nach einem Fehler bekommen ein Warnzeichen. */
export function collapsedText(meters: Meter[], note: string | null): string {
  if (!meters.length) return note ?? ""
  return note ? `⚠ ${summary(meters)}` : summary(meters)
}

/** Erkennt, ob Antigravity (`antigravity-acp` oder `antigravity*`) in OpenCode aktiv ist. */
export function hasAntigravity(
  providers: readonly { id?: string }[] | undefined,
  models: readonly { providerID?: string }[] | undefined,
): boolean {
  const isAgy = (id: string | undefined) =>
    typeof id === "string" && (id === "antigravity-acp" || id.startsWith("antigravity"))
  return Boolean(providers?.some((p) => isAgy(p.id)) || models?.some((m) => isAgy(m.providerID)))
}
