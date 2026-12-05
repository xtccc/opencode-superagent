import type { Plugin } from "@opencode/plugin/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { canonicalDirectory, dirKeyOf, directoryOfDirKey, normalizeDirectory, routerDirectoryForPartition } from "./dirs.js"
import { requireRouter } from "./guard.js"
import { specFor, toolPermission } from "./tools.js"

/**
 * Router-only handoff document.
 *
 * The Router's context is a dispatch desk and dies with the session; a key
 * discovery (root cause, non-obvious constraint, decision, pitfall) must not be
 * rediscovered by the next Router or Worker. This tool keeps one Markdown
 * document per working directory under a single data directory:
 *
 *   $XDG_DATA_HOME/opencode-superagent/handoff/<dir-key>/HANDOFF.md
 *   (~/.local/share/opencode-superagent/handoff/...)
 *
 * `<dir-key>` is `dirKeyOf(directory)` — the same slug+hash the partition
 * layer uses, so POSIX/Windows spellings of one directory share one document
 * and a path can never inject `..` into the storage path. Entries are newest
 * first, so a paged read starts with what matters most.
 */

export const HANDOFF_ACTIONS = ["append", "read", "list"] as const
export const HANDOFF_KINDS = ["discovery", "breakthrough", "decision", "pitfall"] as const

export type HandoffAction = (typeof HANDOFF_ACTIONS)[number]
export type HandoffKind = (typeof HANDOFF_KINDS)[number]

export const HANDOFF_KIND_LABELS: Record<HandoffKind, string> = {
  discovery: "发现",
  breakthrough: "突破",
  decision: "决策",
  pitfall: "坑点",
}

export const HandoffInput = Schema.Struct({
  action: Schema.Literals(HANDOFF_ACTIONS),
  kind: Schema.optionalKey(Schema.Literals(HANDOFF_KINDS)),
  title: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  directory: Schema.optionalKey(Schema.String),
  offset: Schema.optionalKey(Schema.Number),
  limit: Schema.optionalKey(Schema.Number),
})

const HandoffOutput = Schema.Struct({ text: Schema.String })

interface HandoffInput {
  readonly action: HandoffAction
  readonly kind?: HandoffKind
  readonly title?: string
  readonly text?: string
  readonly directory?: string
  readonly offset?: number
  readonly limit?: number
}

/** Root of all handoff documents, under the XDG data directory by default. */
export const HANDOFF_DIR_NAME = join("opencode-superagent", "handoff")
export const HANDOFF_FILE_NAME = "HANDOFF.md"
export const HANDOFF_DEFAULT_LIMIT = 8_000
export const HANDOFF_MAX_LIMIT = 20_000
/** A single entry is a conclusion, not a report; larger text belongs in a ticket. */
export const HANDOFF_ENTRY_MAX_CHARS = 8_000
/** Rotate to a timestamped archive instead of growing one document forever. */
export const HANDOFF_MAX_BYTES = 1_000_000
export const HANDOFF_LIST_DEFAULT = 20
export const HANDOFF_LIST_MAX = 100
const HANDOFF_TITLE_MAX = 120

export interface HandoffDeps {
  /** Storage root override (tests): defaults to {@link handoffBaseDirectory}. */
  readonly baseDir?: string
  /** Clock override (tests): defaults to `new Date()`. */
  readonly now?: () => Date
}

/** `$XDG_DATA_HOME/opencode-superagent/handoff`, falling back to `~/.local/share/...`. */
export function handoffBaseDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_DATA_HOME?.trim()
  const dataHome = xdg !== undefined && xdg !== "" && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share")
  return join(dataHome, HANDOFF_DIR_NAME)
}

/** Per-directory storage directory; the name is a safe partition key, never a raw path. */
export function handoffDirectoryFor(directory: string, baseDir: string = handoffBaseDirectory()): string {
  return join(baseDir, dirKeyOf(directory))
}

/** Markdown file that holds one directory's handoff document. */
export function handoffDocumentPath(directory: string, baseDir: string = handoffBaseDirectory()): string {
  return join(handoffDirectoryFor(directory, baseDir), HANDOFF_FILE_NAME)
}

/**
 * The directory a note belongs to: an explicit absolute path when given,
 * otherwise the Router partition's directory, then the gateway cwd.
 */
export function resolveHandoffDirectory(dirKey: string, requested?: string): string | undefined {
  const trimmed = requested?.trim() ?? ""
  if (trimmed !== "") {
    const normalized = normalizeDirectory(trimmed)
    if (normalized === undefined) return undefined
    try {
      return canonicalDirectory(realpathSync(normalized)) ?? normalized
    } catch {
      return normalized
    }
  }
  return (
    directoryOfDirKey(dirKey) ??
    routerDirectoryForPartition(dirKey) ??
    canonicalDirectory(process.cwd()) ??
    process.cwd()
  )
}

