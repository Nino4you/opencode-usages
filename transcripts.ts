// Claude-Code-Protokolle zeilenweise lesen (große Dateien nie komplett in den Speicher), je Datei nach
// Größe+Änderungszeit zwischenspeichern und gleichzeitige Ladevorgänge zusammenlegen.
import { createReadStream } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { parseTranscriptLine, type ClaudeEntry } from "./stats"

const cache = new Map<string, { size: number; mtimeMs: number; entries: ClaudeEntry[] }>()
const inflight = new Map<string, Promise<ClaudeEntry[]>>()

// Alle Einträge aus allen .jsonl-Dateien unter root (auch Unterordner); Dateien, die zuletzt vor minMtimeMs
// geändert wurden, werden übersprungen.
export function loadClaudeEntries(root: string, minMtimeMs: number): Promise<ClaudeEntry[]> {
  const running = inflight.get(root)
  if (running) return running
  const loading = load(root, minMtimeMs).finally(() => inflight.delete(root))
  inflight.set(root, loading)
  return loading
}

// Blockweise (1 MB) statt komplett lesen: 103-MB-Protokoll → ~74 MB statt ~346 MB Spitze, und doppelt so
// schnell wie readline (gemessen auf dem Handy).
async function readEntries(path: string): Promise<ClaudeEntry[]> {
  const entries: ClaudeEntry[] = []
  let rest = ""
  for await (const chunk of createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 })) {
    const lines = (rest + chunk).split("\n")
    rest = lines.pop() ?? ""
    for (const line of lines) {
      const entry = parseTranscriptLine(line)
      if (entry) entries.push(entry)
    }
  }
  const last = parseTranscriptLine(rest)
  if (last) entries.push(last)
  return entries
}

async function load(root: string, minMtimeMs: number): Promise<ClaudeEntry[]> {
  let files: string[]
  try {
    files = (await readdir(root, { recursive: true })).map(String).filter((f) => f.endsWith(".jsonl"))
  } catch {
    return []
  }
  const out: ClaudeEntry[] = []
  const seen = new Set<string>()
  for (const rel of files) {
    const path = join(root, rel)
    const st = await stat(path).catch(() => null)
    if (!st || st.mtimeMs < minMtimeMs) continue // kann nur ältere Einträge enthalten
    seen.add(path)
    const cached = cache.get(path)
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      out.push(...cached.entries)
      continue
    }
    const entries = await readEntries(path).catch(() => [] as ClaudeEntry[])
    cache.set(path, { size: st.size, mtimeMs: st.mtimeMs, entries })
    out.push(...entries)
  }
  for (const path of cache.keys()) if (path.startsWith(root) && !seen.has(path)) cache.delete(path) // gelöschte Dateien
  return out
}
