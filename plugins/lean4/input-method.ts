/**
 * Lean 4 LaTeX-style backslash Unicode input method (`lean4-input-mode`).
 *
 * Matches Emacs `lean4-mode` (Quail) and VS Code `lean4-unicode-input`:
 * - Typing `\` in a Lean 4 buffer starts an abbreviation.
 * - Unique exact matches with no longer prefix (e.g. `\forall` → `∀`, `\exists` → `∃`,
 *   `\<>` → `⟨|⟩`, `\\` → `\`) expand immediately.
 * - Ambiguous exact matches with longer prefixes (e.g. `\a` → `α` vs `\alpha`/`\all`,
 *   `\to` → `→` vs `\top`) show an echo preview and expand as soon as a
 *   non-continuing character (space, punctuation, another `\`, RET) or `TAB` is pressed.
 * - `TAB` expands the exact match (or unique prefix completion) without inserting a tab.
 * - `C-\` toggles `lean4-input-mode`; `C-c C-k` (`lean4-show-key`) echoes the
 *   abbreviations for the Unicode symbol at point.
 */

import type { BufferModel } from "../../src/kernel/buffer"
import type { CommandContext } from "../../src/kernel/command"
import type { Editor } from "../../src/kernel/editor"
import { getTrackedAdvice } from "../../src/runtime/advice"
import type { PluginContext } from "../../src/runtime/plugin-context"
import { LEAN4_ABBREVIATIONS } from "./abbreviations"

const CURSOR_MARKER = "$CURSOR"
const LEADER = "\\"

type ActiveAbbrev = { start: number; expectedPoint: number; justHandled: boolean }

const exactMap = new Map<string, string>()
const longerPrefixes = new Set<string>()
const reverseMap = new Map<string, string[]>()
const allKeys: string[] = []
let maxKeyLen = 0

for (const [key, raw] of Object.entries(LEAN4_ABBREVIATIONS)) {
  if (!key) continue
  exactMap.set(key, raw)
  allKeys.push(key)
  if (key.length > maxKeyLen) maxKeyLen = key.length
  for (let i = 1; i < key.length; i++) longerPrefixes.add(key.slice(0, i))
  const symbol = raw.replace(CURSOR_MARKER, "")
  if (symbol) {
    let list = reverseMap.get(symbol)
    if (!list) reverseMap.set(symbol, list = [])
    list.push(key)
  }
}
for (const list of reverseMap.values()) {
  list.sort((a, b) => a.length - b.length || a.localeCompare(b))
}

const activeByBuffer = new WeakMap<BufferModel, ActiveAbbrev>()

let selfInsertAdviceId: string | undefined
let newlineAdviceId: string | undefined
let newlineIndentAdviceId: string | undefined

/** Look up an exact abbreviation (without leading `\`). */
export function lookupLeanAbbreviation(seq: string): string | undefined {
  return exactMap.get(seq)
}

/** True when `seq` is a strict prefix of at least one longer abbreviation. */
export function hasLongerLeanAbbreviation(seq: string): boolean {
  return longerPrefixes.has(seq)
}

/** True when `seq` is either an exact abbreviation or a prefix of one. */
export function isLeanAbbreviationPrefix(seq: string): boolean {
  return exactMap.has(seq) || longerPrefixes.has(seq)
}

/** All abbreviations that expand to `symbol`, shortest first. */
export function leanAbbreviationsForSymbol(symbol: string): string[] {
  return reverseMap.get(symbol) ?? []
}

/** Matching abbreviations for a non-empty prefix, shortest first. */
export function leanAbbreviationCompletions(prefix: string, limit = 8): Array<[string, string]> {
  if (!prefix) return []
  const matches: Array<[string, string]> = []
  for (const key of allKeys) {
    if (key.startsWith(prefix)) matches.push([key, exactMap.get(key)!])
  }
  matches.sort(([a], [b]) => a.length - b.length || a.localeCompare(b))
  return matches.slice(0, limit)
}

