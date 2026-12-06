import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { buildDisplayModel } from "../../src/display/build-display-model"
import { renderBodyRows, renderMathHtml } from "../../src/display/dom-frame"
import { FontMetricsTable, MATH_HEIGHT_BATCH_KEY, MATH_WIDTH_BATCH_KEY, mathMetricKey } from "../../src/display/font-metrics"
import { serializeDisplayModel } from "../../src/display/serialize"
import { themedTextPlain } from "../../src/display/themed-text"
import { parseMarkdownMath } from "../../plugins/markdown/math"
import { resetFace } from "../../src/runtime/faces"
import { makeEditor } from "./helper"
import { install } from "../../plugins/markdown"

class EmMetrics extends FontMetricsTable {
  override advance(ch: string, spec: Parameters<FontMetricsTable["advance"]>[1]): number {
    return ch === "\u200b" ? 0 : spec.px * 0.6
  }
  override averageWidth(spec: Parameters<FontMetricsTable["averageWidth"]>[0]): number {
    return spec.px * 0.6
  }
}

const gui = () => ({
  unit: "pixels" as const,
  mouse: true,
  clipboard: true,
  osc52: false,
  perFaceFonts: true,
  fontMetrics: new EmMetrics(),
})

const tui = () => ({
  unit: "cells" as const,
  mouse: true,
  clipboard: true,
  osc52: false,
})

test("parseMarkdownMath parses single-line and multi-line $$ and inline $ like Obsidian", () => {
  const doc = [
    "---",
    "price: $100",
    "---",
    "Inline $E = mc^2$ and $x_1 + x_2$ and $a$.",
    "$$C = \\pi d $$",
    "$$45 = \\pi (15)$$",
    "$$",
    "\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}",
    "$$",
    "Inline display $$x^2 + y^2$$ in prose.",
  ].join("\n")

  const spans = parseMarkdownMath(doc, [], 2)
  expect(spans.map(s => ({ tex: s.tex, display: s.display, block: s.block }))).toEqual([
    { tex: "E = mc^2", display: false, block: false },
    { tex: "x_1 + x_2", display: false, block: false },
    { tex: "a", display: false, block: false },
    { tex: "C = \\pi d", display: true, block: true },
    { tex: "45 = \\pi (15)", display: true, block: true },
    { tex: "\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}", display: true, block: true },
    { tex: "x^2 + y^2", display: true, block: false },
  ])
})

test("parseMarkdownMath ignores currency, triple-dollar runs, escaped dollars, and code", () => {
  const doc = [
    "It costs $5 and $10, or $5-$10.",
    "- lawyer for $$$ in compliance",
    "Escaped \\$x + y\\$ stays plain.",
    "Inline code `$x^2$` and `$$y^2$$` stay plain.",
    "```tex",
    "$$x + y$$",
    "```",
    "Unclosed $$ does not match",
    "Escaped dollar inside math: $x = \\$5$ and trailing slash $a \\\\$.",
  ].join("\n")

  const spans = parseMarkdownMath(doc, [{ openLine: 4, closeLine: 6 }], -1)
  expect(spans.map(s => s.tex)).toEqual(["x = \\$5", "a \\\\"])
})

test("GUI Live Preview renders inline $...$ as math chunks and expands when cursor enters", () => {
  resetFace("default")
  const editor = makeEditor()
  install(editor)
  const doc = "Intro\nFormula $x_1 + x_2$ end\n"
  const buffer = editor.scratch("math.md", doc, "markdown")
  buffer.locals.set("markdown-hide-markup", true)

  // Point on line 0 (outside math): inline math is rendered as an atomic chunk.
  buffer.point = 0
  const collapsed = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 40, cols: 120 }, hostCapabilities: gui() })
  const paneA = collapsed.windows.kind === "leaf" ? collapsed.windows.pane : null
  const mathChunksA = paneA!.body.chunks.filter(c => c.math)
  expect(mathChunksA).toHaveLength(1)
  expect(mathChunksA[0]!.text).toBe("\uFFFC")
  expect(mathChunksA[0]!.math).toMatchObject({ tex: "x_1 + x_2", display: false })
  expect(themedTextPlain(paneA!.body)).toBe("Intro\nFormula \uFFFC end\n")

  // Move point onto the opening `$`: reveals raw LaTeX with underscores intact.
  buffer.point = doc.indexOf("$x_1")
  const expanded = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 40, cols: 120 }, hostCapabilities: gui() })
  const paneB = expanded.windows.kind === "leaf" ? expanded.windows.pane : null
  expect(paneB!.body.chunks.filter(c => c.math)).toHaveLength(0)
  expect(themedTextPlain(paneB!.body)).toBe("Intro\nFormula $x_1 + x_2$ end\n")
})

