// Reine Logik fürs Usages-Dashboard: Tagesfenster, Claude-Protokolle, OpenCode-Statistik, Listenpreise,
// API-Gegenwert, Summen und Säulendiagramm. Kein UI, keine Ein-/Ausgabe – mit `bun test` geprüft.

export type Tokens = { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }
export type Price = { input: number; output: number; cacheRead: number; cacheWrite: number } // $ pro 1 Mio. Tokens
export type Group = "Claude" | "OpenCode Go" | "Antigravity" | "OpenAI" | "Kostenlos" | "Sonstige"
export type Via = "Claude Code" | "OpenCode"
export type Row = { date: string; group: Group; via: Via; provider: string; model: string; tokens: Tokens; cost: number }
export type ClaudeEntry = { id: string; timestamp: string; model: string; entrypoint: string; tokens: Tokens }
export type Agg = { tokens: Tokens; all: number; apiValue: number; cost: number }
export type Summary = {
  total: Agg & { unpricedModels: string[] } // Modelle ohne Listenpreis (nicht im API-Gegenwert)
  groups: (Agg & { group: Group; unpricedModels: number })[]
  models: (Agg & { group: Group; model: string; cacheShare: number; priced: boolean })[]
  perDay: { date: string; byGroup: Record<Group, number> }[]
  claudeVia: (Agg & { via: Via })[]
}

export const GROUPS: Group[] = ["Claude", "OpenCode Go", "Antigravity", "OpenAI", "Kostenlos", "Sonstige"]
const ZERO_PRICE: Price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const DAY = 86_400_000

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)
const zeroTokens = (): Tokens => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })
const allTokens = (t: Tokens) => t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h
function addTokens(a: Tokens, b: Tokens): Tokens {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite5m: a.cacheWrite5m + b.cacheWrite5m,
    cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h,
  }
}

// ---------- Zeit ----------

function zonedParts(ms: number, tz: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(ms))
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0)
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), min: get("minute"), s: get("second") }
}

/** Abstand der Zeitzone zu UTC zum Zeitpunkt ms. */
function offset(ms: number, tz: string): number {
  const p = zonedParts(ms, tz)
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(ms / 1000) * 1000
}

/** UTC-Zeitpunkt der lokalen Mitternacht von y-m-d in tz (sommerzeitfest). */
function localMidnight(y: number, m: number, d: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d)
  const first = guess - offset(guess, tz)
  return guess - offset(first, tz)
}

