import { afterEach, expect, test } from "bun:test"
import { resolve } from "node:path"
import { makeEditor } from "./helper"
import { fakeLspClient, fakeLspServer } from "../harness/fake-lsp"
import { BufferModel } from "../../src/kernel/buffer"
import { listWindowLeaves } from "../../src/kernel/window"
import { LspManager } from "../../src/lsp/manager"
import { startWorkspace } from "../../src/lsp/workspace"
import { getMode } from "../../src/modes/mode"
import { getClient } from "../../src/lsp/client"
import {
  LEAN_GOAL_DEBOUNCE_MS,
  LEAN_INFO_BUFFER,
  LEAN_KEYWORDS,
  cancelPendingGoalUpdate,
  install,
  leanFontLock,
  leanUpdateInfo,
  renderGoals,
} from "../../plugins/lean4"

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

const editors: ReturnType<typeof makeEditor>[] = []

afterEach(() => {
  for (const ed of editors) cancelPendingGoalUpdate(ed)
  editors.length = 0
})

async function setup() {
  const editor = makeEditor()
  editors.push(editor)
  install(editor)
  const manager = new LspManager(editor)
  editor.lsp = manager
  const path = resolve("/proj/Foo.lean")
  const buffer = new BufferModel({
    name: "Foo.lean",
    path,
    text: "theorem add_zero (n : Nat) : n + 0 = n := by\n  exact rfl\n",
    mode: "lean4",
  })
  editor.addBuffer(buffer)
  editor.switchToBuffer(buffer.id)

  const server = fakeLspServer()
  const client = fakeLspClient(server, { modes: ["lean4"], serverId: "lean" })
  const wsP = startWorkspace(client, "/proj", [buffer])
  server.respond(server.lastRequestId()!, { capabilities: {} })
  const ws = await wsP
  manager.enableLspMode(buffer, [ws])

  return { editor, buffer, server }
}

test("install defines lean4 mode, registers lean client, and binds C-c C-i", () => {
  const editor = makeEditor()
  editors.push(editor)
  install(editor)
  const mode = getMode("lean4")
  expect(mode).toBeDefined()
  expect(mode!.parent).toBe("prog-mode")
  expect(mode!.keymap?.get("C-c C-i")).toBe("lean4-toggle-info")
  expect(editor.commands.get("lean4-toggle-info")).toBeDefined()
  expect(getClient("lean")).toBeDefined()
  expect(getClient("lean")!.majorModes).toContain("lean4")
})

test("leanFontLock highlights keywords, declaration names, comments, and strings", () => {
  const text = `-- a proof\ntheorem add_zero (n : Nat) : n + 0 = n := by\n  exact rfl\ndef greet := "hello"\n`
  const buffer = new BufferModel({ name: "Foo.lean", text, mode: "lean4" })
  const spans = leanFontLock(buffer)
  const at = (word: string, after = 0) => text.indexOf(word, after)
  const span = (start: number) => spans.find(s => s.start === start)

  expect(span(at("-- a proof"))?.face).toBe("comment")
  expect(span(at("theorem"))?.face).toBe("keyword")
  expect(span(at("by"))?.face).toBe("keyword")
  expect(span(at("exact"))?.face).toBe("keyword")
  expect(span(at("def"))?.face).toBe("keyword")
  expect(span(at("add_zero"))?.face).toBe("function")
  expect(span(at("greet"))?.face).toBe("function")
  expect(span(at('"hello"'))?.face).toBe("string")
  // identifiers that aren't keywords get no span
  expect(span(at("rfl"))).toBeUndefined()
  // every requested keyword is in the recognised set
  for (const k of "def theorem lemma axiom instance structure inductive by exact fun match with where let have show".split(" ")) {
    expect(LEAN_KEYWORDS.has(k)).toBe(true)
  }
})

