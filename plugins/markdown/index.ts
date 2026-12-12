import { join, parse } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"
import { BufferModel, FUNDAMENTAL_MODE, inferMode } from "../../src/kernel/buffer"
import type { Editor } from "../../src/kernel/editor"
import { addHook } from "../../src/kernel/hooks"
import { Keymap } from "../../src/kernel/keymap"
import { getTrackedAdvice } from "../../src/runtime/advice"
import { defcustom, defvar, getCustom, setCustom } from "../../src/runtime/custom"
import { defface, faceRemapAddRelative, FIXED_PITCH_FAMILY, VARIABLE_PITCH_FAMILY } from "../../src/runtime/faces"
import { createPluginContext, type PluginContext } from "../../src/runtime/plugin-context"
import { defineMode, enterMode, getMode, modeFeature, type FaceName, type FontLockRange, type TextSpan } from "../../src/modes/mode"
import { registeredTreeSitterLanguages, treeSitterFontLock } from "../../src/modes/tree-sitter"
import { spawnProcess, writeFileText, type SpawnHandle, type SpawnOptions } from "../../src/platform/runtime"
import { registerTreeSitterGrammars } from "../tree-sitter-grammars"
import { PIXEL_DISPLAY_LOCAL, type DisplayInlineMath, type DisplayMath, type DisplayTable } from "../../src/display/pixel-wrap"
import { saveContextOptions } from "../../src/core/save-context"
import { findInlineImage, type InlineImage } from "./inline-images"
import { mathSpanActive, parseMarkdownMath, type MathSpan } from "./math"
import { parseMarkdownTables, tableSpanActive, type MarkdownTableSpan } from "./tables"
import { markdownYankImage } from "./paste-image"
import { resolveWikiLink, wikiAnchorOffset, wikiLinkOpensExternally, wikiLinks } from "./wiki-links"
import { yankMediaHandler } from "../../src/runtime/yank-media"

const TAB_WIDTH = 4
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+/
const ORDERED_LIST_RE = /^(\s*)(\d+)([.)])\s+/
const ATX_HEADER_RE = /^(#{1,6})\s/
const BLOCKQUOTE_RE = /^(\s*)>+\s?/
const FENCED_CODE_RE = /^(`{3,}|~{3,})/
const FENCE_LINE_RE = /^(\s*)(`{3,}|~{3,})(\S*)(\s*)$/
// A `-` underline needs 3+ dashes. CommonMark allows one, but then a list
// item typed under a line (`foo\n- `) turns that line into a heading.
const SETEXT_UNDERLINE_RE = /^(\s*)(=+|-{3,})\s*$/
const MARKDOWN_GFM_LANGUAGE_HISTORY = "markdown-gfm-language-history"

const DEFAULT_MARKDOWN_URI_TYPES = [
  "acap", "cid", "data", "dav", "fax", "file", "ftp", "geo", "gopher",
  "http", "https", "imap", "ldap", "mailto", "mid", "message", "modem",
  "news", "nfs", "nntp", "pop", "prospero", "rtsp", "service", "sip",
  "tel", "telnet", "tip", "urn", "vemmi", "wais",
]

const DEFAULT_GFM_CODE_LANGUAGES = [
  "bash", "c", "clojure", "cpp", "css", "diff", "dockerfile", "elisp",
  "emacs-lisp", "go", "html", "java", "javascript", "json", "jsx", "kotlin",
  "lua", "markdown", "python", "ruby", "rust", "scss", "sh", "shell", "sql",
  "swift", "tsx", "typescript", "xml", "yaml",
]

export const MARKDOWN_FOLDED_LOCAL = "markdown-folded"
export const MARKDOWN_SUBTREE_STATUS = "markdown-cycle-subtree-status"
export const MARKDOWN_GLOBAL_STATUS = "markdown-cycle-global-status"
const MARKDOWN_FILTER_CACHE = "markdown--display-filter-cache"
const MARKDOWN_LAST_INDENT = "markdown-last-indent-command"
const MARKDOWN_CYCLE_REPEAT = "markdown-cycle-repeat"
const MARKDOWN_FILL_COLUMN = "markdown-fill-column"
const MARKDOWN_VISUAL_FILL = "markdown-visual-fill-column-mode"
const MARKDOWN_FOOTNOTE_RETURN_POINT = "markdown-footnote-return-point"
/** Fallback rule width when the window geometry is not known yet (80 - 1). */
const MARKDOWN_DEFAULT_RULE_WIDTH = 79

defcustom("markdown-fill-column", "integer", 100, "Soft-wrap width for markdown buffers (Stephen's Notion-style layout).", "text")
// Obsidian's prose font on macOS is the system UI font (SF Pro). Emacs `:height` is
// tenths of a point, so 170 is 17pt, which keeps the 100-column measure near 850px,
// the width Obsidian and Notion use for prose.
defcustom("markdown-body-font-family", "string",
  "system-ui, -apple-system, \"Helvetica Neue\", \"Segoe UI\", Arial, sans-serif",
  "Font family for the markdown body, remapped onto `default`.", "text")
defcustom("markdown-body-font-height", "integer", 170,
  "Markdown body font height, in tenths of a point (Emacs `:height`).", "text")
defcustom("markdown-visual-fill-column-center-text", "boolean", true, "Center body text within the fill column.", "text")
defcustom("markdown-visual-fill-column-adjust-for-text-scale", "boolean", true,
  "Widen the fill column with text scale so it keeps `markdown-fill-column` characters. nil keeps its unscaled pixel width.", "text")
// Obsidian's Minimal theme (`minimal-gruvbox-dark`, "colorful headings"): gruvbox
// red, orange, yellow, green, blue, purple for h1..h6, and cream (`tx1`) body text.
// Buffer-local remaps, so they apply in markdown buffers only and win over the theme.
defcustom("markdown-header-colors", "sexp", ["#cc241d", "#d65d0e", "#d79921", "#98971a", "#458588", "#b16286"],
  "Foreground colors for markdown header levels 1 to 6. nil keeps the theme colors.", "text")
defcustom("markdown-body-foreground", "string", "#fbf1c7",
  "Foreground color for markdown body text. Empty keeps the theme color.", "text")
defcustom("markdown-fontify-code-blocks-natively", "boolean", true, "Fontify fenced code blocks using the language major mode.", "text")
defcustom("markdown-indent-on-enter", "sexp", "indent-and-new-item", "RET behavior in markdown buffers: nil inserts a raw newline, t indents, and `indent-and-new-item` continues lists.", "text")
defcustom("markdown-trim-trailing-whitespace-on-enter", "boolean", true, "Trim trailing whitespace from the previous line after RET.", "text")
// Like a notes app: Emacs `auto-save-visited-mode` with a markdown-only
// `auto-save-visited-predicate`, but on an idle delay instead of a fixed period.
defcustom("markdown-auto-save-idle-seconds", "integer", 1,
  "Seconds without input before modified markdown buffers save to their files. 0 disables.", "text")
defcustom("markdown-fontify-code-block-default-mode", "string", "", "Default mode for fenced blocks with no language (empty = none).", "text")
defcustom("markdown-code-lang-modes", "sexp", [
  ["cpp", "c"],
  ["C", "c"],
  ["C++", "c"],
  ["shell", "text"],
  ["bash", "text"],
  ["sh", "text"],
  ["elisp", "text"],
], "Alist mapping fence info strings to jemacs major modes.", "text")
defcustom("markdown-uri-types", "sexp", DEFAULT_MARKDOWN_URI_TYPES, "Link types for syntax highlighting of URIs.", "text")
defcustom(MARKDOWN_GFM_LANGUAGE_HISTORY, "sexp", [] as string[], "Languages used in GFM fenced code block prompts.")
defcustom("markdown-gfm-use-electric-backquote", "boolean", true, "When non-nil, typing ``` at BOL in GFM prompts for a fenced code language.", "text")
defcustom("markdown-enable-highlighting-syntax", "boolean", true, "When non-nil, fontify ==highlighted== text. GNU markdown-mode defaults this to nil; jemacs notes are Obsidian vaults.", "text")
defcustom("markdown-enable-math", "boolean", true, "When non-nil, fontify and render $...$ and $$...$$ LaTeX math. GNU markdown-mode defaults this to nil; jemacs notes are Obsidian vaults.", "text")
defcustom("markdown-render-tables", "boolean", true, "When non-nil, render GFM pipe tables as formatted tables in GUI markdown buffers.", "text")
defcustom("markdown-enable-wiki-links", "boolean", true, "When non-nil, fontify and follow [[wiki links]]. GNU markdown-mode defaults this to nil; jemacs notes are Obsidian vaults.", "text")
defcustom("markdown-wiki-link-search-subdirectories", "boolean", false, "When non-nil, search for wiki link targets in subdirectories.", "text")
defcustom("markdown-display-inline-images", "boolean", true, "Replace image links with inline placeholders in the display layer.", "text")
defcustom("markdown-display-remote-images", "boolean", true, "Allow remote image URLs in inline image display.", "text")
defcustom("markdown-hide-markup", "boolean", true, "Hide markup delimiters in the display layer (WYSIWYG-style editing).", "text")
defcustom("markdown-hide-urls", "boolean", true, "Compose link URLs to a single glyph when markup hiding is active.", "text")
defcustom("markdown-hide-markup-in-view-modes", "boolean", true, "Enable hidden markup in markdown-view-mode and gfm-view-mode.", "text")
defcustom("markdown-command", "string", "markdown", "External Markdown processor used by `markdown-export`.", "text")
defcustom("markdown-open-command", "string", process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open", "External command used by `markdown-open`.", "text")
defcustom("word-wrap", "boolean", false, "Wrap display lines at word boundaries when soft wrapping.", "display")
defvar("markdown-display-hide-functions", [] as MarkdownHideFn[],
  "Functions returning extra display-layer hides for a markdown buffer, applied even without markup hiding.")

const MARKDOWN_HIDE_MARKUP = "markdown-hide-markup"
const MARKDOWN_HIDE_URLS = "markdown-hide-urls"
const MARKDOWN_ENABLE_MATH = "markdown-enable-math"
const MARKDOWN_RENDER_TABLES = "markdown-render-tables"
const MARKDOWN_FONTIFY_CODE_BLOCKS = "markdown-fontify-code-blocks-natively"
const EMPTY_MATH_SPANS: MathSpan[] = []
const EMPTY_TABLE_SPANS: MarkdownTableSpan[] = []

const fencedBlockCache = new WeakMap<BufferModel, { text: string; blocks: FencedCodeBlock[] }>()
const mathSpanCache = new WeakMap<BufferModel, { text: string; spans: MathSpan[] }>()
const tableSpanCache = new WeakMap<BufferModel, { text: string; highlighting: boolean; mathEnabled: boolean; spans: MarkdownTableSpan[] }>()

function fencedCodeBlocksFor(buffer: BufferModel): FencedCodeBlock[] {
  const cached = fencedBlockCache.get(buffer)
  if (cached?.text === buffer.text) return cached.blocks
  const blocks = parseFencedCodeBlocks(buffer.text)
  fencedBlockCache.set(buffer, { text: buffer.text, blocks })
  return blocks
}

function markdownMathEnabled(buffer: BufferModel): boolean {
  const local = buffer.locals.get(MARKDOWN_ENABLE_MATH)
  if (typeof local === "boolean") return local
  return getCustom<boolean>("markdown-enable-math") ?? true
}

function mathSpansFor(buffer: BufferModel): MathSpan[] {
  if (!markdownMathEnabled(buffer)) return EMPTY_MATH_SPANS
  const cached = mathSpanCache.get(buffer)
  if (cached?.text === buffer.text) return cached.spans
  const blocks = fencedCodeBlocksFor(buffer)
  const fmEnd = markdownFrontMatterEndIn(buffer.text)
  const spans = parseMarkdownMath(buffer.text, blocks, fmEnd)
  mathSpanCache.set(buffer, { text: buffer.text, spans })
  return spans
}

function activeMathIndices(buffer: BufferModel, spans: readonly MathSpan[]): { set: Set<number>; key: string } {
  if (!spans.length) return { set: EMPTY_INDEX_SET, key: "" }
  const set = new Set<number>()
  let key = ""
  for (let i = 0; i < spans.length; i++) {
    if (mathSpanActive(spans[i]!, buffer.point, buffer.mark, buffer.markActive)) {
      set.add(i)
      key = key ? `${key},${i}` : `${i}`
    }
  }
  return { set, key }
}

function markdownTablesEnabled(buffer: BufferModel): boolean {
  const local = buffer.locals.get(MARKDOWN_RENDER_TABLES)
  if (typeof local === "boolean") return local
  return getCustom<boolean>("markdown-render-tables") ?? true
}

function tableSpansFor(buffer: BufferModel, highlighting: boolean, mathEnabled: boolean): MarkdownTableSpan[] {
  if (!markdownTablesEnabled(buffer)) return EMPTY_TABLE_SPANS
  const cached = tableSpanCache.get(buffer)
  if (cached && cached.text === buffer.text && cached.highlighting === highlighting && cached.mathEnabled === mathEnabled) {
    return cached.spans
  }
  const blocks = fencedCodeBlocksFor(buffer)
  const fmEnd = markdownFrontMatterEndIn(buffer.text)
  const mathSpans = mathEnabled ? mathSpansFor(buffer) : EMPTY_MATH_SPANS
  const spans = parseMarkdownTables(buffer.text, blocks, fmEnd, mathSpans, highlighting, mathEnabled)
  tableSpanCache.set(buffer, { text: buffer.text, highlighting, mathEnabled, spans })
  return spans
}

function activeTableIndices(buffer: BufferModel, spans: readonly MarkdownTableSpan[]): { set: Set<number>; key: string } {
  if (!spans.length) return { set: EMPTY_INDEX_SET, key: "" }
  const set = new Set<number>()
  let key = ""
  for (let i = 0; i < spans.length; i++) {
    if (tableSpanActive(spans[i]!, buffer.point, buffer.mark, buffer.markActive)) {
      set.add(i)
      key = key ? `${key},${i}` : `${i}`
    }
  }
  return { set, key }
}

const EMPTY_INDEX_SET = new Set<number>()
/** `markdown-list-item-bullets`: one glyph per nesting depth, cycled. */
const LIST_ITEM_BULLETS = ["\u25cf", "\u25ce", "\u25cb", "\u25c6", "\u25c7", "\u25ba", "\u2022"] as const
/** Bullets for a GUI text column. The glyphs keep the text's font size, so they
 *  scale with it; `•` is only ~0.2em in SF Pro, too small to read as a marker,
 *  while `⦁` / `⚬` are ~0.35em and sit at the x-height, like Obsidian's dot. */
const GUI_LIST_ITEM_BULLETS = ["\u2981", "\u26ac", "\u25aa"] as const
/** GUI task boxes: `▢` and `✅` both draw about 0.8em high in SF Pro, so an
 *  open and a done task line up. `☐` / `☑` draw at two different sizes there. */
const GUI_CHECKBOX_OPEN = "\u25a2"
const GUI_CHECKBOX_DONE = "\u2705"
/** `- [/]` is Obsidian's in-progress task. `⬚` comes from the same fallback
 *  font as `▢` (Hiragino), so it draws at the same size. `◩` falls back to
 *  Menlo and draws about 30% smaller. */
const GUI_CHECKBOX_PARTIAL = "\u2b1a"
/** First entry of `markdown-blockquote-display-char` ("\u258c" "\u2503" ">"). */
const BLOCKQUOTE_DISPLAY_CHAR = "\u258c"
const URL_COMPOSE_CHAR = "↪"

/** Heading sizes: a modular scale (Obsidian's h1..h6 tokens), so each level
 *  is a clear step down but an H1 no longer dwarfs the text column. */
const MARKDOWN_HEADER_FACES = [
  ["markdown-header-face-1", 1.8],
  ["markdown-header-face-2", 1.6],
  ["markdown-header-face-3", 1.42],
  ["markdown-header-face-4", 1.27],
  ["markdown-header-face-5", 1.13],
  ["markdown-header-face-6", 1.0],
] as const

export type MarkdownHeading = {
  line: number
  start: number
  end: number
  level: number
  title: string
}

export type FencedCodeBlock = {
  openLine: number
  closeLine: number
  bodyStart: number
  bodyEnd: number
  lang: string | null
  fence: string
}

export type FoldRange = [number, number]
const EMPTY_FOLD_RANGES: FoldRange[] = []
type SubtreeCycle = "folded" | "children" | "subtree"
type GlobalCycle = 1 | 2 | 3
type DisplayFilterResult = {
  text: string
  map: (n: number) => number
  unmap?: (n: number) => number
  lineKinds?: Array<string | undefined>
  lineImages?: Array<InlineImage | undefined>
  lineMath?: Array<DisplayMath | undefined>
  lineTables?: Array<DisplayTable | undefined>
  inlineMath?: DisplayInlineMath[]
}
/** Replace buffer range [start, end) with `display` in the display layer. */
export type MarkupOp = { start: number; end: number; display: string }
/** Return a stable (identity-cached) array for unchanged text so the display
 *  filter cache stays warm. */
export type MarkdownHideFn = (buffer: BufferModel) => readonly MarkupOp[]
type LineRenderMap = {
  text: string
  bufToDisp: number[]
  dispToBuf: number[]
}
type DisplayLineMap = {
  line: number
  dispStart: number
  displayLen: number
  bufToDisp?: number[]
  dispToBuf?: number[]
}
type DisplayFilterCache = {
  text: string
  ranges: FoldRange[]
  hideMarkup: boolean
  hideUrls: boolean
  highlighting: boolean
  mathEnabled: boolean
  activeMath: string
  tablesEnabled: boolean
  activeTables: string
  ruleWidth: number
  pixel: boolean
  images: string
  extraHides: ReadonlyArray<readonly MarkupOp[]>
  result: DisplayFilterResult
}
export type MarkdownDeps = {
  spawn?: (opts: SpawnOptions) => SpawnHandle
  writeFile?: (path: string, text: string) => Promise<void>
  openExternal?: (target: string, opts?: { allowFile?: boolean }) => void
  now?: () => number
}

function markdownHideMarkup(buffer: BufferModel): boolean {
  const local = buffer.locals.get(MARKDOWN_HIDE_MARKUP)
  if (typeof local === "boolean") return local
  return getCustom<boolean>("markdown-hide-markup") ?? true
}

/**
 * `markdown-display-inline-images` for a GUI text column: a line that is only
 * an image link (`![alt](path)` or Obsidian `![[file.png]]`) shows the image,
 * as `markdown-toggle-inline-images` does in Emacs. The line keeps its source
 * text, so point, `C-n` and editing work on it as before; the row draws the
 * picture below that text, and the text is dimmed.
 *
 * Lines inside code and front matter are skipped. Remote URLs are skipped:
 * the display filter must not block on the network.
 */
function markdownInlineImages(buffer: BufferModel, lines: readonly string[], kinds: ReadonlyArray<string | undefined>): Map<number, InlineImage> | undefined {
  if (!(getCustom<boolean>("markdown-display-inline-images") ?? true)) return undefined
  const images = new Map<number, InlineImage>()
  let misses = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    // Only code and front matter are literal; a list item or quote can embed
    // an image (`- [ ] note ![[shot.png]]`), as Obsidian draws it.
    const kind = kinds[i]
    if ((kind && (kind === "frontmatter" || kind.startsWith("code"))) || !line.includes("![")) continue
    const found = findInlineImage(line, buffer.path)
    if (found) images.set(i, found.image)
    else if (/!\[/.test(line)) misses++
  }
  imageMisses.set(buffer, misses)
  return images.size ? images : undefined
}

/** Unresolved image links per buffer at the last filter pass. */
const imageMisses = new WeakMap<BufferModel, number>()

/** Cache key part: the custom, plus the buffer file (relative paths resolve against it). */
function markdownImagesKey(buffer: BufferModel): string {
  // A pasted image can be written after its link: while a link is unresolved,
  // look again every 2s (on the next redisplay) instead of caching the miss.
  const retry = imageMisses.get(buffer) ? Math.floor(Date.now() / 2000) : 0
  return `${getCustom<boolean>("markdown-display-inline-images") ?? true}|${buffer.path ?? ""}|${retry}`
}

/** Set by the display layer when a GUI host with font metrics draws this buffer. */
function markdownPixelDisplay(buffer: BufferModel): boolean {
  return buffer.locals.get(PIXEL_DISPLAY_LOCAL) === true && buffer.locals.get(MARKDOWN_VISUAL_FILL) === true
}

/**
 * Nesting depth of each list item line (0 = top level), or undefined for a
 * line that is not a list item. Depth comes from the stack of open parent
 * indents, as CommonMark nests items, so a 4-space or a tab indent is one
 * level -- not two, as a fixed 2-column step would count it. A non-blank line
 * at column 0 that is not an item ends the list.
 */
function markdownListDepths(lines: readonly string[]): Array<number | undefined> {
  const depths: Array<number | undefined> = new Array(lines.length)
  const open: number[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const item = /^(\s*)([-*+]|\d+[.)])\s+/.exec(line)
    if (!item) {
      if (line.trim() && !/^\s/.test(line)) open.length = 0
      continue
    }
    const indent = item[1]!.replace(/\t/g, "    ").length
    while (open.length && open[open.length - 1]! >= indent) open.pop()
    depths[i] = open.length
    open.push(indent)
  }
  return depths
}

/**
 * Row kind of each source line, for GUI row decorations: headings get space
 * above, code gets a panel, quotes a left rule, `---` a rule, front matter a
 * muted block, a list item `list-<depth>` (its indent and nesting guides).
 * Plain paragraphs have no kind.
 */
function markdownLineKinds(
  lines: readonly string[],
  blocks: readonly FencedCodeBlock[],
  mathSpans: readonly MathSpan[] = EMPTY_MATH_SPANS,
  activeMath: ReadonlySet<number> = EMPTY_INDEX_SET,
  hideMarkup = false,
  tableSpans: readonly MarkdownTableSpan[] = EMPTY_TABLE_SPANS,
  activeTables: ReadonlySet<number> = EMPTY_INDEX_SET,
): Array<string | undefined> {
  const listDepths = markdownListDepths(lines)
  const kinds: Array<string | undefined> = new Array(lines.length)
  const metadataEnd = markdownFrontMatterEnd(lines)
  for (let i = 0; i <= metadataEnd; i++) kinds[i] = "frontmatter"
  for (const block of blocks) {
    kinds[block.openLine] = "code-fence-open"
    for (let i = block.openLine + 1; i < block.closeLine; i++) kinds[i] = "code"
    kinds[block.closeLine] = "code-fence-close"
  }
  for (let idx = 0; idx < mathSpans.length; idx++) {
    const span = mathSpans[idx]!
    if (!span.block) continue
    const expanded = !hideMarkup || activeMath.has(idx)
    if (expanded) {
      for (let i = span.startLine; i <= span.endLine; i++) kinds[i] = "math-source"
    } else {
      kinds[span.startLine] = "math-block"
      for (let i = span.startLine + 1; i <= span.endLine; i++) kinds[i] = "math-block"
    }
  }
  for (let idx = 0; idx < tableSpans.length; idx++) {
    const span = tableSpans[idx]!
    const expanded = !hideMarkup || activeTables.has(idx)
    const kind = expanded ? "table-source" : "table-block"
    for (let i = span.startLine; i <= span.endLine; i++) {
      if (!kinds[i]) kinds[i] = kind
    }
  }
  for (let i = metadataEnd + 1; i < lines.length; i++) {
    if (kinds[i]) continue
    const line = lines[i]!
    const atx = /^\s*(#{1,6})\s/.exec(line)
    if (atx) kinds[i] = `heading-${atx[1]!.length}`
    else if (/^(\s*)([-*_])\2{2,}\s*$/.test(line) && !(SETEXT_UNDERLINE_RE.test(line) && i > 0 && lines[i - 1]!.trim() && !kinds[i - 1])) kinds[i] = "hr"
    else if (/^\s*>/.test(line)) kinds[i] = "quote"
    else if (listDepths[i] != null && !(SETEXT_UNDERLINE_RE.test(line) && i > 0 && lines[i - 1]!.trim() && !kinds[i - 1])) kinds[i] = `list-${listDepths[i]}`
    else if (line.trim() && i + 1 < lines.length) {
      const setext = SETEXT_UNDERLINE_RE.exec(lines[i + 1]!)
      if (setext) {
        kinds[i] = setext[2]!.startsWith("=") ? "heading-1" : "heading-2"
        kinds[i + 1] = "setext-underline"
      }
    }
  }
  return kinds
}

function markdownHighlightingSyntax(): boolean {
  return getCustom<boolean>("markdown-enable-highlighting-syntax") ?? true
}

/** markdown-mode's `markdown-regex-highlighting`, kept to one line and kept
 *  off setext `===` underlines. */
const MARKDOWN_HIGHLIGHT_RE = /(?<![\\=])==([^\s\\=]|[^\s=].*?[^\s\\=])==(?!=)/g

function markdownHideUrls(buffer: BufferModel): boolean {
  const local = buffer.locals.get(MARKDOWN_HIDE_URLS)
  if (typeof local === "boolean") return local
  return getCustom<boolean>("markdown-hide-urls") ?? true
}

/**
 * Width of a composed horizontal rule, in columns.
 *
 * Emacs uses `(1- (window-body-width))`. Under `visual-fill-column-mode` the
 * body text is capped at `markdown-fill-column`, so the rule tracks that
 * narrower column rather than the whole frame; otherwise a centred 100-column
 * document grew a rule running the full window width.
 */
function markdownRuleWidth(buffer: BufferModel): number {
  const cols = buffer.locals.get("window-body-cols") as number | undefined
  if (cols == null) return MARKDOWN_DEFAULT_RULE_WIDTH
  const capped = buffer.locals.get(MARKDOWN_VISUAL_FILL) === true
    ? Math.min(cols, (buffer.locals.get(MARKDOWN_FILL_COLUMN) as number | undefined)
      ?? getCustom<number>("markdown-fill-column") ?? 100)
    : cols
  return Math.max(3, capped - 1)
}

function setMarkdownHideMarkup(buffer: BufferModel, value: boolean): void {
  buffer.locals.set(MARKDOWN_HIDE_MARKUP, value)
  buffer.locals.delete(MARKDOWN_FILTER_CACHE)
}

function setMarkdownHideUrls(buffer: BufferModel, value: boolean): void {
  buffer.locals.set(MARKDOWN_HIDE_URLS, value)
  buffer.locals.delete(MARKDOWN_FILTER_CACHE)
}

function markdownFontifyCodeBlocksNatively(buffer: BufferModel): boolean {
  const local = buffer.locals.get(MARKDOWN_FONTIFY_CODE_BLOCKS)
  if (typeof local === "boolean") return local
  return getCustom<boolean>("markdown-fontify-code-blocks-natively") ?? true
}

function setMarkdownFontifyCodeBlocksNatively(buffer: BufferModel, value: boolean): void {
  buffer.locals.set(MARKDOWN_FONTIFY_CODE_BLOCKS, value)
}

function markdownIsGfmMode(buffer: BufferModel): boolean {
  return buffer.mode === "gfm" || buffer.mode === "gfm-view-mode"
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

export function markdownExportHtml(title: string, body: string): string {
  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    "  <meta charset=\"utf-8\">",
    `  <title>${escapeHtml(title)}</title>`,
    "</head>",
    "<body>",
    body,
    "</body>",
    "</html>",
    "",
  ].join("\n")
}

function markdownOutputPath(buffer: BufferModel): string | null {
  if (!buffer.path) return null
  const parsed = parse(buffer.path)
  return join(parsed.dir, `${parsed.name}.html`)
}

function markdownPreviewPath(buffer: BufferModel, deps: MarkdownDeps): string {
  const stamp = deps.now?.() ?? Date.now()
  const parsed = parse(buffer.name || "markdown")
  const stem = (parsed.name || "markdown").replace(/[^A-Za-z0-9._-]/g, "-")
  return join(tmpdir(), `jemacs-${stem}-${stamp}.html`)
}

function referenceLabelKey(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase()
}

export function markdownUndefinedReferenceLabels(text: string): string[] {
  const definitions = new Set<string>()
  for (const match of text.matchAll(/^[ \t]{0,3}\[([^\]\n]+)\]:[ \t]*/gm)) {
    const label = match[1]
    if (label && !label.startsWith("^")) definitions.add(referenceLabelKey(label))
  }

  const missing = new Map<string, string>()
  for (const match of text.matchAll(/!?\[[^\]\n]*\]\[([^\]\n]+)\]/g)) {
    const label = match[1]
    if (!label || label.startsWith("^")) continue
    const key = referenceLabelKey(label)
    if (!definitions.has(key) && !missing.has(key)) missing.set(key, label)
  }
  return [...missing.values()]
}

