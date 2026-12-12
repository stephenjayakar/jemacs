/**
 * GFM pipe table scanner and cell inline-markdown parser for markdown buffers.
 *
 * Recognises standard GFM tables (header row + delimiter row + 0 or more body
 * rows) outside front matter, fenced code blocks, and block math. Used by
 * `markdown-mode`'s GUI Live Preview display layer to render formatted HTML
 * tables when point is outside the table, expanding to raw source when point
 * enters.
 */

import type { DisplayTable, DisplayTableAlign, DisplayTableRun } from "../../src/display/pixel-wrap"
import type { LineRange } from "./math"

export type MarkdownTableSpan = {
  /** 0-based inclusive buffer line range. */
  startLine: number
  endLine: number
  /** Buffer byte/char offsets covering startLine..endLine (inclusive of last line's text). */
  start: number
  end: number
  /** Parsed display model for GUI table rendering. */
  table: DisplayTable
}

const ESCAPABLE = /[!-/:-@[-`{-~]/
const WORD = /[\p{L}\p{N}]/u

function isEscaped(text: string, index: number): boolean {
  let count = 0
  for (let i = index - 1; i >= 0 && text.charCodeAt(i) === 92 /* \ */; i--) count++
  return (count & 1) === 1
}

function delimiterAlignment(cell: string): DisplayTableAlign | null {
  const trimmed = cell.trim()
  if (!/^:?-+:?$/.test(trimmed)) return null
  const left = trimmed.startsWith(":")
  const right = trimmed.endsWith(":")
  if (left && right) return "center"
  if (right) return "right"
  if (left) return "left"
  return "none"
}

/** True when `line` contains at least one unescaped `|` outside backtick code spans. */
function hasTablePipe(line: string): boolean {
  let inCode = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === "`" && !isEscaped(line, i)) {
      let end = i
      while (end < line.length && line[end] === "`") end++
      const ticks = end - i
      if (inCode === 0) inCode = ticks
      else if (inCode === ticks) inCode = 0
      i = end - 1
      continue
    }
    if (inCode === 0 && ch === "|" && !isEscaped(line, i)) return true
  }
  return false
}

/** Split a GFM table row into trimmed cell strings, respecting `\|` and `` `...` ``. */
export function splitTableRowCells(line: string): string[] {
  let start = 0
  while (start < line.length && (line[start] === " " || line[start] === "\t")) start++
  let end = line.length
  while (end > start && (line[end - 1] === " " || line[end - 1] === "\t" || line[end - 1] === "\r")) end--
  if (start < end && line[start] === "|") start++
  if (end > start && line[end - 1] === "|" && !isEscaped(line, end - 1)) end--

  const cells: string[] = []
  let cellStart = start
  let inCode = 0
  for (let i = start; i <= end; i++) {
    if (i < end) {
      const ch = line[i]!
      if (ch === "`" && !isEscaped(line, i)) {
        let tickEnd = i
        while (tickEnd < end && line[tickEnd] === "`") tickEnd++
        const ticks = tickEnd - i
        if (inCode === 0) inCode = ticks
        else if (inCode === ticks) inCode = 0
        i = tickEnd - 1
        continue
      }
      if (inCode > 0 || ch !== "|" || isEscaped(line, i)) continue
    }
    const raw = line.slice(cellStart, i).trim().replace(/\\\|/g, "|")
    cells.push(raw)
    cellStart = i + 1
  }
  return cells
}

function isDelimiterRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every(c => delimiterAlignment(c) != null)
}

