/// <reference lib="dom" />
/**
 * Renderer half of pixel wrapping: measure the glyph advances of every font the
 * frame draws, and report the ones the kernel has not seen yet.
 *
 * The kernel wraps text-column buffers against these widths
 * (`FontMetricsTable`), so a width measured here is the width the row was
 * broken at. Measuring with a canvas context uses the same shaping engine as
 * the DOM, minus kerning between runs, which the row's slack absorbs.
 */

import type { SerializedDisplayModel, SerializedPane, SerializedWindowNode } from "./serialize"
import { MATH_HEIGHT_BATCH_KEY, MATH_WIDTH_BATCH_KEY, PRELOAD_CHARS, TABLE_HEIGHT_BATCH_KEY, domFontDefaults, fontKey, fontSpecFor } from "./font-metrics"

export type FontMetricsBatch = Record<string, Record<string, number>>

export class FontMeasurer {
  private readonly known = new Map<string, Set<string>>()
  private readonly knownMath = new Map<string, { w: number; h: number }>()
  private readonly knownTables = new Map<string, number>()
  private ctx: CanvasRenderingContext2D | null = null

  constructor(private readonly send: (batch: FontMetricsBatch, reset: boolean) => void) {
    const fonts = typeof document !== "undefined" ? document.fonts : undefined
    fonts?.addEventListener?.("loadingdone", () => this.remeasureAll())
  }

  /** Measure whatever `model` draws that has not been measured, and send it. */
  observe(model: SerializedDisplayModel): void {
    const want = new Map<string, Set<string>>()
    const defaults = domFontDefaults(model.theme.faces.default, 1)
    const visit = (pane: SerializedPane) => {
      const paneDefaults = { ...defaults, textScale: pane.textScale ?? 1 }
      // The pane's default font always gets printable ASCII, so ordinary prose
      // wraps exactly on the first frame that needs it.
      addChars(want, fontKey(fontSpecFor({}, paneDefaults)), PRELOAD_CHARS)
      if (!pane.textColumn) return
      for (const chunk of pane.body.chunks) {
        if (chunk.math) continue
        const key = fontKey(fontSpecFor(chunk, paneDefaults))
        addChars(want, key, chunk.text)
        if (!this.known.has(key)) addChars(want, key, PRELOAD_CHARS)
      }
    }
    forEachPane(model.windows, visit)
    for (const frame of model.childFrames ?? []) visit(frame.pane)
    const batch = this.measure(want) ?? {}
    let any = Object.keys(batch).length > 0
    if (this.measureMountedMath(batch)) any = true
    if (this.measureMountedTables(batch)) any = true
    if (any) this.send(batch, false)
  }

  private remeasureAll(): void {
    const want = new Map<string, Set<string>>()
    for (const [key, chars] of this.known) want.set(key, new Set(chars))
    this.known.clear()
    this.knownMath.clear()
    this.knownTables.clear()
    const batch = this.measure(want) ?? {}
    let any = Object.keys(batch).length > 0
    if (this.measureMountedMath(batch)) any = true
    if (this.measureMountedTables(batch)) any = true
    if (any) this.send(batch, true)
  }

  /** Measure rendered KaTeX boxes in the live DOM so pixel wrap and row costs match Chromium. */
  private measureMountedMath(batch: FontMetricsBatch): boolean {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return false
    const els = document.querySelectorAll<HTMLElement>("[data-math-key]")
    if (!els.length) return false
    let any = false
    for (const el of Array.from(els)) {
      const key = el.dataset?.mathKey
      if (!key) continue
      const rect = el.getBoundingClientRect()
      const w = Math.round(rect.width * 10) / 10
      const h = Math.round(rect.height * 10) / 10
      if (w <= 0 && h <= 0) continue
      const prev = this.knownMath.get(key)
      if (prev && Math.abs(prev.w - w) < 0.6 && Math.abs(prev.h - h) < 0.6) continue
      this.knownMath.set(key, { w, h })
      ;(batch[MATH_WIDTH_BATCH_KEY] ??= {})[key] = w
      ;(batch[MATH_HEIGHT_BATCH_KEY] ??= {})[key] = h
      any = true
    }
    return any
  }

  /** Measure rendered markdown table blocks in the live DOM so scroll row costs match Chromium. */
  private measureMountedTables(batch: FontMetricsBatch): boolean {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return false
    const els = document.querySelectorAll<HTMLElement>("[data-table-key]")
    if (!els.length) return false
    let any = false
    for (const el of Array.from(els)) {
      const key = el.dataset?.tableKey
      if (!key) continue
      const rect = el.getBoundingClientRect()
      const h = Math.round(rect.height * 10) / 10
      if (h <= 0) continue
      const prev = this.knownTables.get(key)
      if (prev != null && Math.abs(prev - h) < 0.6) continue
      this.knownTables.set(key, h)
      ;(batch[TABLE_HEIGHT_BATCH_KEY] ??= {})[key] = h
      any = true
    }
    return any
  }

  private measure(want: Map<string, Set<string>>): FontMetricsBatch | null {
    const ctx = this.context()
    if (!ctx) return null
    const batch: FontMetricsBatch = {}
    let any = false
    for (const [key, chars] of want) {
      let known = this.known.get(key)
      if (!known) this.known.set(key, known = new Set())
      const fresh = [...chars].filter(ch => ch !== "\n" && !known!.has(ch))
      if (!fresh.length) continue
      ctx.font = key
      const widths: Record<string, number> = {}
      for (const ch of fresh) {
        widths[ch] = ctx.measureText(ch).width
        known.add(ch)
      }
      batch[key] = widths
      any = true
    }
    return any ? batch : null
  }

  private context(): CanvasRenderingContext2D | null {
    if (this.ctx) return this.ctx
    if (typeof document === "undefined" || typeof document.createElement !== "function") return null
    const canvas = document.createElement("canvas")
    this.ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null
    return this.ctx
  }
}

function addChars(want: Map<string, Set<string>>, key: string, text: string): void {
  let set = want.get(key)
  if (!set) want.set(key, set = new Set())
  for (const ch of text) set.add(ch)
}

function forEachPane(node: SerializedWindowNode, fn: (pane: SerializedPane) => void): void {
  if (node.kind === "leaf") fn(node.pane)
  else {
    forEachPane(node.first, fn)
    forEachPane(node.second, fn)
  }
}
