import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  bar,
  claudeMeters,
  collapsedText,
  parseGoLimits,
  summary,
  type Meter,
  fetchUsage,
  formatAge,
  formatClock,
  reviveSnapshot,
  shouldFetch,
  formatMoney,
  formatReset,
  hasAntigravity,
  level,
  loadCredentials,
  nextWarnings,
  parseUsage,
  type Creds,
} from "./usage"

const TZ = "Europe/Berlin"
const NOW = new Date("2026-11-30T12:44:00Z")

// Gekürzte echte Antwort von /api/oauth/usage (Stand 2026-11-30)
const SAMPLE = {
  five_hour: { utilization: 2.0, resets_at: "2026-11-30T17:40:00.851953+00:00" },
  seven_day: { utilization: 12.0, resets_at: "2026-12-05T02:00:00.851980+00:00" },
  seven_day_opus: null,
  seven_day_sonnet: null,
  extra_usage: {
    is_enabled: false,
    monthly_limit: 2000,
    used_credits: 0.0,
    utilization: 0.0,
    currency: "EUR",
    decimal_places: 2,
  },
  seven_day_breakdown: {
    rows: [
      { key: "claude_code", display_name: "Claude Code", percent: 69, percent_of_limit: 8 },
      { key: "chat", display_name: "Chats", percent: 0, percent_of_limit: 0 },
      { key: "cowork", display_name: "Cowork", percent: 31, percent_of_limit: 4 },
    ],
  },
}

describe("level", () => {
  test("Schwellen 50 und 80", () => {
    expect(level(0)).toBe("ok")
    expect(level(49.9)).toBe("ok")
    expect(level(50)).toBe("warn")
    expect(level(79)).toBe("warn")
    expect(level(80)).toBe("high")
    expect(level(130)).toBe("high")
  })
})

describe("bar", () => {
  test("2 % auf 20 Zellen ergibt einen 3/8-Block", () => {
    const b = bar(2, 20)
    expect(b.fill).toBe("▍")
    expect(b.track).toBe("─".repeat(19))
    expect(b.fill.length + b.track.length).toBe(20)
  })
  test("0 % ist leer, 100 % ist voll", () => {
    expect(bar(0, 20).fill).toBe("")
    expect(bar(0, 20).track).toBe("─".repeat(20))
    expect(bar(100, 20).fill).toBe("█".repeat(20))
    expect(bar(100, 20).track).toBe("")
  })
  test("über 100 % wird wie 100 % gezeichnet", () => {
    expect(bar(130, 20)).toEqual(bar(100, 20))
  })
  test("12 % auf 20 Zellen", () => {
    expect(bar(12, 20).fill).toBe("██▍")
    expect(bar(12, 20).track.length).toBe(17)
  })
})

describe("formatReset", () => {
  test("heute, kurz und lang", () => {
    const at = new Date("2026-11-30T17:40:00Z")
    expect(formatReset(at, NOW, TZ, "short")).toBe("18:40 · in 4 h 56")
    expect(formatReset(at, NOW, TZ, "long")).toBe("heute 18:40 · in 4 h 56 min")
  })
  test("in mehreren Tagen mit Wochentag", () => {
    const at = new Date("2026-12-05T02:00:00Z")
    expect(formatReset(at, NOW, TZ, "short")).toBe("Sa 03:00 · in 4 T")
    expect(formatReset(at, NOW, TZ, "long")).toBe("Sa 5.12. 03:00 · in 4 T 13 h")
  })
  test("morgen", () => {
    expect(formatReset(new Date("2026-12-01T05:00:00Z"), NOW, TZ, "long")).toBe("morgen 06:00 · in 16 h 16 min")
  })
  test("unter einer Stunde", () => {
    expect(formatReset(new Date("2026-11-30T12:50:00Z"), NOW, TZ, "short")).toBe("13:50 · in 6 min")
  })
})

describe("formatAge", () => {
  test("Sekunden, Minuten, Stunden", () => {
    expect(formatAge(new Date(NOW.getTime() - 20_000), NOW)).toBe("gerade eben")
    expect(formatAge(new Date(NOW.getTime() - 90_000), NOW)).toBe("vor 1 min")
    expect(formatAge(new Date(NOW.getTime() - (2 * 60 + 5) * 60_000), NOW)).toBe("vor 2 h")
  })
})

describe("formatClock", () => {
  test("Uhrzeit in der Zeitzone", () => {
    expect(formatClock(NOW, TZ)).toBe("13:44")
  })
})

