import { describe, expect, test } from "bun:test"
import {
  apiValue,
  bucket,
  bucketSize,
  claudeRows,
  parseTranscriptLine,
  shouldFetchPrices,
  worthIt,
  shortDate,
  subscriptionCost,
  columns,
  dayWindows,
  formatTokens,
  formatUSD,
  openCodeRows,
  parseTranscript,
  priceFor,
  priceIndex,
  runs,
  summarize,
  type Row,
} from "./stats"

const TZ = "Europe/Berlin"

describe("dayWindows", () => {
  test("lokale Mitternacht, ältester Tag zuerst", () => {
    const w = dayWindows(new Date("2026-11-30T13:00:00Z"), 3, TZ)
    expect(w.map((d) => d.date)).toEqual(["2026-11-28", "2026-11-29", "2026-11-30"])
    expect(w[2].from).toBe(Date.parse("2026-11-29T23:00:00Z"))
    expect(w[2].to).toBe(Date.parse("2026-11-30T23:00:00Z"))
  })
  test("Zeitumstellung: der 25.10.2026 hat 25 Stunden", () => {
    const w = dayWindows(new Date("2026-10-26T12:00:00Z"), 2, TZ)
    expect(w[0].date).toBe("2026-10-25")
    expect(w[0].from).toBe(Date.parse("2026-10-24T22:00:00Z"))
    expect(w[0].to).toBe(Date.parse("2026-10-25T23:00:00Z"))
    expect(w[1].from).toBe(w[0].to)
  })
})

const line = (o: unknown) => JSON.stringify(o)
const TRANSCRIPT = [
  line({
    type: "assistant",
    timestamp: "2026-11-30T12:18:39.488Z",
    requestId: "r1",
    entrypoint: "opencode",
    message: {
      id: "m1",
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 2,
        output_tokens: 100,
        cache_creation_input_tokens: 137510,
        cache_read_input_tokens: 0,
        cache_creation: { ephemeral_1h_input_tokens: 137510, ephemeral_5m_input_tokens: 0 },
      },
    },
  }),
  // dieselbe Antwort nochmal, vollständiger (Streaming) – darf nur einmal zählen
  line({
    type: "assistant",
    timestamp: "2026-11-30T12:18:40.000Z",
    requestId: "r1",
    entrypoint: "opencode",
    message: {
      id: "m1",
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 2,
        output_tokens: 2865,
        cache_creation_input_tokens: 137510,
        cache_read_input_tokens: 0,
        cache_creation: { ephemeral_1h_input_tokens: 137510, ephemeral_5m_input_tokens: 0 },
      },
    },
  }),
  line({
    type: "assistant",
    timestamp: "2026-11-29T23:30:00.000Z", // in Berlin schon der 30.11.
    requestId: "r2",
    entrypoint: "cli",
    message: {
      id: "m2",
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 50, cache_read_input_tokens: 1000 },
    },
  }),
  line({ type: "user", message: { content: "hallo" } }),
  "{kaputt",
].join("\n")

describe("parseTranscript + claudeRows", () => {
  test("einzelne Zeile", () => {
    const lines = TRANSCRIPT.split("\n")
    expect(parseTranscriptLine(lines[0])?.id).toBe("m1:r1")
    expect(parseTranscriptLine(lines[3])).toBeNull() // user
    expect(parseTranscriptLine(lines[4])).toBeNull() // kaputt
  })
  test("nur Antworten mit Nutzung, ohne Müll", () => {
    expect(parseTranscript(TRANSCRIPT)).toHaveLength(3)
  })
  test("dedupliziert, nach Tag in Berlin, getrennt nach Weg", () => {
    const rows = claudeRows(parseTranscript(TRANSCRIPT), TZ)
    expect(rows).toHaveLength(2)
    const opus = rows.find((r) => r.model === "claude-opus-5-5")!
    expect(opus).toMatchObject({ date: "2026-11-30", group: "Claude", provider: "anthropic", via: "OpenCode", cost: 0 })
    expect(opus.tokens).toEqual({ input: 2, output: 2865, reasoning: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 137510 })
    const sonnet = rows.find((r) => r.model === "claude-sonnet-5-5")!
    expect(sonnet).toMatchObject({ date: "2026-11-30", via: "Claude Code" })
    expect(sonnet.tokens).toEqual({ input: 10, output: 20, reasoning: 0, cacheRead: 1000, cacheWrite5m: 50, cacheWrite1h: 0 })
  })
})