async function readStream(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return ""
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value?.length) out += decoder.decode(value, { stream: true })
  }
  return out + decoder.decode()
}

async function markdownRunProcessor(buffer: BufferModel, deps: MarkdownDeps): Promise<string> {
  const command = getCustom<string>("markdown-command") ?? "markdown"
  const spawn = deps.spawn ?? spawnProcess
  const proc = spawn({ cmd: ["sh", "-c", command], cwd: buffer.directory(), stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  proc.stdin?.write(buffer.text)
  proc.stdin?.end()
  const [stdout, stderr, code] = await Promise.all([readStream(proc.stdout), readStream(proc.stderr), proc.exited])
  if (code !== 0) throw new Error(stderr.trim() || `markdown-command exited with code ${code ?? "?"}`)
  return stdout
}

export async function markdownExportBuffer(
  buffer: BufferModel,
  deps: MarkdownDeps = {},
  outputPath = markdownOutputPath(buffer),
): Promise<string> {
  if (!outputPath) throw new Error("Buffer is not visiting a file")
  const body = await markdownRunProcessor(buffer, deps)
  const html = markdownExportHtml(buffer.name, body)
  await (deps.writeFile ?? writeFileText)(outputPath, html)
  return outputPath
}

export function parseFencedCodeBlocks(text: string): FencedCodeBlock[] {
  const lines = text.split("\n")
  const blocks: FencedCodeBlock[] = []
  let offset = 0
  let open: { line: number; fence: string; lang: string | null; charEnd: number } | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const lineStart = offset
    const lineEnd = lineStart + line.length
    const m = line.match(FENCE_LINE_RE)
    if (m?.[2]) {
      const fence = m[2]
      if (!open) {
        open = { line: i, fence, lang: m[3] || null, charEnd: lineEnd }
      } else if (fence === open.fence && !m[3]) {
        blocks.push({
          openLine: open.line,
          closeLine: i,
          bodyStart: open.charEnd + 1,
          bodyEnd: lineStart,
          lang: open.lang,
          fence: open.fence,
        })
        open = null
      }
    }
    offset = lineEnd + 1
  }
  return blocks
}

function markdownGetLangMode(lang: string | null): string | null {
  const fallbackRaw = getCustom<string>("markdown-fontify-code-block-default-mode") ?? ""
  const fallback = fallbackRaw && getMode(fallbackRaw) ? fallbackRaw : null
  if (!lang?.trim()) return fallback
  const normalized = lang.trim()
  const alist = getCustom<Array<[string, string]>>("markdown-code-lang-modes") ?? []
  for (const [key, mode] of alist) {
    if ((key === normalized || key.toLowerCase() === normalized.toLowerCase()) && getMode(mode)) return mode
  }
  const candidates = [
    inferMode(`block.${normalized}`),
    inferMode(`block.${normalized}.txt`),
    normalized,
    normalized.toLowerCase(),
  ]
  for (const mode of candidates) {
    if (mode !== "text" && mode !== FUNDAMENTAL_MODE && modeFeature(mode, "fontLock")) return mode
  }
  if (registeredTreeSitterLanguages().includes(normalized)) return normalized
  const lower = normalized.toLowerCase()
  if (registeredTreeSitterLanguages().includes(lower)) return lower
  return fallback
}

export type EditIndirectState = {
  source: BufferModel
  bodyStart: number
  bodyEnd: number
  valid: boolean
  detach: () => void
}
const EDIT_INDIRECT_KEY = "markdown-edit-indirect"
const LIVE_PREVIEW_LOCAL = "markdown-live-preview"
const LIVE_PREVIEW_PATH_LOCAL = "markdown-live-preview-path"

/** Track the block body across source-buffer splices, edit-indirect style:
 *  edits before the body shift it, edits overlapping it invalidate the
 *  pending commit (the safe failure mode — Emacs edit-indirect errors too). */
export function attachEditIndirect(edit: BufferModel, source: BufferModel, bodyStart: number, bodyEnd: number): EditIndirectState {
  const prev = source.onTextChange
  const state: EditIndirectState = {
    source,
    bodyStart,
    bodyEnd,
    valid: true,
    detach: () => { source.onTextChange = prev },
  }
  source.onTextChange = ev => {
    const delta = ev.text.length - (ev.end - ev.start)
    if (ev.end <= state.bodyStart) {
      state.bodyStart += delta
      state.bodyEnd += delta
    } else if (ev.start < state.bodyEnd) {
      state.valid = false
    }
    prev?.(ev)
  }
  edit.locals.set(EDIT_INDIRECT_KEY, state)
  return state
}

export function finishEditIndirect(editor: Editor, edit: BufferModel, commit: boolean): void {
  const state = edit.locals.get(EDIT_INDIRECT_KEY) as EditIndirectState | undefined
  if (!state) {
    editor.message("Not editing a code block")
    return
  }
  if (commit) {
    if (!state.valid || !editor.buffers.has(state.source.id)) {
      editor.message("Source code block was modified or killed; cannot commit")
      return
    }
    state.detach()
    let body = edit.text
    if (body && !body.endsWith("\n")) body += "\n"
    state.source.replaceRange(state.bodyStart, state.bodyEnd, body)
  } else {
    state.detach()
  }
  edit.locals.delete(EDIT_INDIRECT_KEY)
  editor.killBuffer(edit.id)
  if (editor.buffers.has(state.source.id)) editor.switchToBuffer(state.source.id)
  editor.message(commit ? "Committed code block" : "Aborted code block edit")
}

export function editIndirectBuffer(edit: BufferModel): boolean {
  return edit.locals.has(EDIT_INDIRECT_KEY)
}

export function markdownCodeBlockAtPoint(text: string, point: number): FencedCodeBlock | null {
  for (const block of parseFencedCodeBlocks(text)) {
    const openStart = lineStartAt(text, block.openLine)
    const closeLineStart = lineStartAt(text, block.closeLine)
    const closeNl = text.indexOf("\n", closeLineStart)
    const closeEnd = closeNl < 0 ? text.length : closeNl
    if (point >= openStart && point <= closeEnd) return block
  }
  return null
}

function spanInsideRegions(start: number, end: number, regions: ReadonlyArray<readonly [number, number]>): boolean {
  return regions.some(([a, b]) => start >= a && end <= b)
}

function markdownFontifyCodeBlockNatively(lang: string | null, body: string): TextSpan[] {
  const mode = markdownGetLangMode(lang)
  if (!mode || !body) return [{ start: 0, end: body.length, face: "string" }]
  const scratch = new BufferModel({ name: "markdown-code-fontification", text: body, mode })
  const fontLock = modeFeature(mode, "fontLock")
  if (!fontLock) return [{ start: 0, end: body.length, face: "string" }]
  return fontLock(scratch)
}

function toggleBufferBoolean(
  buffer: BufferModel,
  current: () => boolean,
  set: (buffer: BufferModel, value: boolean) => void,
  prefixArgument: number | null | undefined,
): boolean {
  const next = prefixArgument == null
    ? !current()
    : prefixArgument > 0
  set(buffer, next)
  return next
}

/**
 * Last line of a metadata block (`---` YAML or `+++` TOML front matter) that
 * opens the file, or -1. markdown-mode fontifies it as metadata
 * (`markdown-fontify-metadata`), so a `key: value` line followed by the closing
 * `---` is not a setext heading.
 */
export function markdownFrontMatterEnd(lines: readonly string[]): number {
  const open = lines[0]?.trimEnd()
  if (open !== "---" && open !== "+++") return -1
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trimEnd()
    if (line === open || (open === "---" && line === "...")) return i
  }
  return -1
}