describe("reviveSnapshot", () => {
  test("JSON-Rundreise ergibt wieder denselben Stand", () => {
    const s = parseUsage({ ...SAMPLE, seven_day_opus: { utilization: 40, resets_at: "2026-12-05T02:00:00Z" } }, "Pro", NOW)
    expect(reviveSnapshot(JSON.parse(JSON.stringify(s)))).toEqual(s)
  })
  test("Müll ergibt null", () => {
    expect(reviveSnapshot(null)).toBeNull()
    expect(reviveSnapshot({ plan: 1 })).toBeNull()
  })
})

describe("formatMoney", () => {
  test("Euro mit Komma und normalem Leerzeichen", () => {
    expect(formatMoney(0, "EUR", 2)).toBe("0,00 €")
    expect(formatMoney(2000, "EUR", 2)).toBe("20,00 €")
  })
})

describe("parseUsage", () => {
  test("echte Antwort", () => {
    const s = parseUsage(SAMPLE, "Pro", NOW)
    expect(s.plan).toBe("Pro")
    expect(s.session?.percent).toBe(2)
    expect(s.session?.resetsAt?.toISOString()).toBe("2026-11-30T17:40:00.851Z")
    expect(s.week?.percent).toBe(12)
    expect(s.weekModels).toEqual([])
    expect(s.breakdown[0]).toEqual({ label: "Claude Code", percent: 69 })
    expect(s.extra).toEqual({ enabled: false, used: "0,00 €", limit: "20,00 €" })
    expect(s.fetchedAt).toEqual(NOW)
  })
  test("Aufteilung nach Anteil sortiert, Other heißt Andere", () => {
    const rows = [
      { display_name: "Claude Code", percent: 69 },
      { display_name: "Chats", percent: 0 },
      { display_name: "Cowork", percent: 31 },
      { display_name: "Other", percent: 0 },
    ]
    const s = parseUsage({ seven_day_breakdown: { rows } }, "Pro", NOW)
    expect(s.breakdown.map((r) => r.label)).toEqual(["Claude Code", "Cowork", "Chats", "Andere"])
  })
  test("fehlendes Fenster", () => {
    expect(parseUsage({ ...SAMPLE, five_hour: null }, "Pro", NOW).session).toBeNull()
  })
  test("Fenster ohne Reset-Zeit", () => {
    const s = parseUsage({ ...SAMPLE, seven_day: { utilization: 5, resets_at: null } }, "Pro", NOW)
    expect(s.week).toEqual({ percent: 5, resetsAt: null })
  })
  test("Modell-Wochenlimits nur wenn vorhanden", () => {
    const s = parseUsage({ ...SAMPLE, seven_day_opus: { utilization: 40, resets_at: null } }, "Max", NOW)
    expect(s.weekModels).toEqual([{ label: "Opus", window: { percent: 40, resetsAt: null } }])
  })
  test("leeres Objekt wirft nicht", () => {
    const s = parseUsage({}, "Pro", NOW)
    expect(s.session).toBeNull()
    expect(s.week).toBeNull()
    expect(s.breakdown).toEqual([])
    expect(s.extra).toBeNull()
  })
})

