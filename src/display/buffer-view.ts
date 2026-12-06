import type { BufferModel } from "../kernel/buffer"
import type { GutterDecoration, TextSpan } from "../modes/mode"
import {
  adjustSpansForLineNumbers,
  displayLineNumbersType,
  firstVisibleLineNumber,
  formatWithLineNumbers,
  gutterSpans,
  mapVisibleOffset,
  regionSpansWithLineNumbers,
} from "../ui/line-numbers"
import { textWithCursor } from "../ui/text-display"
import { applyTheme, type Theme } from "./theme"
import { attachInlineMath, unitalicizeCharAt, type ThemedText } from "./themed-text"
import type { DisplayInlineMath } from "./pixel-wrap"
import { visibleTextRegion, visibleTextRegionFromStart } from "./viewport"

export function visibleStyledText(
  text: string,
  point: number,
  options: {
    mark?: number | null
    markActive?: boolean
    spans?: TextSpan[]
    theme: Theme
    buffer?: BufferModel
    maxLines?: number
    showLineNumbers?: boolean
    gutterDecorations?: GutterDecoration[]
  },
  lineBudget?: number,
): ThemedText {
  const budget = options.maxLines ?? lineBudget ?? 24
  const region = visibleTextRegion(text, point, budget)
  return styledRegion(text, region, point, options)
}

export function visibleStyledTextFromStart(
  text: string,
  point: number,
  startLine: number,
  options: {
    spans?: TextSpan[]
    theme: Theme
    buffer?: BufferModel
    maxLines?: number
    showLineNumbers?: boolean
    gutterDecorations?: GutterDecoration[]
    mark?: number | null
    markActive?: boolean
    showCursor?: boolean
    /** "insert" keeps the character under point (host draws its own caret). */
    cursorMode?: "overwrite" | "insert"
    /** Inline math atoms in `text`, each at its single `\uFFFC` placeholder offset. */
    inlineMath?: ReadonlyArray<DisplayInlineMath>
  },
): ThemedText {
  const budget = options.maxLines ?? 24
  const region = visibleTextRegionFromStart(text, startLine, budget)
  return styledRegion(text, region, point, options)
}

function styledRegion(
  text: string,
  region: { visible: string; visibleStart: number },
  point: number,
  options: {
    mark?: number | null
    markActive?: boolean
    spans?: TextSpan[]
    theme: Theme
    buffer?: BufferModel
    showLineNumbers?: boolean
    gutterDecorations?: GutterDecoration[]
    showCursor?: boolean
    cursorMode?: "overwrite" | "insert"
    inlineMath?: ReadonlyArray<DisplayInlineMath>
  },
): ThemedText {
  const visibleEnd = region.visibleStart + region.visible.length
  const spans = options.spans ?? []
  const mark = options.mark ?? null
  const allSpans: TextSpan[] = mark == null || mark === point
    ? spans
    : [...spans, { start: Math.min(mark, point), end: Math.max(mark, point), face: "region" }]
  const visibleSpans = allSpans
    .filter(span => span.end > region.visibleStart && span.start < visibleEnd)
    .map(span => ({
      ...span,
      start: Math.max(0, span.start - region.visibleStart),
      end: Math.min(region.visible.length, span.end - region.visibleStart),
    }))
  let visible = region.visible
  let shiftedSpans = visibleSpans
  let cursorOffset = -1
  if (options.showCursor && point >= region.visibleStart && point <= visibleEnd) {
    const cursorPos = point - region.visibleStart
    visible = textWithCursor(region.visible, cursorPos, options.cursorMode)
    cursorOffset = cursorPos
    if (visible.length > region.visible.length) {
      const shift = (n: number) => (n >= cursorPos ? n + 1 : n)
      shiftedSpans = visibleSpans.map(s => ({ ...s, start: shift(s.start), end: shift(s.end) }))
    }
  }
  const visibleMath = options.inlineMath?.length
    ? options.inlineMath
      .filter(m => m.offset >= region.visibleStart && m.offset < visibleEnd)
      .map(m => {
        const rel = m.offset - region.visibleStart
        const shifted = cursorOffset >= 0 && visible.length > region.visible.length && rel >= cursorOffset ? rel + 1 : rel
        return { offset: shifted, tex: m.tex, display: m.display, ...(m.fg ? { fg: m.fg } : {}) }
      })
    : undefined
  if (!options.showLineNumbers) {
    const themed = unitalicizeCharAt(
      applyTheme(visible, shiftedSpans, options.theme, { buffer: options.buffer }),
      cursorOffset,
    )
    return visibleMath?.length ? attachInlineMath(themed, visibleMath) : themed
  }

  const firstLine = firstVisibleLineNumber(region.visibleStart, text)
  const visibleLineCount = visible.split("\n").length
  const cursorLine = text.slice(0, Math.min(point, text.length)).split("\n").length
  const format = formatWithLineNumbers(visible, firstLine, displayLineNumbersType(), cursorLine, options.gutterDecorations)
  const currentLineIndex = options.showCursor
    && cursorLine >= firstLine
    && cursorLine < firstLine + visibleLineCount
    ? cursorLine - firstLine
    : undefined
  const contentSpans = shiftedSpans.filter(span => span.face !== "region")
  const regionBounds = shiftedSpans.filter(span => span.face === "region")
  const regionSpans = regionBounds.length
    ? regionSpansWithLineNumbers(
      Math.min(...regionBounds.map(span => span.start)),
      Math.max(...regionBounds.map(span => span.end)),
      visible,
      format,
    )
    : []
  const displaySpans = [
    ...gutterSpans(format.text, format.prefixLen, currentLineIndex),
    ...format.decorationSpans,
    ...adjustSpansForLineNumbers(contentSpans, visible, format.prefixLen),
    ...regionSpans,
  ]
  const themed = unitalicizeCharAt(
    applyTheme(format.text, displaySpans, options.theme, { buffer: options.buffer }),
    cursorOffset < 0 ? -1 : mapVisibleOffset(cursorOffset, visible, format.prefixLen),
  )
  if (!visibleMath?.length) return themed
  const mappedMath = visibleMath.map(m => ({
    ...m,
    offset: mapVisibleOffset(m.offset, visible, format.prefixLen),
  }))
  return attachInlineMath(themed, mappedMath)
}