export function markdownParseHeadings(text: string): MarkdownHeading[] {
  const lines = text.split("\n")
  const out: MarkdownHeading[] = []
  let offset = 0
  const metadataEnd = markdownFrontMatterEnd(lines)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (i <= metadataEnd) {
      offset += line.length + 1
      continue
    }
    const atx = line.match(/^(\s*)(#{1,6})\s+(.*)$/)
    if (atx) {
      out.push({
        line: i,
        start: offset,
        end: offset + line.length,
        level: atx[2]!.length,
        title: atx[3] ?? "",
      })
    } else if (i + 1 < lines.length && line.trim()) {
      const next = lines[i + 1]!
      const setext = SETEXT_UNDERLINE_RE.exec(next)
      if (setext && !line.match(/^#{1,6}\s/)) {
        const level = setext[2]!.startsWith("=") ? 1 : 2
        out.push({ line: i, start: offset, end: offset + line.length, level, title: line.trim() })
      }
    }
    offset += line.length + 1
  }
  return out
}

const MARKDOWN_TOC_START = "<!-- markdown-toc start -->"
const MARKDOWN_TOC_END = "<!-- markdown-toc end -->"

export function markdownTocSlug(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
}

export function markdownTocText(text: string): string {
  const items = markdownParseHeadings(text).map(h => {
    const indent = "  ".repeat(Math.max(0, h.level - 1))
    const title = h.title.trim()
    return `${indent}- [${title}](#${markdownTocSlug(title)})`
  })
  return [MARKDOWN_TOC_START, ...items, MARKDOWN_TOC_END, ""].join("\n")
}

export function markdownTocBlockRange(text: string): { start: number; end: number } | null {
  const start = text.indexOf(MARKDOWN_TOC_START)
  if (start < 0) return null
  const endMarker = text.indexOf(MARKDOWN_TOC_END, start + MARKDOWN_TOC_START.length)
  if (endMarker < 0) return null
  let end = endMarker + MARKDOWN_TOC_END.length
  if (text[end] === "\r" && text[end + 1] === "\n") end += 2
  else if (text[end] === "\n") end += 1
  return { start, end }
}

export function markdownHeadingAtPoint(text: string, point: number): MarkdownHeading | null {
  const line = text.slice(0, point).split("\n").length - 1
  return markdownParseHeadings(text).find(h => h.line === line) ?? null
}

export function markdownSubtreeEndLine(headings: MarkdownHeading[], h: MarkdownHeading, lineCount: number): number {
  for (const next of headings) {
    if (next.line > h.line && next.level <= h.level) return next.line - 1
  }
  return lineCount - 1
}

function markdownChildren(headings: MarkdownHeading[], h: MarkdownHeading, lineCount: number): MarkdownHeading[] {
  const end = markdownSubtreeEndLine(headings, h, lineCount)
  return headings.filter(c => c.line > h.line && c.line <= end && c.level === h.level + 1)
}

function foldedRanges(buffer: BufferModel): FoldRange[] {
  return (buffer.locals.get(MARKDOWN_FOLDED_LOCAL) as FoldRange[] | undefined) ?? EMPTY_FOLD_RANGES
}

function subtreeStatusMap(buffer: BufferModel): Map<number, SubtreeCycle> {
  const existing = buffer.locals.get(MARKDOWN_SUBTREE_STATUS) as Map<number, SubtreeCycle> | undefined
  if (existing) return existing
  const map = new Map<number, SubtreeCycle>()
  buffer.locals.set(MARKDOWN_SUBTREE_STATUS, map)
  return map
}

function globalStatus(buffer: BufferModel): GlobalCycle {
  return (buffer.locals.get(MARKDOWN_GLOBAL_STATUS) as GlobalCycle | undefined) ?? 1
}

function setGlobalStatus(buffer: BufferModel, status: GlobalCycle): void {
  buffer.locals.set(MARKDOWN_GLOBAL_STATUS, status)
}

function mergeFoldRanges(ranges: FoldRange[]): FoldRange[] {
  const sorted = ranges.filter(([a, b]) => a <= b).sort((x, y) => x[0] - y[0])
  const merged: FoldRange[] = []
  for (const r of sorted) {
    const last = merged.at(-1)
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
    else merged.push([r[0], r[1]])
  }
  return merged
}

function setFolded(buffer: BufferModel, ranges: FoldRange[]): void {
  buffer.locals.set(MARKDOWN_FOLDED_LOCAL, mergeFoldRanges(ranges))
  buffer.locals.delete(MARKDOWN_FILTER_CACHE)
}

function hideSublevels(headings: MarkdownHeading[], maxLevel: number, lineCount: number): FoldRange[] {
  const ranges: FoldRange[] = []
  for (const h of headings) {
    if (h.level <= maxLevel) continue
    const end = markdownSubtreeEndLine(headings, h, lineCount)
    if (end > h.line) ranges.push([h.line + 1, end])
  }
  return ranges
}

function recomputeFoldRanges(buffer: BufferModel): FoldRange[] {
  const text = buffer.text
  const headings = markdownParseHeadings(text)
  const lines = text.split("\n")
  const lineCount = lines.length
  const headingLines = new Set(headings.map(h => h.line))
  const setextUnderlines = new Set<number>()
  for (let i = 0; i < lines.length - 1; i++) {
    if (SETEXT_UNDERLINE_RE.test(lines[i + 1]!) && lines[i]!.trim()) setextUnderlines.add(i + 1)
  }

  const ranges: FoldRange[] = []
  const g = globalStatus(buffer)
  if (g === 2) {
    for (let i = 0; i < lineCount; i++) {
      if (!headingLines.has(i) && !setextUnderlines.has(i)) ranges.push([i, i])
    }
  } else if (g === 3) {
    ranges.push(...hideSublevels(headings, 1, lineCount))
  }

  const status = subtreeStatusMap(buffer)
  for (const [line, cycle] of status) {
    const h = headings.find(x => x.line === line)
    if (!h) continue
    const end = markdownSubtreeEndLine(headings, h, lineCount)
    if (cycle === "folded") {
      if (end > h.line) ranges.push([h.line + 1, end])
    } else if (cycle === "children") {
      for (const child of markdownChildren(headings, h, lineCount)) {
        const childEnd = markdownSubtreeEndLine(headings, child, lineCount)
        if (childEnd > child.line) ranges.push([child.line + 1, childEnd])
      }
    }
  }
  return mergeFoldRanges(ranges)
}

function syncFoldRanges(buffer: BufferModel): void {
  setFolded(buffer, recomputeFoldRanges(buffer))
}

function mergeMarkupOps(ops: MarkupOp[]): MarkupOp[] {
  if (!ops.length) return []
  const sorted = [...ops].sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: MarkupOp[] = []
  for (const op of sorted) {
    const last = merged.at(-1)
    if (!last || op.start >= last.end) merged.push({ ...op })
    else if (op.end > last.end) last.end = op.end
  }
  return merged
}

function protectedInlineCodeRanges(line: string, lineStart: number): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (const m of line.matchAll(/`([^`\n]+)`/g)) {
    if (m.index == null) continue
    const innerStart = lineStart + m.index + 1
    out.push([innerStart, innerStart + m[1]!.length])
  }
  return out
}

function rangeProtected(start: number, end: number, protectedRanges: Array<[number, number]>): boolean {
  return protectedRanges.some(([a, b]) => start >= a && end <= b)
}

function pushMarkupHide(
  ops: MarkupOp[],
  start: number,
  end: number,
  protectedRanges: Array<[number, number]>,
  display = "",
): void {
  if (start >= end || rangeProtected(start, end, protectedRanges)) return
  ops.push({ start, end, display })
}

function markdownWordChar(ch: string | undefined): boolean {
  return ch != null && /[0-9A-Za-z_]/.test(ch)
}

function gfmIntrawordUnderscoreMarkup(line: string, start: number, markerLen: 1 | 2, matchLen: number): boolean {
  const closeStart = start + matchLen - markerLen
  return (markdownWordChar(line[start - 1]) && markdownWordChar(line[start + markerLen]))
    || (markdownWordChar(line[closeStart - 1]) && markdownWordChar(line[closeStart + markerLen]))
}

function collectInlineMarkupHides(
  line: string,
  lineStart: number,
  hideUrls: boolean,
  protectedRanges: Array<[number, number]>,
  ops: MarkupOp[],
  gfm = false,
  highlighting = false,
): void {
  for (const m of line.matchAll(/!?\[([^\]]*)\]\(([^)]*)\)/g)) {
    if (m.index == null) continue
    const i = m.index
    const textEnd = i + 1 + (m[1]?.length ?? 0)
    const urlStart = textEnd + 2
    const urlEnd = urlStart + (m[2]?.length ?? 0)
    pushMarkupHide(ops, lineStart + i, lineStart + i + 1, protectedRanges)
    pushMarkupHide(ops, lineStart + textEnd, lineStart + urlStart, protectedRanges)
    if (hideUrls && m[2]) {
      pushMarkupHide(ops, lineStart + urlStart, lineStart + urlEnd, protectedRanges, URL_COMPOSE_CHAR)
    }
    pushMarkupHide(ops, lineStart + urlEnd, lineStart + urlEnd + 1, protectedRanges)
  }
  for (const m of line.matchAll(/!?\[([^\]\n]*)\]\[([^\]\n]*)\]/g)) {
    if (m.index == null) continue
    const i = m.index
    const textEnd = i + 1 + (m[1]?.length ?? 0)
    const labelStart = textEnd + 2
    const labelEnd = labelStart + (m[2]?.length ?? 0)
    pushMarkupHide(ops, lineStart + i, lineStart + i + 1, protectedRanges)
    pushMarkupHide(ops, lineStart + textEnd, lineStart + labelStart, protectedRanges)
    if (hideUrls && m[2]) {
      pushMarkupHide(ops, lineStart + labelStart, lineStart + labelEnd, protectedRanges, URL_COMPOSE_CHAR)
    } else {
      pushMarkupHide(ops, lineStart + labelStart, lineStart + labelEnd, protectedRanges)
    }
    pushMarkupHide(ops, lineStart + labelEnd, lineStart + labelEnd + 1, protectedRanges)
  }
  for (const m of line.matchAll(/<((?:https?:\/\/|mailto:)[^>]+)>/g)) {
    if (m.index == null) continue
    pushMarkupHide(ops, lineStart + m.index, lineStart + m.index + 1, protectedRanges)
    if (hideUrls) {
      pushMarkupHide(ops, lineStart + m.index + 1, lineStart + m.index + 1 + m[1]!.length, protectedRanges, URL_COMPOSE_CHAR)
    }
    pushMarkupHide(ops, lineStart + m.index + m[0].length - 1, lineStart + m.index + m[0].length, protectedRanges)
  }
  for (const m of line.matchAll(/\*\*(\S(?:.*?\S)?)\*\*/g)) {
    if (m.index == null) continue
    pushMarkupHide(ops, lineStart + m.index, lineStart + m.index + 2, protectedRanges)
    pushMarkupHide(ops, lineStart + m.index + m[0].length - 2, lineStart + m.index + m[0].length, protectedRanges)
  }
  for (const m of line.matchAll(/__(\S(?:.*?\S)?)__/g)) {
    if (m.index == null) continue
    if (gfm && gfmIntrawordUnderscoreMarkup(line, m.index, 2, m[0].length)) continue
    pushMarkupHide(ops, lineStart + m.index, lineStart + m.index + 2, protectedRanges)
    pushMarkupHide(ops, lineStart + m.index + m[0].length - 2, lineStart + m.index + m[0].length, protectedRanges)
  }
  for (const m of line.matchAll(/~~(\S(?:.*?\S)?)~~/g)) {
    if (m.index == null) continue
    if (!gfm) continue
    pushMarkupHide(ops, lineStart + m.index, lineStart + m.index + 2, protectedRanges)
    pushMarkupHide(ops, lineStart + m.index + m[0].length - 2, lineStart + m.index + m[0].length, protectedRanges)
  }
  for (const m of highlighting ? line.matchAll(MARKDOWN_HIGHLIGHT_RE) : []) {
    if (m.index == null) continue
    pushMarkupHide(ops, lineStart + m.index, lineStart + m.index + 2, protectedRanges)
    pushMarkupHide(ops, lineStart + m.index + m[0].length - 2, lineStart + m.index + m[0].length, protectedRanges)
  }
  for (const m of line.matchAll(/(?<!\*)\*(?!\*)(\S(?:.*?\S)?)\*(?!\*)/g)) {
    if (m.index == null) continue
    pushMarkupHide(ops, lineStart + m.index, lineStart + m.index + 1, protectedRanges)
    pushMarkupHide(ops, lineStart + m.index + m[0].length - 1, lineStart + m.index + m[0].length, protectedRanges)
  }
  for (const m of line.matchAll(/(?<!_)_(?!_)(\S(?:.*?\S)?)_(?!_)/g)) {
    if (m.index == null) continue
    if (gfm && gfmIntrawordUnderscoreMarkup(line, m.index, 1, m[0].length)) continue
    pushMarkupHide(ops, lineStart + m.index, lineStart + m.index + 1, protectedRanges)
    pushMarkupHide(ops, lineStart + m.index + m[0].length - 1, lineStart + m.index + m[0].length, protectedRanges)
  }
  for (const m of line.matchAll(/`([^`\n]+)`/g)) {
    if (m.index == null) continue
    pushMarkupHide(ops, lineStart + m.index, lineStart + m.index + 1, protectedRanges)
    pushMarkupHide(ops, lineStart + m.index + m[0].length - 1, lineStart + m.index + m[0].length, protectedRanges)
  }
}

function collectMarkupHides(
  text: string,
  hideUrls: boolean,
  gfm = false,
  ruleWidth = MARKDOWN_DEFAULT_RULE_WIDTH,
  pixel = false,
  highlighting = false,
  mathSpans: readonly MathSpan[] = EMPTY_MATH_SPANS,
  tableSpans: readonly MarkdownTableSpan[] = EMPTY_TABLE_SPANS,
): MarkupOp[] {
  const ops: MarkupOp[] = []
  const lines = text.split("\n")
  const blocks = parseFencedCodeBlocks(text)
  const codeBodyRanges: Array<[number, number]> = []
  const lineStarts: number[] = []
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    lineStarts[i] = offset
    offset += lines[i]!.length + 1
  }
  for (const block of blocks) {
    if (block.bodyEnd > block.bodyStart) codeBodyRanges.push([block.bodyStart, block.bodyEnd])
  }
  const mathBlockLines = new Uint8Array(lines.length)
  const mathRangesByLine = new Map<number, Array<[number, number]>>()
  for (const span of mathSpans) {
    if (span.block || span.startLine !== span.endLine) {
      for (let i = span.startLine; i <= span.endLine; i++) mathBlockLines[i] = 1
    } else {
      let list = mathRangesByLine.get(span.startLine)
      if (!list) mathRangesByLine.set(span.startLine, list = [])
      list.push([span.start, span.end])
    }
  }
  const tableLines = new Uint8Array(lines.length)
  for (const span of tableSpans) {
    for (let i = span.startLine; i <= span.endLine && i < lines.length; i++) tableLines[i] = 1
  }
  const listDepths = pixel ? markdownListDepths(lines) : undefined

  const metadataEnd = markdownFrontMatterEnd(lines)
  for (let lineIdx = metadataEnd + 1; lineIdx < lines.length; lineIdx++) {
    if (mathBlockLines[lineIdx] || tableLines[lineIdx]) continue
    const line = lines[lineIdx]!
    const lineStart = lineStarts[lineIdx]!
    const lineEnd = lineStart + line.length
    if (codeBodyRanges.some(([a, b]) => lineStart >= a && lineEnd <= b)) continue

    const atx = line.match(/^(\s*)(#{1,6})(\s+)(.*?)(\s+#+\s*)?$/)
    if (atx) {
      const markerStart = lineStart + atx[1]!.length
      const titleStart = markerStart + atx[2]!.length + atx[3]!.length
      pushMarkupHide(ops, markerStart, titleStart, [])
      if (atx[5]) {
        const closeStart = lineEnd - atx[5].length
        pushMarkupHide(ops, closeStart, lineEnd, [])
      }
    } else if (SETEXT_UNDERLINE_RE.test(line) && lineIdx > 0 && lines[lineIdx - 1]!.trim()) {
      pushMarkupHide(ops, lineStart, lineEnd, [])
    }

    const bq = line.match(/^(\s*)(>)(\s?)/)
    if (bq) {
      // `markdown-blockquote-display-char` is ("\u258c" "\u2503" ">"): markdown-mode
      // composes only the `>` itself to the first entry and leaves the space
      // after it alone, so the body still starts one column in. Consuming that
      // space here produced "\u258ca block quote line" instead of "\u258c a block quote line".
      const markerStart = lineStart + bq[1]!.length
      // A pixel GUI draws the quote bar as a row border (`quote` row kind),
      // which also runs down the wrapped continuation rows. The space after
      // `>` goes too, so the text starts at the border's inset.
      if (pixel) pushMarkupHide(ops, markerStart, markerStart + bq[2]!.length + bq[3]!.length, [])
      else pushMarkupHide(ops, markerStart, markerStart + bq[2]!.length, [], BLOCKQUOTE_DISPLAY_CHAR)
    }

    const list = line.match(/^(\s*)([-*+]|\d+[.)])\s+/)
    if (list) {
      const markerStart = lineStart + list[1]!.length
      const markerEnd = lineStart + list[0]!.length
      // A GUI indents a list item by its row inset (`list-<depth>` row kind),
      // in ems of the body font, so the source indent goes: a tab or four
      // spaces is one nesting level, not a run of proportional spaces.
      if (pixel) pushMarkupHide(ops, lineStart, markerStart, [])
      // `markdown-list-item-bullets` cycles by nesting depth, so a nested item
      // does not repeat its parent's glyph. Depth follows the leading indent at
      // `markdown-list-indent-width` (2) columns per level, as Emacs computes it.
      const depth = listDepths?.[lineIdx] ?? Math.floor(list[1]!.replace(/\t/g, "  ").length / 2)
      const bullets = pixel ? GUI_LIST_ITEM_BULLETS : LIST_ITEM_BULLETS
      const bullet = /^\d/.test(list[2]!)
        ? `${list[2]} `
        : `${bullets[depth % bullets.length]} `
      // A GUI draws a task item as just its checkbox, as Obsidian and Notion
      // do: the bullet goes and `[ ]` becomes one box glyph. The two stay
      // separate hides, so a click on the box maps into the `[ ]` source span
      // and `markdown-toggle-gfm-checkbox` still finds it.
      const box = pixel ? /^\[([ xX/])\](?=\s|$)/.exec(line.slice(list[0]!.length)) : null
      pushMarkupHide(ops, markerStart, markerEnd, [], box && !/^\d/.test(list[2]!) ? "" : bullet)
      if (box) pushMarkupHide(ops, markerEnd, markerEnd + 3, [], box[1] === " " ? GUI_CHECKBOX_OPEN : box[1] === "/" ? GUI_CHECKBOX_PARTIAL : GUI_CHECKBOX_DONE)
    }

    // The backreference must repeat the rule character (group 2), not the
    // leading indent (group 1). With `\1` the branch never matched -- `\1` is
    // usually "" and `""{2,}` succeeds only on an empty run -- so a `---` line
    // fell through and rendered as literal dashes instead of a rule.
    if (/^(\s*)([-*_])\2{2,}\s*$/.test(line)) {
      // `markdown--fontify-hrs-view-mode`: the rule spans the window, it is not
      // as wide as the source dashes. Emacs prefers an underlined empty line
      // when the display supports `:extend`, and otherwise composes
      // `(1- (window-body-width))` copies of the rule char. The DOM host has no
      // `:extend`, so we take that second branch -- but at window width, not at
      // `line.trim().length`, which drew a stubby 3-column rule.
      // A pixel GUI draws the rule as the row's border, at the column's px
      // width -- the `:extend` branch Emacs prefers. A run of box-drawing
      // characters is sized in characters, so it overran a proportional column.
      const hr = pixel ? "" : "\u2500".repeat(Math.max(3, ruleWidth))
      pushMarkupHide(ops, lineStart, lineEnd, [], hr)
    }

    // `markdown-mode` propertizes inline markup (`_`, `**`, `` ` ``, link
    // brackets) with `invisible: markdown-markup`, and both mode setup and
    // `markdown-toggle-markup-hiding` add `markdown-markup` to
    // `buffer-invisibility-spec` when `markdown-hide-markup` is t. So the
    // delimiters go whenever markup hiding is on; URLs additionally need
    // `markdown-hide-urls`.
    const protectedRanges = protectedInlineCodeRanges(line, lineStart)
    const lineMathRanges = mathRangesByLine.get(lineIdx)
    if (lineMathRanges) protectedRanges.push(...lineMathRanges)
    collectInlineMarkupHides(line, lineStart, hideUrls, protectedRanges, ops, gfm, highlighting)
  }
  return mergeMarkupOps(ops)
}

function renderLineWithMarkupMap(line: string, lineStart: number, ops: MarkupOp[]): LineRenderMap {
  const out: string[] = []
  const bufToDisp = new Array<number>(line.length + 1)
  const dispToBuf: number[] = []
  let opIdx = 0
  let col = 0
  let disp = 0
  while (col < line.length) {
    while (opIdx < ops.length && ops[opIdx]!.end <= lineStart + col) opIdx++
    const op = ops[opIdx]
    if (op && op.start === lineStart + col) {
      const endCol = Math.min(line.length, op.end - lineStart)
      for (let c = col; c < endCol; c++) bufToDisp[c] = disp
      for (let i = 0; i < op.display.length; i++) {
        out.push(op.display[i]!)
        dispToBuf[disp++] = col
      }
      col = endCol
      continue
    }
    bufToDisp[col] = disp
    out.push(line[col]!)
    dispToBuf[disp++] = col
    col++
  }
  bufToDisp[line.length] = disp
  dispToBuf[disp] = line.length
  return { text: out.join(""), bufToDisp, dispToBuf }
}

function markdownExtraHides(buffer: BufferModel): Array<readonly MarkupOp[]> {
  const fns = getCustom<MarkdownHideFn[]>("markdown-display-hide-functions") ?? []
  const out: Array<readonly MarkupOp[]> = []
  for (const fn of fns) {
    try {
      const ops = fn(buffer)
      if (ops.length) out.push(ops)
    } catch (err) {
      console.error("markdown-display-hide-functions entry threw:", err)
    }
  }
  return out
}

export function markdownDisplayFilter(buffer: BufferModel): DisplayFilterResult | null {
  const ranges = foldedRanges(buffer)
  const hideMarkup = markdownHideMarkup(buffer)
  const hideUrls = markdownHideUrls(buffer)
  const extraHides = markdownExtraHides(buffer)
  if (!ranges.length && !hideMarkup && !extraHides.length && !markdownPixelDisplay(buffer)) return null
  const src = buffer.text
  // Emacs sizes the rule from `(1- (window-body-width))`, so it has to be part
  // of the cache key: a window resize changes the composed string.
  const ruleWidth = markdownRuleWidth(buffer)
  const pixel = markdownPixelDisplay(buffer)
  const highlighting = markdownHighlightingSyntax()
  const mathEnabled = markdownMathEnabled(buffer)
  const mathSpans = mathEnabled ? mathSpansFor(buffer) : EMPTY_MATH_SPANS
  const activeMath = pixel && hideMarkup && mathSpans.length
    ? activeMathIndices(buffer, mathSpans)
    : { set: EMPTY_INDEX_SET, key: "" }
  const tablesEnabled = pixel && markdownTablesEnabled(buffer)
  const tableSpans = tablesEnabled ? tableSpansFor(buffer, highlighting, mathEnabled) : EMPTY_TABLE_SPANS
  const activeTables = tablesEnabled && hideMarkup && tableSpans.length
    ? activeTableIndices(buffer, tableSpans)
    : { set: EMPTY_INDEX_SET, key: "" }
  const cached = buffer.locals.get(MARKDOWN_FILTER_CACHE) as DisplayFilterCache | undefined
  if (cached
    && cached.text === src
    && cached.ranges === ranges
    && cached.hideMarkup === hideMarkup
    && cached.hideUrls === hideUrls
    && cached.highlighting === highlighting
    && cached.mathEnabled === mathEnabled
    && cached.activeMath === activeMath.key
    && cached.tablesEnabled === tablesEnabled
    && cached.activeTables === activeTables.key
    && cached.ruleWidth === ruleWidth
    && cached.pixel === pixel
    && cached.images === markdownImagesKey(buffer)
    && cached.extraHides.length === extraHides.length
    && cached.extraHides.every((ops, i) => ops === extraHides[i])) return cached.result

  const lines = src.split("\n")
  const L = lines.length
  const foldHidden = new Uint8Array(L)
  const skipHidden = new Uint8Array(L)
  for (const [a, b] of ranges)
    for (let i = Math.max(0, a); i <= b && i < L; i++) foldHidden[i] = 1

  const bufStart: number[] = new Array(L)
  const lineLen: number[] = new Array(L)
  for (let o = 0, i = 0; i < L; i++) { bufStart[i] = o; lineLen[i] = lines[i]!.length; o += lineLen[i]! + 1 }

  const blockTables = new Map<number, DisplayTable>()
  const tableLineMask = new Uint8Array(L)
  const tableHideOps: MarkupOp[] = []
  if (tablesEnabled && hideMarkup && tableSpans.length) {
    for (let idx = 0; idx < tableSpans.length; idx++) {
      const span = tableSpans[idx]!
      for (let l = span.startLine; l <= span.endLine && l < L; l++) tableLineMask[l] = 1
      if (activeTables.set.has(idx)) continue
      const sStart = bufStart[span.startLine]!
      const sEnd = sStart + lineLen[span.startLine]!
      if (sEnd > sStart) tableHideOps.push({ start: sStart, end: sEnd, display: "" })
      for (let l = span.startLine + 1; l <= span.endLine && l < L; l++) skipHidden[l] = 1
      blockTables.set(span.startLine, span.table)
    }
  }

  const blockMath = new Map<number, DisplayMath>()
  const inlineMathByLine = new Map<number, Array<{ start: number; tex: string; display: boolean }>>()
  const mathHideOps: MarkupOp[] = []
  if (pixel && hideMarkup && mathSpans.length) {
    for (let idx = 0; idx < mathSpans.length; idx++) {
      const span = mathSpans[idx]!
      const active = activeMath.set.has(idx)
      if (span.block) {
        if (active) {
          blockMath.set(span.endLine, { tex: span.tex, display: true, preview: true })
        } else {
          const sStart = bufStart[span.startLine]!
          const sEnd = sStart + lineLen[span.startLine]!
          if (sEnd > sStart) mathHideOps.push({ start: sStart, end: sEnd, display: "" })
          for (let l = span.startLine + 1; l <= span.endLine && l < L; l++) skipHidden[l] = 1
          blockMath.set(span.startLine, { tex: span.tex, display: true })
        }
      } else if (!active && span.startLine === span.endLine && !tableLineMask[span.startLine]) {
        mathHideOps.push({ start: span.start, end: span.end, display: "\uFFFC" })
        let list = inlineMathByLine.get(span.startLine)
        if (!list) inlineMathByLine.set(span.startLine, list = [])
        list.push({ start: span.start, tex: span.tex, display: span.display })
      }
    }
  }

  // (`parseFencedCodeBlocks` is no longer needed here: fence lines stay visible.)
  const baseOps = hideMarkup ? collectMarkupHides(src, hideUrls, markdownIsGfmMode(buffer), ruleWidth, pixel, highlighting, mathSpans, tableSpans) : []
  const allOps = mathHideOps.length || tableHideOps.length || extraHides.length
    ? mergeMarkupOps([...baseOps, ...mathHideOps, ...tableHideOps, ...extraHides.flat()])
    : baseOps
  const markupOps = allOps
  const sourceKinds = pixel ? markdownLineKinds(lines, fencedCodeBlocksFor(buffer), mathSpans, activeMath.set, hideMarkup, tableSpans, activeTables.set) : undefined
  const images = pixel && hideMarkup ? markdownInlineImages(buffer, lines, sourceKinds!) : undefined
  const lineKinds: Array<string | undefined> | undefined = pixel ? [] : undefined
  let lineImages: Array<InlineImage | undefined> | undefined
  let lineMath: Array<DisplayMath | undefined> | undefined
  let lineTables: Array<DisplayTable | undefined> | undefined
  let inlineMath: DisplayInlineMath[] | undefined
  const bodyFg = pixel ? (getCustom<string>("markdown-body-foreground") || undefined) : undefined
  const headerColors = pixel ? getCustom<string[]>("markdown-header-colors") : undefined
  // Emacs keeps the ``` fence lines visible under `markdown-hide-markup`; only
  // ATX `#`, list markers, `>` and `---` compose away. Verified in batch
  // markdown-mode: line 24 still reads "```python". Deleting the two delimiter
  // lines here also shifted every buffer line below a code block, so clicks and
  // the caret landed on the wrong row.

  const opsByLine: MarkupOp[][] = Array.from({ length: L }, () => [])
  if (markupOps.length) {
    let opIdx = 0
    for (let i = 0; i < L; i++) {
      const start = bufStart[i]!
      const end = start + lineLen[i]!
      while (opIdx < markupOps.length && markupOps[opIdx]!.end <= start) opIdx++
      for (let j = opIdx; j < markupOps.length && markupOps[j]!.start < end; j++) {
        if (markupOps[j]!.end > start) opsByLine[i]!.push(markupOps[j]!)
      }
    }
  }

  const dispStart: number[] = new Array(L)
  const displayLines: DisplayLineMap[] = []
  const lineDisplayMaps: Array<DisplayLineMap | undefined> = new Array(L)
  const parts: string[] = []
  let dispLen = 0
  let lastVisibleEnd = 0
  // A flag, not `dispLen > 0`: an empty first line adds no characters, and the
  // length test then dropped its separator, collapsing leading blank lines (C-o
  // at the start of the buffer drew nothing new in the GUI).
  let anyVisible = false
  for (let i = 0; i < L; i++) {
    if (foldHidden[i] || skipHidden[i] === 1) { dispStart[i] = lastVisibleEnd; continue }
    if (skipHidden[i] === 2) {
      dispStart[i] = lastVisibleEnd
      const entry = { line: i, dispStart: dispLen, displayLen: 0 }
      lineKinds?.push(undefined)
      displayLines.push(entry)
      lineDisplayMaps[i] = entry
      parts.push("\n")
      dispLen += 1
      lastVisibleEnd = dispLen
      continue
    }
    if (anyVisible) { parts.push("\n"); dispLen += 1 }
    anyVisible = true
    dispStart[i] = dispLen
    const rendered = opsByLine[i]!.length
      ? renderLineWithMarkupMap(lines[i]!, bufStart[i]!, opsByLine[i]!)
      : null
    const renderedText = rendered?.text ?? lines[i]!
    const entry = {
      line: i,
      dispStart: dispLen,
      displayLen: renderedText.length,
      bufToDisp: rendered?.bufToDisp,
      dispToBuf: rendered?.dispToBuf,
    }
    // A list item keeps its list kind (inset, guides); the image hangs under it.
    const kind = images?.has(i) && !sourceKinds![i] ? "image" : sourceKinds?.[i]
    lineKinds?.push(kind)
    const dispLineIdx = (lineKinds?.length ?? displayLines.length + 1) - 1
    if (images?.has(i)) (lineImages ??= [])[dispLineIdx] = images.get(i)!
    if (blockMath.has(i)) (lineMath ??= [])[dispLineIdx] = blockMath.get(i)!
    if (blockTables.has(i)) (lineTables ??= [])[dispLineIdx] = blockTables.get(i)!
    const lineAtoms = inlineMathByLine.get(i)
    if (lineAtoms?.length && rendered) {
      const heading = kind ? /^heading-([1-6])$/.exec(kind) : null
      const atomFg = heading && Array.isArray(headerColors) ? headerColors[Number(heading[1]) - 1] ?? bodyFg : bodyFg
      for (const atom of lineAtoms) {
        const localCol = atom.start - bufStart[i]!
        const dispCol = rendered.bufToDisp[localCol]
        if (dispCol != null && renderedText[dispCol] === "\uFFFC") {
          ;(inlineMath ??= []).push({
            offset: dispLen + dispCol,
            tex: atom.tex,
            display: atom.display,
            ...(atomFg ? { fg: atomFg } : {}),
          })
        }
      }
    }
    displayLines.push(entry)
    lineDisplayMaps[i] = entry
    parts.push(renderedText)
    dispLen += renderedText.length
    lastVisibleEnd = dispLen
    if (i + 1 < L && foldHidden[i + 1]) { parts.push("..."); dispLen += 3 }
  }
  const text = parts.join("")

  const map = (n: number): number => {
    const nn = Math.max(0, Math.min(n, src.length))
    let lo = 0, hi = L
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (bufStart[mid]! <= nn) lo = mid + 1; else hi = mid
    }
    const i = lo - 1
    if (foldHidden[i] || skipHidden[i]) return dispStart[i]! // 1 = invisible, 2 = paragraph break
    const col = nn - bufStart[i]!
    const rendered = lineDisplayMaps[i]
    return dispStart[i]! + (rendered?.bufToDisp?.[Math.min(col, lineLen[i]!)] ?? Math.min(col, lineLen[i]!))
  }
  const unmap = (n: number): number => {
    const nn = Math.max(0, Math.min(n, text.length))
    if (!displayLines.length) return 0
    let lo = 0, hi = displayLines.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (displayLines[mid]!.dispStart <= nn) lo = mid + 1; else hi = mid
    }
    const entry = displayLines[Math.max(0, lo - 1)]!
    const col = Math.max(0, Math.min(nn - entry.dispStart, entry.displayLen))
    const lineStart = bufStart[entry.line] ?? src.length
    const lineLength = lineLen[entry.line] ?? 0
    const bufCol = entry.dispToBuf?.[col] ?? Math.min(col, lineLength)
    return Math.max(0, Math.min(lineStart + bufCol, src.length))
  }
  const result: DisplayFilterResult = lineKinds ? { text, map, unmap, lineKinds } : { text, map, unmap }
  if (lineImages) result.lineImages = lineImages
  if (lineMath) result.lineMath = lineMath
  if (lineTables) result.lineTables = lineTables
  if (inlineMath?.length) result.inlineMath = inlineMath
  buffer.locals.set(MARKDOWN_FILTER_CACHE, {
    pixel,
    images: markdownImagesKey(buffer),
    text: src,
    ranges,
    hideMarkup,
    hideUrls,
    highlighting,
    mathEnabled,
    activeMath: activeMath.key,
    tablesEnabled,
    activeTables: activeTables.key,
    ruleWidth,
    extraHides,
    result,
  } satisfies DisplayFilterCache)
  return result
}

function cycleGlobalVisibility(editor: Editor, buffer: BufferModel): void {
  const prev = globalStatus(buffer)
  let next: GlobalCycle
  let message: string
  if (prev === 2) { next = 3; message = "CONTENTS" }
  else if (prev === 3) { next = 1; message = "SHOW ALL" }
  else { next = 2; message = "OVERVIEW" }
  setGlobalStatus(buffer, next)
  subtreeStatusMap(buffer).clear()
  syncFoldRanges(buffer)
  editor.message(message)
}

function trackIndentCommand(buffer: BufferModel, name: string): void {
  buffer.locals.set(MARKDOWN_LAST_INDENT, { name, point: buffer.point })
}

function markdownListDepthBefore(text: string, lineStart: number): number {
  const lines = text.slice(0, lineStart).split("\n")
  const levels: number[] = []
  let previousBlank = true

  for (const line of lines) {
    const marker = line.match(LIST_RE)
    const indent = line.match(/^\s*/)?.[0].length ?? 0
    const startsBaseline = ATX_HEADER_RE.test(line.trim())
      || SETEXT_UNDERLINE_RE.test(line.trim())
      || (indent === 0 && !marker && previousBlank && line.trim().length > 0)
    if (startsBaseline) levels.length = 0

    if (marker) {
      if (!levels.length) levels.push(indent)
      else if (indent >= levels[0]! + TAB_WIDTH) levels.unshift(indent)
      else if (indent < levels[0]!) {
        while (levels.length > 1 && indent < levels[1]! + TAB_WIDTH) levels.shift()
      }
    } else if (levels.length && indent < levels[0]!) {
      while (levels.length > 1 && indent < levels[1]! + TAB_WIDTH) levels.shift()
    }
    previousBlank = line.trim().length === 0
  }

  return levels.length
}

export function markdownCalcIndents(text: string, lineStart: number): number[] {
  const positions: number[] = []
  const prev = previousLineStart(text, lineStart)
  const prevIndent = prev == null ? 0 : lineIndent(text, prev)
  positions.push(prevIndent)

  if (prev != null) {
    const prevLine = text.slice(prev, lineEnd(text, prev))
    const listMatch = prevLine.match(LIST_RE)
    if (listMatch) {
      const markerEnd = prev + (listMatch[0]?.length ?? 0)
      positions.push(markerEnd - prev)
    }
  }

  const line = text.slice(lineStart, lineEnd(text, lineStart))
  if (BLOCKQUOTE_RE.test(line)) {
    const match = line.match(BLOCKQUOTE_RE)
    if (match) positions.push((match[1]?.length ?? 0) + 2)
  }
  if (FENCED_CODE_RE.test(line.trim())) positions.push(prevIndent + TAB_WIDTH)
  // `markdown-pre-indentation` contributes one four-column block plus one
  // for each enclosing list level. This is why TAB on a flat list cycles
  // through 0, marker-width, 4, 8 instead of wrapping at column 4.
  positions.push(TAB_WIDTH * (1 + markdownListDepthBefore(text, lineStart)))
  positions.push(prevIndent + TAB_WIDTH)
  if (prevIndent > TAB_WIDTH) positions.push(prevIndent - TAB_WIDTH)

  let cursor = lineStart
  while (cursor > 0) {
    const start = previousLineStart(text, cursor)
    if (start == null) break
    const body = text.slice(start, lineEnd(text, start))
    const list = body.match(LIST_RE)
    if (list) positions.push(lineIndent(text, start))
    if (ATX_HEADER_RE.test(body.trim())) break
    cursor = start
  }

  positions.push(0)
  return positions
}

function sortedUniquePositions(positions: number[]): number[] {
  return [...new Set(positions)].sort((a, b) => a - b)
}

export function markdownIndentLine(buffer: BufferModel, cycle = false): void {
  const line = buffer.lineBoundsAt()
  const positions = markdownCalcIndents(buffer.text, line.start)
  const content = line.text.replace(/^\s*/, "")
  const currentIndent = line.text.length - content.length
  const oldPoint = buffer.point

  let desired = positions[0] ?? 0
  if (content.length === 0) {
    const prev = previousLineStart(buffer.text, line.start)
    if (prev != null) {
      const prevLine = buffer.text.slice(prev, lineEnd(buffer.text, prev))
      const listMatch = prevLine.match(LIST_RE)
      if (listMatch) desired = listMatch[0]?.length ?? desired
    }
  }
  if (cycle || buffer.locals.get(MARKDOWN_CYCLE_REPEAT) === true) {
    const cyclePositions = sortedUniquePositions(positions)
    desired = cyclePositions.find(pos => pos > currentIndent) ?? cyclePositions[0] ?? desired
  }

  buffer.replaceRange(line.start, line.end, " ".repeat(desired) + content)
  buffer.point = Math.max(oldPoint + desired - currentIndent, line.start)
}

/** The list item starting on point's own line, if any (not a continuation line). */
function markdownListItemAtLine(buffer: BufferModel): MarkdownListItem | null {
  const line = buffer.lineAt(buffer.point)
  return parseMarkdownListItems(buffer.text).find(item => item.line === line) ?? null
}

/**
 * TAB / S-TAB on a bullet: indent or outdent that item and its continuation
 * text, keeping point where it was on the line. Bullets below stay put, as
 * Emacs' indent-line touches only the current line. Emacs' `markdown-cycle` folds here instead,
 * which reads as the bullet "collapsing".
 */
function markdownShiftListItem(buffer: BufferModel, delta: -1 | 1): boolean {
  const item = markdownListItemAtLine(buffer)
  if (!item) return false
  if (delta < 0 && item.indent === 0) return true
  const column = buffer.point - buffer.lineBounds(item.line)[0]
  const shift = delta > 0 ? TAB_WIDTH : -Math.min(TAB_WIDTH, item.indent)
  // The item's own continuation text moves with it; the next bullet, nested
  // or not, ends the range.
  const lines = buffer.text.split("\n")
  let last = item.line
  while (last < item.endLine && !/^\s*([-*+]|\d+[.)])(\s|$)/.test(lines[last + 1]!)) last++
  const range = lineRangeTextBounds(buffer, item.line, last)
  indentRegion(buffer, range.start, Math.max(range.start, range.end - 1), shift)
  buffer.point = buffer.lineBounds(item.line)[0] + Math.max(0, column + shift)
  renumberAfterListShift(buffer, item.line, item.indent, item.indent + shift)
  return true
}

function markdownOutdentLine(buffer: BufferModel): void {
  const line = buffer.lineBoundsAt()
  const positions = sortedUniquePositions(markdownCalcIndents(buffer.text, line.start))
  const content = line.text.replace(/^\s*/, "")
  const currentIndent = line.text.length - content.length
  const oldPoint = buffer.point
  let desired = 0
  for (const pos of positions) {
    if (pos < currentIndent) desired = pos
  }
  buffer.replaceRange(line.start, line.end, " ".repeat(desired) + content)
  buffer.point = Math.max(oldPoint + desired - currentIndent, line.start)
}