function clearActive(buffer: BufferModel): void {
  activeByBuffer.delete(buffer)
}

/** Active `\seq` immediately before point, validating the buffer still starts with `\` at `start`. */
function readActive(buffer: BufferModel): { start: number; seq: string } | null {
  const active = activeByBuffer.get(buffer)
  if (!active) return null
  if (active.start < 0 || active.start >= buffer.point || buffer.text[active.start] !== LEADER) {
    clearActive(buffer)
    return null
  }
  const seq = buffer.text.slice(active.start + 1, buffer.point)
  if (seq.includes("\n")) {
    clearActive(buffer)
    return null
  }
  return { start: active.start, seq }
}

/** Replace `[start, end)` with `raw`, honoring `$CURSOR` placement and amalgamating undo. */
function applyExpansion(buffer: BufferModel, start: number, end: number, raw: string, amalgamate = true): void {
  const cursorIdx = raw.indexOf(CURSOR_MARKER)
  const replacement = cursorIdx >= 0 ? raw.slice(0, cursorIdx) + raw.slice(cursorIdx + CURSOR_MARKER.length) : raw
  buffer.splice(start, end, replacement)
  if (amalgamate) buffer.amalgamateUndo()
  if (cursorIdx >= 0) buffer.point = start + cursorIdx
}

function previewMessage(seq: string): string {
  const exact = exactMap.get(seq)
  const hints = leanAbbreviationCompletions(seq, 4)
    .filter(([k]) => k !== seq)
    .slice(0, 3)
    .map(([k, v]) => `\\${k} ${v.replace(CURSOR_MARKER, "")}`)
  if (exact) {
    const shown = exact.replace(CURSOR_MARKER, "")
    return hints.length ? `\\${seq} → ${shown}  (${hints.join(", ")})` : `\\${seq} → ${shown}`
  }
  return hints.length ? `\\${seq}…  (${hints.join(", ")})` : ""
}

function insertedChar({ editor, args, keyEvent, prefixArgument }: CommandContext): string | null {
  if (prefixArgument != null && prefixArgument !== 1) return null
  const ch = args[0] ?? keyEvent?.sequence ?? editor.lastKeyEvent?.sequence
  return ch && ch.length === 1 ? ch : null
}

function inputActive(editor: Editor, buffer: BufferModel): boolean {
  return !editor.minibuffer
    && !buffer.readOnly
    && buffer.mode === "lean4"
    && editor.isMinorModeEnabled("lean4-input-mode", buffer)
}

function handleSelfInsert(editor: Editor, buffer: BufferModel, ctx: CommandContext): void {
  if (!inputActive(editor, buffer)) return
  const ch = insertedChar(ctx)
  if (!ch) return
  const insertPos = buffer.point - 1
  if (insertPos < 0 || buffer.text[insertPos] !== ch) return

  const active = readActive(buffer)
  if (!active) {
    if (ch === LEADER) {
      activeByBuffer.set(buffer, { start: insertPos, expectedPoint: buffer.point, justHandled: true })
    }
    return
  }

  const { start, seq } = active
  if (!seq) return

  // Case 1: exact match with no longer prefix -> expand immediately.
  const exact = exactMap.get(seq)
  if (exact !== undefined && !longerPrefixes.has(seq)) {
    clearActive(buffer)
    applyExpansion(buffer, start, buffer.point, exact)
    editor.message("")
    return
  }

  // Case 2: still a valid prefix of a longer abbreviation -> stay active and echo hint.
  if (isLeanAbbreviationPrefix(seq)) {
    activeByBuffer.set(buffer, { start, expectedPoint: buffer.point, justHandled: true })
    const hint = previewMessage(seq)
    if (hint) editor.message(hint)
    return
  }

  // Case 3: `seq` stopped matching. If everything before `ch` was an exact match,
  // commit that match and keep `ch` (e.g. `\a ` → `α `, `\a)` → `α)`, `\a\b` → `α\b`).
  const prev = seq.slice(0, -1)
  const prevExact = prev ? exactMap.get(prev) : undefined
  clearActive(buffer)
  if (prevExact !== undefined) {
    // Splice only `[start, insertPos)` so the newly inserted `ch` stays right after the symbol.
    const cursorIdx = prevExact.indexOf(CURSOR_MARKER)
    const replacement = cursorIdx >= 0
      ? prevExact.slice(0, cursorIdx) + prevExact.slice(cursorIdx + CURSOR_MARKER.length)
      : prevExact
    buffer.splice(start, insertPos, replacement)
    buffer.amalgamateUndo()
    buffer.point = start + replacement.length + 1
    editor.message("")
    // If `ch` itself is `\`, immediately start a fresh abbreviation (e.g. `\a\to\b`).
    if (ch === LEADER) activeByBuffer.set(buffer, { start: buffer.point - 1, expectedPoint: buffer.point, justHandled: true })
    return
  }

  // Not a match; if the new char is `\`, start a fresh abbreviation here.
  if (ch === LEADER) activeByBuffer.set(buffer, { start: insertPos, expectedPoint: buffer.point, justHandled: true })
}