test("renderGoals formats none, one, and many", () => {
  expect(renderGoals(null)).toBe("No goals.")
  expect(renderGoals({ goals: [] })).toBe("No goals.")
  expect(renderGoals({ goals: ["⊢ n + 0 = n"] })).toBe("⊢ n + 0 = n")
  expect(renderGoals({ goals: ["⊢ P", "⊢ Q"] })).toBe("goal 1\n⊢ P\n\ngoal 2\n⊢ Q")
})

test("$/lean/plainGoal at point populates *lean-info* in other window", async () => {
  const { editor, buffer, server } = await setup()
  buffer.point = buffer.text.indexOf("exact")

  const pending = leanUpdateInfo(editor, buffer)
  const req = server.sentBy("$/lean/plainGoal").at(-1)
  expect(req).toBeDefined()
  expect((req!.params as { position: { line: number; character: number } }).position).toEqual({ line: 1, character: 2 })
  server.respond(req!.id!, { goals: ["n : Nat\n⊢ n + 0 = n"], rendered: "" })
  await pending

  const info = [...editor.buffers.values()].find(b => b.name === LEAN_INFO_BUFFER)
  expect(info).toBeDefined()
  expect(info!.text).toBe("n : Nat\n⊢ n + 0 = n")
  // Source buffer keeps focus; *lean-info* is in another window.
  expect(editor.currentBuffer.id).toBe(buffer.id)
  expect(listWindowLeaves(editor.windowLayout).map(l => l.bufferId)).toContain(info!.id)
})

test("post-command-hook debounces plainGoal requests by 200ms", async () => {
  const { editor, buffer, server } = await setup()
  editor.enableMinorMode("lean4-info-mode", { buffer })
  const before = server.sentBy("$/lean/plainGoal").length

  await editor.runHook("post-command-hook", buffer)
  await sleep(LEAN_GOAL_DEBOUNCE_MS / 2)
  await editor.runHook("post-command-hook", buffer)
  await sleep(LEAN_GOAL_DEBOUNCE_MS / 2)
  expect(server.sentBy("$/lean/plainGoal").length).toBe(before)

  await sleep(LEAN_GOAL_DEBOUNCE_MS)
  const reqs = server.sentBy("$/lean/plainGoal")
  expect(reqs.length).toBe(before + 1)
  server.respond(reqs.at(-1)!.id!, { goals: ["⊢ True"] })
  await sleep(0)
  const info = [...editor.buffers.values()].find(b => b.name === LEAN_INFO_BUFFER)
  expect(info?.text).toBe("⊢ True")
})

test("post-command-hook is inert when lean4-info-mode is off or buffer isn't lean4", async () => {
  const { editor, buffer, server } = await setup()
  const before = server.sentBy("$/lean/plainGoal").length

  await editor.runHook("post-command-hook", buffer)
  await sleep(LEAN_GOAL_DEBOUNCE_MS + 50)
  expect(server.sentBy("$/lean/plainGoal").length).toBe(before)

  editor.enableMinorMode("lean4-info-mode", { buffer })
  buffer.mode = "text"
  await editor.runHook("post-command-hook", buffer)
  await sleep(LEAN_GOAL_DEBOUNCE_MS + 50)
  expect(server.sentBy("$/lean/plainGoal").length).toBe(before)
})

test("C-c C-i toggles lean4-info-mode and refreshes immediately on enable", async () => {
  const { editor, buffer, server } = await setup()
  buffer.point = buffer.text.indexOf("by")

  const enable = editor.run("lean4-toggle-info")
  await sleep(0)
  expect(editor.isMinorModeEnabled("lean4-info-mode", buffer)).toBe(true)
  const req = server.sentBy("$/lean/plainGoal").at(-1)
  expect(req).toBeDefined()
  server.respond(req!.id!, { goals: [] })
  await enable
  const info = [...editor.buffers.values()].find(b => b.name === LEAN_INFO_BUFFER)
  expect(info?.text).toBe("No goals.")

  await editor.run("lean4-toggle-info")
  expect(editor.isMinorModeEnabled("lean4-info-mode", buffer)).toBe(false)
})

