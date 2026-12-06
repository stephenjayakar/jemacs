/**
 * Obsidian-compatible LaTeX math scanner for markdown buffers.
 *
 * Recognises:
 * - Block / display math: `$$...$$` (single-line or multi-line). When only
 *   whitespace surrounds the delimiters on their lines, `block` is true so
 *   display hosts centre the rendered equation on its own block.
 * - Inline math: `$...$` on a single line, following Obsidian / Pandoc dollar
 *   rules so currency (`$5 and $10`, `$5-$10`), escaped `\$`, runs like `$$$`,
 *   front matter, fenced code blocks, and inline code spans are untouched.
 */

export type MathSpan = {
  /** Buffer start offset (inclusive, opening `$` or `$$`). */
  start: number
  /** Buffer end offset (exclusive, right after closing `$` or `$$`). */
  end: number
  /** Length of the opening/closing delimiter: 1 for `$`, 2 for `$$`. */
  delimLen: 1 | 2
  /** LaTeX source between the delimiters (trimmed). */
  tex: string
  /** True for `$$...$$` display math, false for `$...$` inline math. */
  display: boolean
  /** True when a `$$...$$` span occupies its own line(s) with no other text. */
  block: boolean
  /** 0-based buffer line indices covered by this span (inclusive). */
  startLine: number
  endLine: number
  /** Line-full start/end offsets (used for activation of standalone `block: true` spans). */
  blockStart: number
  blockEnd: number
}

export type LineRange = { openLine: number; closeLine: number }

/** True when `offset` is preceded by an odd number of backslashes in `text`. */
function isEscaped(text: string, offset: number): boolean {
  let slashes = 0
  for (let i = offset - 1; i >= 0 && text.charCodeAt(i) === 92 /* \ */; i--) slashes++
  return (slashes & 1) === 1
}

/** Length of the contiguous `$` run starting at `offset` in `text`. */
function dollarRun(text: string, offset: number): number {
  let end = offset
  while (end < text.length && text.charCodeAt(end) === 36 /* $ */) end++
  return end - offset
}

/** Inline code spans `[start, end)` within a single line (relative to line start). */
function inlineCodeRanges(line: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  for (let i = 0; i < line.length;) {
    if (line.charCodeAt(i) === 96 /* ` */ && !isEscaped(line, i)) {
      let tickEnd = i
      while (tickEnd < line.length && line.charCodeAt(tickEnd) === 96) tickEnd++
      const ticks = tickEnd - i
      let j = tickEnd
      let closed = -1
      while (j < line.length) {
        if (line.charCodeAt(j) === 96) {
          let closeEnd = j
          while (closeEnd < line.length && line.charCodeAt(closeEnd) === 96) closeEnd++
          if (closeEnd - j === ticks) { closed = closeEnd; break }
          j = closeEnd
          continue
        }
        j++
      }
      if (closed > 0) {
        ranges.push([i, closed])
        i = closed
        continue
      }
      i = tickEnd
      continue
    }
    i++
  }
  return ranges
}

function insideRanges(col: number, ranges: ReadonlyArray<readonly [number, number]>): number {
  for (const [start, end] of ranges) {
    if (col >= start && col < end) return end
  }
  return -1
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r"
}

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  return c >= 48 && c <= 57
}

/** Find the closing `$$` on `line` starting at `from`, skipping `\$` and `$$$`. */
function findClosingDoubleDollarOnLine(line: string, from: number, codeRanges: ReadonlyArray<readonly [number, number]>): number {
  for (let i = from; i < line.length;) {
    const skip = insideRanges(i, codeRanges)
    if (skip > i) { i = skip; continue }
    if (line.charCodeAt(i) === 36 && !isEscaped(line, i)) {
      const run = dollarRun(line, i)
      if (run === 2) return i
      i += run
      continue
    }
    i++
  }
  return -1
}

/** Find the closing `$` for inline math on `line` starting at `from`. */
function findClosingSingleDollarOnLine(line: string, from: number, codeRanges: ReadonlyArray<readonly [number, number]>): number {
  for (let i = from; i < line.length;) {
    const skip = insideRanges(i, codeRanges)
    if (skip > i) { i = skip; continue }
    if (line.charCodeAt(i) === 36 && !isEscaped(line, i)) {
      const run = dollarRun(line, i)
      if (run === 1) {
        const before = line[i - 1]
        const after = line[i + 1]
        if (!isHorizontalSpace(before) && !isAsciiDigit(after)) return i
      }
      i += run
      continue
    }
    i++
  }
  return -1
}

