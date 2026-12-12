import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { buildDisplayModel } from "../../src/display/build-display-model"
import { renderBodyRows } from "../../src/display/dom-frame"
import { FontMetricsTable, TABLE_HEIGHT_BATCH_KEY, tableMetricKey } from "../../src/display/font-metrics"
import { serializeDisplayModel } from "../../src/display/serialize"
import { themedTextPlain } from "../../src/display/themed-text"
import { parseMarkdownTables, parseTableCellRuns, splitTableRowCells } from "../../plugins/markdown/tables"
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

const gui = (metrics: FontMetricsTable = new EmMetrics()) => ({
  unit: "pixels" as const,
  mouse: true,
  clipboard: true,
  osc52: false,
  perFaceFonts: true,
  fontMetrics: metrics,
})

const tui = () => ({
  unit: "cells" as const,
  mouse: true,
  clipboard: true,
  osc52: false,
})

test("parseMarkdownTables parses GFM pipe tables with alignments and ignores prose, code, and front matter", () => {
  const doc = [
    "---",
    "| a | b |",
    "| --- | --- |",
    "---",
    "Prose with a | pipe is not a table.",
    "",
    "| Chip | Max Memory | Bandwidth |",
    "| :--- | :---: | ---: |",
    "| Apple M1 Max | 64 GB | 400 GB/s |",
    "| NVIDIA H100 | 80 GB | 3,350 GB/s |",
    "",
    "```md",
    "| Inside | Code |",
    "| --- | --- |",
    "| 1 | 2 |",
    "```",
  ].join("\n")

  const tables = parseMarkdownTables(doc, [{ openLine: 11, closeLine: 15 }], 3)
  expect(tables).toHaveLength(1)
  expect(tables[0]!.startLine).toBe(6)
  expect(tables[0]!.endLine).toBe(9)
  expect(tables[0]!.table.alignments).toEqual(["left", "center", "right"])
  expect(tables[0]!.table.headers).toEqual([
    [{ text: "Chip" }],
    [{ text: "Max Memory" }],
    [{ text: "Bandwidth" }],
  ])
  expect(tables[0]!.table.rows).toHaveLength(2)
  expect(tables[0]!.table.rows[0]).toEqual([
    [{ text: "Apple M1 Max" }],
    [{ text: "64 GB" }],
    [{ text: "400 GB/s" }],
  ])
})

test("splitTableRowCells respects escaped pipes and inline code spans", () => {
  expect(splitTableRowCells("| `a | b` | c \\| d | plain |")).toEqual(["`a | b`", "c | d", "plain"])
})

test("parseTableCellRuns parses inline formatting, links, math, and <br>", () => {
  expect(parseTableCellRuns("**bold** *em* `code` ~~del~~ ==hi== [lbl](https://x) [[note|alias]] $x^2$<br>next")).toEqual([
    { text: "bold", bold: true },
    { text: " " },
    { text: "em", italic: true },
    { text: " " },
    { text: "code", code: true },
    { text: " " },
    { text: "del", strike: true },
    { text: " " },
    { text: "hi", highlight: true },
    { text: " " },
    { text: "lbl", link: true },
    { text: " " },
    { text: "alias", link: true },
    { text: " " },
    { math: "x^2" },
    { br: true },
    { text: "next" },
  ])
})

test("GUI Live Preview collapses pipe tables into table-block decorations and expands when point enters", () => {
  resetFace("default")
  const editor = makeEditor()
  install(editor)
  const doc = [
    "Intro",
    "| Chip | Memory |",
    "| :--- | ---: |",
    "| M1 Max | 64 GB |",
    "| H100 | 80 GB |",
    "Outro",
  ].join("\n")
  const buffer = editor.scratch("table.md", doc, "markdown")
  buffer.locals.set("markdown-hide-markup", true)

  // Point outside table: table collapses to 1 row with table-block decoration.
  buffer.point = 0
  const collapsed = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 40, cols: 120 }, hostCapabilities: gui() })
  const paneA = collapsed.windows.kind === "leaf" ? collapsed.windows.pane : null
  const rowsA = themedTextPlain(paneA!.body).split("\n")
  expect(rowsA).toEqual(["Intro", "", "Outro"])
  expect(paneA!.rowDecorations?.[1]?.kind).toBe("table-block")
  expect(paneA!.rowDecorations?.[1]?.table?.alignments).toEqual(["left", "right"])
  expect(paneA!.rowDecorations?.[1]?.table?.rows).toHaveLength(2)

  // Point inside table: expands all 4 source lines with table-source kind.
  buffer.point = doc.indexOf("M1 Max")
  const expanded = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 40, cols: 120 }, hostCapabilities: gui() })
  const paneB = expanded.windows.kind === "leaf" ? expanded.windows.pane : null
  const rowsB = themedTextPlain(paneB!.body).split("\n")
  expect(rowsB).toEqual([
    "Intro",
    "| Chip | Memory |",
    "| :--- | ---: |",
    "| M1 Max | 64 GB |",
    "| H100 | 80 GB |",
    "Outro",
  ])
  expect(paneB!.rowDecorations?.[1]?.kind).toBe("table-source")
  expect(paneB!.rowDecorations?.[4]?.kind).toBe("table-source")
  expect(paneB!.rowDecorations?.[1]?.table).toBeUndefined()
})

