import type { Plugin } from "@opencode/plugin/effect"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"
import { filterSessionTools } from "../src/context.js"
import {
  HANDOFF_FILE_NAME,
  HANDOFF_MAX_BYTES,
  handoffBaseDirectory,
  handoffDocumentPath,
  resolveHandoffDirectory,
  runHandoff,
} from "../src/handoff.js"
import { store, type WorkerRecord } from "../src/state.js"
import { ROUTER_TOOLS, specFor, toolPermission } from "../src/tools.js"

const ROUTER = "ses_router"
const WORKER = "ses_worker"
const NOW = new Date(2026, 11, 5, 20, 30, 0)

async function succeed<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromise(Effect.exit(effect))
  if (Exit.isFailure(exit)) throw new Error(`expected success, got ${JSON.stringify(exit)}`)
  return exit.value
}

async function failure<A, E>(effect: Effect.Effect<A, E>): Promise<string> {
  const exit = await Effect.runPromise(Effect.exit(effect))
  if (Exit.isSuccess(exit)) throw new Error(`expected failure, got ${JSON.stringify(exit.value)}`)
  return String(exit.cause)
}

let sandbox: string
let baseDir: string

beforeEach(() => {
  store.routerID = ROUTER
  store.workers.clear()
  store.pending.length = 0
  sandbox = mkdtempSync(join(tmpdir(), "handoff-test-"))
  baseDir = join(sandbox, "data")
})

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true })
  store.routerID = undefined
  store.workers.clear()
})

function project(name: string): string {
  const directory = join(sandbox, name)
  mkdirSync(directory, { recursive: true })
  return directory
}

describe("handoff storage layout", () => {
  test("uses the XDG data directory and a per-directory slug+hash subdirectory", () => {
    expect(handoffBaseDirectory({ XDG_DATA_HOME: "/custom/data" })).toBe("/custom/data/opencode-superagent/handoff")
    // Empty or relative XDG_DATA_HOME falls back to ~/.local/share.
    for (const env of [{ XDG_DATA_HOME: "" }, { XDG_DATA_HOME: "relative" }]) {
      expect(handoffBaseDirectory(env)).toContain(join(".local", "share", "opencode-superagent", "handoff"))
    }
  })

  test("a directory argument can never escape the storage root", () => {
    const path = handoffDocumentPath("/../../etc", baseDir)
    expect(path.startsWith(`${baseDir}${sep}`)).toBe(true)
    expect(path.includes("..")).toBe(false)
  })

  test("resolves an explicit path, and falls back to the Router directory", () => {
    const directory = project("explicit")
    expect(resolveHandoffDirectory("default", directory)).toContain("explicit")
    expect(resolveHandoffDirectory("default")).toBeString()
    expect(resolveHandoffDirectory("default", "relative/path")).toBeUndefined()
  })
})

describe("handoff append", () => {
  test("creates the document with a header and the newest entry first", async () => {
    const directory = project("alpha")
    const resolved = resolveHandoffDirectory("default", directory) ?? directory

    const first = await succeed(
      runHandoff(
        { action: "append", kind: "discovery", title: "第一个发现", text: "证据 A", directory },
        ROUTER,
        { baseDir, now: () => NOW },
      ),
    )
    expect(first.content).toContain("已写入交接文档")

    const file = handoffDocumentPath(resolved, baseDir)
    expect(existsSync(file)).toBe(true)
    const initial = readFileSync(file, "utf8")
    expect(initial).toContain(`# 交接文档 · ${resolved}`)
    expect(initial).toContain("## 2026-12-05 20:30:00 · 发现 · 第一个发现")
    expect(initial).toContain("证据 A")

    await succeed(
      runHandoff(
        { action: "append", kind: "breakthrough", title: "第二个突破", text: "证据 B", directory },
        ROUTER,
        { baseDir, now: () => new Date(2026, 11, 5, 20, 31, 0) },
      ),
    )
    const updated = readFileSync(file, "utf8")
    expect(updated.indexOf("第二个突破")).toBeLessThan(updated.indexOf("第一个发现"))
  })

  test("skips an identical entry instead of duplicating it", async () => {
    const directory = project("beta")
    const input = { action: "append" as const, title: "同一结论", text: "同一证据", directory }
    await succeed(runHandoff(input, ROUTER, { baseDir, now: () => NOW }))
    const second = await succeed(runHandoff(input, ROUTER, { baseDir, now: () => new Date() }))
    expect(second.content).toContain("相同条目")
    const file = handoffDocumentPath(resolveHandoffDirectory("default", directory) ?? directory, baseDir)
    const occurrences = readFileSync(file, "utf8").split("同一结论").length - 1
    expect(occurrences).toBe(1)
  })

  test("validates required fields, length and kind", async () => {
    const directory = project("gamma")
    expect((await succeed(runHandoff({ action: "append" }, ROUTER, { baseDir }))).content).toContain(
      "需要非空的 title",
    )
    expect(
      (await succeed(runHandoff({ action: "append", title: "t" }, ROUTER, { baseDir }))).content,
    ).toContain("需要非空的 text")
    expect(
      (
        await succeed(
          runHandoff({ action: "append", title: "t", text: "x".repeat(8_001) }, ROUTER, { baseDir }),
        )
      ).content,
    ).toContain("上限")
    expect(
      (
        await succeed(
          runHandoff(
            { action: "append", title: "t", text: "x", kind: "bogus" as unknown as "discovery" },
            ROUTER,
            { baseDir },
          ),
        )
      ).content,
    ).toContain("未知 kind")
    // A relative directory is rejected before any write.
    expect(
      await failure(
        runHandoff(
          { action: "append", title: "t", text: "x", directory: "relative/path" },
          ROUTER,
          { baseDir },
        ),
      ),
    ).toContain("必须是绝对路径")
    expect(handoffDocumentPath(directory, baseDir)).toBeString()
  })

  test("rotates a full document to a timestamped archive", async () => {
    const directory = project("rotate")
    const resolved = resolveHandoffDirectory("default", directory) ?? directory
    const file = handoffDocumentPath(resolved, baseDir)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "x".repeat(HANDOFF_MAX_BYTES))

    const result = await succeed(
      runHandoff(
        { action: "append", title: "轮转后", text: "新证据", directory },
        ROUTER,
        { baseDir, now: () => NOW },
      ),
    )
    expect(result.content).toContain("归档")
    expect(readFileSync(file, "utf8")).toContain("轮转后")
    const archives = readdirSync(dirname(file)).filter(
      (name) => name !== HANDOFF_FILE_NAME && name.startsWith("HANDOFF.") && name.endsWith(".md"),
    )
    expect(archives.length).toBe(1)
  })
})