const STATS_DAY = {
  models: [
    { model: { providerID: "claude-agent", id: "opus" }, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 1, write: 0 } }, cost: 0 },
    {
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 1000, write: 20 } },
      cost: 0.385,
    },
    { model: { providerID: "openai", id: "gpt-6.1-sol" }, tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
    { model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" }, tokens: { input: 7, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
    { model: { providerID: "zai", id: "glm-6" }, tokens: { input: 3, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
  ],
}

describe("openCodeRows", () => {
  test("ohne claude-agent (zählt über die Protokolle), Gruppen nach Anbieter", () => {
    const rows = openCodeRows("2026-11-30", STATS_DAY)
    expect(rows.map((r) => [r.group, r.model])).toEqual([
      ["OpenCode Go", "deepseek-v4.1-flash"],
      ["OpenAI", "gpt-6.1-sol"],
      ["Kostenlos", "deepseek-v4.1-flash-free"],
      ["Sonstige", "glm-6"],
    ])
    expect(rows[0]).toMatchObject({ date: "2026-11-30", via: "OpenCode", cost: 0.385, provider: "opencode-go" })
    expect(rows[0].tokens).toEqual({ input: 100, output: 50, reasoning: 10, cacheRead: 1000, cacheWrite5m: 20, cacheWrite1h: 0 })
  })
  test("kaputte Daten ergeben keine Zeilen", () => {
    expect(openCodeRows("2026-11-30", null)).toEqual([])
  })
  test("antigravity-acp wird Gruppe Antigravity zugeordnet", () => {
    const rows = openCodeRows("2026-11-30", {
      models: [
        { model: { providerID: "antigravity-acp", id: "gemini-4-neon" }, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
        { model: { providerID: "antigravity-acp", id: "claude-opus-5-5" }, tokens: { input: 20, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
      ],
    })
    expect(rows.map((r) => [r.group, r.provider, r.model])).toEqual([
      ["Antigravity", "antigravity-acp", "gemini-4-neon"],
      ["Antigravity", "antigravity-acp", "claude-opus-5-5"],
    ])
  })
})

const CATALOG = {
  anthropic: { models: { "claude-opus-5-5": { cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 } } } },
  google: { models: { "gemini-4-neon": { cost: { input: 2, output: 12, cache_read: 0.5 } } } },
  "opencode-go": { models: { "deepseek-v4.1-flash": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } } } },
  openai: { models: { "gpt-6.1-sol": {} } },
}

describe("Preise", () => {
  const index = priceIndex(CATALOG)
  test("Index nur mit Modellen, die Preise haben", () => {
    expect(index["anthropic/claude-opus-5-5"]).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 })
    expect(index["opencode-go/deepseek-v4.1-flash"]).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 })
    expect(index["openai/gpt-6.1-sol"]).toBeUndefined()
  })
  test("Zuordnung je Zeile", () => {
    const claude = claudeRows(parseTranscript(TRANSCRIPT), TZ)
    const oc = openCodeRows("2026-11-30", STATS_DAY)
    expect(priceFor(claude.find((r) => r.model === "claude-opus-5-5")!, index)).toEqual(index["anthropic/claude-opus-5-5"])
    expect(priceFor(oc[0], index)).toEqual(index["opencode-go/deepseek-v4.1-flash"])
    expect(priceFor(oc[2], index)).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) // -free
    expect(priceFor(oc[1], index)).toBeNull() // Modell ohne Preis
    const agyRows = openCodeRows("2026-11-30", {
      models: [
        { model: { providerID: "antigravity-acp", id: "gemini-4-neon" }, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
        { model: { providerID: "antigravity-acp", id: "claude-opus-5-5" }, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
      ],
    })
    expect(priceFor(agyRows[0], index)).toEqual(index["google/gemini-4-neon"])
    expect(priceFor(agyRows[1], index)).toEqual(index["anthropic/claude-opus-5-5"])
  })
  test("API-Gegenwert: 1h-Cache doppelter Eingabepreis, Reasoning zum Ausgabepreis", () => {
    const opus = claudeRows(parseTranscript(TRANSCRIPT), TZ).find((r) => r.model === "claude-opus-5-5")!
    expect(apiValue(opus.tokens, index["anthropic/claude-opus-5-5"])).toBeCloseTo(1.157388, 6)
    const go = openCodeRows("2026-11-30", STATS_DAY)[0]
    expect(apiValue(go.tokens, index["opencode-go/deepseek-v4.1-flash"])).toBeCloseTo(0.000054, 9)
  })
})