describe("loadCredentials", () => {
  test("fehlende Datei ergibt null", () => {
    expect(loadCredentials("/nonexistent/.credentials.json")).toBeNull()
  })
  test("liest Token, Ablauf und Abo", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-"))
    try {
      const file = join(dir, ".credentials.json")
      writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "tok", expiresAt: 123, subscriptionType: "pro" } }))
      expect(loadCredentials(file)).toEqual({ token: "tok", expiresAt: 123, plan: "Pro" })
      writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "tok", expiresAt: 123, subscriptionType: "max" } }))
      expect(loadCredentials(file)?.plan).toBe("Max")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("fetchUsage", () => {
  const creds: Creds = { token: "tok", expiresAt: NOW.getTime() + 3_600_000, plan: "Pro" }
  const respond = (status: number, body: unknown = {}) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

  test("abgelaufener Token wird nicht verschickt", async () => {
    let called = false
    const fake = (async () => {
      called = true
      return new Response("{}")
    }) as unknown as typeof fetch
    const r = await fetchUsage({ ...creds, expiresAt: NOW.getTime() - 1 }, NOW, fake)
    expect(r).toEqual({ ok: false, reason: "expired" })
    expect(called).toBe(false)
  })
  test("401 heißt abgelaufen", async () => {
    expect(await fetchUsage(creds, NOW, respond(401))).toMatchObject({ ok: false, reason: "expired" })
  })
  test("500 ist ein HTTP-Fehler", async () => {
    expect(await fetchUsage(creds, NOW, respond(500))).toMatchObject({ ok: false, reason: "http" })
  })
  test("429 liefert die Wartezeit aus Retry-After", async () => {
    const limited = (async () =>
      new Response("{}", { status: 429, headers: { "Retry-After": "260" } })) as unknown as typeof fetch
    expect(await fetchUsage(creds, NOW, limited)).toEqual({
      ok: false,
      reason: "rate-limit",
      detail: "HTTP 429",
      retryAfterMs: 260_000,
    })
  })
  test("429 ohne Retry-After wartet 5 Minuten", async () => {
    expect(await fetchUsage(creds, NOW, respond(429))).toMatchObject({ reason: "rate-limit", retryAfterMs: 300_000 })
  })
  test("200 mit unerwartetem Aufbau ist ein Fehler und löscht keine Werte", async () => {
    expect(await fetchUsage(creds, NOW, respond(200, { neu: true }))).toEqual({
      ok: false,
      reason: "http",
      detail: "unerwartete Antwort",
    })
  })
  test("Netzwerkfehler", async () => {
    const boom = (async () => {
      throw new Error("offline")
    }) as unknown as typeof fetch
    expect(await fetchUsage(creds, NOW, boom)).toMatchObject({ ok: false, reason: "network" })
  })
  test("Erfolg mit den richtigen Headern", async () => {
    let headers: Headers | undefined
    const fake = (async (_url: string, init?: RequestInit) => {
      headers = new Headers(init?.headers)
      return new Response(JSON.stringify(SAMPLE), { status: 200 })
    }) as unknown as typeof fetch
    const r = await fetchUsage(creds, NOW, fake)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.snapshot.week?.percent).toBe(12)
    expect(headers?.get("anthropic-beta")).toBe("oauth-2025-04-20")
    expect(headers?.get("authorization")).toBe("Bearer tok")
  })
})

describe("shouldFetch", () => {
  const ago = (ms: number) => new Date(NOW.getTime() - ms)
  test("ohne bisherigen Versuch wird abgefragt", () => {
    expect(shouldFetch({ now: NOW, force: false, lastAttemptAt: null, blockedUntil: null })).toBe(true)
  })
  test("eine Sperre gilt auch für manuelles Neuladen", () => {
    const blockedUntil = new Date(NOW.getTime() + 60_000)
    expect(shouldFetch({ now: NOW, force: true, lastAttemptAt: null, blockedUntil })).toBe(false)
    expect(shouldFetch({ now: NOW, force: true, lastAttemptAt: null, blockedUntil: ago(1) })).toBe(true)
  })
  test("manuell höchstens alle 30 Sekunden", () => {
    expect(shouldFetch({ now: NOW, force: true, lastAttemptAt: ago(20_000), blockedUntil: null })).toBe(false)
    expect(shouldFetch({ now: NOW, force: true, lastAttemptAt: ago(40_000), blockedUntil: null })).toBe(true)
  })
  test("automatisch höchstens alle 2 Minuten", () => {
    expect(shouldFetch({ now: NOW, force: false, lastAttemptAt: ago(90_000), blockedUntil: null })).toBe(false)
    expect(shouldFetch({ now: NOW, force: false, lastAttemptAt: ago(150_000), blockedUntil: null })).toBe(true)
  })
})

describe("claudeMeters", () => {
  test("Sitzung und Woche als Meter", () => {
    const meters = claudeMeters(parseUsage(SAMPLE, "Pro", NOW))
    expect(meters.map((m) => m.key)).toEqual(["session", "week"])
    expect(meters.map((m) => m.label)).toEqual(["5 Std", "Woche"])
    expect(meters[1].window.percent).toBe(12)
  })
  test("Modell-Wochenlimits bekommen eigene Schlüssel", () => {
    const s = parseUsage({ ...SAMPLE, seven_day_opus: { utilization: 40, resets_at: null } }, "Max", NOW)
    expect(claudeMeters(s)[2]).toEqual({ key: "week-Opus", label: "Woche Opus", window: { percent: 40, resetsAt: null } })
  })
})