test("TUI keeps pipe tables as plain text without table-block collapse", () => {
  resetFace("default")
  const editor = makeEditor()
  install(editor)
  const doc = [
    "Intro",
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
  ].join("\n")
  const buffer = editor.scratch("tui-table.md", doc, "markdown")
  buffer.locals.set("markdown-hide-markup", true)
  buffer.point = 0

  const model = buildDisplayModel(editor, { lastMessage: "", viewport: { rows: 24, cols: 80 }, hostCapabilities: tui() })
  const pane = model.windows.kind === "leaf" ? model.windows.pane : null
  const plain = themedTextPlain(pane!.body)
  expect(plain).toContain("| A | B |")
  expect(plain).toContain("| 1 | 2 |")
  expect(pane!.rowDecorations).toBeUndefined()
})

test("renderBodyRows renders formatted HTML <table> with alignments, inline formatting, and data-table-key", () => {
  resetFace("default")
  const editor = makeEditor()
  install(editor)
  const doc = [
    "Intro",
    "| Chip | Notes | Speed |",
    "| :--- | :---: | ---: |",
    "| **M5 Max** | `unified` $2\\times$ | 614 GB/s |",
  ].join("\n")
  const buffer = editor.scratch("dom-table.md", doc, "markdown")
  buffer.locals.set("markdown-hide-markup", true)
  buffer.point = 0

  const model = serializeDisplayModel(buildDisplayModel(editor, {
    lastMessage: "",
    viewport: { rows: 40, cols: 120 },
    hostCapabilities: gui(),
  }))
  const pane = model.windows.kind === "leaf" ? model.windows.pane : null
  expect(pane).toBeTruthy()

  const win = new Window()
  const prevDoc = globalThis.document
  ;(globalThis as unknown as { document: Document }).document = win.document as unknown as Document
  try {
    const bodyEl = win.document.createElement("div") as unknown as HTMLElement
    renderBodyRows(bodyEl, pane!.body, { decorations: pane!.rowDecorations })
    const block = bodyEl.querySelector(".inline-table-block") as HTMLElement | null
    expect(block).toBeTruthy()
    expect(block!.dataset.tableKey).toBeTruthy()

    const ths = Array.from(block!.querySelectorAll("thead th")) as HTMLElement[]
    expect(ths.map(th => th.textContent)).toEqual(["Chip", "Notes", "Speed"])
    expect(ths[0]!.style.textAlign).toBe("left")
    expect(ths[1]!.style.textAlign).toBe("center")
    expect(ths[2]!.style.textAlign).toBe("right")

    const tds = Array.from(block!.querySelectorAll("tbody td")) as HTMLElement[]
    expect(tds).toHaveLength(3)
    expect(tds[0]!.textContent).toBe("M5 Max")
    expect(tds[1]!.querySelector("code.md-table-code")?.textContent).toBe("unified")
    expect(tds[1]!.querySelector(".jemacs-math")).toBeTruthy()
    expect(tds[2]!.textContent).toBe("614 GB/s")
    expect(tds[2]!.style.textAlign).toBe("right")
  } finally {
    ;(globalThis as unknown as { document: Document | undefined }).document = prevDoc
  }
})

test("FontMetricsTable merges measured table heights via TABLE_HEIGHT_BATCH_KEY", () => {
  const metrics = new EmMetrics()
  const key = tableMetricKey("3x4:abc", 850, 17)
  expect(metrics.tableHeight("3x4:abc", 4, 850, 17)).toBeGreaterThan(100)
  metrics.merge({ [TABLE_HEIGHT_BATCH_KEY]: { [key]: 248.5 } })
  expect(metrics.tableHeight("3x4:abc", 4, 850, 17)).toBe(248.5)
})