function pad(value: number, width: number = 2): string {
  return String(value).padStart(width, "0")
}

/** Human-readable local timestamp for an entry heading. */
export function handoffStamp(date: Date): string {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

/** Filesystem-safe timestamp for archive names. */
function archiveStamp(date: Date): string {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(1, max - 1))}…`
}

function documentHeader(directory: string): string {
  return [
    `# 交接文档 · ${directory}`,
    "",
    "> Superagent Router 维护的关键发现/突破/决策/坑点，最新在上。",
    "> 只记结论与证据（路径、命令、commit、原因）；过程细节留在工单与 Worker 报告里。",
    "",
  ].join("\n")
}

/** Stable fingerprint so an identical entry is not appended twice. */
function entryKey(kind: HandoffKind, title: string, text: string): string {
  return createHash("sha1").update(`${kind}\n${title}\n${text}`).digest("hex").slice(0, 12)
}

function renderEntry(kind: HandoffKind, title: string, text: string, date: Date): string {
  return [
    `## ${handoffStamp(date)} · ${HANDOFF_KIND_LABELS[kind]} · ${title}`,
    `<!-- key:${entryKey(kind, title, text)} -->`,
    text.trimEnd(),
    "",
    "",
  ].join("\n")
}

function writeAtomic(path: string, content: string): void {
  // A unique suffix keeps two overlapping appends (two Routers in one process)
  // from writing the same temp file.
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const temp = `${path}.tmp-${suffix}`
  writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 })
  renameSync(temp, path)
}

export interface HandoffResult {
  readonly output: { readonly text: string }
  readonly content: string
}

function result(text: string): HandoffResult {
  return { output: { text }, content: text }
}

function appendEntry(
  directory: string,
  input: HandoffInput,
  baseDir: string,
  now: Date,
): HandoffResult {
  const title = oneLine(input.title ?? "", HANDOFF_TITLE_MAX)
  if (title === "") return result("handoff: append 需要非空的 title（一行结论）。")
  const text = (input.text ?? "").trim()
  if (text === "") return result("handoff: append 需要非空的 text（事实、路径、原因）。")
  if (text.length > HANDOFF_ENTRY_MAX_CHARS) {
    return result(
      `handoff: text 有 ${text.length} 字，超过单条 ${HANDOFF_ENTRY_MAX_CHARS} 字上限；请只保留结论与关键证据，细节留在工单/报告。`,
    )
  }
  const kind = input.kind ?? "discovery"
  if (!HANDOFF_KINDS.includes(kind)) return result(`handoff: 未知 kind：${kind}`)

  const file = handoffDocumentPath(directory, baseDir)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })

  let existing = ""
  try {
    existing = readFileSync(file, "utf8")
  } catch {
    existing = ""
  }
  let rotated: string | undefined
  if (Buffer.byteLength(existing, "utf8") >= HANDOFF_MAX_BYTES) {
    const archive = join(dirname(file), `HANDOFF.${archiveStamp(now)}.md`)
    renameSync(file, archive)
    existing = ""
    rotated = archive
  }
  if (existing.trim() === "") existing = documentHeader(directory)

  const key = entryKey(kind, title, text)
  if (existing.includes(`<!-- key:${key} -->`)) {
    return result(
      [`交接文档已存在相同条目，未重复写入：${file}`, `目录：${directory}`, `条目：${HANDOFF_KIND_LABELS[kind]} · ${title}`].join(
        "\n",
      ),
    )
  }

  const entry = renderEntry(kind, title, text, now)
  const first = existing.indexOf("\n## ")
  const next =
    first === -1
      ? `${existing.trimEnd()}\n\n${entry}`
      : `${existing.slice(0, first + 1)}${entry}${existing.slice(first + 1)}`
  writeAtomic(file, next)

  const lines = [`已写入交接文档：${file}`, `目录：${directory}`, `条目：${HANDOFF_KIND_LABELS[kind]} · ${title}`]
  if (rotated !== undefined) lines.push(`旧文档已归档：${rotated}`)
  return result(lines.join("\n"))
}

function readDocument(directory: string, input: HandoffInput, baseDir: string): HandoffResult {
  const file = handoffDocumentPath(directory, baseDir)
  let text: string
  let size: number
  try {
    text = readFileSync(file, "utf8")
    size = statSync(file).size
  } catch {
    return result(
      [
        `该目录还没有交接文档：${directory}`,
        `路径：${file}`,
        '需要记录时用 handoff({ action: "append", kind, title, text })。',
      ].join("\n"),
    )
  }

  const rawOffset = input.offset ?? 0
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0
  if (offset >= text.length) {
    return result(`handoff: offset ${offset} 超出文档长度 ${text.length}（${file}）。`)
  }
  const rawLimit = input.limit ?? HANDOFF_DEFAULT_LIMIT
  const limit = Number.isFinite(rawLimit)
    ? Math.min(HANDOFF_MAX_LIMIT, Math.max(1, Math.floor(rawLimit)))
    : HANDOFF_DEFAULT_LIMIT
  const end = Math.min(text.length, offset + limit)
  const lines = [
    `handoff ${directory} (${text.length} chars, ${size} bytes) [${offset}, ${end})`,
    `文件：${file}`,
    "",
    text.slice(offset, end),
  ]
  if (end < text.length) {
    lines.push("", `还有后续：handoff({ action: "read", directory: "${directory}", offset: ${end} })`)
  } else {
    lines.push("", "已到末尾。")
  }
  return result(lines.join("\n"))
}