async function typeText(editor: ReturnType<typeof makeEditor>, text: string): Promise<void> {
  for (const ch of text) {
    await editor.handleKey({ name: ch === " " ? "space" : ch, sequence: ch })
  }
}

test("lean4-input-mode expands backslash Unicode abbreviations as you type", async () => {
  const editor = makeEditor()
  editors.push(editor)
  install(editor)
  const buffer = editor.scratch("Compose.lean", "", "text")
  editor.enterMode(buffer, "lean4")
  expect(editor.isMinorModeEnabled("lean4-input-mode", buffer)).toBe(true)

  // Immediate unique match (\forall) and delimiter-committed matches (\a, \b, \g, \to).
  await typeText(editor, "def compose (\\a \\b \\g : Type) (f : \\a \\to \\b) : \\forall x, x")
  expect(buffer.text).toBe("def compose (α β γ : Type) (f : α → β) : ∀ x, x")
})

test("lean4-input-mode supports chained \\a\\to\\b, punctuation commit, $CURSOR placement, and escaped \\\\", async () => {
  const editor = makeEditor()
  editors.push(editor)
  install(editor)
  const buffer = editor.scratch("Chain.lean", "", "text")
  editor.enterMode(buffer, "lean4")

  await typeText(editor, "\\a\\to\\b ")
  expect(buffer.text).toBe("α→β ")

  buffer.setText("")
  await typeText(editor, "(\\a)")
  expect(buffer.text).toBe("(α)")

  // $CURSOR template: \<> inserts ⟨⟩ with cursor inside.
  buffer.setText("")
  await typeText(editor, "\\<>a, b")
  expect(buffer.text).toBe("⟨a, b⟩")

  // Escaped backslash \\ collapses to a literal \ without triggering \a.
  buffer.setText("")
  await typeText(editor, "\\\\a ")
  expect(buffer.text).toBe("\\a ")
})

test("lean4-input-mode expands on TAB and RET, toggles with C-\\, and describes symbols with C-c C-k", async () => {
  const editor = makeEditor()
  editors.push(editor)
  install(editor)
  const buffer = editor.scratch("Keys.lean", "", "text")
  editor.enterMode(buffer, "lean4")

  // TAB expands without adding a space.
  await typeText(editor, "\\to")
  await editor.handleKey({ name: "tab" })
  expect(buffer.text).toBe("→")

  // Unique prefix expansion on TAB.
  buffer.setText("")
  await typeText(editor, "\\foral")
  await editor.handleKey({ name: "tab" })
  expect(buffer.text).toBe("∀")

  // RET commits pending abbreviation before inserting newline.
  buffer.setText("")
  await typeText(editor, "\\a")
  await editor.handleKey({ name: "return" })
  expect(buffer.text).toBe("α\n")

  // C-c C-k shows how to type the symbol at point.
  const messages: string[] = []
  editor.events.on("message", ({ text }) => { if (text) messages.push(text) })
  buffer.point = 0
  await editor.run("lean4-show-key")
  expect(messages.at(-1)).toContain("\\a")

  // C-\ disables lean4-input-mode.
  await editor.run("lean4-toggle-input-method")
  expect(editor.isMinorModeEnabled("lean4-input-mode", buffer)).toBe(false)
  buffer.setText("")
  await typeText(editor, "\\a \\to \\forall")
  expect(buffer.text).toBe("\\a \\to \\forall")
})

test("lean4-input-mode is inactive outside lean4 buffers", async () => {
  const editor = makeEditor()
  editors.push(editor)
  install(editor)
  const buffer = editor.scratch("plain.txt", "", "text")
  await typeText(editor, "\\a \\to \\forall")
  expect(buffer.text).toBe("\\a \\to \\forall")
})