function markdownHeaderFace(level: number): FaceName {
  return `markdown-header-face-${Math.min(6, Math.max(1, level))}` as FaceName
}

function overlayMarkdownHeaderFaces(text: string, spans: TextSpan[], range?: FontLockRange): TextSpan[] {
  const headings = markdownParseHeadingsInRange(text, range)
  if (!headings.length) return spans
  const headerSpans = headings.map(h => ({
    start: h.start,
    end: h.end,
    face: markdownHeaderFace(h.level),
  }))
  const filtered = spans.filter(span =>
    !headings.some(h => span.start >= h.start && span.end <= h.end),
  )
  return [...filtered, ...headerSpans].sort((a, b) => a.start - b.start || a.end - b.end)
}

function markdownParseHeadingsInRange(text: string, range?: FontLockRange): MarkdownHeading[] {
  if (!range) return markdownParseHeadings(text)
  const start = Math.max(0, range.start)
  const lines = text.slice(start, range.end).split("\n")
  const headings: MarkdownHeading[] = []
  let offset = start
  const metadataEnd = markdownFrontMatterEndIn(text)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (range.startLine + i <= metadataEnd) {
      offset += line.length + 1
      continue
    }
    const atx = line.match(/^(\s*)(#{1,6})\s+(.*)$/)
    if (atx) {
      headings.push({
        line: range.startLine + i,
        start: offset,
        end: offset + line.length,
        level: atx[2]!.length,
        title: atx[3] ?? "",
      })
    } else if (i + 1 < lines.length && line.trim()) {
      const setext = SETEXT_UNDERLINE_RE.exec(lines[i + 1]!)
      if (setext && !line.match(/^#{1,6}\s/)) {
        headings.push({
          line: range.startLine + i,
          start: offset,
          end: offset + line.length,
          level: setext[2]!.startsWith("=") ? 1 : 2,
          title: line.trim(),
        })
      }
    }
    offset += line.length + 1
  }
  return headings
}

/** `markdownFrontMatterEnd` without splitting the whole buffer: a metadata
 *  block is short, so scan only until it closes (or 200 lines). */
function markdownFrontMatterEndIn(text: string): number {
  if (!text.startsWith("---") && !text.startsWith("+++")) return -1
  let end = 0
  for (let n = 0; n < 200 && end !== -1; n++) end = text.indexOf("\n", end + 1)
  return markdownFrontMatterEnd((end === -1 ? text : text.slice(0, end)).split("\n"))
}

function fenceLineSpan(buffer: BufferModel, line: number): TextSpan | null {
  if (line < 0 || line >= buffer.lineCount) return null
  const [start, end] = buffer.lineBounds(line)
  return { start, end, face: "string" }
}

/** `~~strike~~` or `==highlight==`: the text in `face`, both 2-char
 *  delimiters in `markdown-markup`. */
function markdownDelimitedSpans(
  text: string,
  re: RegExp,
  face: FaceName,
  range?: FontLockRange,
  protectedRanges: Array<readonly [number, number]> = [],
): TextSpan[] {
  const spans: TextSpan[] = []
  const start = range?.start ?? 0
  const end = range?.end ?? text.length
  const slice = text.slice(start, end)
  let offset = start
  for (const line of slice.split("\n")) {
    protectedRanges.push(...protectedInlineCodeRanges(line, offset))
    offset += line.length + 1
  }
  for (const match of slice.matchAll(re)) {
    if (match.index == null) continue
    const matchStart = start + match.index
    const matchEnd = matchStart + match[0].length
    if (spanInsideRegions(matchStart, matchEnd, protectedRanges)) continue
    spans.push({ start: matchStart, end: matchStart + 2, face: "markdown-markup" as FaceName })
    spans.push({ start: matchStart + 2, end: matchEnd - 2, face })
    spans.push({ start: matchEnd - 2, end: matchEnd, face: "markdown-markup" as FaceName })
  }
  return spans
}

function gfmUnderscoreEmphasisSpan(text: string, span: TextSpan): boolean {
  const face = String(span.face)
  if (face !== "markdown-emphasis" && face !== "markdown-strong") return false
  const markerLen = face === "markdown-strong" ? 2 : 1
  const marker = "_".repeat(markerLen)
  if (text.slice(span.start, span.start + markerLen) !== marker) return false
  if (text.slice(span.end - markerLen, span.end) !== marker) return false
  return gfmIntrawordUnderscoreMarkup(text, span.start, markerLen as 1 | 2, span.end - span.start)
}

function markdownFontLock(buffer: BufferModel, range?: FontLockRange): TextSpan[] {
  const gfm = markdownIsGfmMode(buffer)
  const mdLang = gfm ? "gfm" : "markdown"
  const blocks = fencedCodeBlocksFor(buffer).filter(block => !range || block.bodyEnd >= range.start && block.bodyStart <= range.end)
  const native = markdownFontifyCodeBlocksNatively(buffer)
  const bodyRegions = blocks.map(b => [b.bodyStart, b.bodyEnd] as const)

  let spans = treeSitterFontLock(mdLang, buffer, range)
  if (gfm) spans = spans.filter(span => !gfmUnderscoreEmphasisSpan(buffer.text, span))
  if (bodyRegions.length) {
    spans = spans.filter(s => !spanInsideRegions(s.start, s.end, bodyRegions))
  }

  for (const block of blocks) {
    const openSpan = fenceLineSpan(buffer, block.openLine)
    const closeSpan = fenceLineSpan(buffer, block.closeLine)
    if (openSpan) spans.push(openSpan)
    if (closeSpan) spans.push(closeSpan)

    const bodyStart = range ? Math.max(block.bodyStart, range.start) : block.bodyStart
    const bodyEnd = range ? Math.min(block.bodyEnd, range.end) : block.bodyEnd
    const body = buffer.text.slice(bodyStart, bodyEnd)
    if (!body) continue
    if (native) {
      for (const span of markdownFontifyCodeBlockNatively(block.lang, body)) {
        spans.push({
          start: bodyStart + span.start,
          end: bodyStart + span.end,
          face: span.face,
        })
      }
    } else {
      spans.push({ start: bodyStart, end: bodyEnd, face: "string" })
    }
  }

  spans = overlayFrontMatterFaces(buffer, spans)
  const mathSpans = mathSpansFor(buffer)
  const protectedRegions: Array<readonly [number, number]> = [...bodyRegions]
  for (const m of mathSpans) protectedRegions.push([m.start, m.end])
  if (gfm) spans.push(...markdownDelimitedSpans(buffer.text, /~~(\S(?:.*?\S)?)~~/g, "markdown-strikethrough", range, protectedRegions))
  if (markdownHighlightingSyntax()) {
    spans.push(...markdownDelimitedSpans(buffer.text, MARKDOWN_HIGHLIGHT_RE, "markdown-highlighting-face", range, protectedRegions))
  }
  spans = overlayMarkdownLinkFaces(buffer.text, spans, range, protectedRegions)
  spans = overlayMarkdownHeaderFaces(buffer.text, spans, range)
  if (mathSpans.length) spans = overlayMarkdownMathFaces(spans, mathSpans, range)
  if (markdownPixelDisplay(buffer)) {
    spans.push(...markdownFixedPitchSpans(buffer, spans, blocks, mathSpans, range))
    spans.push(...markdownImageLinkSpans(buffer, range))
  }
  // Delimiters win over the span they delimit: tree-sitter's emphasis span
  // covers its own `_`/`*`, and later spans win the merge, so without this
  // the markers took the emphasis' italic. markdown-mode draws them in
  // `markdown-markup-face` only.
  spans.push(...spans.filter(span => String(span.face) === "markdown-markup").map(span => ({ ...span })))
  return spans
}

/**
 * Fontify `$...$` and `$$...$$` math spans (`markdown-math-face` on the body,
 * `markdown-markup` on the delimiters) and drop overlapping emphasis/strong
 * spans so underscores/asterisks inside LaTeX (e.g. `$x_1 + x_2$`) stay literal.
 */
function overlayMarkdownMathFaces(spans: TextSpan[], mathSpans: readonly MathSpan[], range?: FontLockRange): TextSpan[] {
  const visible = range
    ? mathSpans.filter(m => m.end > range.start && m.start < range.end)
    : mathSpans
  if (!visible.length) return spans
  const mathRegions: Array<[number, number]> = visible.map(m => [m.start, m.end])
  const out = spans.filter(span => {
    const face = String(span.face)
    if (face.startsWith("markdown-header-face-")) return true
    return !spanInsideRegions(span.start, span.end, mathRegions)
  })
  for (const m of visible) {
    const bodyStart = m.start + m.delimLen
    const bodyEnd = m.end - m.delimLen
    out.push({ start: m.start, end: bodyStart, face: "markdown-markup" as FaceName })
    if (bodyEnd > bodyStart) out.push({ start: bodyStart, end: bodyEnd, face: "markdown-math-face" as FaceName })
    out.push({ start: bodyEnd, end: m.end, face: "markdown-markup" as FaceName })
  }
  return out
}

/**
 * A link that draws an inline image (`markdownInlineImages`) becomes a faint
 * caption above it, as markup is. Only the link: text after it on the same
 * line keeps its normal face. Appended last, so its colour wins.
 */
function markdownImageLinkSpans(buffer: BufferModel, range?: FontLockRange): TextSpan[] {
  if (!markdownHideMarkup(buffer) || !(getCustom<boolean>("markdown-display-inline-images") ?? true)) return []
  const out: TextSpan[] = []
  const fromLine = range?.startLine ?? 0
  const toLine = Math.min(buffer.lineCount, range?.endLine ?? buffer.lineCount)
  for (let i = fromLine; i < toLine; i++) {
    const [start, end] = buffer.lineBounds(i)
    const line = buffer.text.slice(start, end)
    if (!line.includes("![")) continue
    const found = findInlineImage(line, buffer.path)
    if (found) out.push({ start: start + found.start, end: start + found.end, face: "markdown-markup" as FaceName })
  }
  return out
}

/**
 * Fixed-pitch runs for a GUI text column: fenced code, inline code and table
 * rows. Appended after every other span, so their family wins the merge in
 * `applyTheme` (every face inherits the proportional body family otherwise).
 */
function markdownFixedPitchSpans(buffer: BufferModel, spans: readonly TextSpan[], blocks: readonly FencedCodeBlock[], mathSpans: readonly MathSpan[], range?: FontLockRange): TextSpan[] {
  const out: TextSpan[] = []
  for (const block of blocks) {
    const start = buffer.lineBounds(block.openLine)[0]
    const end = buffer.lineBounds(block.closeLine)[1]
    out.push({ start, end, face: "markdown-code-face" as FaceName })
  }
  for (const m of mathSpans) {
    if (!m.block) continue
    if (range && (m.end <= range.start || m.start >= range.end)) continue
    out.push({ start: m.start, end: m.end, face: "markdown-code-face" as FaceName })
  }
  for (const span of spans) {
    if (String(span.face) === "markdown-inline-code") out.push({ start: span.start, end: span.end, face: "markdown-code-face" as FaceName })
  }
  const fromLine = range?.startLine ?? 0
  const toLine = Math.min(buffer.lineCount, range?.endLine ?? buffer.lineCount)
  for (let i = fromLine; i < toLine; i++) {
    const [start, end] = buffer.lineBounds(i)
    if (buffer.text.charCodeAt(start) === 124 /* | */ || /^\s+\|/.test(buffer.text.slice(start, Math.min(end, start + 8)))) {
      out.push({ start, end, face: "markdown-table-face" as FaceName })
    }
  }
  return out
}

/**
 * Front matter as markdown-mode draws it: the `---` delimiters as markup,
 * keys in `markdown-metadata-key-face`, values in `markdown-metadata-value-face`.
 * Replaces whatever the parser put there (the tree-sitter grammar reads a
 * `key: value` line followed by `---` as a setext heading).
 */
function overlayFrontMatterFaces(buffer: BufferModel, spans: TextSpan[]): TextSpan[] {
  const end = markdownFrontMatterEndIn(buffer.text)
  if (end < 0) return spans
  const blockEnd = buffer.lineBounds(end)[1]
  const out = spans.filter(span => span.start >= blockEnd || span.end <= 0)
  for (let i = 0; i <= end; i++) {
    const [start, stop] = buffer.lineBounds(i)
    const line = buffer.text.slice(start, stop)
    if (i === 0 || i === end) {
      out.push({ start, end: stop, face: "markdown-markup" as FaceName })
      continue
    }
    const key = /^(\s*[^:\s][^:]*:)(\s*)(.*)$/.exec(line)
    if (!key) continue
    out.push({ start, end: start + key[1]!.length, face: "markdown-metadata-key-face" as FaceName })
    if (key[3]) {
      const valueStart = start + key[1]!.length + key[2]!.length
      out.push({ start: valueStart, end: stop, face: "markdown-metadata-value-face" as FaceName })
    }
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end)
}

function overlayMarkdownLinkFaces(
  text: string,
  spans: TextSpan[],
  range?: FontLockRange,
  protectedRanges: ReadonlyArray<readonly [number, number]> = [],
): TextSpan[] {
  // Link faces do not depend on resolving reference definitions.  On a
  // viewport request, scan only that slice and translate offsets back to the
  // buffer instead of running several document-wide regexes on every page.
  const offset = range?.start ?? 0
  const source = range ? text.slice(range.start, range.end) : text
  const linkSpans = markdownLinks(source)
    .map(link => ({ start: offset + link.start, end: offset + link.end, face: "markdown-link" as FaceName }))
    .filter(span => !spanInsideRegions(span.start, span.end, protectedRanges))
  if (!linkSpans.length) return spans
  return [...spans, ...linkSpans].sort((a, b) => a.start - b.start || a.end - b.end)
}

function applyMarkdownFaceRemap(buffer: BufferModel): void {
  // `:family` and `:height` together, matching the single Emacs remap. Leaving
  // the height off kept the body at the 14pt code default while Emacs rendered
  // 20pt, so every glyph was ~30% too small and the header scales multiplied
  // the wrong base.
  const fg = getCustom<string>("markdown-body-foreground")
  faceRemapAddRelative(buffer, "default", {
    family: getCustom<string>("markdown-body-font-family") || VARIABLE_PITCH_FAMILY,
    height: getCustom<number>("markdown-body-font-height") ?? 170,
    ...(fg ? { fg } : {}),
  })
  // `_x_` / `*x*` has no visual except italics, so keep emphasis italic even when
  // the user turns italics off for every face. A buffer-local remap wins over a
  // customized face attribute.
  faceRemapAddRelative(buffer, "markdown-emphasis", { italic: true })
  // Emacs remaps only `default` (to Helvetica Neue) in `my-markdown-mode-hook`.
  // `markdown-code-face` / `markdown-inline-code-face` / `markdown-markup-face`
  // declare no `:family`, so in the real GUI code and markup inherit the
  // proportional body font too -- verified with `font-at` inside a fenced block,
  // which reports Helvetica Neue, not Menlo.
  //
  // Pinning those three to fixed-pitch here also split a single delimiter run
  // across two fonts: tree-sitter emits an `emphasis_delimiter` per `*`, so the
  // opening `**` of a bold span rendered one sans `*` next to one mono `*`.
  // Keeping one family for the whole buffer matches Emacs and removes the seam.
  const headerColors = getCustom<string[]>("markdown-header-colors") ?? []
  MARKDOWN_HEADER_FACES.forEach(([face, scale], i) => {
    const color = headerColors[i]
    faceRemapAddRelative(buffer, face, color ? { heightScale: scale, fg: color } : { heightScale: scale })
  })
  // `(display-line-numbers-mode 0)` in my-markdown-mode-hook. Both linum minor
  // modes are `global: true`, so dropping the buffer's own entry never turned
  // the gutter off -- the buffer-local opt-out is what Emacs actually sets.
  buffer.minorModes.delete("linum-mode")
  buffer.locals.set("display-line-numbers", false)
  buffer.locals.set(MARKDOWN_FILL_COLUMN, getCustom<number>("markdown-fill-column") ?? 100)
  buffer.locals.set(MARKDOWN_VISUAL_FILL, true)
  buffer.locals.set("markdown-visual-fill-column-center-text", getCustom<boolean>("markdown-visual-fill-column-center-text") ?? true)
  buffer.locals.set("markdown-visual-fill-column-adjust-for-text-scale", getCustom<boolean>("markdown-visual-fill-column-adjust-for-text-scale") ?? true)
  // Emacs markdown-mode turns on `visual-line-mode`, which sets `word-wrap`
  // buffer-locally regardless of the global default (nil). Reading the global
  // here meant every markdown buffer -- and every mode deriving from it --
  // broke lines mid-word.
  buffer.locals.set("word-wrap", true)
  buffer.locals.set("adaptive-wrap-prefix-mode", true)
  // Emacs `line-spacing` as a fraction: 1.35 x 1.15 = a 1.55 line box, the
  // reading measure Obsidian and Notion use for prose. Terminals ignore it.
  buffer.locals.set("line-spacing", 0.15)
}

function applyGfmFaceRemap(buffer: BufferModel): void {
  applyMarkdownFaceRemap(buffer)
  buffer.locals.set("word-wrap", true)
  buffer.locals.set("markdown-wiki-link-search-subdirectories", true)
}

function applyMarkdownViewModeEnter(buffer: BufferModel): void {
  applyMarkdownFaceRemap(buffer)
  if (getCustom<boolean>("markdown-hide-markup-in-view-modes") ?? true) {
    setMarkdownHideMarkup(buffer, true)
  }
}

function applyGfmViewModeEnter(buffer: BufferModel): void {
  applyGfmFaceRemap(buffer)
  if (getCustom<boolean>("markdown-hide-markup-in-view-modes") ?? true) {
    setMarkdownHideMarkup(buffer, true)
  }
}

function markdownToggleCheckboxAtPoint(buffer: BufferModel, point: number): boolean {
  return markdownToggleCheckbox(buffer, point, true).changed
}

// mouse-1 on a link follows it, as markdown-mode does with its default
// `markdown-mouse-follow-link`. The end bound is exclusive so a click just past
// the closing `)` only moves point.
function markdownMouseClick(editor: Editor, buffer: BufferModel, point: number, deps: MarkdownDeps): boolean {
  if (markdownToggleCheckboxAtPoint(buffer, point)) return true
  const link = linkAtPoint(buffer.text, point)
  if (!link || point >= link.end) return false
  if (link.kind === "wiki") {
    // Not run through the command loop, so report a failed visit here.
    markdownFollowWikiLink(editor, buffer, link, deps)
      .catch(error => editor.message(error instanceof Error ? error.message : String(error)))
    return true
  }
  if (link.kind === "reference") {
    if (link.definitionStart == null) return false
    buffer.point = link.definitionStart
    return true
  }
  if (!link.url) return false
  markdownOpenExternal(link.url, deps)
  return true
}

function markdownToggleCheckbox(buffer: BufferModel, point: number, requireCheckboxHit = false): MarkdownEditResult {
  const clamped = Math.max(0, Math.min(point, buffer.text.length))
  const lineStart = buffer.text.lastIndexOf("\n", Math.max(0, clamped - 1)) + 1
  const nextNewline = buffer.text.indexOf("\n", lineStart)
  const lineEnd = nextNewline === -1 ? buffer.text.length : nextNewline
  const line = buffer.text.slice(lineStart, lineEnd)
  const match = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX/])(\])/.exec(line)
  if (!match) return { changed: false, message: "No checkbox at point" }
  const markerStart = lineStart + match[1]!.length - 1
  const markerEnd = markerStart + 3
  if (requireCheckboxHit && (clamped < markerStart || clamped > markerEnd)) {
    return { changed: false, message: "No checkbox at point" }
  }
  const checkPoint = lineStart + match[1]!.length
  // An in-progress `[/]` completes on toggle, as a click does in Obsidian.
  const next = match[2]!.toLowerCase() === "x" ? " " : "x"
  buffer.replaceRange(checkPoint, checkPoint + 1, next)
  buffer.point = checkPoint
  return { changed: true, message: next === "x" ? "Checked checkbox" : "Unchecked checkbox" }
}

/** Task states in cycle order after the plain bullet, as Obsidian's task-cycle plugin. */
const TASK_CYCLE_MARKS = [" ", "/", "x"] as const

/** The next prefix of one line in the cycle bullet -> `[ ]` -> `[/]` -> `[x]` -> bullet.
 *  Plain text becomes a bullet first; a blank line becomes `- [ ] `. */
function cycleTaskLine(line: string, dir: 1 | -1): { text: string; oldPrefix: number; newPrefix: number } {
  const task = /^(\s*)(?:[-*+]|\d+[.)])\s+\[(.)\](?:\s|$)/.exec(line)
  const bullet = task ? null : /^(\s*)(?:[-*+]|\d+[.)])(?:\s+|$)/.exec(line)
  const text = task || bullet ? null : /^(\s*)\S/.exec(line)
  if (!task && !bullet && !text) return { text: `${line}- [ ] `, oldPrefix: line.length, newPrefix: line.length + 6 }
  const match = (task ?? bullet ?? text)!
  const indent = match[1]!
  const oldPrefix = text ? indent.length : match[0].length
  const body = line.slice(oldPrefix)
  let state = -1
  if (task) {
    const idx = TASK_CYCLE_MARKS.indexOf(task[2]!.toLowerCase() as typeof TASK_CYCLE_MARKS[number])
    state = idx < 0 ? 1 : idx + 1
  } else if (bullet) {
    state = 0
  }
  const next = state === -1 ? 0 : (state + dir + 4) % 4
  const prefix = next === 0 ? `${indent}* ` : `${indent}- [${TASK_CYCLE_MARKS[next - 1]}] `
  return { text: prefix + body, oldPrefix, newPrefix: prefix.length }
}

function markdownCycleTask(buffer: BufferModel, dir: 1 | -1): void {
  const region = activeRegion(buffer)
  const firstLine = buffer.lineAt(region?.start ?? buffer.point)
  const lastLine = region ? buffer.lineAt(Math.max(region.start, region.end - 1)) : firstLine
  const lines = buffer.text.split("\n")
  const start = lines.slice(0, firstLine).reduce((n, l) => n + l.length + 1, 0)
  const oldBlock = lines.slice(firstLine, lastLine + 1)
  const cycled = oldBlock.map(l => cycleTaskLine(l, dir))
  // Keep point and mark on the same body character: shift each by its line's prefix change.
  const remap = (pos: number): number => {
    let lineStart = start
    let delta = 0
    for (let i = 0; i < oldBlock.length; i++) {
      const lineEnd = lineStart + oldBlock[i]!.length
      const { oldPrefix, newPrefix } = cycled[i]!
      if (pos <= lineEnd) {
        const col = pos - lineStart
        return lineStart + delta + (col < oldPrefix ? newPrefix : col - oldPrefix + newPrefix)
      }
      delta += cycled[i]!.text.length - oldBlock[i]!.length
      lineStart = lineEnd + 1
    }
    return pos + delta
  }
  const point = remap(buffer.point)
  const mark = region && buffer.mark != null ? remap(buffer.mark) : null
  const oldText = oldBlock.join("\n")
  buffer.replaceRange(start, start + oldText.length, cycled.map(c => c.text).join("\n"))
  if (mark != null) buffer.mark = mark
  buffer.point = point
}