/** Commit any pending exact abbreviation before newline commands. */
function commitBeforeNewline(editor: Editor, buffer: BufferModel): void {
  if (!inputActive(editor, buffer)) return
  const active = readActive(buffer)
  if (!active || !active.seq) return
  const exact = exactMap.get(active.seq)
  clearActive(buffer)
  if (exact !== undefined) {
    applyExpansion(buffer, active.start, buffer.point, exact, false)
    editor.message("")
  }
}

/** Find a `\seq` right before point (either active or scanned backward on the same line). */
function findAbbrevAtPoint(buffer: BufferModel): { start: number; seq: string } | null {
  const active = readActive(buffer)
  if (active && active.seq) return active
  const lineStart = buffer.lineBoundsAt().start
  const scanFrom = Math.max(lineStart, buffer.point - maxKeyLen - 1)
  for (let i = buffer.point - 1; i >= scanFrom; i--) {
    if (buffer.text[i] === LEADER) {
      const seq = buffer.text.slice(i + 1, buffer.point)
      if (seq && isLeanAbbreviationPrefix(seq)) return { start: i, seq }
      break
    }
  }
  return null
}

/** Expand the Lean abbreviation before point (used by `TAB` and `M-x lean4-expand-abbreviation`). */
export function expandLeanAbbreviationAtPoint(editor: Editor, buffer: BufferModel): boolean {
  if (buffer.readOnly) return false
  const found = findAbbrevAtPoint(buffer)
  if (!found) return false
  const exact = exactMap.get(found.seq)
  if (exact !== undefined) {
    clearActive(buffer)
    applyExpansion(buffer, found.start, buffer.point, exact, false)
    editor.message("")
    return true
  }
  const completions = leanAbbreviationCompletions(found.seq, 6)
  if (completions.length === 1) {
    clearActive(buffer)
    applyExpansion(buffer, found.start, buffer.point, completions[0]![1], false)
    editor.message("")
    return true
  }
  if (completions.length > 1) {
    const shown = completions.map(([k, v]) => `\\${k} ${v.replace(CURSOR_MARKER, "")}`).join(", ")
    editor.message(`Completions: ${shown}`)
    return true
  }
  return false
}

/** Echo how to type the Unicode symbol at point (Emacs `lean4-mode` `C-c C-k` / `quail-show-key`). */
export function describeLeanCharAtPoint(editor: Editor, buffer: BufferModel): void {
  if (buffer.point >= buffer.text.length) {
    editor.message("No character at point")
    return
  }
  const cp = buffer.text.codePointAt(buffer.point)
  if (cp == null) {
    editor.message("No character at point")
    return
  }
  const ch = String.fromCodePoint(cp)
  const keys = leanAbbreviationsForSymbol(ch)
  if (!keys.length) {
    editor.message(`No Lean input abbreviation for '${ch}'`)
    return
  }
  const formatted = keys.slice(0, 6).map(k => `\\${k}`).join(", ")
  editor.message(`'${ch}' can be typed as: ${formatted}`)
}