describe("summarize", () => {
  const index = priceIndex(CATALOG)
  const rows: Row[] = [...claudeRows(parseTranscript(TRANSCRIPT), TZ), ...openCodeRows("2026-11-30", STATS_DAY)]
  const s = summarize(rows, index, ["2026-11-29", "2026-11-30"])

  test("Tagesreihe mit Nullen für leere Tage", () => {
    expect(s.perDay.map((d) => d.date)).toEqual(["2026-11-29", "2026-11-30"])
    expect(s.perDay[0].byGroup.Claude).toBe(0)
    expect(s.perDay[1].byGroup.Claude).toBe(2 + 2865 + 137510 + (10 + 20 + 1000 + 50))
  })
  test("Summen, tatsächliche Kosten und Modelle ohne Preis", () => {
    expect(s.total.cost).toBeCloseTo(0.385, 6)
    // verschiedene Modelle ohne Preis (nicht Zeilen): sonnet fehlt im Test-Katalog, gpt-6.1-sol ohne Preis, glm-6
    expect(s.total.unpricedModels).toEqual(["claude-sonnet-5-5", "glm-6", "gpt-6.1-sol"])
    expect(s.groups[0].group).toBe("Claude") // größte Gruppe zuerst
    expect(s.claudeVia.map((v) => v.via).sort()).toEqual(["Claude Code", "OpenCode"])
  })
  test("Modelle ohne Preis sind als solche markiert, nicht als kostenlos", () => {
    expect(s.models.find((m) => m.model === "gpt-6.1-sol")!.priced).toBe(false)
    expect(s.models.find((m) => m.model === "claude-opus-5-5")!.priced).toBe(true)
    expect(s.models.find((m) => m.model === "deepseek-v4.1-flash-free")!.priced).toBe(true)
    expect(s.groups.find((g) => g.group === "OpenAI")!.unpricedModels).toBe(1)
    expect(s.groups.find((g) => g.group === "OpenCode Go")!.unpricedModels).toBe(0)
  })
  test("leerer Zeitraum stürzt nicht ab", () => {
    const empty = summarize([], index, ["2026-11-30"])
    expect(empty.total.all).toBe(0)
    expect(empty.groups).toEqual([])
    expect(empty.perDay[0].byGroup.Claude).toBe(0)
  })
})

describe("columns", () => {
  test("gestapelte Säulen von oben nach unten", () => {
    expect(columns([[2, 2], [0, 0], [1, 0]], 4)).toEqual([
      [1, null, null],
      [1, null, null],
      [0, null, null],
      [0, null, 0],
    ])
  })
  test("winzige Werte bekommen mindestens eine Zelle", () => {
    expect(columns([[0.1], [100]], 4)).toEqual([
      [null, 0],
      [null, 0],
      [null, 0],
      [0, 0],
    ])
  })
  test("alles null", () => {
    expect(columns([[0], [0]], 2)).toEqual([
      [null, null],
      [null, null],
    ])
  })
})

describe("Formatierung", () => {
  test("Tokens", () => {
    expect(formatTokens(950)).toBe("950")
    expect(formatTokens(1234)).toBe("1,2 k")
    expect(formatTokens(123_456)).toBe("123 k")
    expect(formatTokens(42_800_000)).toBe("42,8 M")
    expect(formatTokens(289_600_000)).toBe("290 M")
    expect(formatTokens(1_500_000_000)).toBe("1,5 Mrd")
  })
  test("Dollar", () => {
    expect(formatUSD(0.9032)).toBe("0,90 $")
    expect(formatUSD(12.345)).toBe("12,35 $")
    expect(formatUSD(214.4)).toBe("214 $")
  })
})

describe("subscriptionCost", () => {
  test("anteilig auf den Zeitraum (Monat = 30,44 Tage)", () => {
    const r = subscriptionCost(
      [
        { name: "Claude Pro", group: "Claude", monthlyUSD: 20 },
        { name: "OpenCode Go", group: "OpenCode Go", monthlyUSD: 10 },
      ],
      30,
    )
    expect(r.items.map((i) => i.name)).toEqual(["Claude Pro", "OpenCode Go"])
    expect(r.items[0].usd).toBeCloseTo((20 * 30) / 30.44, 6)
    expect(r.total).toBeCloseTo((30 * 30) / 30.44, 6)
  })
})