function bindMarkdownModeMap(keymap: Keymap): void {
  keymap.bind("return", "markdown-enter-key")
  keymap.bind("enter", "markdown-enter-key")
  keymap.bind("C-m", "markdown-enter-key")
  keymap.bind("tab", "markdown-cycle")
  keymap.bind("C-i", "markdown-cycle")
  keymap.bind("S-tab", "markdown-shifttab")
  keymap.bind("backspace", "markdown-outdent-or-delete")
  keymap.bind("C-c >", "markdown-indent-region")
  keymap.bind("C-c <", "markdown-outdent-region")
  keymap.bind("C-c C-l", "markdown-insert-link")
  // Cmd-K is the link shortcut in most macOS editors (Typora, Obsidian, GitHub).
  keymap.bind("s-k", "markdown-insert-link")
  // Cmd-L / Cmd-Shift-L cycle task state, as the Obsidian task-cycle plugin does.
  keymap.bind("s-l", "markdown-cycle-task")
  keymap.bind("s-L", "markdown-cycle-task-backward")
  keymap.bind("s-S-l", "markdown-cycle-task-backward")
  keymap.bind("C-c C-k", "markdown-kill-thing-at-point")
  keymap.bind("C-c C-d", "markdown-do")
  keymap.bind("C-c C-c e", "markdown-export")
  keymap.bind("C-c C-c p", "markdown-preview")
  keymap.bind("C-c C-c o", "markdown-open")
  keymap.bind("C-c C-c c", "markdown-check-refs")
  keymap.bind("C-c C-s t", "markdown-insert-table")
  keymap.bind("C-c C--", "markdown-promote")
  keymap.bind("C-c C-=", "markdown-demote")
  keymap.bind("M-left", "markdown-promote")
  keymap.bind("M-right", "markdown-demote")
  keymap.bind("M-up", "markdown-move-up")
  keymap.bind("M-down", "markdown-move-down")
  keymap.bind("C-c left", "markdown-promote")
  keymap.bind("C-c right", "markdown-demote")
  keymap.bind("C-c up", "markdown-move-up")
  keymap.bind("C-c down", "markdown-move-down")
  keymap.bind("S-M-left", "markdown-promote-subtree")
  keymap.bind("M-S-left", "markdown-promote-subtree")
  keymap.bind("S-M-right", "markdown-demote-subtree")
  keymap.bind("M-S-right", "markdown-demote-subtree")
  keymap.bind("C-c C-n", "markdown-outline-next")
  keymap.bind("C-c C-p", "markdown-outline-previous")
  keymap.bind("C-c C-f", "markdown-outline-next-same-level")
  keymap.bind("C-c C-b", "markdown-outline-previous-same-level")
  keymap.bind("C-c C-u", "markdown-outline-up")
  keymap.bind("C-c C-j", "markdown-insert-list-item")
  keymap.bind("M-RET", "markdown-insert-list-item")
  keymap.bind("C-c C-x [", "markdown-insert-gfm-checkbox")
  keymap.bind("C-c C-x C-x", "markdown-toggle-gfm-checkbox")
  keymap.bind("C-c -", "markdown-insert-hr")
  keymap.bind("C-c C-o", "markdown-follow-thing-at-point")
  keymap.bind("C-c C-t 1", "markdown-insert-header-atx-1")
  keymap.bind("C-c C-t 2", "markdown-insert-header-atx-2")
  keymap.bind("C-c C-t 3", "markdown-insert-header-atx-3")
  keymap.bind("C-c C-t 4", "markdown-insert-header-atx-4")
  keymap.bind("C-c C-t 5", "markdown-insert-header-atx-5")
  keymap.bind("C-c C-t 6", "markdown-insert-header-atx-6")
  keymap.bind("C-c C-t !", "markdown-insert-header-setext-1")
  keymap.bind("C-c C-t @", "markdown-insert-header-setext-2")
  keymap.bind("C-c C-t h", "markdown-insert-header-dwim")
  keymap.bind("C-a", "markdown-beginning-of-line")
  keymap.bind("C-e", "markdown-end-of-line")
  keymap.bind("M-{", "markdown-backward-paragraph")
  keymap.bind("M-}", "markdown-forward-paragraph")
  keymap.bind("esc {", "markdown-backward-paragraph")
  keymap.bind("esc }", "markdown-forward-paragraph")
  keymap.bind("M-n", "markdown-next-link")
  keymap.bind("M-p", "markdown-previous-link")
  // C-c C-s style prefix (markdown-mode-style-map)
  keymap.bind("C-c C-s b", "markdown-insert-bold")
  keymap.bind("C-c C-s i", "markdown-insert-italic")
  keymap.bind("C-c C-s c", "markdown-insert-code")
  keymap.bind("C-c C-s C", "markdown-insert-gfm-code-block")
  keymap.bind("C-c '", "markdown-edit-code-block")
  keymap.bind("C-c C-s f", "markdown-insert-footnote")
  keymap.bind("C-c C-s q", "markdown-insert-blockquote")
  keymap.bind("C-c C-s [", "markdown-insert-gfm-checkbox")
  keymap.bind("C-c C-s -", "markdown-insert-hr")
  keymap.bind("C-c C-s 1", "markdown-insert-header-atx-1")
  keymap.bind("C-c C-s 2", "markdown-insert-header-atx-2")
  keymap.bind("C-c C-s 3", "markdown-insert-header-atx-3")
  keymap.bind("C-c C-s 4", "markdown-insert-header-atx-4")
  keymap.bind("C-c C-s 5", "markdown-insert-header-atx-5")
  keymap.bind("C-c C-s 6", "markdown-insert-header-atx-6")
  keymap.bind("C-c C-x C-m", "markdown-toggle-markup-hiding")
  keymap.bind("C-c C-x C-l", "markdown-toggle-url-hiding")
  keymap.bind("C-c C-x C-i", "markdown-toggle-inline-images")
  keymap.bind("C-c C-x C-f", "markdown-toggle-fontify-code-blocks-natively")
  keymap.bind("C-c C-x C-e", "markdown-toggle-math")
  // markdown-toc has no default binding upstream; "T" would collide with the
  // "t" insert-table binding since key lookup case-folds shifted letters.
}

function markdownGfmKnownLanguages(): string[] {
  const langs = new Set(DEFAULT_GFM_CODE_LANGUAGES)
  const modeMap = getCustom<Array<[string, string]>>("markdown-code-lang-modes") ?? []
  for (const entry of modeMap) {
    const lang = entry[0]
    if (typeof lang === "string" && lang) langs.add(lang)
  }
  return [...langs].sort((a, b) => a.localeCompare(b))
}

function rememberGfmLanguage(buffer: BufferModel, language: string): void {
  const lang = language.trim()
  if (!lang) return
  const local = buffer.locals.get(MARKDOWN_GFM_LANGUAGE_HISTORY) as string[] | undefined
  const history = local ? [...local] : [...(getCustom<string[]>(MARKDOWN_GFM_LANGUAGE_HISTORY) ?? [])]
  const existing = history.indexOf(lang)
  if (existing >= 0) history.splice(existing, 1)
  history.unshift(lang)
  buffer.locals.set(MARKDOWN_GFM_LANGUAGE_HISTORY, history)
}

async function readGfmCodeBlockLanguage(editor: Editor, buffer: BufferModel, args: string[]): Promise<string | null> {
  const explicit = args[0]
  const language = explicit != null
    ? explicit
    : await editor.completingRead("Language: ", {
      collection: markdownGfmKnownLanguages(),
      history: MARKDOWN_GFM_LANGUAGE_HISTORY,
    })
  if (language == null) return null
  rememberGfmLanguage(buffer, language)
  return language.trim()
}

function insertGfmCodeBlock(buffer: BufferModel, language: string, replaceLine = false): void {
  const lang = language.trim()
  const opening = lang ? `\`\`\`${lang}` : "```"
  const line = buffer.lineBoundsAt()
  const hasLineBreak = line.end < buffer.text.length && buffer.text[line.end] === "\n"
  const block = `${opening}\n\n\`\`\`${hasLineBreak ? "" : "\n"}`
  const bodyPointOffset = opening.length + 1
  if (replaceLine || !line.text.trim()) {
    buffer.replaceRange(line.start, line.end, block)
    buffer.point = line.start + bodyPointOffset
    return
  }
  const start = buffer.point
  buffer.insert(`\n${block}`)
  buffer.point = start + 1 + bodyPointOffset
}

async function maybeInsertElectricGfmCodeBlock(
  editor: Editor,
  buffer: BufferModel,
  args: string[],
  keyEvent: { sequence?: string } | null,
): Promise<void> {
  const inserted = args[0] ?? keyEvent?.sequence ?? editor.lastKeyEvent?.sequence
  if (inserted !== "`") return
  if (buffer.mode !== "gfm") return
  if (!(getCustom<boolean>("markdown-gfm-use-electric-backquote") ?? true)) return
  const line = buffer.lineBoundsAt(Math.max(0, buffer.point - 1))
  if (buffer.point !== line.start + 3) return
  if (buffer.text.slice(line.start, buffer.point) !== "```") return
  const language = await readGfmCodeBlockLanguage(editor, buffer, [])
  if (language == null) return
  insertGfmCodeBlock(buffer, language, true)
  editor.message("Inserted GFM code block")
}

let gfmBackquoteAdviceId: string | undefined