/** Simple FNV-1a hash so table metric keys stay compact and collision-resistant. */
function hashTableSource(raw: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

/** Scan `text` for GFM pipe tables outside front matter, fenced code, and block math. */
export function parseMarkdownTables(
  text: string,
  fencedBlocks: ReadonlyArray<LineRange>,
  frontMatterEndLine = -1,
  mathLines?: ReadonlyArray<{ startLine: number; endLine: number; block: boolean }>,
  enableHighlighting = true,
  enableMath = true,
): MarkdownTableSpan[] {
  if (!text.includes("|")) return []
  const lines = text.split("\n")
  const L = lines.length
  if (L < 2) return []

  const lineStarts = new Array<number>(L)
  for (let i = 0, o = 0; i < L; i++) {
    lineStarts[i] = o
    o += lines[i]!.length + 1
  }

  const blocked = new Uint8Array(L)
  for (let i = 0; i <= Math.min(L - 1, frontMatterEndLine); i++) blocked[i] = 1
  for (const b of fencedBlocks) {
    for (let i = Math.max(0, b.openLine); i <= Math.min(L - 1, b.closeLine); i++) blocked[i] = 1
  }
  if (mathLines) {
    for (const m of mathLines) {
      if (!m.block) continue
      for (let i = Math.max(0, m.startLine); i <= Math.min(L - 1, m.endLine); i++) blocked[i] = 1
    }
  }

  const out: MarkdownTableSpan[] = []
  let i = Math.max(0, frontMatterEndLine + 1)
  while (i + 1 < L) {
    if (blocked[i] || blocked[i + 1]) { i++; continue }
    const headerLine = lines[i]!
    const delimLine = lines[i + 1]!
    if (!hasTablePipe(headerLine) || !hasTablePipe(delimLine)) { i++; continue }

    const headerCells = splitTableRowCells(headerLine)
    const delimCells = splitTableRowCells(delimLine)
    if (!headerCells.length || !isDelimiterRow(delimCells) || headerCells.length !== delimCells.length) {
      i++
      continue
    }

    const colCount = headerCells.length
    const alignments: DisplayTableAlign[] = delimCells.map(c => delimiterAlignment(c) ?? "none")
    const bodyRows: string[][] = []
    let endLine = i + 1
    for (let j = i + 2; j < L; j++) {
      if (blocked[j]) break
      const rowLine = lines[j]!
      if (!rowLine.trim() || !hasTablePipe(rowLine)) break
      // Stop on ATX headings or blockquotes that happen to contain a pipe.
      if (/^\s*(?:#{1,6}\s|>)/.test(rowLine)) break
      const cells = splitTableRowCells(rowLine)
      if (!cells.length) break
      bodyRows.push(cells)
      endLine = j
    }

    const padRow = (cells: string[]): DisplayTableRun[][] => {
      const padded: DisplayTableRun[][] = new Array(colCount)
      for (let c = 0; c < colCount; c++) {
        padded[c] = parseTableCellRuns(cells[c] ?? "", enableHighlighting, enableMath)
      }
      return padded
    }

    const start = lineStarts[i]!
    const end = lineStarts[endLine]! + lines[endLine]!.length
    const rawSlice = text.slice(start, end)
    out.push({
      startLine: i,
      endLine,
      start,
      end,
      table: {
        headers: padRow(headerCells),
        rows: bodyRows.map(padRow),
        alignments,
        key: `${colCount}x${bodyRows.length + 1}:${hashTableSource(rawSlice)}`,
      },
    })
    i = endLine + 1
  }
  return out
}

/** True when point or an active region overlaps `span`. */
export function tableSpanActive(span: MarkdownTableSpan, point: number, mark: number | null, markActive: boolean): boolean {
  if (point >= span.start && point <= span.end) return true
  if (markActive && mark != null) {
    const lo = Math.min(point, mark)
    const hi = Math.max(point, mark)
    if (lo <= span.end && hi >= span.start) return true
  }
  return false
}

type RunStyle = {
  bold?: boolean
  italic?: boolean
  strike?: boolean
  link?: boolean
  highlight?: boolean
}

const DELIMITERS: ReadonlyArray<{ marker: string; key: keyof RunStyle }> = [
  { marker: "**", key: "bold" },
  { marker: "__", key: "bold" },
  { marker: "~~", key: "strike" },
  { marker: "==", key: "highlight" },
  { marker: "*", key: "italic" },
  { marker: "_", key: "italic" },
]

/** Parse inline markdown within a single table cell into styled runs, inline math, and `<br>`. */
export function parseTableCellRuns(src: string, enableHighlighting = true, enableMath = true): DisplayTableRun[] {
  const runs: DisplayTableRun[] = []
  const pushText = (text: string, style: RunStyle) => {
    if (!text) return
    const prev = runs[runs.length - 1]
    if (
      prev
      && "text" in prev
      && !prev.code
      && !!prev.bold === !!style.bold
      && !!prev.italic === !!style.italic
      && !!prev.strike === !!style.strike
      && !!prev.link === !!style.link
      && !!prev.highlight === !!style.highlight
    ) {
      prev.text += text
      return
    }
    const run: DisplayTableRun = { text }
    if (style.bold) run.bold = true
    if (style.italic) run.italic = true
    if (style.strike) run.strike = true
    if (style.link) run.link = true
    if (style.highlight) run.highlight = true
    runs.push(run)
  }

  const walk = (s: string, style: RunStyle): void => {
    let i = 0
    while (i < s.length) {
      const ch = s[i]!
      if (ch === "\\" && ESCAPABLE.test(s[i + 1] ?? "")) {
        pushText(s[i + 1]!, style)
        i += 2
        continue
      }
      if (ch === "<") {
        const br = /^<br\s*\/?>/i.exec(s.slice(i))
        if (br) {
          runs.push({ br: true })
          i += br[0].length
          continue
        }
      }
      if (ch === "`") {
        const run = backtickRun(s, i)
        const close = s.indexOf(run, i + run.length)
        if (close > i) {
          let code = s.slice(i + run.length, close)
          if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ")) code = code.slice(1, -1)
          runs.push({ text: code, code: true })
          i = close + run.length
          continue
        }
        pushText(run, style)
        i += run.length
        continue
      }
      if (enableMath && ch === "$") {
        const mathMatch = matchCellMath(s, i)
        if (mathMatch) {
          runs.push({ math: mathMatch.tex, ...(mathMatch.display ? { display: true } : {}) })
          i = mathMatch.end
          continue
        }
      }
      if (ch === "[") {
        const rest = s.slice(i)
        const wiki = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/.exec(rest)
        if (wiki) {
          walk(wiki[2] ?? wiki[1]!, { ...style, link: true })
          i += wiki[0].length
          continue
        }
        const link = /^\[([^\]]+)\]\([^)\s]*\)/.exec(rest)
        if (link) {
          walk(link[1]!, { ...style, link: true })
          i += link[0].length
          continue
        }
      }
      const d = DELIMITERS.find(d => (d.key !== "highlight" || enableHighlighting) && opensAt(s, i, d.marker))
      const close = d ? closeOf(s, i + d.marker.length, d.marker) : -1
      if (d && close > i + d.marker.length) {
        walk(s.slice(i + d.marker.length, close), { ...style, [d.key]: true })
        i = close + d.marker.length
        continue
      }
      pushText(ch, style)
      i++
    }
  }

  walk(src, {})
  return runs
}

function matchCellMath(s: string, i: number): { tex: string; display: boolean; end: number } | null {
  let runEnd = i
  while (runEnd < s.length && s[runEnd] === "$") runEnd++
  const run = runEnd - i
  if (run >= 3) return null
  if (run === 2) {
    const close = s.indexOf("$$", i + 2)
    if (close > i + 2) {
      const tex = s.slice(i + 2, close).trim()
      if (tex) return { tex, display: true, end: close + 2 }
    }
    return null
  }
  const after = s[i + 1]
  if (!after || after === " " || after === "\t") return null
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === "\\") { j++; continue }
    if (s[j] === "$") {
      if (s[j + 1] === "$") return null
      const before = s[j - 1]
      const next = s[j + 1]
      if (before !== " " && before !== "\t" && !(next && next >= "0" && next <= "9")) {
        const tex = s.slice(i + 1, j).trim()
        if (tex) return { tex, display: false, end: j + 1 }
      }
      return null
    }
  }
  return null
}

function backtickRun(s: string, i: number): string {
  let j = i
  while (s[j] === "`") j++
  return s.slice(i, j)
}

function opensAt(s: string, i: number, marker: string): boolean {
  if (!s.startsWith(marker, i)) return false
  const after = s[i + marker.length]
  if (after == null || /\s/.test(after)) return false
  return marker[0] !== "_" || !WORD.test(s[i - 1] ?? "")
}

function closeOf(s: string, from: number, marker: string): number {
  for (let j = from; j < s.length;) {
    if (s[j] === "\\") { j += 2; continue }
    if (s[j] === "`") {
      const run = backtickRun(s, j)
      const end = s.indexOf(run, j + run.length)
      j = end < 0 ? j + run.length : end + run.length
      continue
    }
    if (marker.length === 1 && s.startsWith(marker + marker, j)) { j += 2; continue }
    if (s.startsWith(marker, j) && !/\s/.test(s[j - 1] ?? " ")
      && (marker[0] !== "_" || !WORD.test(s[j + marker.length] ?? ""))) return j
    j++
  }
  return -1
}