describe("bucket", () => {
  const perDay = Array.from({ length: 90 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 8, 2 + i)).toISOString().slice(0, 10),
    byGroup: { Claude: i, "OpenCode Go": 1, Antigravity: 0, OpenAI: 0, Kostenlos: 0, Sonstige: 0 },
  }))
  test("passt schon → unverändert", () => {
    expect(bucket(perDay.slice(0, 7), 30)).toEqual(perDay.slice(0, 7))
  })
  test("90 Tage auf 30 Spalten: je 3 Tage, Summen bleiben", () => {
    const b = bucket(perDay, 30)
    expect(b).toHaveLength(30)
    expect(b[0].date).toBe(perDay[0].date)
    expect(b[0].byGroup.Claude).toBe(0 + 1 + 2)
    expect(b.reduce((a, d) => a + d.byGroup["OpenCode Go"], 0)).toBe(90)
  })
})

describe("shortDate", () => {
  test("Tag.Monat.", () => {
    expect(shortDate("2026-11-02")).toBe("2.11.")
  })
})

describe("runs", () => {
  test("Zellen zu Farbstücken, Lücken nur zwischen Säulen", () => {
    expect(runs([0, 0, null, 1], 2, 1)).toEqual([
      { text: "██", group: 0 },
      { text: " ", group: null },
      { text: "██", group: 0 },
      { text: "    ", group: null },
      { text: "██", group: 1 },
    ])
  })
  test("ohne Lücke verschmelzen gleiche Gruppen", () => {
    expect(runs([2, 2, 2], 1, 0)).toEqual([{ text: "███", group: 2 }])
  })
})

describe("worthIt", () => {
  const subs = [
    { name: "Claude Pro", group: "Claude" as const, monthlyUSD: 20 },
    { name: "OpenCode Go", group: "OpenCode Go" as const, monthlyUSD: 10 },
  ]
  const groups = [
    { group: "Claude" as const, apiValue: 150 },
    { group: "OpenCode Go" as const, apiValue: 0.9 },
    { group: "OpenAI" as const, apiValue: 12.63 },
    { group: "Kostenlos" as const, apiValue: 0 },
  ]
  test("nur Anbieter mit Abo zählen gegen den Abo-Preis, der Rest steht getrennt", () => {
    const paid = (30 * 30) / 30.44
    const w = worthIt(groups, subs, 30)
    expect(w.api).toBeCloseTo(150.9, 6)
    expect(w.paid).toBeCloseTo(paid, 6)
    expect(w.factor).toBeCloseTo(150.9 / paid, 6)
    expect(w.saved).toBeCloseTo(150.9 - paid, 6)
    expect(w.uncovered).toEqual([{ group: "OpenAI", apiValue: 12.63 }])
  })
  test("Tage kommen von den geladenen Daten, nicht vom gewählten Zeitraum", () => {
    expect(worthIt(groups, subs, 7).paid).toBeCloseTo((30 * 7) / 30.44, 6)
  })
  test("ohne Abos kein Faktor", () => {
    const w = worthIt([{ group: "Claude", apiValue: 5 }], [], 30)
    expect(w.paid).toBe(0)
    expect(w.factor).toBeNull()
    expect(w.saved).toBeNull()
  })
  test("Abo ohne Preis zählt als 0 statt NaN", () => {
    const w = worthIt(groups, [{ name: "X", group: "Claude" } as never], 30)
    expect(Number.isNaN(w.paid)).toBe(false)
  })
})

describe("shouldFetchPrices", () => {
  const now = Date.parse("2026-11-30T12:00:00Z")
  const ago = (h: number) => new Date(now - h * 3_600_000).toISOString()
  test("nie geladen → laden", () => {
    expect(shouldFetchPrices({ now, fetchedAt: null, failedAt: null, complete: false })).toBe(true)
  })
  test("frisch und vollständig → nicht laden", () => {
    expect(shouldFetchPrices({ now, fetchedAt: ago(2), failedAt: null, complete: true })).toBe(false)
  })
  test("neues Modell → laden, älter als 1 Tag → laden", () => {
    expect(shouldFetchPrices({ now, fetchedAt: ago(2), failedAt: null, complete: false })).toBe(true)
    expect(shouldFetchPrices({ now, fetchedAt: ago(25), failedAt: null, complete: true })).toBe(true)
  })
  test("nach Fehlschlag eine Stunde Pause (offline nicht jedes Mal 30 s warten)", () => {
    expect(shouldFetchPrices({ now, fetchedAt: ago(30), failedAt: ago(0.5), complete: false })).toBe(false)
    expect(shouldFetchPrices({ now, fetchedAt: ago(30), failedAt: ago(1.5), complete: false })).toBe(true)
  })
})

describe("bucketSize", () => {
  test("wie viele Tage eine Säule zusammenfasst", () => {
    expect(bucketSize(7, 30)).toBe(1)
    expect(bucketSize(90, 30)).toBe(3)
    expect(bucketSize(90, 40)).toBe(3)
  })
})