function installMarkdownCommands(editor: Editor, deps: MarkdownDeps): void {
  editor.command("markdown-enter-key", ({ buffer, editor }) => {
    trackIndentCommand(buffer, "markdown-enter-key")
    const indentOnEnter = getCustom<boolean | string>("markdown-indent-on-enter") ?? "indent-and-new-item"
    const lineBefore = buffer.lineAt(buffer.point)
    const trimPreviousLine = () => {
      if (!(getCustom<boolean>("markdown-trim-trailing-whitespace-on-enter") ?? true)) return
      const [start, end] = buffer.lineBounds(lineBefore)
      const text = buffer.text.slice(start, end)
      const trimmed = text.replace(/\s+$/, "")
      if (trimmed.length >= text.length) return
      // replaceRange moves point to the edit; keep point where RET left it.
      const point = buffer.point
      const removed = text.length - trimmed.length
      buffer.replaceRange(start + trimmed.length, end, "")
      buffer.point = point >= end ? point - removed : Math.min(point, start + trimmed.length)
    }
    const line = buffer.lineBoundsAt()
    const emptyList = markdownEmptyListItem(line.text)
    if (indentOnEnter === "indent-and-new-item" && emptyList) {
      const hasLineBreak = line.end < buffer.text.length && buffer.text[line.end] === "\n"
      buffer.replaceRange(line.start, line.end, "")
      buffer.point = line.start
      if (!hasLineBreak) buffer.insert("\n")
      trimPreviousLine()
      return
    }
    if (indentOnEnter === "indent-and-new-item" && markdownNonEmptyListItem(line.text)) {
      insertMarkdownListItem(buffer, null, true)
      // Keep the marker's space on an item left empty by the split, so it
      // stays a list item ("1. ", not "1.").
      if (!markdownEmptyListItem(buffer.lineBoundsAt(buffer.lineBounds(lineBefore)[0]).text)) trimPreviousLine()
      editor.message("Inserted list item")
      return
    }
    buffer.insert("\n")
    if (indentOnEnter !== false) markdownIndentLine(buffer)
    trimPreviousLine()
    editor.message("New line")
  }, "Insert a newline and indent like `markdown-mode`.")

  editor.command("jemacs-clear-whitespace-and-newline-and-indent", async ({ editor, buffer }) => {
    const lineBefore = buffer.lineAt(buffer.point)
    await editor.run("markdown-enter-key")
    const [start, end] = buffer.lineBounds(lineBefore)
    const lineText = buffer.text.slice(start, end)
    const trimmed = lineText.replace(/\s+$/, "")
    if (trimmed.length < lineText.length) {
      buffer.replaceRange(start + trimmed.length, end, "")
    }
    const [newStart] = buffer.lineBounds(lineBefore + 1)
    buffer.point = newStart
  }, "RET in markdown: newline, trim trailing space on previous line, return.")

  editor.command("markdown-indent-line", ({ buffer }) => {
    trackIndentCommand(buffer, "markdown-indent-line")
    markdownIndentLine(buffer)
  }, "Indent the current line using Markdown heuristics.")

  editor.command("markdown-cycle", async ({ editor, buffer, prefixArgument }) => {
    if (prefixArgument != null) {
      cycleGlobalVisibility(editor, buffer)
      return
    }

    if (markdownInTable(buffer)) {
      const result = markdownTableForwardCell(buffer)
      editor.message(result.message)
      return
    }

    if (markdownShiftListItem(buffer, 1)) return

    const heading = markdownHeadingAtPoint(buffer.text, buffer.point)
    if (heading) {
      const headings = markdownParseHeadings(buffer.text)
      const lc = buffer.text.split("\n").length
      const subEnd = markdownSubtreeEndLine(headings, heading, lc)
      const status = subtreeStatusMap(buffer)
      const prev = status.get(heading.line)
      if (subEnd <= heading.line) {
        editor.message("EMPTY ENTRY")
        status.delete(heading.line)
      } else if (prev === "children") {
        status.set(heading.line, "subtree")
        editor.message("SUBTREE")
      } else if (prev === "folded") {
        status.set(heading.line, "children")
        editor.message("CHILDREN")
      } else {
        status.set(heading.line, "folded")
        editor.message("FOLDED")
      }
      syncFoldRanges(buffer)
      return
    }

    // GNU markdown-mode's `markdown-indent-line` cycles whenever the current
    // command is `markdown-cycle`, including the first TAB. The old boolean
    // only cycled after a preceding TAB, leaving Jemacs one step behind.
    buffer.locals.set(MARKDOWN_CYCLE_REPEAT, true)
    try {
      await editor.run("indent-for-tab-command")
    } finally {
      buffer.locals.delete(MARKDOWN_CYCLE_REPEAT)
    }
    trackIndentCommand(buffer, "markdown-cycle")
  }, "Cycle heading visibility, or indent when not on a heading.")

  editor.command("markdown-shifttab", ({ editor, buffer }) => {
    if (markdownInTable(buffer)) {
      const result = markdownTableBackwardCell(buffer)
      editor.message(result.message)
      return
    }
    if (markdownShiftListItem(buffer, -1)) return
    cycleGlobalVisibility(editor, buffer)
  }, "Outdent the list item at point, else cycle global heading visibility.")

  editor.command("markdown-toggle-markup-hiding", ({ editor, buffer, prefixArgument }) => {
    const enabled = toggleBufferBoolean(buffer, () => markdownHideMarkup(buffer), setMarkdownHideMarkup, prefixArgument)
    editor.message(`markdown-mode markup hiding ${enabled ? "enabled" : "disabled"}`)
  }, "Toggle display of markup delimiters (`markdown-hide-markup`).")

  editor.command("markdown-toggle-url-hiding", ({ editor, buffer, prefixArgument }) => {
    const enabled = toggleBufferBoolean(buffer, () => markdownHideUrls(buffer), setMarkdownHideUrls, prefixArgument)
    editor.message(`markdown-mode URL hiding ${enabled ? "enabled" : "disabled"}`)
  }, "Toggle URL hiding in links (`markdown-hide-urls`).")

  editor.command("markdown-toggle-fontify-code-blocks-natively", ({ editor, buffer, prefixArgument }) => {
    const enabled = toggleBufferBoolean(
      buffer,
      () => markdownFontifyCodeBlocksNatively(buffer),
      setMarkdownFontifyCodeBlocksNatively,
      prefixArgument,
    )
    editor.message(`markdown-mode native code block fontification ${enabled ? "enabled" : "disabled"}`)
    editor.changed("markdown-toggle-fontify-code-blocks-natively")
  }, "Toggle native fontification of fenced code blocks (`markdown-fontify-code-blocks-natively`).")

  editor.command("markdown-view-mode", ({ editor, buffer }) => {
    editor.enterMode(buffer, "markdown-view-mode")
  }, "Enter read-oriented Markdown view mode with markup hiding.")

  editor.command("gfm-view-mode", ({ editor, buffer }) => {
    editor.enterMode(buffer, "gfm-view-mode")
  }, "Enter read-oriented GFM view mode with markup hiding.")

  editor.command("markdown-export", async ({ editor, buffer }) => {
    try {
      const outputPath = await markdownExportBuffer(buffer, deps)
      editor.message(`Wrote ${outputPath}`)
    } catch (error) {
      editor.message((error as Error).message)
    }
  }, "Export the current Markdown buffer to an HTML file.")

  editor.command("markdown-preview", async ({ editor, buffer }) => {
    try {
      const outputPath = await markdownExportBuffer(buffer, deps, markdownPreviewPath(buffer, deps))
      markdownOpenExternal(pathToFileURL(outputPath).href, deps, true)
      editor.message(`Previewing ${outputPath}`)
    } catch (error) {
      editor.message((error as Error).message)
    }
  }, "Export the current Markdown buffer to a temporary HTML file and open it.")

  editor.command("markdown-toggle-inline-images", ({ editor, prefixArgument }) => {
    const current = getCustom<boolean>("markdown-display-inline-images") ?? true
    const next = prefixArgument == null ? !current : prefixArgument > 0
    setCustom("markdown-display-inline-images", next)
    editor.message(`markdown-mode inline images ${next ? "enabled" : "disabled"}`)
    void editor.changed("markdown-toggle-inline-images")
  }, "Toggle inline image display (`markdown-display-inline-images`).")

  editor.command("markdown-toggle-math", ({ editor, buffer, prefixArgument }) => {
    const current = markdownMathEnabled(buffer)
    const next = prefixArgument == null ? !current : prefixArgument > 0
    buffer.locals.set(MARKDOWN_ENABLE_MATH, next)
    editor.message(`markdown-mode math ${next ? "enabled" : "disabled"}`)
    void editor.changed("markdown-toggle-math")
  }, "Toggle LaTeX math fontification and inline rendering (`markdown-enable-math`).")

  editor.command("markdown-live-preview-mode", async ({ editor, buffer, prefixArgument }) => {
    const current = buffer.locals.get(LIVE_PREVIEW_LOCAL) === true
    const next = prefixArgument == null ? !current : prefixArgument > 0
    buffer.locals.set(LIVE_PREVIEW_LOCAL, next)
    if (next) {
      try {
        const outputPath = await markdownExportBuffer(buffer, deps, markdownPreviewPath(buffer, deps))
        buffer.locals.set(LIVE_PREVIEW_PATH_LOCAL, outputPath)
        markdownOpenExternal(pathToFileURL(outputPath).href, deps, true)
      } catch (error) {
        editor.message((error as Error).message)
        return
      }
    }
    editor.message(`markdown-live-preview-mode ${next ? "enabled" : "disabled"}`)
  }, "Re-export the buffer to its HTML preview on every save while enabled.")

  editor.command("markdown-open", ({ editor, buffer }) => {
    if (!buffer.path) {
      editor.message("Buffer is not visiting a file")
      return
    }
    const command = getCustom<string>("markdown-open-command") ?? ""
    if (!command.trim()) {
      editor.message("markdown-open-command is empty")
      return
    }
    try {
      const spawn = deps.spawn ?? spawnProcess
      spawn({ cmd: ["sh", "-c", `${command} "$1"`, "markdown-open", buffer.path], cwd: buffer.directory() })
      editor.message(`Opened ${buffer.path}`)
    } catch (error) {
      editor.message((error as Error).message)
    }
  }, "Run `markdown-open-command` on the current buffer file.")

  editor.command("markdown-check-refs", ({ editor, buffer }) => {
    const labels = markdownUndefinedReferenceLabels(buffer.text)
    if (!labels.length) {
      editor.message("No undefined reference labels")
      return
    }
    const text = labels.map(label => `Undefined reference: [${label}]`).join("\n") + "\n"
    editor.scratch("*Markdown Reference Check*", text, "text")
    editor.message(`${labels.length} undefined reference label${labels.length === 1 ? "" : "s"}`)
  }, "List undefined Markdown reference-link labels.")

  editor.command("markdown-toc-generate-toc", ({ editor, buffer }) => {
    buffer.insert(markdownTocText(buffer.text))
    editor.message("Inserted markdown TOC")
  }, "Insert a markdown-toc table of contents at point.")

  editor.command("markdown-toc-refresh-toc", ({ editor, buffer }) => {
    const range = markdownTocBlockRange(buffer.text)
    if (!range) {
      editor.message("No markdown TOC found")
      return
    }
    buffer.replaceRange(range.start, range.end, markdownTocText(buffer.text))
    buffer.point = range.start
    editor.message("Refreshed markdown TOC")
  }, "Refresh an existing markdown-toc table of contents.")

  editor.command("markdown-narrow-to-subtree", ({ editor }) => {
    editor.message("Narrowing is not supported")
  }, "Narrow to the current Markdown subtree.")

  editor.command("markdown-outdent-or-delete", ({ buffer }) => {
    if (buffer.deleteActiveRegion()) return
    const line = buffer.lineBoundsAt()
    const content = line.text.replace(/^\s*/, "")
    if (content.length === 0 && line.text.length > 0) {
      markdownOutdentLine(buffer)
      return
    }
    if (buffer.point > 0) buffer.deleteBackward()
  }, "Outdent when only whitespace precedes point, else delete backward.")

  editor.command("markdown-indent-region", ({ buffer }) => {
    const region = regionBounds(buffer)
    indentRegion(buffer, region.start, region.end, TAB_WIDTH)
  }, "Indent the active region.")

  editor.command("markdown-outdent-region", ({ buffer }) => {
    const region = regionBounds(buffer)
    indentRegion(buffer, region.start, region.end, -TAB_WIDTH)
  }, "Outdent the active region.")

  editor.command("markdown-insert-link", async ({ buffer, editor }) => {
    const url = await editor.prompt("URL or [reference]: ", "", "markdown-url")
    if (!url) return
    const region = activeRegion(buffer)
    if (region) {
      const text = buffer.text.slice(region.start, region.end)
      insertMarkdownLink(buffer, region.start, region.end, text, url)
      buffer.clearMark()
      editor.message("Inserted link")
      return
    }
    const text = await editor.prompt("Link text: ", "", "markdown-link-text")
    if (text == null) return
    insertMarkdownLink(buffer, buffer.point, buffer.point, text || url, url)
    editor.message("Inserted link")
  }, "Insert a Markdown inline link.")

  editor.command("markdown-insert-footnote", ({ buffer, editor }) => {
    const label = nextFootnoteNumber(buffer.text)
    const marker = `[^${label}]`
    const markerStart = buffer.point
    buffer.insert(marker)
    const defPoint = appendFootnoteDefinition(buffer, label)
    buffer.locals.set(MARKDOWN_FOOTNOTE_RETURN_POINT, markerStart)
    buffer.point = defPoint
    editor.message("Inserted footnote")
  }, "Insert a Markdown footnote marker and definition.")

  editor.command("markdown-footnote-goto-text", ({ buffer, editor }) => {
    const footnote = footnoteMarkerAtPoint(buffer.text, buffer.point)
    if (!footnote) { editor.message("No footnote at point"); return }
    const def = findFootnoteDefinition(buffer.text, footnote.label)
    if (!def) { editor.message("No footnote definition"); return }
    buffer.locals.set(MARKDOWN_FOOTNOTE_RETURN_POINT, footnote.start)
    buffer.point = def.textStart
  }, "Jump from a Markdown footnote marker to its definition text.")

  editor.command("markdown-footnote-return", ({ buffer, editor }) => {
    const def = footnoteDefinitionAtPoint(buffer.text, buffer.point)
    if (def) {
      const marker = findFootnoteMarker(buffer.text, def.label)
      if (!marker) { editor.message("No footnote marker"); return }
      buffer.point = marker.start
      return
    }
    const saved = buffer.locals.get(MARKDOWN_FOOTNOTE_RETURN_POINT)
    if (typeof saved === "number") {
      buffer.point = Math.max(0, Math.min(saved, buffer.text.length))
      return
    }
    editor.message("No footnote return point")
  }, "Return from a Markdown footnote definition to its marker.")

  editor.command("markdown-insert-reference-link-dwim", async ({ buffer, editor }) => {
    const text = await editor.prompt("Link text: ", "", "markdown-link-text")
    if (text == null) return
    const label = await editor.prompt("Label: ", text, "markdown-reference-label")
    if (label == null) return
    const url = await editor.prompt("URL: ", "", "markdown-url")
    if (!url) return
    insertMarkdownReferenceLink(buffer, text, label || text, url)
    editor.message("Inserted reference link")
  }, "Insert a Markdown reference link and definition.")

  editor.command("markdown-table-align", ({ buffer, editor }) => {
    const result = markdownTableAlign(buffer)
    editor.message(result.message)
  }, "Align the pipe table at point.")

  editor.command("markdown-table-forward-cell", ({ buffer, editor }) => {
    const result = markdownTableForwardCell(buffer)
    editor.message(result.message)
  }, "Move forward one Markdown table cell, inserting a row at end.")

  editor.command("markdown-table-backward-cell", ({ buffer, editor }) => {
    const result = markdownTableBackwardCell(buffer)
    editor.message(result.message)
  }, "Move backward one Markdown table cell.")

  editor.command("markdown-insert-table", async ({ buffer, editor }) => {
    const rowsRaw = await editor.prompt("Rows: ", "2", "markdown-table-rows")
    if (rowsRaw == null) return
    const colsRaw = await editor.prompt("Columns: ", "2", "markdown-table-columns")
    if (colsRaw == null) return
    const rows = Number.parseInt(rowsRaw, 10)
    const columns = Number.parseInt(colsRaw, 10)
    if (!Number.isFinite(rows) || !Number.isFinite(columns) || rows < 1 || columns < 1) {
      editor.message("Invalid table size")
      return
    }
    const result = markdownInsertTable(buffer, rows, columns)
    editor.message(result.message)
  }, "Insert a GFM pipe table.")

  editor.command("markdown-table-insert-row", ({ buffer, editor }) => {
    const result = markdownTableInsertRow(buffer)
    editor.message(result.message)
  }, "Insert a table row above the current row.")

  editor.command("markdown-table-delete-row", ({ buffer, editor }) => {
    const result = markdownTableDeleteRow(buffer)
    editor.message(result.message)
  }, "Delete the current table row.")

  editor.command("markdown-table-insert-column", ({ buffer, editor }) => {
    const result = markdownTableInsertColumn(buffer)
    editor.message(result.message)
  }, "Insert a table column to the left.")

  editor.command("markdown-table-delete-column", ({ buffer, editor }) => {
    const result = markdownTableDeleteColumn(buffer)
    editor.message(result.message)
  }, "Delete the current table column.")

  editor.command("markdown-table-move-row-up", ({ buffer, editor }) => {
    const result = markdownTableMoveRow(buffer, -1)
    editor.message(result.message)
  }, "Move the current table row up.")

  editor.command("markdown-table-move-row-down", ({ buffer, editor }) => {
    const result = markdownTableMoveRow(buffer, 1)
    editor.message(result.message)
  }, "Move the current table row down.")

  editor.command("markdown-table-move-column-left", ({ buffer, editor }) => {
    const result = markdownTableMoveColumn(buffer, -1)
    editor.message(result.message)
  }, "Move the current table column left.")

  editor.command("markdown-table-move-column-right", ({ buffer, editor }) => {
    const result = markdownTableMoveColumn(buffer, 1)
    editor.message(result.message)
  }, "Move the current table column right.")

  editor.command("markdown-insert-bold", ({ buffer, editor }) => {
    wrapOrInsert(buffer, "**", "**", "text")
    editor.message("Inserted bold")
  }, "Insert bold markup.")

  editor.command("markdown-insert-italic", ({ buffer, editor }) => {
    wrapOrInsert(buffer, "*", "*", "text")
    editor.message("Inserted italic")
  }, "Insert italic markup.")

  editor.command("markdown-insert-code", ({ buffer, editor }) => {
    wrapOrInsert(buffer, "`", "`", "code")
    editor.message("Inserted inline code")
  }, "Insert inline code markup.")

  editor.command("markdown-insert-gfm-code-block", async ({ buffer, editor, args }) => {
    const language = await readGfmCodeBlockLanguage(editor, buffer, args)
    if (language == null) return
    insertGfmCodeBlock(buffer, language)
    editor.message("Inserted GFM code block")
  }, "Insert a fenced GFM code block.")

  editor.command("markdown-edit-code-block", ({ buffer, editor }) => {
    if (buffer.locals.has(EDIT_INDIRECT_KEY)) {
      finishEditIndirect(editor, buffer, true)
      return
    }
    const block = markdownCodeBlockAtPoint(buffer.text, buffer.point)
    if (!block) {
      editor.message("No code block at point")
      return
    }
    const body = buffer.text.slice(block.bodyStart, block.bodyEnd)
    const mode = markdownGetLangMode(block.lang) ?? "text"
    const edit = new BufferModel({ name: `*edit code block: ${block.lang ?? "code"}*`, text: body, kind: "scratch", mode })
    editor.addBuffer(edit)
    editor.enterMode(edit, mode)
    attachEditIndirect(edit, buffer, block.bodyStart, block.bodyEnd)
    editor.displayBufferInOtherWindow(edit.id, { select: true })
    editor.message("Edit, then C-c ' or C-c C-c to commit, C-c C-k to abort")
  }, "Edit the fenced code block at point in a language-mode buffer (commit from the edit buffer).")

  editor.command("edit-indirect-commit", ({ buffer, editor }) => {
    finishEditIndirect(editor, buffer, true)
  }, "Commit the edit-indirect buffer back to its source code block.")

  editor.command("edit-indirect-abort", ({ buffer, editor }) => {
    finishEditIndirect(editor, buffer, false)
  }, "Abort the edit-indirect buffer, discarding changes.")

  editor.command("markdown-insert-blockquote", ({ buffer, editor }) => {
    const line = buffer.lineBoundsAt()
    const content = line.text.replace(/^\s*/, "")
    buffer.replaceRange(line.start, line.end, `> ${content}`)
    editor.message("Inserted blockquote")
  }, "Prefix the current line with a blockquote marker.")

  editor.command("markdown-insert-list-item", ({ buffer, editor, prefixArgument }) => {
    insertMarkdownListItem(buffer, prefixArgument)
    editor.message("Inserted list item")
  }, "Start a new list item on the next line.")

  editor.command("markdown-insert-gfm-checkbox", ({ buffer, editor }) => {
    const result = insertMarkdownCheckbox(buffer)
    editor.message(result.message)
  }, "Insert a GFM task list checkbox.")

  editor.command("markdown-toggle-gfm-checkbox", ({ buffer, editor }) => {
    const result = markdownToggleCheckbox(buffer, buffer.point)
    editor.message(result.message)
  }, "Toggle the GFM task list checkbox at point.")

  editor.command("markdown-cycle-task", ({ buffer }) => {
    markdownCycleTask(buffer, 1)
  }, "Cycle the task state of the line or region: bullet, [ ], [/], [x].")

  editor.command("markdown-cycle-task-backward", ({ buffer }) => {
    markdownCycleTask(buffer, -1)
  }, "Cycle the task state of the line or region backward.")

  editor.command("markdown-cleanup-list-numbers", ({ buffer, editor }) => {
    const result = markdownCleanupListNumbers(buffer)
    editor.message(result.message)
  }, "Renumber ordered Markdown lists in the buffer.")

  editor.command("markdown-insert-hr", ({ buffer, editor }) => {
    const line = buffer.lineBoundsAt()
    const hr = `${"-".repeat(5)}\n`
    if (line.text.trim()) buffer.insert(`\n${hr}`)
    else buffer.replaceRange(line.start, line.end, hr)
    editor.message("Inserted horizontal rule")
  }, "Insert a horizontal rule.")

  for (let level = 1; level <= 6; level++) {
    const name = `markdown-insert-header-atx-${level}`
    editor.command(name, ({ buffer, editor }) => {
      insertAtxHeader(buffer, level)
      editor.message(`Inserted ATX header level ${level}`)
    }, `Insert a level-${level} ATX header.`)
  }

  editor.command("markdown-insert-header-setext-1", ({ buffer, editor }) => {
    insertSetextHeader(buffer, 1)
    editor.message("Inserted setext level-1 header")
  }, "Insert a level-1 setext header.")

  editor.command("markdown-insert-header-setext-2", ({ buffer, editor }) => {
    insertSetextHeader(buffer, 2)
    editor.message("Inserted setext level-2 header")
  }, "Insert a level-2 setext header.")

  editor.command("markdown-insert-header-dwim", ({ buffer, editor }) => {
    const line = buffer.lineBoundsAt()
    if (/^#{1,6}\s/.test(line.text.trim())) changeHeaderLevel(buffer, 1)
    else insertAtxHeader(buffer, 1)
    editor.message("Inserted or demoted header")
  }, "Insert or demote an ATX header at point.")

  editor.command("markdown-promote", ({ buffer, editor }) => {
    const result = markdownInTable(buffer) ? markdownTableMoveColumn(buffer, -1) : markdownPromoteOrDemote(buffer, -1)
    editor.message(result.message)
  }, "Promote the heading or list item at point.")

  editor.command("markdown-demote", ({ buffer, editor }) => {
    const result = markdownInTable(buffer) ? markdownTableMoveColumn(buffer, 1) : markdownPromoteOrDemote(buffer, 1)
    editor.message(result.message)
  }, "Demote the heading or list item at point.")

  editor.command("markdown-promote-list-item", ({ buffer, editor }) => {
    const result = markdownPromoteOrDemoteListItem(buffer, -1)
    editor.message(result.message)
  }, "Promote the Markdown list item at point.")

  editor.command("markdown-demote-list-item", ({ buffer, editor }) => {
    const result = markdownPromoteOrDemoteListItem(buffer, 1)
    editor.message(result.message)
  }, "Demote the Markdown list item at point.")

  editor.command("markdown-promote-subtree", ({ buffer, editor }) => {
    const result = markdownPromoteOrDemoteSubtree(buffer, -1)
    editor.message(result.message)
  }, "Promote the current heading subtree.")

  editor.command("markdown-demote-subtree", ({ buffer, editor }) => {
    const result = markdownPromoteOrDemoteSubtree(buffer, 1)
    editor.message(result.message)
  }, "Demote the current heading subtree.")

  editor.command("markdown-move-subtree-up", ({ buffer, editor }) => {
    const result = markdownMoveSubtree(buffer, -1)
    editor.message(result.message)
  }, "Move the current heading subtree before its previous sibling.")

  editor.command("markdown-move-subtree-down", ({ buffer, editor }) => {
    const result = markdownMoveSubtree(buffer, 1)
    editor.message(result.message)
  }, "Move the current heading subtree after its next sibling.")

  editor.command("markdown-move-list-item-up", ({ buffer, editor }) => {
    const result = markdownMoveListItem(buffer, -1)
    editor.message(result.message)
  }, "Move the current Markdown list item before its previous sibling.")

  editor.command("markdown-move-list-item-down", ({ buffer, editor }) => {
    const result = markdownMoveListItem(buffer, 1)
    editor.message(result.message)
  }, "Move the current Markdown list item after its next sibling.")

  editor.command("markdown-move-up", ({ buffer, editor }) => {
    const heading = markdownHeadingAtPointIncludingSetextUnderline(buffer.text, buffer.point)
    const result = markdownInTable(buffer) ? markdownTableMoveRow(buffer, -1) : heading ? markdownMoveSubtree(buffer, -1) : markdownMoveListItem(buffer, -1)
    editor.message(result.message)
  }, "Move the current heading subtree or list item up.")

  editor.command("markdown-move-down", ({ buffer, editor }) => {
    const heading = markdownHeadingAtPointIncludingSetextUnderline(buffer.text, buffer.point)
    const result = markdownInTable(buffer) ? markdownTableMoveRow(buffer, 1) : heading ? markdownMoveSubtree(buffer, 1) : markdownMoveListItem(buffer, 1)
    editor.message(result.message)
  }, "Move the current heading subtree or list item down.")

  editor.command("markdown-insert-strike-through", ({ buffer, editor }) => {
    wrapOrInsert(buffer, "~~", "~~", "text")
    editor.message("Inserted strike-through")
  }, "Insert GFM strike-through markup.")

  editor.command("markdown-kill-thing-at-point", ({ buffer, editor }) => {
    const line = buffer.lineBoundsAt()
    const match = line.text.match(/^(\s*)(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/)
    if (match) {
      const end = line.start + (match[0]?.length ?? 0)
      buffer.deleteRange(line.start, end)
      editor.message("Killed markup")
      return
    }
    editor.message("Nothing to kill at point")
  }, "Kill markup prefix at beginning of line.")

  editor.command("markdown-follow-thing-at-point", async ({ buffer, editor, prefixArgument }) => {
    const link = linkAtPoint(buffer.text, buffer.point)
    if (!link) { editor.message("No link at point"); return }
    if (link.kind === "wiki") {
      await markdownFollowWikiLink(editor, buffer, link, deps, prefixArgument != null)
      return
    }
    if (link.kind === "reference") {
      if (link.definitionStart == null) { editor.message("No reference definition"); return }
      buffer.point = link.definitionStart
      editor.message(`Followed [${link.label}]`)
      return
    }
    const url = link.url
    if (!url) { editor.message("No link at point"); return }
    markdownOpenExternal(url, deps)
    editor.message(`Followed ${url}`)
  }, "Follow link at point.")

  editor.command("markdown-follow-wiki-link-at-point", async ({ buffer, editor, prefixArgument }) => {
    const link = linkAtPoint(buffer.text, buffer.point)
    if (link?.kind !== "wiki") { editor.message("Point is not at a Wiki Link"); return }
    await markdownFollowWikiLink(editor, buffer, link, deps, prefixArgument != null)
  }, "Find Wiki Link at point. With prefix argument, open the file in other window.")

  editor.command("markdown-do", async ({ buffer, editor }) => {
    const checkbox = markdownToggleCheckbox(buffer, buffer.point)
    if (checkbox.changed) {
      editor.message(checkbox.message)
      return
    }
    if (markdownInTable(buffer)) {
      const result = markdownTableAlign(buffer)
      editor.message(result.message)
      return
    }
    const link = linkAtPoint(buffer.text, buffer.point)
    if (link) {
      if (link.kind === "wiki") {
        await markdownFollowWikiLink(editor, buffer, link, deps)
        return
      }
      if (link.kind === "reference") {
        if (link.definitionStart == null) { editor.message("No reference definition"); return }
        buffer.point = link.definitionStart
        editor.message(`Followed [${link.label}]`)
        return
      }
      if (!link.url) { editor.message("No link at point"); return }
      markdownOpenExternal(link.url, deps)
      editor.message(`Followed ${link.url}`)
      return
    }
    editor.message("Nothing to do at point")
  }, "Do what is sensible at point in Markdown.")

  editor.command("markdown-next-link", ({ buffer, editor }) => {
    const next = findLink(buffer.text, buffer.point, 1)
    if (next == null) { editor.message("No next link"); return }
    buffer.point = next
  }, "Move to next Markdown link.")

  editor.command("markdown-previous-link", ({ buffer, editor }) => {
    const prev = findLink(buffer.text, buffer.point, -1)
    if (prev == null) { editor.message("No previous link"); return }
    buffer.point = prev
  }, "Move to previous Markdown link.")

  editor.command("markdown-beginning-of-line", ({ buffer }) => {
    const line = buffer.lineBoundsAt()
    const text = line.text
    const contentStart = text.match(/^\s*/)?.[0].length ?? 0
    // A task item's text starts after its `[ ]` box, not after the bullet. The
    // GUI hides the indent and the bullet, so a stop before the box drew at the
    // same place as column 0, and the second C-a looked like it did nothing.
    const marker = text.slice(contentStart).match(/^(?:#{1,6}\s+|>\s*|(?:[-*+]|\d+[.)])\s+(?:\[[ xX/]\](?:\s+|$))?)/)?.[0].length ?? 0
    const target = line.start + contentStart + marker
    buffer.point = buffer.point <= target ? line.start : target
  }, "Move to meaningful beginning of line in Markdown context.")

  editor.command("markdown-end-of-line", ({ buffer }) => {
    const line = buffer.lineBoundsAt()
    buffer.point = line.end
  }, "Move to end of line.")

  editor.command("markdown-forward-paragraph", ({ buffer }) => {
    buffer.point = findParagraphBoundary(buffer.text, buffer.point, 1)
  }, "Move forward to the next paragraph boundary.")

  editor.command("markdown-backward-paragraph", ({ buffer }) => {
    buffer.point = findParagraphBoundary(buffer.text, buffer.point, -1)
  }, "Move backward to the previous paragraph boundary.")

  editor.command("markdown-outline-next", ({ buffer }) => {
    buffer.point = findHeading(buffer.text, buffer.point, 1, false)
  }, "Move to the next heading.")

  editor.command("markdown-outline-previous", ({ buffer }) => {
    buffer.point = findHeading(buffer.text, buffer.point, -1, false)
  }, "Move to the previous heading.")

  editor.command("markdown-outline-next-same-level", ({ buffer }) => {
    const level = headingLevelAt(buffer.text, buffer.point)
    buffer.point = findHeading(buffer.text, buffer.point, 1, true, level)
  }, "Move to the next heading at the same level.")

  editor.command("markdown-outline-previous-same-level", ({ buffer }) => {
    const level = headingLevelAt(buffer.text, buffer.point)
    buffer.point = findHeading(buffer.text, buffer.point, -1, true, level)
  }, "Move to the previous heading at the same level.")

  editor.command("markdown-outline-up", ({ buffer }) => {
    const level = headingLevelAt(buffer.text, buffer.point)
    if (level <= 1) return
    buffer.point = findHeading(buffer.text, buffer.point, -1, true, level - 1)
  }, "Move to the parent heading.")

  editor.command("markdown-mode", ({ editor, buffer }) => editor.enterMode(buffer, "markdown"),
    "Major mode for editing Markdown files.")

  editor.command("gfm-mode", ({ editor, buffer }) => editor.enterMode(buffer, "gfm"),
    "Major mode for editing GitHub Flavored Markdown files.")
}

function isPluginContext(value: MarkdownDeps | PluginContext | undefined): value is PluginContext {
  return typeof value === "object" && value !== null && "advice" in value && "command" in value
}

/**
 * Save modified markdown buffers to their visited files once input stops for
 * `markdown-auto-save-idle-seconds`. The timer and hook go through `ctx`, so a
 * reload replaces them instead of adding a second copy.
 */
function installMarkdownIdleAutoSave(editor: Editor, ctx: PluginContext): void {
  let lastInput = Date.now()
  ctx.hook("post-command-hook", () => { lastInput = Date.now() })
  const timer = setInterval(() => {
    const seconds = getCustom<number>("markdown-auto-save-idle-seconds") ?? 1
    if (seconds <= 0 || Date.now() - lastInput < seconds * 1000) return
    if (editor.minibuffer) return
    for (const buffer of editor.buffers.values()) {
      if (!buffer.dirty || !buffer.path) continue
      if (buffer.mode !== "markdown" && buffer.mode !== "gfm") continue
      // Silent on failure: an idle save must never interrupt typing. C-x C-s still reports.
      // Redraw after the save so the mode line drops the `*`, as Emacs does.
      void buffer.save(saveContextOptions())
        .then(() => editor.changed("markdown-auto-save"))
        .catch(() => {})
    }
  // Poll fast so the save fires close to the idle threshold, like an Emacs
  // `run-with-idle-timer`. A 500ms poll let a 1s setting wait up to 1.5s and
  // miss short pauses between keys.
  }, 100)
  ;(timer as { unref?: () => void }).unref?.()
  ctx.onDispose(() => clearInterval(timer))
}

export function install(editor: Editor, ctx: PluginContext): void
export function install(editor: Editor, deps?: MarkdownDeps, ctx?: PluginContext): void
export function install(editor: Editor, depsOrCtx: MarkdownDeps | PluginContext = {}, maybeCtx?: PluginContext): void {
  const deps = isPluginContext(depsOrCtx) ? {} : depsOrCtx
  const ctx = isPluginContext(depsOrCtx) ? depsOrCtx : maybeCtx ?? createPluginContext(editor)
  registerTreeSitterGrammars()
  installMarkdownCommands(editor, deps)
  // Global so C-c ' also commits from the edit buffer, whose major mode is
  // the block's language and has no markdown keymap.
  editor.key("C-c '", "markdown-edit-code-block")

  if (gfmBackquoteAdviceId === undefined || getTrackedAdvice(gfmBackquoteAdviceId) === undefined) {
    gfmBackquoteAdviceId = ctx.advice("self-insert-command", {
      after: ({ editor, buffer, args, keyEvent }) => maybeInsertElectricGfmCodeBlock(editor, buffer, args, keyEvent),
    })
    ctx.onDispose(() => { gfmBackquoteAdviceId = undefined })
  }
  installMarkdownIdleAutoSave(editor, ctx)
  // A GUI image paste saves the image (by the Obsidian vault's attachment
  // rule, when there is one) and inserts its embed.
  ctx.onDispose(yankMediaHandler("markdown", /^image\//, markdownYankImage))

  // Headers are bold as well as scaled: at 1.0-1.2x, scale alone does not read
  // as a heading in a proportional font.
  // H1 is bold (700); lower levels are semi-bold (600), so size carries the
  // hierarchy. Terminals only have `bold`, which stays set on every level.
  for (const [name] of MARKDOWN_HEADER_FACES) {
    defface(name, name.endsWith("-1") ? { bold: true } : { bold: true, weight: "semi-bold" }, "Markdown ATX/setext header face.")
  }
  defface("markdown-metadata-key-face", { inherit: ["comment"], italic: false }, "Markdown front matter key.")
  defface("markdown-metadata-value-face", {}, "Markdown front matter value.")
  // Code and tables in a GUI text column: fixed-pitch, a step smaller, as in
  // Obsidian and Notion. Only the display layer's pixel path applies these.
  defface("markdown-code-face", { family: FIXED_PITCH_FAMILY, heightScale: 0.88 }, "Markdown code block and inline code font.")
  defface("markdown-table-face", { family: FIXED_PITCH_FAMILY, heightScale: 0.88 }, "Markdown table font.")
  defface("markdown-emphasis", { italic: true }, "Markdown italic emphasis.")
  defface("markdown-strong", { bold: true }, "Markdown bold emphasis.")
  defface("markdown-link", { underline: true }, "Markdown link face.")
  // Markup delimiters (`#`, `*`, `-`, backticks) are scaffolding, not content.
  // They used to inherit `keyword`, which paints them the same loud colour as a
  // language keyword and makes prose read as syntax. Dimming them instead lets
  // the text carry the emphasis -- the same choice markdown-mode's
  // `markdown-markup-face` makes.
  defface("markdown-markup", { inherit: ["comment"], italic: false }, "Markdown markup delimiter face.")
  defface("markdown-strikethrough", { strikeThrough: true }, "GFM strikethrough text face.")
  defface("markdown-highlighting-face", { bg: "#5a4f00", fg: "#fff6bf" }, "Markdown ==highlighted== text face.")
  defface("markdown-inline-code", { inherit: ["string"] }, "Markdown inline `code` span.")
  defface("markdown-math-face", { inherit: ["string"] }, "Markdown LaTeX math face.")
  defface("markdown-blockquote", { inherit: ["comment"], italic: true }, "Markdown blockquote body.")
  const keymap = new Keymap("markdown-map")
  bindMarkdownModeMap(keymap)

  defineMode({
    name: "markdown",
    parent: "text",
    commentStart: "<!--",
    keymap,
    indentLine: markdownIndentLine,
    fontLock: markdownFontLock,
    displayFilter: markdownDisplayFilter,
    mouseClick: (buffer, point) => markdownMouseClick(editor, buffer, point, deps),
    onEnter: applyMarkdownFaceRemap,
  })

  const gfmKeymap = new Keymap("gfm-map")
  gfmKeymap.bind("C-c C-s d", "markdown-insert-strike-through")
  gfmKeymap.bind("C-c C-s C", "markdown-insert-gfm-code-block")
  defineMode({
    name: "gfm",
    parent: "markdown",
    keymap: gfmKeymap,
    fontLock: markdownFontLock,
    onEnter: applyGfmFaceRemap,
  })

  defineMode({
    name: "markdown-view-mode",
    parent: "markdown",
    onEnter: applyMarkdownViewModeEnter,
  })

  defineMode({
    name: "gfm-view-mode",
    parent: "gfm",
    onEnter: applyGfmViewModeEnter,
  })

  addHook("after-save-hook", async ({ buffer }) => {
    if (buffer.locals.get(LIVE_PREVIEW_LOCAL) !== true) return
    const target = buffer.locals.get(LIVE_PREVIEW_PATH_LOCAL) as string | undefined
    try {
      await markdownExportBuffer(buffer, deps, target ?? markdownPreviewPath(buffer, deps))
    } catch { /* preview refresh is best-effort; the export command reports errors */ }
  })

  addHook("find-file-hook", ({ buffer }) => {
    if (!buffer.path) return
    const mode = /\.md$/i.test(buffer.path) && /README\.md$/i.test(buffer.path) ? "gfm"
      : /\.(?:md|markdown|mkd|mdown|mkdn|mdwn)$/i.test(buffer.path) ? "markdown"
      : null
    if (mode) enterMode(buffer, mode)
  })
}

function wrapOrInsert(buffer: BufferModel, open: string, close: string, placeholder: string): void {
  const region = activeRegion(buffer)
  if (region) {
    const text = buffer.text.slice(region.start, region.end)
    buffer.replaceRange(region.start, region.end, `${open}${text}${close}`)
    buffer.point = region.end + open.length + close.length
    buffer.clearMark()
    return
  }
  buffer.insert(`${open}${placeholder}${close}`)
  buffer.point -= close.length + placeholder.length
}

function insertMarkdownLink(buffer: BufferModel, start: number, end: number, text: string, url: string): void {
  const link = `[${text}](${url})`
  buffer.replaceRange(start, end, link)
  buffer.point = start + link.length
}

function insertMarkdownReferenceLink(buffer: BufferModel, text: string, label: string, url: string): void {
  const insertPoint = buffer.point
  const link = `[${text}][${label}]`
  buffer.replaceRange(insertPoint, insertPoint, link)
  buffer.point = insertPoint + link.length
  if (findReferenceDefinition(buffer.text, label)) return

  const def = `[${label}]: ${url}`
  const paragraphEnd = findCurrentParagraphEnd(buffer.text, insertPoint)
  const insertion = paragraphEnd >= buffer.text.length
    ? `${appendBlockSeparator(buffer.text)}${def}`
    : `\n\n${def}`
  buffer.replaceRange(paragraphEnd, paragraphEnd, insertion)
  buffer.point = insertPoint + link.length
}

function appendFootnoteDefinition(buffer: BufferModel, label: string): number {
  const insertion = `${appendBlockSeparator(buffer.text)}[^${label}]: `
  const at = buffer.text.length
  buffer.replaceRange(at, at, insertion)
  return at + insertion.length
}

function appendBlockSeparator(text: string): string {
  if (!text) return ""
  if (text.endsWith("\n\n")) return ""
  if (text.endsWith("\n")) return "\n"
  return "\n\n"
}

function markdownListPrefix(lineText: string): { indent: string; marker: string; orderedLine: number | null } | null {
  const checkbox = /^(\s*)([-*+]|\d+[.)])(\s+)\[[ xX/]\]\s*/.exec(lineText)
  if (checkbox) {
    return { indent: checkbox[1] ?? "", marker: `${checkbox[2]}${checkbox[3]}[ ] `, orderedLine: null }
  }
  const ordered = /^(\s*)(\d+)([.)])(\s+)/.exec(lineText)
  if (ordered) {
    return {
      indent: ordered[1] ?? "",
      marker: `${Number(ordered[2]) + 1}${ordered[3]}${ordered[4]}`,
      orderedLine: Number(ordered[2]) + 1,
    }
  }
  const unordered = /^(\s*)([-*+])(\s+)/.exec(lineText)
  if (unordered) return { indent: unordered[1] ?? "", marker: `${unordered[2]}${unordered[3]}`, orderedLine: null }
  return null
}

function markdownAdjustedIndent(indent: string, prefixArgument: number | null | undefined): string {
  if (prefixArgument === 4) return indent.slice(0, Math.max(0, indent.length - TAB_WIDTH))
  if (prefixArgument === 16) return `${indent}${" ".repeat(TAB_WIDTH)}`
  return indent
}

function markdownEmptyListItem(lineText: string): boolean {
  const match = lineText.match(/^(\s*)([-*+]|\d+[.)])\s+(?:\[[ xX/]\]\s*)?(.*)$/)
  return !!match && (match[3] ?? "").trim() === ""
}

function markdownNonEmptyListItem(lineText: string): boolean {
  const match = lineText.match(/^(\s*)([-*+]|\d+[.)])\s+(?:\[[ xX/]\]\s*)?(.*)$/)
  return !!match && (match[3] ?? "").trim() !== ""
}

function insertMarkdownListItem(buffer: BufferModel, prefixArgument?: number | null, splitAtPoint = false): void {
  const line = buffer.lineBoundsAt()
  const current = markdownListPrefix(line.text)
  const fallbackIndent = line.text.match(/^\s*/)?.[0] ?? ""
  const indent = markdownAdjustedIndent(current?.indent ?? fallbackIndent, prefixArgument)
  const marker = current?.marker ?? "- "
  // RET with point inside the item text splits the item there, as `newline`
  // at point does: the text after point moves to the new item. RET at the
  // start of the text pushes the whole text down and leaves an empty item.
  // M-RET still adds an empty item after the line.
  const markerEnd = line.start + (line.text.match(LIST_RE)?.[0].length ?? 0)
  const split = splitAtPoint && line.text.trim() !== "" && buffer.point >= markerEnd && buffer.point < line.end
  let insertPoint = line.text.trim() && !split ? line.end : buffer.point
  if (split) {
    // Drop the spaces around the split, as `newline` + list markup would.
    let headStart = insertPoint
    let tailEnd = insertPoint
    while (headStart > markerEnd && /[ \t]/.test(buffer.text[headStart - 1]!)) headStart--
    while (tailEnd < line.end && /[ \t]/.test(buffer.text[tailEnd]!)) tailEnd++
    buffer.replaceRange(headStart, tailEnd, "")
    insertPoint = headStart
  }
  const insertion = line.text.trim() ? `\n${indent}${marker}` : `${indent}${marker}`
  buffer.replaceRange(insertPoint, insertPoint, insertion)
  buffer.point = insertPoint + insertion.length
  if (current?.orderedLine != null) {
    const insertedLine = buffer.text.slice(0, insertPoint).split("\n").length - (line.text.trim() ? 0 : 1)
    renumberOrderedListContainingLine(buffer, insertedLine, indent.length)
  }
}

function insertMarkdownCheckbox(buffer: BufferModel): MarkdownEditResult {
  const line = buffer.lineBoundsAt()
  const checkboxList = /^(\s*)(?:[-*+]|\d+[.)])\s+\[[ xX/]\]\s+/.exec(line.text)
  if (checkboxList) {
    buffer.insert(`\n${checkboxList[1]}- [ ] `)
    return { changed: true, message: "Inserted checkbox" }
  }

  const list = line.text.match(LIST_RE)
  if (list && line.text.slice(list[0]!.length).trim()) {
    const markerEnd = line.start + list[0]!.length
    buffer.replaceRange(markerEnd, markerEnd, "[ ] ")
    buffer.point = markerEnd + "[ ] ".length
    return { changed: true, message: "Inserted checkbox" }
  }
  if (list) {
    buffer.insert(`\n${list[1]}- [ ] `)
    return { changed: true, message: "Inserted checkbox" }
  }

  const indent = line.text.match(/^\s*/)?.[0] ?? ""
  const content = line.text.slice(indent.length)
  if (content.trim()) {
    const replacement = `${indent}- [ ] ${content}`
    buffer.replaceRange(line.start, line.end, replacement)
    buffer.point = line.start + `${indent}- [ ] `.length
    return { changed: true, message: "Inserted checkbox" }
  }

  buffer.replaceRange(line.start, line.end, `${indent}- [ ] `)
  buffer.point = line.start + `${indent}- [ ] `.length
  return { changed: true, message: "Inserted checkbox" }
}

function markdownCleanupListNumbers(buffer: BufferModel): MarkdownEditResult {
  const lines = buffer.text.split("\n")
  const counters = new Map<number, number>()
  const activeIndents = new Set<number>()
  let changed = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const list = line.match(LIST_RE)
    if (list) {
      const indent = list[1]!.length
      for (const active of [...activeIndents]) {
        if (active > indent) activeIndents.delete(active)
      }
      activeIndents.add(indent)
      for (const key of [...counters.keys()]) {
        if (key > indent) counters.delete(key)
      }

      const ordered = line.match(ORDERED_LIST_RE)
      if (!ordered) {
        counters.delete(indent)
        continue
      }

      const next = (counters.get(indent) ?? 0) + 1
      counters.set(indent, next)
      if (Number(ordered[2]) !== next) {
        lines[i] = `${ordered[1]}${next}${ordered[3]}${line.slice(ordered[0]!.length - 1)}`
        changed = true
      }
      continue
    }

    if (!line.trim()) {
      counters.clear()
      activeIndents.clear()
      continue
    }

    const indent = line.match(/^\s*/)?.[0].length ?? 0
    if (![...activeIndents].some(active => indent > active)) {
      counters.clear()
      activeIndents.clear()
    }
  }

  if (!changed) return { changed: false, message: "List numbers already clean" }
  const point = buffer.point
  buffer.replaceRange(0, buffer.text.length, lines.join("\n"))
  buffer.point = Math.min(point, buffer.text.length)
  return { changed: true, message: "Cleaned up list numbers" }
}