interface DocumentSummary {
  readonly directory: string
  readonly file: string
  readonly entries: number
  readonly latest: string
  readonly updatedAt: number
}

function summarizeDocument(file: string): DocumentSummary | undefined {
  let text: string
  let updatedAt: number
  try {
    text = readFileSync(file, "utf8")
    updatedAt = statSync(file).mtimeMs
  } catch {
    return undefined
  }
  const heading = text.split("\n", 1)[0] ?? ""
  const marker = heading.indexOf(" · ")
  const directory = marker === -1 ? file : heading.slice(marker + 3).trim()
  const entryHeadings = [...text.matchAll(/^## .+$/gm)].map((match) => match[0])
  // `## <stamp> · <kind> · <title>`: the title is everything after the second separator.
  const latest = entryHeadings[0]?.split(" · ").slice(2).join(" · ").trim() ?? ""
  return { directory, file, entries: entryHeadings.length, latest, updatedAt }
}

function listDocuments(input: HandoffInput, baseDir: string): HandoffResult {
  if (!existsSync(baseDir)) {
    return result(`还没有任何交接文档。存储目录：${baseDir}`)
  }
  const documents: Array<DocumentSummary> = []
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const summary = summarizeDocument(join(baseDir, entry.name, HANDOFF_FILE_NAME))
    if (summary !== undefined) documents.push(summary)
  }
  documents.sort((left, right) => right.updatedAt - left.updatedAt)
  if (documents.length === 0) return result(`还没有任何交接文档。存储目录：${baseDir}`)

  const rawLimit = input.limit ?? HANDOFF_LIST_DEFAULT
  const limit = Number.isFinite(rawLimit)
    ? Math.min(HANDOFF_LIST_MAX, Math.max(1, Math.floor(rawLimit)))
    : HANDOFF_LIST_DEFAULT
  const shown = documents.slice(0, limit)
  const lines = [`交接文档（共 ${documents.length} 个目录，按最近更新排序，显示 ${shown.length}）：`]
  for (const document of shown) {
    const updated = new Date(document.updatedAt).toISOString()
    const latest = document.latest === "" ? "" : ` · 最新：${oneLine(document.latest, 60)}`
    lines.push(`- ${document.directory} · ${document.entries} 条 · ${updated}${latest}`)
  }
  lines.push("", `存储目录：${baseDir}`, '读取：handoff({ action: "read", directory })')
  if (documents.length > shown.length) lines.push(`还有 ${documents.length - shown.length} 个未显示，提高 limit 查看。`)
  return result(lines.join("\n"))
}

/**
 * Shared implementation for the `handoff` tool. `caller` is the host session id
 * from the tool runtime; direct callers pass it too, so the router-only guard
 * cannot be bypassed.
 */
export const runHandoff = Effect.fn("superagent.handoff")(function* (
  input: HandoffInput,
  caller: string,
  deps: HandoffDeps = {},
) {
  const dirKey = yield* requireRouter(caller, "handoff")
  const directory = resolveHandoffDirectory(dirKey, input.directory)
  if (directory === undefined) {
    return yield* new Tool.Error({
      message: `handoff: directory 必须是绝对路径（POSIX /path、Windows C:\\path 或 MSYS /c/path）：${input.directory}`,
    })
  }
  const baseDir = deps.baseDir ?? handoffBaseDirectory()
  const now = deps.now?.() ?? new Date()

  switch (input.action) {
    case "append":
      return appendEntry(directory, input, baseDir, now)
    case "read":
      return readDocument(directory, input, baseDir)
    case "list":
      return listDocuments(input, baseDir)
    default:
      return yield* new Tool.Error({ message: `handoff: 未知 action：${String(input.action)}` })
  }
})

/** Router-only handoff tool, registered with the catalog's `status` permission. */
export const registerHandoff = Effect.fn("superagent.registerHandoff")(function* (ctx: Plugin.Context) {
  yield* ctx.tool.transform((editor) => {
    editor.add({
      name: "handoff",
      description: specFor("handoff").description,
      input: HandoffInput,
      output: HandoffOutput,
      options: { permission: toolPermission(specFor("handoff")) },
      execute: (input, context) => runHandoff(input, context.sessionID),
    })
  })
})