/** Scan `text` for all Obsidian-style `$...$` and `$$...$$` math spans. */
export function parseMarkdownMath(
  text: string,
  fencedBlocks: ReadonlyArray<LineRange>,
  frontMatterEndLine = -1,
): MathSpan[] {
  if (!text.includes("$")) return []
  const lines = text.split("\n")
  const L = lines.length
  const lineStarts = new Array<number>(L)
  for (let i = 0, o = 0; i < L; i++) {
    lineStarts[i] = o
    o += lines[i]!.length + 1
  }

  const fenced = new Uint8Array(L)
  for (const block of fencedBlocks) {
    for (let i = Math.max(0, block.openLine); i <= Math.min(L - 1, block.closeLine); i++) fenced[i] = 1
  }

  const spans: MathSpan[] = []
  let lineIdx = Math.max(0, frontMatterEndLine + 1)

  while (lineIdx < L) {
    if (fenced[lineIdx]) { lineIdx++; continue }
    const line = lines[lineIdx]!
    if (!line.includes("$")) { lineIdx++; continue }

    const codeRanges = inlineCodeRanges(line)
    let col = 0
    let advancedToLine = -1

    while (col < line.length) {
      const skip = insideRanges(col, codeRanges)
      if (skip > col) { col = skip; continue }

      if (line.charCodeAt(col) !== 36 || isEscaped(line, col)) {
        col++
        continue
      }

      const run = dollarRun(line, col)
      if (run >= 3) {
        // `$$$` (e.g. "lawyer for $$$") is never a math delimiter.
        col += run
        continue
      }

      if (run === 2) {
        // Check for closing `$$` on the same line first.
        const sameLineClose = findClosingDoubleDollarOnLine(line, col + 2, codeRanges)
        if (sameLineClose >= 0) {
          const rawBody = line.slice(col + 2, sameLineClose)
          const tex = rawBody.trim()
          if (tex.length > 0) {
            const beforeOnlyWs = line.slice(0, col).trim().length === 0
            const afterOnlyWs = line.slice(sameLineClose + 2).trim().length === 0
            const lineStart = lineStarts[lineIdx]!
            spans.push({
              start: lineStart + col,
              end: lineStart + sameLineClose + 2,
              delimLen: 2,
              tex,
              display: true,
              block: beforeOnlyWs && afterOnlyWs,
              startLine: lineIdx,
              endLine: lineIdx,
              blockStart: lineStart,
              blockEnd: lineStart + line.length,
            })
          }
          col = sameLineClose + 2
          continue
        }

        // Otherwise, scan subsequent lines for a matching multi-line closing `$$`.
        // Only open a multi-line display block if opening `$$` is at the start of
        // the line's non-whitespace content (Obsidian display block rule).
        const beforeOnlyWs = line.slice(0, col).trim().length === 0
        if (beforeOnlyWs) {
          let closeLine = -1
          let closeCol = -1
          for (let j = lineIdx + 1; j < L; j++) {
            if (fenced[j]) break
            const nextLine = lines[j]!
            const found = findClosingDoubleDollarOnLine(nextLine, 0, [])
            if (found >= 0) {
              closeLine = j
              closeCol = found
              break
            }
          }
          if (closeLine >= 0) {
            const start = lineStarts[lineIdx]! + col
            const end = lineStarts[closeLine]! + closeCol + 2
            const tex = text.slice(start + 2, end - 2).trim()
            if (tex.length > 0) {
              const afterOnlyWs = lines[closeLine]!.slice(closeCol + 2).trim().length === 0
              spans.push({
                start,
                end,
                delimLen: 2,
                tex,
                display: true,
                block: afterOnlyWs,
                startLine: lineIdx,
                endLine: closeLine,
                blockStart: lineStarts[lineIdx]!,
                blockEnd: lineStarts[closeLine]! + lines[closeLine]!.length,
              })
              advancedToLine = closeLine + 1
              break
            }
          }
        }
        col += 2
        continue
      }

      // Single `$`: inline math on this line.
      const afterOpen = line[col + 1]
      if (afterOpen == null || isHorizontalSpace(afterOpen)) {
        col++
        continue
      }
      const closeCol = findClosingSingleDollarOnLine(line, col + 1, codeRanges)
      if (closeCol > col + 1) {
        const rawBody = line.slice(col + 1, closeCol)
        const tex = rawBody.trim()
        if (tex.length > 0) {
          const lineStart = lineStarts[lineIdx]!
          spans.push({
            start: lineStart + col,
            end: lineStart + closeCol + 1,
            delimLen: 1,
            tex,
            display: false,
            block: false,
            startLine: lineIdx,
            endLine: lineIdx,
            blockStart: lineStart + col,
            blockEnd: lineStart + closeCol + 1,
          })
          col = closeCol + 1
          continue
        }
      }
      col++
    }

    lineIdx = advancedToLine >= 0 ? advancedToLine : lineIdx + 1
  }

  return spans
}

/**
 * True when the cursor or active region touches `span`, so Live Preview
 * reveals the raw LaTeX source for editing.
 */
export function mathSpanActive(
  span: MathSpan,
  point: number,
  mark: number | null,
  markActive: boolean,
): boolean {
  const s = span.block ? span.blockStart : span.start
  const e = span.block ? span.blockEnd : span.end
  if (point >= s && point <= e) return true
  if (markActive && mark != null && mark !== point) {
    const lo = Math.min(point, mark)
    const hi = Math.max(point, mark)
    if (lo <= e && hi >= s) return true
  }
  return false
}