/** Register `lean4-input-mode`, commands, and self-insert/newline hooks. */
export function installLeanInputMethod(editor: Editor, ctx: PluginContext): void {
  ctx.minorMode({
    name: "lean4-input-mode",
    lighter: " \\",
    onDisable: (_ed, buf) => { if (buf) clearActive(buf) },
  })

  editor.command("lean4-input-mode", ({ editor, buffer, prefixArgument }) => {
    if (prefixArgument === 1) editor.enableMinorMode("lean4-input-mode", { buffer })
    else if (prefixArgument === 0 || prefixArgument === -1) editor.disableMinorMode("lean4-input-mode", { buffer })
    else editor.toggleMinorMode("lean4-input-mode", { buffer })
  }, "Toggle Lean 4 backslash Unicode input method (`\\a` → `α`, `\\to` → `→`).")

  editor.command("lean4-toggle-input-method", ({ editor, buffer }) => {
    const enabled = editor.toggleMinorMode("lean4-input-mode", { buffer })
    editor.message(`Lean Unicode input ${enabled ? "enabled" : "disabled"}`)
  }, "Toggle Lean 4 backslash Unicode input in the current buffer.")

  editor.command("lean4-expand-abbreviation", ({ editor, buffer }) => {
    if (!expandLeanAbbreviationAtPoint(editor, buffer)) {
      editor.message("No Lean abbreviation before point")
    }
  }, "Expand the Lean backslash Unicode abbreviation before point.")

  editor.command("lean4-tab-or-expand", async ({ editor, buffer }) => {
    if (inputActive(editor, buffer) && expandLeanAbbreviationAtPoint(editor, buffer)) return
    await editor.run("indent-for-tab-command")
  }, "Expand a Lean Unicode abbreviation before point, otherwise indent.")

  editor.command("lean4-show-key", ({ editor, buffer }) => {
    describeLeanCharAtPoint(editor, buffer)
  }, "Show the Lean backslash abbreviation(s) to type the character at point.")

  if (selfInsertAdviceId === undefined || getTrackedAdvice(selfInsertAdviceId) === undefined) {
    selfInsertAdviceId = ctx.advice("self-insert-command", {
      after: cmdCtx => handleSelfInsert(cmdCtx.editor, cmdCtx.buffer, cmdCtx),
    })
    ctx.onDispose(() => { selfInsertAdviceId = undefined })
  }

  if (newlineAdviceId === undefined || getTrackedAdvice(newlineAdviceId) === undefined) {
    newlineAdviceId = ctx.advice("newline", {
      before: cmdCtx => commitBeforeNewline(cmdCtx.editor, cmdCtx.buffer),
    })
    ctx.onDispose(() => { newlineAdviceId = undefined })
  }

  if (newlineIndentAdviceId === undefined || getTrackedAdvice(newlineIndentAdviceId) === undefined) {
    newlineIndentAdviceId = ctx.advice("newline-and-indent", {
      before: cmdCtx => commitBeforeNewline(cmdCtx.editor, cmdCtx.buffer),
    })
    ctx.onDispose(() => { newlineIndentAdviceId = undefined })
  }
}

/** Called from lean4's single `post-command-hook` to maintain or clear active abbreviations. */
export function onLeanInputPostCommand(editor: Editor, buffer: BufferModel): void {
  const active = activeByBuffer.get(buffer)
  if (!active) return
  if (active.justHandled) {
    active.justHandled = false
    return
  }
  // Backspace inside the abbreviation keeps it active with the shorter prefix.
  if (buffer.point < active.expectedPoint && buffer.point > active.start && buffer.text[active.start] === LEADER) {
    active.expectedPoint = buffer.point
    const seq = buffer.text.slice(active.start + 1, buffer.point)
    if (seq && isLeanAbbreviationPrefix(seq)) {
      const hint = previewMessage(seq)
      if (hint) editor.message(hint)
      return
    }
  }
  clearActive(buffer)
}