export function dateKey(ms: number, tz: string): string {
  const p = zonedParts(ms, tz)
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`
}

export function dayWindows(now: Date, days: number, tz: string): { date: string; from: number; to: number }[] {
  const today = zonedParts(now.getTime(), tz)
  const out: { date: string; from: number; to: number }[] = []
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d - i))
    const next = new Date(day.getTime() + DAY)
    out.push({
      date: day.toISOString().slice(0, 10),
      from: localMidnight(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), tz),
      to: localMidnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), tz),
    })
  }
  return out
}

// ---------- Claude-Code-Protokolle ----------

/** Eine Protokollzeile → Eintrag, oder null (keine Antwort, keine Nutzung, kaputt). */
export function parseTranscriptLine(line: string): ClaudeEntry | null {
  if (!line.includes('"usage"')) return null // schneller Vorfilter für große Dateien
  let o: unknown
  try {
    o = JSON.parse(line)
  } catch {
    return null
  }
  if (!isObject(o) || o.type !== "assistant" || !isObject(o.message) || !isObject(o.message.usage)) return null
  const u = o.message.usage
  const creation = isObject(u.cache_creation) ? u.cache_creation : null
  const tokens: Tokens = {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    reasoning: 0, // Thinking steckt bei Anthropic bereits in output_tokens
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite5m: creation ? num(creation.ephemeral_5m_input_tokens) : num(u.cache_creation_input_tokens),
    cacheWrite1h: creation ? num(creation.ephemeral_1h_input_tokens) : 0,
  }
  if (allTokens(tokens) === 0) return null
  const msgId = typeof o.message.id === "string" ? o.message.id : ""
  const reqId = typeof o.requestId === "string" ? o.requestId : ""
  const timestamp = typeof o.timestamp === "string" ? o.timestamp : ""
  const model = typeof o.message.model === "string" ? o.message.model : "unbekannt"
  return {
    id: msgId || reqId ? `${msgId}:${reqId}` : String(o.uuid ?? `${timestamp}|${model}`),
    timestamp,
    model,
    entrypoint: typeof o.entrypoint === "string" ? o.entrypoint : "cli",
    tokens,
  }
}

export function parseTranscript(text: string): ClaudeEntry[] {
  return text.split("\n").flatMap((line) => parseTranscriptLine(line) ?? [])
}

export function claudeRows(entries: ClaudeEntry[], tz: string): Row[] {
  const unique = new Map<string, ClaudeEntry>()
  for (const e of entries) {
    const prev = unique.get(e.id)
    if (!prev || e.tokens.output > prev.tokens.output) unique.set(e.id, e) // Streaming: vollständigste Zeile zählt
  }
  const rows = new Map<string, Row>()
  for (const e of unique.values()) {
    const ms = Date.parse(e.timestamp)
    if (Number.isNaN(ms)) continue
    const date = dateKey(ms, tz)
    const via: Via = e.entrypoint === "opencode" ? "OpenCode" : "Claude Code"
    const key = `${date}|${e.model}|${via}`
    const row = rows.get(key)
    if (row) row.tokens = addTokens(row.tokens, e.tokens)
    else rows.set(key, { date, group: "Claude", via, provider: "anthropic", model: e.model, tokens: { ...e.tokens }, cost: 0 })
  }
  return [...rows.values()]
}

// ---------- OpenCode-Statistik ----------

export function groupFor(provider: string, model: string): Group {
  if (model.endsWith("-free")) return "Kostenlos"
  if (provider === "opencode-go") return "OpenCode Go"
  if (provider === "antigravity-acp" || provider.startsWith("antigravity")) return "Antigravity"
  if (provider === "openai") return "OpenAI"
  if (provider === "anthropic") return "Claude"
  return "Sonstige"
}

/** Ein Tag aus GET /api/experimental/session/stats (`data`). claude-agent fehlt absichtlich: zählt über die Protokolle. */
export function openCodeRows(date: string, statsData: unknown): Row[] {
  if (!isObject(statsData) || !Array.isArray(statsData.models)) return []
  const rows: Row[] = []
  for (const m of statsData.models) {
    if (!isObject(m) || !isObject(m.model) || !isObject(m.tokens)) continue
    const provider = String(m.model.providerID ?? "")
    const model = String(m.model.id ?? "")
    if (!provider || provider === "claude-agent") continue
    const cache = isObject(m.tokens.cache) ? m.tokens.cache : {}
    rows.push({
      date,
      group: groupFor(provider, model),
      via: "OpenCode",
      provider,
      model,
      tokens: {
        input: num(m.tokens.input),
        output: num(m.tokens.output),
        reasoning: num(m.tokens.reasoning),
        cacheRead: num(cache.read),
        cacheWrite5m: num(cache.write),
        cacheWrite1h: 0,
      },
      cost: num(m.cost),
    })
  }
  return rows
}

// ---------- Preise ----------

/** models.dev-Katalog → "provider/model" → Preis. Modelle ohne Preis fehlen. */
export function priceIndex(catalog: unknown): Record<string, Price> {
  const index: Record<string, Price> = {}
  if (!isObject(catalog)) return index
  for (const [provider, info] of Object.entries(catalog)) {
    if (!isObject(info) || !isObject(info.models)) continue
    for (const [id, model] of Object.entries(info.models)) {
      if (!isObject(model) || !isObject(model.cost)) continue
      const c = model.cost
      if (typeof c.input !== "number" || typeof c.output !== "number") continue
      index[`${provider}/${id}`] = { input: c.input, output: c.output, cacheRead: num(c.cache_read), cacheWrite: num(c.cache_write) }
    }
  }
  return index
}

export function priceKeys(row: Row): string[] {
  const keys = [`${row.provider}/${row.model}`]
  if (row.provider === "antigravity-acp" || row.provider.startsWith("antigravity")) {
    keys.push(`anthropic/${row.model}`, `google/${row.model}`)
  }
  return keys
}

export function priceFor(row: Row, index: Record<string, Price>): Price | null {
  if (row.model.endsWith("-free")) return ZERO_PRICE
  for (const key of priceKeys(row)) {
    if (index[key]) return index[key]
  }
  return null
}

export function apiValue(t: Tokens, p: Price): number {
  return (
    (t.input * p.input +
      (t.output + t.reasoning) * p.output +
      t.cacheRead * p.cacheRead +
      t.cacheWrite5m * p.cacheWrite +
      t.cacheWrite1h * 2 * p.input) /
    1_000_000
  )
}

// ---------- Summen ----------

const emptyAgg = (): Agg => ({ tokens: zeroTokens(), all: 0, apiValue: 0, cost: 0 })
function addTo(agg: Agg, row: Row, value: number) {
  agg.tokens = addTokens(agg.tokens, row.tokens)
  agg.all += allTokens(row.tokens)
  agg.apiValue += value
  agg.cost += row.cost
}
const zeroGroups = () => Object.fromEntries(GROUPS.map((g) => [g, 0])) as Record<Group, number>

export function summarize(rows: Row[], index: Record<string, Price>, dates: string[]): Summary {
  const total = emptyAgg()
  const unpriced = new Map<string, Group>() // Modell → Gruppe
  const groups = new Map<Group, Agg>()
  const models = new Map<string, Agg & { group: Group; model: string; priced: boolean }>()
  const via = new Map<Via, Agg>()
  const perDay = dates.map((date) => ({ date, byGroup: zeroGroups() }))
  const dayIndex = new Map(dates.map((d, i) => [d, i]))

  for (const row of rows) {
    const price = priceFor(row, index)
    if (!price) unpriced.set(row.model, row.group)
    const value = price ? apiValue(row.tokens, price) : 0
    addTo(total, row, value)
    if (!groups.has(row.group)) groups.set(row.group, emptyAgg())
    addTo(groups.get(row.group)!, row, value)
    const mkey = `${row.group}|${row.model}`
    if (!models.has(mkey)) models.set(mkey, { ...emptyAgg(), group: row.group, model: row.model, priced: true })
    addTo(models.get(mkey)!, row, value)
    if (!price) models.get(mkey)!.priced = false
    if (row.group === "Claude") {
      if (!via.has(row.via)) via.set(row.via, emptyAgg())
      addTo(via.get(row.via)!, row, value)
    }
    const di = dayIndex.get(row.date)
    if (di !== undefined) perDay[di].byGroup[row.group] += allTokens(row.tokens)
  }

  const byAll = <T extends Agg>(a: T, b: T) => b.all - a.all
  const unpricedIn = (g: Group) => [...unpriced.values()].filter((x) => x === g).length
  return {
    total: { ...total, unpricedModels: [...unpriced.keys()].sort() },
    groups: [...groups].map(([group, agg]) => ({ ...agg, group, unpricedModels: unpricedIn(group) })).sort(byAll),
    models: [...models.values()].map((m) => ({ ...m, cacheShare: m.all ? m.tokens.cacheRead / m.all : 0 })).sort(byAll),
    perDay,
    claudeVia: [...via].map(([v, agg]) => ({ ...agg, via: v })).sort(byAll),
  }
}

// ---------- Diagramm ----------

/** Gestapelte Säulen: values[spalte][segment] → Zeilen von oben nach unten, je Zelle der Segment-Index oder null. */
export function columns(values: number[][], height: number): (number | null)[][] {
  const totals = values.map((v) => v.reduce((a, b) => a + b, 0))
  const max = Math.max(0, ...totals)
  const cells: (number | null)[][] = values.map(() => Array<number | null>(height).fill(null))
  if (max > 0) {
    values.forEach((segments, col) => {
      const scale = height / max
      if (totals[col] <= 0) return
      if (totals[col] * scale < 1) {
        cells[col][0] = segments.indexOf(Math.max(...segments)) // winzig, aber sichtbar
        return
      }
      let cumulative = 0
      const bounds = segments.map((s) => (cumulative += s * scale))
      for (let i = 0; i < height; i++) {
        const mid = i + 0.5
        const k = bounds.findIndex((b) => mid < b)
        cells[col][i] = k >= 0 ? k : null
      }
    })
  }
  return Array.from({ length: height }, (_, r) => cells.map((col) => col[height - 1 - r]))
}

// ---------- Formatierung ----------

export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  for (const [div, unit] of [
    [1e9, "Mrd"],
    [1e6, "M"],
    [1e3, "k"],
  ] as const) {
    if (n >= div) {
      const v = n / div
      const s = v < 100 ? v.toFixed(1).replace(/\.0$/, "") : String(Math.round(v))
      return `${s.replace(".", ",")} ${unit}`
    }
  }
  return String(n)
}

export function formatUSD(n: number): string {
  if (n >= 100) return `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 }).format(n)} $`
  return `${n.toFixed(2).replace(".", ",")} $`
}

// ---------- Abos, Zusammenfassen, Achse ----------

export type Subscription = { name: string; group: Group; monthlyUSD: number }
const DAYS_PER_MONTH = 30.44

/** Abo-Preise anteilig auf einen Zeitraum von `days` Tagen. */
export function subscriptionCost(subs: Subscription[], days: number): { items: (Subscription & { usd: number })[]; total: number } {
  const items = subs.map((s) => ({ ...s, usd: (num(s.monthlyUSD) * days) / DAYS_PER_MONTH }))
  return { items, total: items.reduce((a, i) => a + i.usd, 0) }
}

/** Fasst aufeinanderfolgende Tage zusammen, bis höchstens `maxColumns` Spalten übrig sind. */
export function bucket(perDay: Summary["perDay"], maxColumns: number): Summary["perDay"] {
  const size = bucketSize(perDay.length, maxColumns)
  if (size === 1) return perDay
  const out: Summary["perDay"] = []
  for (let i = 0; i < perDay.length; i += size) {
    const chunk = perDay.slice(i, i + size)
    const byGroup = zeroGroups()
    for (const d of chunk) for (const g of GROUPS) byGroup[g] += d.byGroup[g]
    out.push({ date: chunk[0].date, byGroup })
  }
  return out
}

/** Wie viele Tage eine Diagrammsäule zusammenfasst. */
export function bucketSize(days: number, maxColumns: number): number {
  return days <= maxColumns ? 1 : Math.ceil(days / Math.max(1, maxColumns))
}

/**
 * Lohnt sich das Abo? Nur Anbieter mit hinterlegtem Abo zählen gegen dessen Preis; Nutzung bei Anbietern ohne Abo
 * (z. B. OpenAI über eigenen Schlüssel/ChatGPT) steht getrennt. `days` = Tage der geladenen Daten.
 */
export function worthIt(
  groups: { group: Group; apiValue: number }[],
  subs: Subscription[],
  days: number,
): { api: number; paid: number; factor: number | null; saved: number | null; uncovered: { group: Group; apiValue: number }[] } {
  const covered = new Set(subs.map((s) => s.group))
  const api = groups.filter((g) => covered.has(g.group)).reduce((a, g) => a + g.apiValue, 0)
  const paid = subscriptionCost(subs, days).total
  return {
    api,
    paid,
    factor: paid > 0 ? api / paid : null,
    saved: paid > 0 ? api - paid : null,
    uncovered: groups.filter((g) => !covered.has(g.group) && g.apiValue > 0).map((g) => ({ group: g.group, apiValue: g.apiValue })),
  }
}

/** Preisliste (6,7 MB) nur laden, wenn nötig – und nach einem Fehlschlag eine Stunde Pause. */
export function shouldFetchPrices(input: { now: number; fetchedAt: string | null; failedAt: string | null; complete: boolean }): boolean {
  const hour = 3_600_000
  if (input.failedAt && input.now - Date.parse(input.failedAt) < hour) return false
  if (!input.fetchedAt || !input.complete) return true
  return input.now - Date.parse(input.fetchedAt) >= 24 * hour
}

export function shortDate(date: string): string {
  const [, m, d] = date.split("-").map(Number)
  return `${d}.${m}.`
}

/** Eine Diagrammzeile als Farbstücke: jede Zelle `barWidth` Zeichen breit, `gap` Leerzeichen zwischen Säulen. */
export function runs(cells: (number | null)[], barWidth: number, gap: number): { text: string; group: number | null }[] {
  const out: { text: string; group: number | null }[] = []
  const push = (text: string, group: number | null) => {
    if (!text) return
    const last = out[out.length - 1]
    if (last && last.group === group) last.text += text
    else out.push({ text, group })
  }
  cells.forEach((group, i) => {
    if (i > 0) push(" ".repeat(gap), null)
    push((group === null ? " " : "█").repeat(barWidth), group)
  })
  return out
}




