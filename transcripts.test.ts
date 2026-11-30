import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadClaudeEntries } from "./transcripts"

const answer = (id: string, ts: string) =>
  JSON.stringify({
    type: "assistant",
    timestamp: ts,
    requestId: `r-${id}`,
    entrypoint: "cli",
    message: { id, model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 2 } },
  })

describe("loadClaudeEntries", () => {
  test("liest zeilenweise auch in Unterordnern, überspringt alte Dateien und teilt laufende Ladevorgänge", async () => {
    const root = mkdtempSync(join(tmpdir(), "transcripts-"))
    try {
      mkdirSync(join(root, "-projekt", "sub"), { recursive: true })
      writeFileSync(join(root, "-projekt", "a.jsonl"), [answer("m1", "2026-11-30T10:00:00Z"), '{"type":"user"}', "kaputt"].join("\n"))
      writeFileSync(join(root, "-projekt", "sub", "b.jsonl"), answer("m2", "2026-11-29T10:00:00Z") + "\n")
      const old = join(root, "-projekt", "alt.jsonl")
      writeFileSync(old, answer("m3", "2026-01-01T10:00:00Z"))
      const t = Date.parse("2026-01-02T00:00:00Z") / 1000
      utimesSync(old, t, t)

      const minMtime = Date.parse("2026-11-01T00:00:00Z")
      const first = loadClaudeEntries(root, minMtime)
      const second = loadClaudeEntries(root, minMtime)
      expect(second).toBe(first) // derselbe laufende Ladevorgang
      const entries = await first
      expect(entries.map((e) => e.id).sort()).toEqual(["m1:r-m1", "m2:r-m2"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  test("fehlender Ordner ergibt keine Einträge", async () => {
    expect(await loadClaudeEntries("/nonexistent/projects", 0)).toEqual([])
  })
})