/**
 * Find an ordered item at `indent` in the same list as `lineNumber`, searching
 * up (`step` -1) or down (`step` 1). Deeper lines are children and are skipped.
 */
function orderedSiblingLine(lines: string[], lineNumber: number, indent: number, step: -1 | 1): number | null {
  for (let i = lineNumber + step; i >= 0 && i < lines.length; i += step) {
    const line = lines[i]!
    if (!line.trim()) return null
    const list = line.match(LIST_RE)
    const lineIndent = list ? list[1]!.length : line.match(/^\s*/)![0].length
    if (lineIndent < indent || (!list && lineIndent === indent)) return null
    if (list && lineIndent === indent) return ORDERED_LIST_RE.test(line) ? i : null
  }
  return null
}

/**
 * After TAB / S-TAB moves an item, renumber the list it left and the list it
 * joined. An item that becomes the first child starts at 1, as Obsidian does.
 */
function renumberAfterListShift(buffer: BufferModel, lineNumber: number, oldIndent: number, newIndent: number): void {
  if (oldIndent === newIndent) return
  let lines = buffer.text.split("\n")
  const ordered = lines[lineNumber]?.match(ORDERED_LIST_RE)
  if (ordered && orderedSiblingLine(lines, lineNumber, newIndent, -1) == null && ordered[2] !== "1") {
    const point = buffer.point
    const [start] = buffer.lineBounds(lineNumber)
    const numStart = start + ordered[1]!.length
    buffer.replaceRange(numStart, numStart + ordered[2]!.length, "1")
    buffer.point = point > numStart ? point - (ordered[2]!.length - 1) : point
    lines = buffer.text.split("\n")
  }
  for (const step of [-1, 1] as const) {
    const sibling = orderedSiblingLine(lines, lineNumber, oldIndent, step)
    if (sibling != null) renumberOrderedListContainingLine(buffer, sibling, oldIndent)
  }
  if (ordered) renumberOrderedListContainingLine(buffer, lineNumber, newIndent)
}

function renumberOrderedListContainingLine(buffer: BufferModel, lineNumber: number, targetIndent: number): void {
  const lines = buffer.text.split("\n")
  if (!lines[lineNumber]?.match(ORDERED_LIST_RE)) return

  let start = lineNumber
  for (let i = lineNumber - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.trim()) break
    const list = line.match(LIST_RE)
    const indent = list?.[1]?.length
    if (list && indent != null && indent < targetIndent) break
    if (list && indent === targetIndent && !ORDERED_LIST_RE.test(line)) break
    if (!list && (line.match(/^\s*/)?.[0].length ?? 0) <= targetIndent) break
    start = i
  }

  let end = lineNumber
  for (let i = lineNumber + 1; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim()) break
    const list = line.match(LIST_RE)
    const indent = list?.[1]?.length
    if (list && indent != null && indent < targetIndent) break
    if (list && indent === targetIndent && !ORDERED_LIST_RE.test(line)) break
    if (!list && (line.match(/^\s*/)?.[0].length ?? 0) <= targetIndent) break
    end = i
  }

  const first = lines.slice(start, end + 1)
    .map(line => line.match(ORDERED_LIST_RE))
    .find(match => match && match[1]!.length === targetIndent)
  if (!first) return

  let next = Number(first[2])
  let changed = false
  for (let i = start; i <= end; i++) {
    const ordered = lines[i]!.match(ORDERED_LIST_RE)
    if (!ordered || ordered[1]!.length !== targetIndent) continue
    if (Number(ordered[2]) !== next) {
      lines[i] = `${ordered[1]}${next}${ordered[3]}${lines[i]!.slice(ordered[0]!.length - 1)}`
      changed = true
    }
    next++
  }
  if (!changed) return

  const point = buffer.point
  buffer.replaceRange(0, buffer.text.length, lines.join("\n"))
  buffer.point = Math.min(point, buffer.text.length)
}

function insertAtxHeader(buffer: BufferModel, level: number): void {
  const hashes = "#".repeat(level) + " "
  const region = activeRegion(buffer)
  if (region) {
    const text = buffer.text.slice(region.start, region.end).replace(/^#+\s*/, "")
    buffer.replaceRange(region.start, region.end, `${hashes}${text}`)
    return
  }
  const line = buffer.lineBoundsAt()
  const trimmed = line.text.trimStart()
  if (trimmed) buffer.replaceRange(line.start, line.end, `${hashes}${trimmed}`)
  else buffer.insert(`${hashes}Heading ${level}`)
}

function insertSetextHeader(buffer: BufferModel, level: 1 | 2): void {
  const underline = (level === 1 ? "=" : "-").repeat(3)
  const line = buffer.lineBoundsAt()
  const title = line.text.trim() || "Heading"
  buffer.replaceRange(line.start, line.end, `${title}\n${underline}`)
  buffer.point = line.start + title.length
}

function changeHeaderLevel(buffer: BufferModel, delta: number): void {
  const line = buffer.lineBoundsAt()
  const match = line.text.match(/^(\s*)(#{1,6})(\s*)(.*)$/)
  if (!match) return
  const level = Math.min(6, Math.max(1, match[2]!.length + delta))
  const replacement = `${match[1]}${"#".repeat(level)}${match[3]}${match[4]}`
  buffer.replaceRange(line.start, line.end, replacement)
}

type MarkdownEditResult = { changed: boolean; message: string }
type MarkdownListItem = { line: number; endLine: number; indent: number }
type MarkdownTableAlignment = "left" | "center" | "right" | "none"
type MarkdownTableCell = { text: string; start: number; end: number }
type MarkdownTableRow = { line: number; raw: string; cells: MarkdownTableCell[]; delimiter: boolean }
type MarkdownTable = {
  startLine: number
  endLine: number
  startOffset: number
  indent: string
  rows: MarkdownTableRow[]
  alignments: MarkdownTableAlignment[]
}

function markdownHeadingAtPointIncludingSetextUnderline(text: string, point: number): MarkdownHeading | null {
  const line = text.slice(0, point).split("\n").length - 1
  return markdownParseHeadings(text).find(h => h.line === line || (h.line + 1 === line && isSetextUnderlineLine(text, line))) ?? null
}

function isSetextUnderlineLine(text: string, line: number): boolean {
  const lines = text.split("\n")
  return line > 0 && line < lines.length && SETEXT_UNDERLINE_RE.test(lines[line]!) && !!lines[line - 1]!.trim()
}

function lineStartAt(text: string, line: number): number {
  if (line <= 0) return 0
  let offset = 0
  const lines = text.split("\n")
  for (let i = 0; i < line && i < lines.length; i++) offset += lines[i]!.length + 1
  return Math.min(offset, text.length)
}

function replaceLines(buffer: BufferModel, startLine: number, endLine: number, replacement: string[]): void {
  const lines = buffer.text.split("\n")
  lines.splice(startLine, endLine - startLine + 1, ...replacement)
  buffer.replaceRange(0, buffer.text.length, lines.join("\n"))
}

function lineHasTablePipe(line: string): boolean {
  return /^(?:[ \t]*)\S.*\|/.test(line) || /^(?:[ \t]*)\|/.test(line)
}

function splitMarkdownTableCells(line: string): MarkdownTableCell[] {
  const indentLen = line.match(/^\s*/)?.[0].length ?? 0
  let start = indentLen
  let end = line.length
  if (line[start] === "|") start++
  while (end > start && /\s/.test(line[end - 1]!)) end--
  if (end > start && line[end - 1] === "|" && !isEscaped(line, end - 1)) end--

  const cells: MarkdownTableCell[] = []
  let cellStart = start
  for (let i = start; i <= end; i++) {
    if (i === end || (line[i] === "|" && !isEscaped(line, i))) {
      const rawStart = cellStart
      const rawEnd = i
      const raw = line.slice(rawStart, rawEnd)
      const left = raw.match(/^\s*/)?.[0].length ?? 0
      const right = raw.match(/\s*$/)?.[0].length ?? 0
      const empty = raw.trim().length === 0
      cells.push({
        text: raw.trim(),
        start: empty ? Math.min(rawStart + 1, rawEnd) : rawStart + left,
        end: empty ? Math.min(rawStart + 1, rawEnd) : rawEnd - right,
      })
      cellStart = i + 1
    }
  }
  return cells
}

function isEscaped(text: string, index: number): boolean {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) count++
  return count % 2 === 1
}

function delimiterAlignment(cell: string): MarkdownTableAlignment | null {
  const trimmed = cell.trim()
  if (!/^:?-+:?$/.test(trimmed)) return null
  const left = trimmed.startsWith(":")
  const right = trimmed.endsWith(":")
  if (left && right) return "center"
  if (right) return "right"
  if (left) return "left"
  return "none"
}

function markdownTableAtPoint(text: string, point: number): MarkdownTable | null {
  const lines = text.split("\n")
  const line = text.slice(0, point).split("\n").length - 1
  if (!lineHasTablePipe(lines[line] ?? "")) return null

  let startLine = line
  while (startLine > 0 && lineHasTablePipe(lines[startLine - 1] ?? "")) startLine--
  let endLine = line
  while (endLine + 1 < lines.length && lineHasTablePipe(lines[endLine + 1] ?? "")) endLine++

  const indent = lines[startLine]?.match(/^\s*/)?.[0] ?? ""
  const rows = lines.slice(startLine, endLine + 1).map((raw, i) => {
    const cells = splitMarkdownTableCells(raw)
    return {
      line: startLine + i,
      raw,
      cells,
      delimiter: cells.length > 0 && cells.every(cell => delimiterAlignment(cell.text) != null),
    }
  })
  if (!rows.length || rows.some(row => row.cells.length === 0)) return null

  const delimiter = rows.find(row => row.delimiter)
  const columnCount = Math.max(...rows.map(row => row.cells.length), delimiter?.cells.length ?? 0)
  const alignments: MarkdownTableAlignment[] = Array.from({ length: columnCount }, (_, i) =>
    delimiterAlignment(delimiter?.cells[i]?.text ?? "") ?? "none")

  return { startLine, endLine, startOffset: lineStartAt(text, startLine), indent, rows, alignments }
}

export function markdownInTable(buffer: BufferModel): boolean {
  return markdownTableAtPoint(buffer.text, buffer.point) != null
}

function normalizedMarkdownTableRows(table: MarkdownTable, rows = table.rows): string[] {
  const columnCount = Math.max(1, ...rows.map(row => row.cells.length), table.alignments.length)
  const widths = Array.from({ length: columnCount }, (_, col) => {
    const cellWidth = Math.max(0, ...rows
      .filter(row => !row.delimiter)
      .map(row => row.cells[col]?.text.length ?? 0))
    return Math.max(3, cellWidth)
  })

  return rows.map(row => {
    const parts = widths.map((width, col) => {
      if (row.delimiter) return formatDelimiterCell(width, table.alignments[col] ?? "none")
      const text = row.cells[col]?.text ?? ""
      return ` ${text}${" ".repeat(width - text.length)} `
    })
    return `${table.indent}|${parts.join("|")}|`
  })
}

function formatDelimiterCell(width: number, alignment: MarkdownTableAlignment): string {
  const inner = Math.max(3, width)
  if (alignment === "left") return ` :${"-".repeat(inner - 1)} `
  if (alignment === "center") return ` :${"-".repeat(Math.max(1, inner - 2))}: `
  if (alignment === "right") return ` ${"-".repeat(inner - 1)}: `
  return ` ${"-".repeat(inner)} `
}

function replaceMarkdownTable(buffer: BufferModel, table: MarkdownTable, rows: MarkdownTableRow[], pointCell?: { row: number; col: number }): MarkdownTable {
  const replacement = normalizedMarkdownTableRows(table, rows)
  replaceLines(buffer, table.startLine, table.endLine, replacement)
  if (pointCell) {
    const line = Math.min(table.startLine + pointCell.row, table.startLine + replacement.length - 1)
    const col = Math.max(0, pointCell.col)
    const row = splitMarkdownTableCells(replacement[line - table.startLine] ?? "")
    const cell = row[Math.min(col, Math.max(0, row.length - 1))]
    buffer.point = lineStartAt(buffer.text, line) + (cell?.start ?? table.indent.length + 2)
  } else {
    buffer.point = Math.min(buffer.point, buffer.text.length)
  }
  return markdownTableAtPoint(buffer.text, buffer.point) ?? table
}

export function markdownTableAlign(buffer: BufferModel): MarkdownEditResult {
  const table = markdownTableAtPoint(buffer.text, buffer.point)
  if (!table) return { changed: false, message: "No table at point" }
  const current = currentMarkdownTableCell(table, buffer.point)
  replaceMarkdownTable(buffer, table, table.rows, current ? { row: current.rowIndex, col: current.colIndex } : undefined)
  return { changed: true, message: "Aligned table" }
}

function markdownTableColumnCount(table: MarkdownTable): number {
  return Math.max(1, ...table.rows.map(row => row.cells.length), table.alignments.length)
}

function markdownTableEditableRows(table: MarkdownTable): MarkdownTableRow[] {
  return table.rows.filter(row => !row.delimiter)
}

function makeMarkdownTableRow(table: MarkdownTable, rowIndex: number, cells: string[], delimiter = false): MarkdownTableRow {
  return {
    line: table.startLine + rowIndex,
    raw: "",
    delimiter,
    cells: cells.map(text => ({ text, start: 0, end: text.length })),
  }
}

function renumberMarkdownTableRows(table: MarkdownTable, rows: MarkdownTableRow[]): MarkdownTableRow[] {
  return rows.map((row, i) => ({ ...row, line: table.startLine + i }))
}

export function markdownTableForwardCell(buffer: BufferModel): MarkdownEditResult {
  let result = markdownTableAlign(buffer)
  if (!result.changed) return result
  let table = markdownTableAtPoint(buffer.text, buffer.point)
  if (!table) return { changed: false, message: "No table at point" }
  const current = currentMarkdownTableCell(table, buffer.point)
  const columns = markdownTableColumnCount(table)
  if (!current) return { changed: false, message: "No table cell at point" }

  for (let row = current.rowIndex; row < table.rows.length; row++) {
    const rowInfo = table.rows[row]!
    if (rowInfo.delimiter) continue
    const startCol = row === current.rowIndex ? current.colIndex + 1 : 0
    if (startCol < columns) {
      replaceMarkdownTable(buffer, table, table.rows, { row, col: startCol })
      return { changed: true, message: "Moved to next table cell" }
    }
  }

  const insertAt = table.rows.length
  const empty = makeMarkdownTableRow(table, insertAt, Array.from({ length: columns }, () => ""))
  const rows = renumberMarkdownTableRows(table, [...table.rows, empty])
  table = replaceMarkdownTable(buffer, table, rows, { row: insertAt, col: 0 })
  result = table ? { changed: true, message: "Inserted table row" } : result
  return result
}

export function markdownTableBackwardCell(buffer: BufferModel): MarkdownEditResult {
  const result = markdownTableAlign(buffer)
  if (!result.changed) return result
  const table = markdownTableAtPoint(buffer.text, buffer.point)
  if (!table) return { changed: false, message: "No table at point" }
  const current = currentMarkdownTableCell(table, buffer.point)
  const columns = markdownTableColumnCount(table)
  if (!current) return { changed: false, message: "No table cell at point" }

  for (let row = current.rowIndex; row >= 0; row--) {
    const rowInfo = table.rows[row]!
    if (rowInfo.delimiter) continue
    const startCol = row === current.rowIndex ? current.colIndex - 1 : columns - 1
    if (startCol >= 0) {
      replaceMarkdownTable(buffer, table, table.rows, { row, col: startCol })
      return { changed: true, message: "Moved to previous table cell" }
    }
  }
  return { changed: false, message: "No previous table cell" }
}

function markdownTableCurrentRowIndex(table: MarkdownTable, point: number): number {
  return currentMarkdownTableCell(table, point)?.rowIndex ?? 0
}

function markdownTableCurrentColumnIndex(table: MarkdownTable, point: number): number {
  return currentMarkdownTableCell(table, point)?.colIndex ?? 0
}

export function markdownInsertTable(buffer: BufferModel, rows: number, columns: number): MarkdownEditResult {
  const rowCount = Math.max(1, Math.floor(rows))
  const columnCount = Math.max(1, Math.floor(columns))
  const line = buffer.lineBoundsAt()
  const indent = line.text.match(/^\s*/)?.[0] ?? ""
  const table: MarkdownTable = {
    startLine: buffer.lineAt(buffer.point),
    endLine: buffer.lineAt(buffer.point) + rowCount,
    startOffset: line.start,
    indent,
    alignments: Array.from({ length: columnCount }, () => "none"),
    rows: [],
  }
  const header = makeMarkdownTableRow(table, 0, Array.from({ length: columnCount }, () => ""))
  const delimiter = makeMarkdownTableRow(table, 1, Array.from({ length: columnCount }, () => "---"), true)
  const body = Array.from({ length: Math.max(0, rowCount - 1) }, (_, i) =>
    makeMarkdownTableRow(table, i + 2, Array.from({ length: columnCount }, () => "")))
  table.rows = [header, delimiter, ...body]
  const text = normalizedMarkdownTableRows(table).join("\n")
  const insertion = line.text.trim() ? `${text}\n` : text
  buffer.replaceRange(line.start, line.text.trim() ? line.start : line.end, insertion)
  buffer.point = line.start + indent.length + 2
  return { changed: true, message: "Inserted table" }
}

export function markdownTableInsertRow(buffer: BufferModel): MarkdownEditResult {
  const table = markdownTableAtPoint(buffer.text, buffer.point)
  if (!table) return { changed: false, message: "No table at point" }
  const row = markdownTableCurrentRowIndex(table, buffer.point)
  const columns = markdownTableColumnCount(table)
  const insertAt = table.rows[row]?.delimiter ? row + 1 : row
  const empty = makeMarkdownTableRow(table, insertAt, Array.from({ length: columns }, () => ""))
  const rows = renumberMarkdownTableRows(table, [...table.rows.slice(0, insertAt), empty, ...table.rows.slice(insertAt)])
  replaceMarkdownTable(buffer, table, rows, { row: insertAt, col: 0 })
  return { changed: true, message: "Inserted table row" }
}

export function markdownTableDeleteRow(buffer: BufferModel): MarkdownEditResult {
  const table = markdownTableAtPoint(buffer.text, buffer.point)
  if (!table) return { changed: false, message: "No table at point" }
  const row = markdownTableCurrentRowIndex(table, buffer.point)
  if (table.rows[row]?.delimiter) return { changed: false, message: "Cannot delete delimiter row" }
  if (markdownTableEditableRows(table).length <= 1) return { changed: false, message: "Cannot delete only table row" }
  const rows = renumberMarkdownTableRows(table, table.rows.filter((_, i) => i !== row))
  replaceMarkdownTable(buffer, table, rows, { row: Math.min(row, rows.length - 1), col: 0 })
  return { changed: true, message: "Deleted table row" }
}

export function markdownTableInsertColumn(buffer: BufferModel): MarkdownEditResult {
  const table = markdownTableAtPoint(buffer.text, buffer.point)
  if (!table) return { changed: false, message: "No table at point" }
  const col = markdownTableCurrentColumnIndex(table, buffer.point)
  const columns = markdownTableColumnCount(table)
  const rows = table.rows.map((row, rowIndex) => {
    const cells = Array.from({ length: columns }, (_, i) => row.cells[i]?.text ?? "")
    cells.splice(col, 0, row.delimiter ? "---" : "")
    return makeMarkdownTableRow(table, rowIndex, cells, row.delimiter)
  })
  table.alignments.splice(col, 0, "none")
  replaceMarkdownTable(buffer, table, rows, { row: markdownTableCurrentRowIndex(table, buffer.point), col })
  return { changed: true, message: "Inserted table column" }
}

export function markdownTableDeleteColumn(buffer: BufferModel): MarkdownEditResult {
  const table = markdownTableAtPoint(buffer.text, buffer.point)
  if (!table) return { changed: false, message: "No table at point" }
  const columns = markdownTableColumnCount(table)
  if (columns <= 1) return { changed: false, message: "Cannot delete only table column" }
  const col = markdownTableCurrentColumnIndex(table, buffer.point)
  const rows = table.rows.map((row, rowIndex) => {
    const cells = Array.from({ length: columns }, (_, i) => row.cells[i]?.text ?? "")
    cells.splice(col, 1)
    return makeMarkdownTableRow(table, rowIndex, cells, row.delimiter)
  })
  table.alignments.splice(col, 1)
  replaceMarkdownTable(buffer, table, rows, { row: markdownTableCurrentRowIndex(table, buffer.point), col: Math.min(col, columns - 2) })
  return { changed: true, message: "Deleted table column" }
}

export function markdownTableMoveRow(buffer: BufferModel, direction: -1 | 1): MarkdownEditResult {
  const table = markdownTableAtPoint(buffer.text, buffer.point)
  if (!table) return { changed: false, message: "No table at point" }
  const row = markdownTableCurrentRowIndex(table, buffer.point)
  if (table.rows[row]?.delimiter) return { changed: false, message: "Cannot move delimiter row" }
  let target = row + direction
  while (target >= 0 && target < table.rows.length && table.rows[target]?.delimiter) target += direction
  if (target < 0 || target >= table.rows.length) return { changed: false, message: direction < 0 ? "No previous table row" : "No next table row" }
  const rows = [...table.rows]
  const [moved] = rows.splice(row, 1)
  rows.splice(target, 0, moved!)
  replaceMarkdownTable(buffer, table, renumberMarkdownTableRows(table, rows), { row: target, col: markdownTableCurrentColumnIndex(table, buffer.point) })
  return { changed: true, message: direction < 0 ? "Moved table row up" : "Moved table row down" }
}

export function markdownTableMoveColumn(buffer: BufferModel, direction: -1 | 1): MarkdownEditResult {
  const table = markdownTableAtPoint(buffer.text, buffer.point)
  if (!table) return { changed: false, message: "No table at point" }
  const columns = markdownTableColumnCount(table)
  const col = markdownTableCurrentColumnIndex(table, buffer.point)
  const target = col + direction
  if (target < 0 || target >= columns) return { changed: false, message: direction < 0 ? "No previous table column" : "No next table column" }
  const rows = table.rows.map((row, rowIndex) => {
    const cells = Array.from({ length: columns }, (_, i) => row.cells[i]?.text ?? "")
    const [moved] = cells.splice(col, 1)
    cells.splice(target, 0, moved ?? "")
    return makeMarkdownTableRow(table, rowIndex, cells, row.delimiter)
  })
  const [alignment] = table.alignments.splice(col, 1)
  table.alignments.splice(target, 0, alignment ?? "none")
  replaceMarkdownTable(buffer, table, rows, { row: markdownTableCurrentRowIndex(table, buffer.point), col: target })
  return { changed: true, message: direction < 0 ? "Moved table column left" : "Moved table column right" }
}

function currentMarkdownTableCell(table: MarkdownTable, point: number): { rowIndex: number; colIndex: number } | null {
  const lineIndex = table.rows.findIndex(row => {
    const start = tableLineStart(table, row.line)
    return point >= start && point <= start + row.raw.length
  })
  if (lineIndex < 0) return null
  const row = table.rows[lineIndex]!
  const lineStart = tableLineStart(table, row.line)
  const col = point - lineStart
  const idx = row.cells.findIndex(cell => col <= cell.end)
  return { rowIndex: lineIndex, colIndex: idx < 0 ? Math.max(0, row.cells.length - 1) : idx }
}

function tableLineStart(table: MarkdownTable, line: number): number {
  const prefixRows = table.rows.slice(0, Math.max(0, line - table.startLine))
  return table.startOffset + prefixRows.reduce((sum, row) => sum + row.raw.length + 1, 0)
}

function markdownPromoteOrDemote(buffer: BufferModel, delta: -1 | 1): MarkdownEditResult {
  if (currentMarkdownListItem(buffer.text, buffer.point)) {
    return markdownPromoteOrDemoteListItem(buffer, delta)
  }

  const heading = markdownHeadingAtPointIncludingSetextUnderline(buffer.text, buffer.point)
  if (!heading) return { changed: false, message: "No heading or list item at point" }
  return changeMarkdownHeadingLevel(buffer, heading, delta)
}

function markdownPromoteOrDemoteListItem(buffer: BufferModel, delta: -1 | 1): MarkdownEditResult {
  const item = currentMarkdownListItem(buffer.text, buffer.point)
  if (!item) return { changed: false, message: "No list item at point" }
  const range = lineRangeTextBounds(buffer, item.line, item.endLine)
  const oldIndent = buffer.text.split("\n")[item.line]!.match(/^ */)![0].length
  indentRegion(buffer, range.start, Math.max(range.start, range.end - 1), delta > 0 ? TAB_WIDTH : -TAB_WIDTH)
  const newIndent = buffer.text.split("\n")[item.line]!.match(/^ */)![0].length
  renumberAfterListShift(buffer, item.line, oldIndent, newIndent)
  buffer.point = lineStartAt(buffer.text, item.line)
  return { changed: true, message: delta > 0 ? "Demoted list item" : "Promoted list item" }
}

function changeMarkdownHeadingLevel(buffer: BufferModel, heading: MarkdownHeading, delta: -1 | 1): MarkdownEditResult {
  const lines = buffer.text.split("\n")
  const line = lines[heading.line] ?? ""
  const atx = line.match(/^(\s*)(#{1,6})(\s+)(.*)$/)
  if (atx) {
    const next = atx[2]!.length + delta
    if (next < 1) return { changed: false, message: "Cannot promote further" }
    if (next > 6) return { changed: false, message: "Cannot demote further" }
    lines[heading.line] = `${atx[1]}${"#".repeat(next)}${atx[3]}${atx[4]}`
    buffer.replaceRange(0, buffer.text.length, lines.join("\n"))
    buffer.point = lineStartAt(buffer.text, heading.line)
    return { changed: true, message: delta > 0 ? "Demoted heading" : "Promoted heading" }
  }

  const underline = lines[heading.line + 1] ?? ""
  const setext = SETEXT_UNDERLINE_RE.exec(underline)
  if (!setext) return { changed: false, message: "No heading at point" }
  const underlineIndent = setext[1] ?? ""
  const underlineText = setext[2] ?? ""
  const width = Math.max(3, underlineText.length)
  if (delta < 0) {
    if (heading.level <= 1) return { changed: false, message: "Cannot promote further" }
    lines[heading.line + 1] = `${underlineIndent}${"=".repeat(width)}`
    buffer.replaceRange(0, buffer.text.length, lines.join("\n"))
    buffer.point = lineStartAt(buffer.text, heading.line)
    return { changed: true, message: "Promoted heading" }
  }
  if (heading.level === 1) {
    lines[heading.line + 1] = `${underlineIndent}${"-".repeat(width)}`
    buffer.replaceRange(0, buffer.text.length, lines.join("\n"))
    buffer.point = lineStartAt(buffer.text, heading.line)
    return { changed: true, message: "Demoted heading" }
  }
  replaceLines(buffer, heading.line, heading.line + 1, [`### ${line.trim()}`])
  buffer.point = lineStartAt(buffer.text, heading.line)
  return { changed: true, message: "Demoted heading" }
}

function markdownPromoteOrDemoteSubtree(buffer: BufferModel, delta: -1 | 1): MarkdownEditResult {
  const root = markdownHeadingAtPointIncludingSetextUnderline(buffer.text, buffer.point)
  if (!root) return { changed: false, message: "No heading at point" }
  const headings = markdownParseHeadings(buffer.text)
  const lineCount = buffer.text.split("\n").length
  const endLine = markdownSubtreeEndLine(headings, root, lineCount)
  const subtree = headings.filter(h => h.line >= root.line && h.line <= endLine)
  if (delta < 0 && root.level <= 1) return { changed: false, message: "Cannot promote subtree further" }
  if (delta > 0 && subtree.some(h => h.level >= 6)) return { changed: false, message: "Cannot demote subtree further" }
  for (const heading of [...subtree].sort((a, b) => b.line - a.line)) {
    changeMarkdownHeadingLevel(buffer, heading, delta)
  }
  buffer.point = lineStartAt(buffer.text, root.line)
  return { changed: true, message: delta > 0 ? "Demoted subtree" : "Promoted subtree" }
}

function lineRangeTextBounds(buffer: BufferModel, startLine: number, endLine: number): { start: number; end: number } {
  const [start] = buffer.lineBounds(startLine)
  const [, endNoNewline] = buffer.lineBounds(endLine)
  return { start, end: endNoNewline < buffer.text.length ? endNoNewline + 1 : endNoNewline }
}

function markdownMoveSubtree(buffer: BufferModel, direction: -1 | 1): MarkdownEditResult {
  const heading = markdownHeadingAtPointIncludingSetextUnderline(buffer.text, buffer.point)
  if (!heading) return { changed: false, message: "No heading at point" }
  const headings = markdownParseHeadings(buffer.text)
  const lineCount = buffer.text.split("\n").length
  const currentEnd = markdownSubtreeEndLine(headings, heading, lineCount)
  const siblings = headings.filter(h => h.level === heading.level && h.line !== heading.line)
  const blocksLowerLevel = (fromLine: number, toLine: number) =>
    headings.some(h => h.line > fromLine && h.line < toLine && h.level < heading.level)
  const sibling = direction < 0
    ? [...siblings].reverse().find(h => h.line < heading.line && !blocksLowerLevel(h.line, heading.line))
    : siblings.find(h => h.line > currentEnd && !blocksLowerLevel(heading.line, h.line))
  if (!sibling) return { changed: false, message: direction < 0 ? "No previous subtree" : "No next subtree" }

  const siblingEnd = markdownSubtreeEndLine(headings, sibling, lineCount)
  if (direction < 0) {
    swapLineRanges(buffer, sibling.line, siblingEnd, heading.line, currentEnd)
    buffer.point = lineStartAt(buffer.text, sibling.line)
  } else {
    swapLineRanges(buffer, heading.line, currentEnd, sibling.line, siblingEnd)
    const movedLine = sibling.line + (siblingEnd - sibling.line + 1)
    buffer.point = lineStartAt(buffer.text, movedLine)
  }
  return { changed: true, message: direction < 0 ? "Moved subtree up" : "Moved subtree down" }
}

function parseMarkdownListItems(text: string): MarkdownListItem[] {
  const lines = text.split("\n")
  const starts: MarkdownListItem[] = []
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(LIST_RE)
    if (match) starts.push({ line: i, endLine: i, indent: match[1]!.length })
  }
  // An item owns only the lines indented deeper than its marker (its children
  // and continuation text), up to the first non-blank line at or left of its
  // indent. Ending at the next sibling bullet instead made the last item of a
  // list own everything to EOF, so TAB on it indented the paragraphs below.
  const indentOf = (line: string) => line.match(/^\s*/)![0].length
  for (const item of starts) {
    let end = item.line
    for (let j = item.line + 1; j < lines.length; j++) {
      const line = lines[j]!
      if (!line.trim()) continue
      if (indentOf(line) <= item.indent) break
      end = j
    }
    item.endLine = end
  }
  return starts
}

function currentMarkdownListItem(text: string, point: number): MarkdownListItem | null {
  const line = text.slice(0, point).split("\n").length - 1
  return parseMarkdownListItems(text)
    .filter(item => item.line <= line && item.endLine >= line)
    .sort((a, b) => b.line - a.line)[0] ?? null
}

function markdownMoveListItem(buffer: BufferModel, direction: -1 | 1): MarkdownEditResult {
  const current = currentMarkdownListItem(buffer.text, buffer.point)
  if (!current) return { changed: false, message: "No list item at point" }
  const items = parseMarkdownListItems(buffer.text)
  const blocksAncestor = (fromLine: number, toLine: number) =>
    items.some(item => item.line > fromLine && item.line < toLine && item.indent < current.indent)
  const sibling = direction < 0
    ? [...items].reverse().find(item => item.indent === current.indent && item.endLine < current.line && !blocksAncestor(item.line, current.line))
    : items.find(item => item.indent === current.indent && item.line > current.endLine && !blocksAncestor(current.line, item.line))
  if (!sibling) return { changed: false, message: direction < 0 ? "No previous list item" : "No next list item" }

  if (direction < 0) {
    swapLineRanges(buffer, sibling.line, sibling.endLine, current.line, current.endLine)
    buffer.point = lineStartAt(buffer.text, sibling.line)
  } else {
    swapLineRanges(buffer, current.line, current.endLine, sibling.line, sibling.endLine)
    const movedLine = sibling.line + (sibling.endLine - sibling.line + 1)
    buffer.point = lineStartAt(buffer.text, movedLine)
  }
  return { changed: true, message: direction < 0 ? "Moved list item up" : "Moved list item down" }
}

function swapLineRanges(buffer: BufferModel, aStartLine: number, aEndLine: number, bStartLine: number, bEndLine: number): void {
  const a = lineRangeTextBounds(buffer, aStartLine, aEndLine)
  const b = lineRangeTextBounds(buffer, bStartLine, bEndLine)
  const aText = buffer.text.slice(a.start, a.end)
  const between = buffer.text.slice(a.end, b.start)
  const bText = buffer.text.slice(b.start, b.end)
  buffer.replaceRange(a.start, b.end, `${bText}${between}${aText}`)
}

function indentRegion(buffer: BufferModel, start: number, end: number, delta: number): void {
  const lines = buffer.text.split("\n")
  let offset = 0
  const startLine = buffer.text.slice(0, start).split("\n").length - 1
  const endLine = buffer.text.slice(0, end).split("\n").length - 1
  for (let i = 0; i < lines.length; i++) {
    const lineStart = offset
    const lineEndPos = offset + lines[i]!.length
    if (i >= startLine && i <= endLine) {
      if (delta > 0) lines[i] = " ".repeat(delta) + lines[i]
      else lines[i] = lines[i]!.replace(new RegExp(`^ {0,${-delta}}`), "")
    }
    offset = lineEndPos + 1
  }
  buffer.replaceRange(0, buffer.text.length, lines.join("\n"))
}

function regionBounds(buffer: BufferModel): { start: number; end: number } {
  if (buffer.mark != null && buffer.mark !== buffer.point) {
    return { start: Math.min(buffer.mark, buffer.point), end: Math.max(buffer.mark, buffer.point) }
  }
  const line = buffer.lineBoundsAt()
  return { start: line.start, end: line.end < buffer.text.length ? line.end + 1 : line.end }
}

function activeRegion(buffer: BufferModel): { start: number; end: number } | null {
  // Emacs `use-region-p`: a stale mark (left by isearch or an old C-SPC) is not a region.
  if (!buffer.useRegion()) return null
  return { start: Math.min(buffer.mark!, buffer.point), end: Math.max(buffer.mark!, buffer.point) }
}

function findParagraphBoundary(text: string, point: number, direction: 1 | -1): number {
  let offset = point
  const atBlank = isBlankLine(text, offset)
  if (direction === 1) {
    if (!atBlank) offset = nextLineStart(text, offset)
    while (offset < text.length && !isBlankLine(text, offset)) offset = nextLineStart(text, offset)
    while (offset < text.length && isBlankLine(text, offset)) offset = nextLineStart(text, offset)
    return Math.min(offset, text.length)
  }
  if (!atBlank) offset = previousLineStart(text, offset) ?? 0
  while (offset > 0 && !isBlankLine(text, offset)) offset = previousLineStart(text, offset) ?? 0
  while (offset > 0 && isBlankLine(text, offset)) offset = previousLineStart(text, offset) ?? 0
  return offset
}

function findHeading(text: string, point: number, direction: 1 | -1, sameLevel: boolean, level?: number): number {
  const positions = markdownParseHeadings(text).map(h => ({ index: h.start, level: h.level }))
  if (direction === 1) {
    for (const pos of positions) {
      if (pos.index <= point) continue
      if (sameLevel && level != null && pos.level !== level) continue
      return pos.index
    }
    return text.length
  }
  let target = 0
  for (const pos of positions) {
    if (pos.index >= point) break
    if (sameLevel && level != null && pos.level !== level) continue
    target = pos.index
  }
  return target
}

function headingLevelAt(text: string, point: number): number {
  return markdownHeadingAtPoint(text, point)?.level ?? 1
}

type MarkdownLink = {
  start: number
  end: number
  kind: "inline" | "auto" | "reference" | "wiki"
  url: string | null
  label?: string
  definitionStart?: number
  /** Wiki links: the page part and the `#anchor` without its `#`. */
  target?: string
  anchor?: string
}

type ReferenceDefinition = {
  label: string
  normalized: string
  url: string
  start: number
  textStart: number
  end: number
}

type FootnotePosition = {
  label: string
  start: number
  end: number
}

type FootnoteDefinition = FootnotePosition & {
  textStart: number
}

const INLINE_OR_AUTO_LINK_RE = /!?\[[^\]]*\]\(([^)]+)\)|<((?:https?:\/\/|mailto:)[^>]+)>/g
const REFERENCE_LINK_RE = /!?\[([^\]\n]*)\]\[([^\]\n]*)\]/g

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")
}