// Echte Antwort von OpenCodes /api/experimental/usage/limits (data), Stand 2026-11-30
const GO_SAMPLE = {
  workspace: { id: "wrk_x", name: "Default", usageURL: "https://opencode.ai/console" },
  go: {
    rolling: { percent: 2, limited: false, resetsAt: 1796054965000 },
    weekly: { percent: 20, limited: false, resetsAt: 1796601600000 },
    monthly: { percent: 22, limited: false, resetsAt: 1797705687000 },
  },
  budgets: [],
}

describe("parseGoLimits", () => {
  test("drei Fenster mit Reset-Zeiten", () => {
    const meters = parseGoLimits(GO_SAMPLE)!
    expect(meters.map((m) => [m.key, m.label, m.window.percent])).toEqual([
      ["rolling", "5 Std", 2],
      ["weekly", "Woche", 20],
      ["monthly", "Monat", 22],
    ])
    expect(meters[0].window.resetsAt).toEqual(new Date(1796054965000))
  })
  test("ohne Go-Abo oder ohne Daten null", () => {
    expect(parseGoLimits({ workspace: GO_SAMPLE.workspace, budgets: [] })).toBeNull()
    expect(parseGoLimits(null)).toBeNull()
  })
})

describe("summary", () => {
  test("Prozente als Kurzform", () => {
    expect(summary(parseGoLimits(GO_SAMPLE)!)).toBe("2 % · 20 % · 22 %")
    expect(summary([])).toBe("")
  })
})

describe("nextWarnings", () => {
  const CLAUDE = { id: "claude", name: "Claude" }
  const GO = { id: "go", name: "OpenCode Go" }
  const week = (percent: number, resetsAt = "2026-12-05T02:00:00.000Z"): Meter[] => [
    { key: "week", label: "Woche", window: { percent, resetsAt: new Date(resetsAt) } },
  ]

  test("warnt einmal bei 80 und einmal bei 95, nach Reset erneut", () => {
    let r = nextWarnings({}, CLAUDE, week(79))
    expect(r.messages).toEqual([])
    r = nextWarnings(r.state, CLAUDE, week(81))
    expect(r.messages).toEqual(["Claude Woche: 81 % verbraucht"])
    r = nextWarnings(r.state, CLAUDE, week(85))
    expect(r.messages).toEqual([])
    r = nextWarnings(r.state, CLAUDE, week(96))
    expect(r.messages).toHaveLength(1)
    r = nextWarnings(r.state, CLAUDE, week(81, "2026-12-12T02:00:00.000Z"))
    expect(r.messages).toHaveLength(1)
  })

  test("Millisekunden-Schwankungen der Reset-Zeit lösen keine neue Warnung aus", () => {
    let r = nextWarnings({}, CLAUDE, week(81, "2026-12-05T02:00:00.851Z"))
    expect(r.messages).toHaveLength(1)
    r = nextWarnings(r.state, CLAUDE, week(82, "2026-12-05T02:00:00.879Z"))
    expect(r.messages).toEqual([])
  })

  test("gleichnamige Fenster verschiedener Anbieter warnen getrennt", () => {
    let r = nextWarnings({}, CLAUDE, week(81))
    r = nextWarnings(r.state, GO, week(81))
    expect(r.messages).toEqual(["OpenCode Go Woche: 81 % verbraucht"])
  })
})

describe("collapsedText", () => {
  const meters = parseGoLimits(GO_SAMPLE)!
  test("ohne Fehler die Prozente", () => {
    expect(collapsedText(meters, null)).toBe("2 % · 20 % · 22 %")
  })
  test("bei Fehler mit alten Werten ein Warnzeichen davor", () => {
    expect(collapsedText(meters, "Offline – zeige letzten Stand")).toBe("⚠ 2 % · 20 % · 22 %")
  })
  test("ohne Werte der Hinweis", () => {
    expect(collapsedText([], "nicht eingerichtet")).toBe("nicht eingerichtet")
    expect(collapsedText([], null)).toBe("")
  })
})

describe("hasAntigravity", () => {
  test("erkennt antigravity-acp über Provider oder Modelle", () => {
    expect(hasAntigravity([{ id: "claude-agent" }, { id: "antigravity-acp" }], undefined)).toBe(true)
    expect(hasAntigravity([], [{ providerID: "antigravity-acp" }])).toBe(true)
    expect(hasAntigravity([{ id: "antigravity" }], [])).toBe(true)
  })
  test("gibt false zurück, wenn kein Antigravity vorhanden ist", () => {
    expect(hasAntigravity(undefined, undefined)).toBe(false)
    expect(hasAntigravity([{ id: "claude-agent" }], [{ providerID: "opencode-go" }])).toBe(false)
  })
})