test("GUI Live Preview collapses $$...$$ blocks and shows live preview while editing", () => {
  resetFace("default")
  const editor = makeEditor()
  install(editor)
  const doc = [
    "Top",
    "$$",
    "a^2 + b^2 = c^2",
    "$$",
    "Bottom",
    "$$C = \\pi d $$",
  ].join("\n")
  const buffer = editor.scratch("block-math.md", doc, "markdown")
  buffer.locals.set("markdown-hide-markup", true)

  // Cursor on line 0: both $$ blocks collapse cleanly into centered math-block rows.
  buffer.point = 0
  const collapsed = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 40, cols: 120 }, hostCapabilities: gui() })
  const paneA = collapsed.windows.kind === "leaf" ? collapsed.windows.pane : null
  const rowsA = themedTextPlain(paneA!.body).split("\n")
  expect(rowsA).toEqual(["Top", "", "Bottom", ""])
  expect(paneA!.rowDecorations?.[1]?.kind).toBe("math-block")
  expect(paneA!.rowDecorations?.[1]?.math).toMatchObject({ tex: "a^2 + b^2 = c^2", display: true })
  expect(paneA!.rowDecorations?.[1]?.math?.preview).toBeUndefined()
  expect(paneA!.rowDecorations?.[3]?.kind).toBe("math-block")
  expect(paneA!.rowDecorations?.[3]?.math).toMatchObject({ tex: "C = \\pi d", display: true })

  // Cursor inside the multi-line $$ block: expands all 3 source lines + live preview under closing $$.
  buffer.point = doc.indexOf("a^2")
  const editing = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 40, cols: 120 }, hostCapabilities: gui() })
  const paneB = editing.windows.kind === "leaf" ? editing.windows.pane : null
  const rowsB = themedTextPlain(paneB!.body).split("\n")
  expect(rowsB).toEqual(["Top", "$$", "a^2 + b^2 = c^2", "$$", "Bottom", ""])
  expect(paneB!.rowDecorations?.[1]?.kind).toBe("math-source")
  expect(paneB!.rowDecorations?.[2]?.kind).toBe("math-source")
  expect(paneB!.rowDecorations?.[3]?.kind).toBe("math-source")
  expect(paneB!.rowDecorations?.[3]?.math).toMatchObject({ tex: "a^2 + b^2 = c^2", display: true, preview: true })
})

test("TUI keeps raw LaTeX readable and font-locks math without italics on underscores", () => {
  resetFace("default")
  const editor = makeEditor()
  install(editor)
  const doc = "Inline $x_1 + x_2$ and\n$$C = \\pi d$$\n"
  const buffer = editor.scratch("tui-math.md", doc, "markdown")
  buffer.locals.set("markdown-hide-markup", true)
  buffer.point = 0

  const model = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 24, cols: 80 }, hostCapabilities: tui() })
  const pane = model.windows.kind === "leaf" ? model.windows.pane : null
  const plain = themedTextPlain(pane!.body)
  expect(plain).toContain("$x_1 + x_2$")
  expect(plain).toContain("$$C = \\pi d$$")
  expect(plain).not.toContain("\uFFFC")

  const spans = editor.fontLock(buffer)
  expect(spans.some(s => String(s.face) === "markdown-math-face")).toBe(true)
  const mathStart = doc.indexOf("$x_1")
  const mathEnd = mathStart + "$x_1 + x_2$".length
  const emphasisInsideMath = spans.filter(s => String(s.face) === "markdown-emphasis" && s.start >= mathStart && s.end <= mathEnd)
  expect(emphasisInsideMath).toHaveLength(0)
})

test("markdown-toggle-math disables and re-enables inline math rendering", async () => {
  resetFace("default")
  const editor = makeEditor()
  install(editor)
  const buffer = editor.scratch("toggle-math.md", "Top\n$$E = mc^2$$\n", "markdown")
  buffer.locals.set("markdown-hide-markup", true)
  buffer.point = 0

  const before = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 40, cols: 120 }, hostCapabilities: gui() })
  const paneBefore = before.windows.kind === "leaf" ? before.windows.pane : null
  expect(paneBefore!.rowDecorations?.[1]?.math?.tex).toBe("E = mc^2")

  await editor.run("markdown-toggle-math")
  const after = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 40, cols: 120 }, hostCapabilities: gui() })
  const paneAfter = after.windows.kind === "leaf" ? after.windows.pane : null
  expect(paneAfter!.rowDecorations?.[1]?.math).toBeUndefined()
  expect(themedTextPlain(paneAfter!.body)).toContain("$$E = mc^2$$")
})

test("DOM renderer produces KaTeX markup for inline and display math and handles invalid TeX gracefully", () => {
  const globals = globalThis as Record<string, unknown>
  const prevDoc = globals.document
  const win = prevDoc ? null : new Window({ url: "http://localhost" })
  if (win) globals.document = win.document
  try {
    resetFace("default")
    const editor = makeEditor()
    install(editor)
    const buffer = editor.scratch("dom-math.md", "Top\nInline $e^{i\\pi}+1=0$ end\n$$\\frac{a}{b}$$\n", "markdown")
    buffer.locals.set("markdown-hide-markup", true)
    buffer.point = 0

    const model = serializeDisplayModel(buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 40, cols: 120 }, hostCapabilities: gui() }))
    const pane = model.windows.kind === "leaf" ? model.windows.pane : null
    const container = document.createElement("div")
    const rows = renderBodyRows(container, pane!.body, {
      textScale: pane!.textScale,
      decorations: pane!.rowDecorations,
    })
    const inlineEl = rows[1]!.querySelector(".jemacs-math")
    expect(inlineEl).not.toBeNull()
    expect(inlineEl!.innerHTML).toContain("katex")

    const blockEl = rows[2]!.querySelector(".inline-math-block")
    expect(blockEl).not.toBeNull()
    expect(blockEl!.innerHTML).toContain("katex-display")

    // Invalid TeX never throws.
    expect(renderMathHtml("\\frac{1}{", false)).toContain("katex-error")
  } finally {
    if (win) globals.document = prevDoc
  }
})

test("FontMetricsTable stores and returns DOM-measured math dimensions", () => {
  const table = new FontMetricsTable()
  const key = mathMetricKey("x^2", false, 17)
  table.merge({
    [MATH_WIDTH_BATCH_KEY]: { [key]: 42.5 },
    [MATH_HEIGHT_BATCH_KEY]: { [key]: 21.0 },
  })
  expect(table.mathSize("x^2", false, 17)).toEqual({ width: 42.5, height: 21.0 })
})