describe("handoff read and list", () => {
  test("pages the document and reports the end", async () => {
    const directory = project("reader")
    const resolved = resolveHandoffDirectory("default", directory) ?? directory
    await succeed(
      runHandoff(
        { action: "append", title: "可读条目", text: "0123456789", directory },
        ROUTER,
        { baseDir, now: () => NOW },
      ),
    )

    const page = await succeed(
      runHandoff({ action: "read", directory, offset: 0, limit: 40 }, ROUTER, { baseDir }),
    )
    expect(page.content).toContain(`handoff ${resolved}`)
    expect(page.content).toContain("还有后续")
    const offset = Number(/offset: (\d+)/.exec(page.content)?.[1])
    expect(Number.isFinite(offset)).toBe(true)

    const rest = await succeed(
      runHandoff({ action: "read", directory, offset, limit: 20_000 }, ROUTER, { baseDir }),
    )
    expect(rest.content).toContain("已到末尾")
  })

  test("a missing document is an informational answer, not an error", async () => {
    const directory = project("empty")
    const result = await succeed(
      runHandoff({ action: "read", directory }, ROUTER, { baseDir }),
    )
    expect(result.content).toContain("还没有交接文档")
  })

  test("lists every directory that has a document", async () => {
    await succeed(
      runHandoff({ action: "append", title: "A 结论", text: "A" }, ROUTER, {
        baseDir,
        now: () => NOW,
      }),
    )
    const directory = project("second")
    await succeed(
      runHandoff(
        { action: "append", title: "B 结论", text: "B", directory },
        ROUTER,
        { baseDir, now: () => NOW },
      ),
    )

    const result = await succeed(runHandoff({ action: "list" }, ROUTER, { baseDir }))
    expect(result.content).toContain("共 2 个目录")
    expect(result.content).toContain("A 结论")
    expect(result.content).toContain("B 结论")
  })

  test("an empty store lists nothing", async () => {
    const result = await succeed(runHandoff({ action: "list" }, ROUTER, { baseDir }))
    expect(result.content).toContain("还没有任何交接文档")
  })
})

describe("handoff guard, catalog and registration", () => {
  test("a non-router caller is refused", async () => {
    store.routerID = undefined
    const message = await failure(
      runHandoff({ action: "list" }, WORKER, { baseDir }),
    )
    expect(message).toContain("only available to the router session")
  })

  test("handoff is a router-only catalog tool with an allowed permission", () => {
    expect(ROUTER_TOOLS.has("handoff")).toBe(true)
    expect(toolPermission(specFor("handoff"))).toBe("status")
    const worker: WorkerRecord = {
      sessionID: WORKER,
      threadID: "thread:1",
      threads: ["thread:1"],
      state: "running",
      createdAt: 1,
    }
    store.workers.set(WORKER, worker)
    const routerTools = { handoff: {}, status: {}, read: {} }
    filterSessionTools(ROUTER, routerTools)
    expect(Object.keys(routerTools)).toEqual(["handoff", "status", "read"])
    const workerTools = { handoff: {}, read: {} }
    filterSessionTools(WORKER, workerTools)
    expect(Object.keys(workerTools)).toEqual(["read"])
  })

  test("registration uses the catalog description and permission action", async () => {
    const registered: Array<{ name: string; description: string; options?: { permission?: string } }> = []
    const editor = { add: (tool: (typeof registered)[number]) => registered.push(tool) }
    const ctx = {
      tool: { transform: (fn: (target: typeof editor) => void) => Effect.sync(() => fn(editor)) },
    } as unknown as Plugin.Context
    const { registerHandoff } = await import("../src/handoff.js")
    await Effect.runPromise(Effect.scoped(registerHandoff(ctx)))
    expect(registered.map((tool) => tool.name)).toEqual(["handoff"])
    expect(registered[0]?.options?.permission).toBe("status")
    expect(registered[0]?.description).toBe(specFor("handoff").description)
  })
})