function markdownUriTypes(): string[] {
  const raw = getCustom<string[]>("markdown-uri-types") ?? DEFAULT_MARKDOWN_URI_TYPES
  return raw.filter(item => typeof item === "string" && item.length > 0)
}

function trimBareUrlEnd(url: string): string {
  let out = url.replace(/[.,;:!?]+$/g, "")
  for (;;) {
    const last = out.at(-1)
    if (last === ")" && (out.match(/\(/g)?.length ?? 0) < (out.match(/\)/g)?.length ?? 0)) out = out.slice(0, -1)
    else if (last === "]" && (out.match(/\[/g)?.length ?? 0) < (out.match(/\]/g)?.length ?? 0)) out = out.slice(0, -1)
    else if (last === "}" && (out.match(/\{/g)?.length ?? 0) < (out.match(/\}/g)?.length ?? 0)) out = out.slice(0, -1)
    else break
  }
  return out
}

function markdownBareUrlLinks(text: string, covered: Array<[number, number]>): MarkdownLink[] {
  const schemes = markdownUriTypes().map(escapeRegExp).join("|")
  if (!schemes) return []
  const re = new RegExp(`(^|[^\\w@])((?:${schemes}):[^\\s<>"']+)`, "gi")
  const links: MarkdownLink[] = []
  const codeRanges: Array<readonly [number, number]> = parseFencedCodeBlocks(text).map(block => [block.bodyStart, block.bodyEnd] as const)
  let offset = 0
  for (const line of text.split("\n")) {
    codeRanges.push(...protectedInlineCodeRanges(line, offset))
    offset += line.length + 1
  }
  for (const match of text.matchAll(re)) {
    if (match.index == null) continue
    const raw = match[2] ?? ""
    const url = trimBareUrlEnd(raw)
    if (!url) continue
    const start = match.index + (match[1]?.length ?? 0)
    const end = start + url.length
    if (spanInsideRegions(start, end, covered) || spanInsideRegions(start, end, codeRanges)) continue
    links.push({ start, end, kind: "auto", url })
  }
  return links
}

function findLink(text: string, point: number, direction: 1 | -1): number | null {
  const matches = markdownLinks(text).map(link => ({ index: link.start }))
  if (direction === 1) {
    for (const m of matches) if (m.index > point) return m.index
    return null
  }
  let prev: number | null = null
  for (const m of matches) {
    if (m.index >= point) break
    prev = m.index
  }
  return prev
}

function linkAtPoint(text: string, point: number): MarkdownLink | null {
  return markdownLinks(text).find(link => point >= link.start && point <= link.end) ?? null
}

function markdownLinks(text: string): MarkdownLink[] {
  const definitions = referenceDefinitionMap(text)
  const links: MarkdownLink[] = []
  for (const match of text.matchAll(INLINE_OR_AUTO_LINK_RE)) {
    if (match.index == null) continue
    links.push({
      start: match.index,
      end: match.index + match[0].length,
      kind: match[2] ? "auto" : "inline",
      url: match[1] ?? match[2] ?? null,
    })
  }
  for (const match of text.matchAll(REFERENCE_LINK_RE)) {
    if (match.index == null) continue
    const textLabel = match[1] ?? ""
    const rawLabel = match[2] || textLabel
    if (!rawLabel || rawLabel.startsWith("^")) continue
    const def = definitions.get(normalizeReferenceLabel(rawLabel))
    links.push({
      start: match.index,
      end: match.index + match[0].length,
      kind: "reference",
      label: rawLabel,
      url: def?.url ?? null,
      definitionStart: def?.start,
    })
  }
  if (getCustom<boolean>("markdown-enable-wiki-links") ?? true) {
    for (const wiki of wikiLinks(text)) {
      links.push({ start: wiki.start, end: wiki.end, kind: "wiki", url: null, target: wiki.target, anchor: wiki.anchor })
    }
  }
  // Plain URIs are links in every Markdown flavour, as GNU markdown-mode's
  // `markdown-match-plain-uris` fontifies them in markdown-mode too.
  const covered = links.map(link => [link.start, link.end] as [number, number])
  links.push(...markdownBareUrlLinks(text, covered))
  return links.sort((a, b) => a.start - b.start || a.end - b.end)
}

function normalizeReferenceLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase()
}

function referenceDefinitionMap(text: string): Map<string, ReferenceDefinition> {
  const out = new Map<string, ReferenceDefinition>()
  for (const def of referenceDefinitions(text)) {
    if (!out.has(def.normalized)) out.set(def.normalized, def)
  }
  return out
}

function referenceDefinitions(text: string): ReferenceDefinition[] {
  const out: ReferenceDefinition[] = []
  const re = /^( {0,3})\[([^\]\n]+)\]:[ \t]*(\S.*)?$/gm
  for (const match of text.matchAll(re)) {
    if (match.index == null) continue
    const label = match[2] ?? ""
    if (label.startsWith("^")) continue
    const prefixLength = (match[1]?.length ?? 0) + label.length + 3
    const url = (match[3] ?? "").trim()
    out.push({
      label,
      normalized: normalizeReferenceLabel(label),
      url,
      start: match.index,
      textStart: match.index + prefixLength + ((match[0].slice(prefixLength).match(/^[ \t]*/)?.[0].length) ?? 0),
      end: match.index + match[0].length,
    })
  }
  return out
}

function findReferenceDefinition(text: string, label: string): ReferenceDefinition | null {
  return referenceDefinitionMap(text).get(normalizeReferenceLabel(label)) ?? null
}

function nextFootnoteNumber(text: string): string {
  const used = new Set<number>()
  for (const match of text.matchAll(/\[\^(\d+)\]/g)) {
    const n = Number.parseInt(match[1] ?? "", 10)
    if (Number.isFinite(n)) used.add(n)
  }
  let next = 1
  while (used.has(next)) next++
  return String(next)
}

function footnoteMarkerAtPoint(text: string, point: number): FootnotePosition | null {
  for (const match of text.matchAll(/\[\^([^\]\n]+)\]/g)) {
    if (match.index == null) continue
    const start = match.index
    const end = start + match[0].length
    if (point < start || point > end) continue
    const line = text.slice(text.lastIndexOf("\n", Math.max(0, start - 1)) + 1, lineEnd(text, start))
    if (/^\s*\[\^[^\]\n]+\]:/.test(line)) continue
    return { label: match[1] ?? "", start, end }
  }
  return null
}

function findFootnoteMarker(text: string, label: string): FootnotePosition | null {
  for (const match of text.matchAll(/\[\^([^\]\n]+)\]/g)) {
    if (match.index == null || match[1] !== label) continue
    const line = text.slice(text.lastIndexOf("\n", Math.max(0, match.index - 1)) + 1, lineEnd(text, match.index))
    if (/^\s*\[\^[^\]\n]+\]:/.test(line)) continue
    return { label, start: match.index, end: match.index + match[0].length }
  }
  return null
}

function findFootnoteDefinition(text: string, label: string): FootnoteDefinition | null {
  return footnoteDefinitions(text).find(def => def.label === label) ?? null
}

function footnoteDefinitionAtPoint(text: string, point: number): FootnoteDefinition | null {
  return footnoteDefinitions(text).find(def => point >= def.start && point <= def.end) ?? null
}

function footnoteDefinitions(text: string): FootnoteDefinition[] {
  const out: FootnoteDefinition[] = []
  const re = /^( {0,3})\[\^([^\]\n]+)\]:[ \t]*/gm
  for (const match of text.matchAll(re)) {
    if (match.index == null) continue
    const start = match.index
    const textStart = start + match[0].length
    out.push({
      label: match[2] ?? "",
      start,
      textStart,
      end: lineEnd(text, start),
    })
  }
  return out
}

function findCurrentParagraphEnd(text: string, point: number): number {
  let start = point <= 0 ? 0 : text.lastIndexOf("\n", point - 1) + 1
  if (isBlankLine(text, start)) return lineEnd(text, start)
  while (start > 0) {
    const prev = previousLineStart(text, start)
    if (prev == null || isBlankLine(text, prev)) break
    start = prev
  }
  let end = lineEnd(text, start)
  while (end < text.length) {
    const next = end + 1
    if (next >= text.length || isBlankLine(text, next)) break
    end = lineEnd(text, next)
  }
  return end
}

const SAFE_URL_SCHEME = /^(https?|mailto):/i

/**
 * `markdown-follow-wiki-link`: visit the page LINK names (or the new note it
 * would create), then its `#anchor`. Attachments Obsidian views itself (PDFs,
 * images, audio) go to the OS opener instead.
 */
async function markdownFollowWikiLink(editor: Editor, buffer: BufferModel, link: MarkdownLink, deps: MarkdownDeps, otherWindow = false): Promise<void> {
  const target = link.target ?? ""
  if (!buffer.path) {
    if (target) { editor.message("Buffer has no file to resolve wiki links from"); return }
  }
  const local = buffer.locals.get("markdown-wiki-link-search-subdirectories")
  const searchSubdirectories = typeof local === "boolean" ? local : getCustom<boolean>("markdown-wiki-link-search-subdirectories") ?? false
  const resolved = buffer.path ? resolveWikiLink(target, buffer.path, { searchSubdirectories }) : null
  let dest = buffer
  if (resolved && resolved.path !== buffer.path) {
    if (resolved.exists && wikiLinkOpensExternally(resolved.path)) {
      markdownOpenExternal(pathToFileURL(resolved.path).href, deps, true)
      editor.message(`Opened ${resolved.path}`)
      return
    }
    if (otherWindow) editor.ensureOtherWindowSelected()
    dest = await editor.openFile(resolved.path)
    if (!resolved.exists) editor.message(`New note: ${resolved.path}`)
  }
  if (link.anchor) {
    const offset = wikiAnchorOffset(dest.text, link.anchor)
    if (offset == null) editor.message(`No heading ${link.anchor}`)
    else dest.point = offset
  }
  // A mouse click redraws before the visit finishes; redraw at the anchor.
  await editor.changed("markdown-follow-wiki-link")
}

function markdownOpenExternal(target: string, deps: MarkdownDeps = {}, allowFile = false): void {
  // The url comes from markdown link text — refuse anything that isn't a
  // browser-safe scheme so `[x](--flag)` or `[x](file:///etc/passwd)` can't
  // reach the OS opener, and `--` stops it being parsed as an option.
  let scheme: string
  try { scheme = new URL(target).protocol } catch { return }
  if (!SAFE_URL_SCHEME.test(scheme) && !(allowFile && scheme === "file:")) return
  if (deps.openExternal) {
    deps.openExternal(target, { allowFile })
    return
  }
  const platform = process.platform
  const cmd = platform === "darwin" ? ["open", "--", target]
    : platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", target]
    : ["xdg-open", "--", target]
  try { spawnProcess({ cmd }) } catch { /* best effort */ }
}

function isBlankLine(text: string, offset: number): boolean {
  const start = offset <= 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1
  const end = lineEnd(text, start)
  return text.slice(start, end).trim() === ""
}

function previousLineStart(text: string, lineStart: number): number | null {
  if (lineStart <= 0) return null
  // lastIndexOf clamps a negative fromIndex to 0. For lineStart 1 it would find
  // the newline at 0 and return 1 again, so loops that walk upward never end.
  if (lineStart === 1) return 0
  return text.lastIndexOf("\n", lineStart - 2) + 1
}

function nextLineStart(text: string, offset: number): number {
  const end = lineEnd(text, offset)
  return end >= text.length ? text.length : end + 1
}

function lineEnd(text: string, start: number): number {
  const end = text.indexOf("\n", start)
  return end === -1 ? text.length : end
}

function lineIndent(text: string, lineStart: number): number {
  const line = text.slice(lineStart, lineEnd(text, lineStart))
  return line.match(/^\s*/)?.[0].length ?? 0
}
