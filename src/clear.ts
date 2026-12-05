import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import { abortPartitionWorkers } from "./abort.js"
import {
  canonicalDirectory,
  DEFAULT_DIR_KEY,
  dirKeyFor,
  effectiveDirKey,
  threadDirKey,
  threadDirs,
} from "./dirs.js"
import { reportKey } from "./report.js"
import { ensureRouter, pendingID, PENDING_PREFIX } from "./router.js"
import {
  dirScopedKey,
  dirState,
  dirKeyForWorker,
  rememberRouter,
  ROUTER_KEY,
  scanDirScoped,
  scanEntries,
  store,
  threadKey,
  THREAD_PREFIX,
  toSessionID,
  triggerKey,
  TRIGGER_PREFIX,
  workerKey,
} from "./state.js"
import { removeSuperseded } from "./superseded.js"

/**
 * User-facing reset of one directory's superagent partition.
 *
 * OpenCode's built-in `/clear` only opens a new session; it cannot reset a
 * Router because `ensureRouter` reuses the KV/store pointer (see
 * `src/router.ts`). This module is the missing destructive half: it stops and
 * deletes the partition's workers, drops pending triggers, thread affinity and
 * trigger history, removes the old Router session, and creates a fresh one.
 *
 * Tickets are deliberately kept: they are the work ledger, and their history
 * (including the workers just removed) stays auditable. Only the conversation
 * and scheduling state is reset.
 */

export const ClearInput = Schema.Struct({
  directory: Schema.optionalKey(Schema.String),
})

export const ClearOutput = Schema.Struct({
  sessionID: Schema.String,
  text: Schema.String,
})

interface ClearInput {
  readonly directory?: string
}

export interface ClearResult {
  readonly sessionID: string
  readonly text: string
}

/** Remove every KV entry under `prefix` that belongs to `dirKey`. */
const removeScopedPrefix = Effect.fn("superagent.clear.removePrefix")(function* (
  ctx: Plugin.Context,
  dirKey: string,
  prefix: string,
) {
  const entries =
    dirKey === DEFAULT_DIR_KEY
      ? yield* scanEntries(ctx, prefix)
      : (yield* scanDirScoped(ctx, prefix)).filter((entry) => entry.dirKey === dirKey)
  for (const entry of entries) {
    yield* ctx.storage.remove(entry.key).pipe(Effect.catch(() => Effect.void))
  }
  return entries.length
})

/**
 * Clear one partition and rebuild its Router. `directory` is the caller's
 * session directory; with partitioning off it collapses to the default
 * partition, exactly like every other directory-aware path.
 */
export const runClear = Effect.fn("superagent.clear")(function* (
  ctx: Plugin.Context,
  input: ClearInput = {},
) {
  const dirKey = effectiveDirKey(dirKeyFor(input.directory))
  const requested = input.directory === undefined ? undefined : canonicalDirectory(input.directory)
  // Pass the requested directory so a partition that did not exist in memory
  // is rebuilt in the right place, not at the gateway default.
  const dir = dirState(store, dirKey, requested)
  const directory = dir.directory ?? requested

  // Capture what the summary needs before anything is mutated.
  const workers = [...store.workers.values()].filter((worker) => dirKeyForWorker(worker) === dirKey)
  const threadIDs = new Set<string>([...dir.threads.keys(), ...workers.flatMap((worker) => worker.threads)])
  const pendingCount = dir.pending.length
  const triggerCount = dir.triggerTotal

  // 1. Stop and delete this partition's workers. Abort first so a running
  // Worker cannot report into the fresh Router; closing their tickets is the
  // same rule `abort_session` uses.
  const aborted = yield* abortPartitionWorkers(ctx, dirKey, "superagent clear").pipe(
    Effect.catch((cause) =>
      Effect.logWarning("superagent clear: worker abort failed", { cause, dirKey }).pipe(Effect.as([])),
    ),
  )
  for (const worker of workers) {
    yield* ctx.session.remove({ sessionID: toSessionID(worker.sessionID) }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("superagent clear: worker session remove failed", { sessionID: worker.sessionID, cause }),
      ),
    )
    store.workers.delete(worker.sessionID)
    yield* ctx.storage.remove(workerKey(worker.sessionID)).pipe(Effect.catch(() => Effect.void))
    yield* ctx.storage.remove(reportKey(worker.sessionID)).pipe(Effect.catch(() => Effect.void))
  }

  // 2. Drop queued triggers (memory + KV). Truncating the array directly skips
  // the PendingQueue bookkeeping that would mark them as delivered.
  yield* removeScopedPrefix(ctx, dirKey, PENDING_PREFIX)
  dir.pending.length = 0

  // 3. Drop thread affinity and the thread→directory hints that pointed here.
  yield* removeScopedPrefix(ctx, dirKey, THREAD_PREFIX)
  dir.threads.clear()
  for (const threadID of threadIDs) {
    const hint = threadDirs.get(threadID)
    if (hint === undefined) continue
    if (dir.directory !== undefined && hint !== dir.directory) continue
    threadDirs.delete(threadID)
    yield* ctx.storage.remove(threadDirKey(threadID)).pipe(Effect.catch(() => Effect.void))
  }

  // 4. Drop trigger history so the fresh Router starts with no recall tail.
  yield* removeScopedPrefix(ctx, dirKey, TRIGGER_PREFIX)
  dir.triggers.clear()
  dir.triggerTotal = 0

  // 5. Remove the old Router pointer/session. Forget the pointer first:
  // `isRouterSession` then rejects the old session's tools while it is being
  // cleaned up, and `ensureRouter` cannot adopt it again.
  const stored = yield* ctx.storage
    .get(dirScopedKey(ROUTER_KEY, dirKey))
    .pipe(Effect.catch(() => Effect.succeed(undefined)))
  const oldRouter = dir.routerID ?? (typeof stored === "string" ? stored : undefined)
  rememberRouter(dirKey, undefined)
  dir.routerBusy = false
  yield* ctx.storage.remove(dirScopedKey(ROUTER_KEY, dirKey)).pipe(Effect.catch(() => Effect.void))
  if (oldRouter !== undefined) {
    yield* ctx.session.interrupt({ sessionID: toSessionID(oldRouter) }).pipe(
      Effect.catch((cause) => Effect.logWarning("superagent clear: router interrupt failed", { sessionID: oldRouter, cause })),
    )
    yield* ctx.session.remove({ sessionID: toSessionID(oldRouter) }).pipe(
      Effect.catch((cause) => Effect.logWarning("superagent clear: router session remove failed", { sessionID: oldRouter, cause })),
    )
    yield* removeSuperseded(ctx, oldRouter).pipe(Effect.catch(() => Effect.void))
  }

  // 6. Rebuild the Router now, so the caller can navigate straight into it.
  const sessionID = yield* ensureRouter(ctx, { dirKey })

  const label = directory ?? dirKey
  const text = [
    `Superagent 已清空：${label}`,
    `- Worker：${workers.length} 个（中断 ${aborted.length}，会话已删除）`,
    `- pending：${pendingCount} 条`,
    `- thread 亲和：${threadIDs.size} 条`,
    `- trigger 历史：${triggerCount} 条`,
    `- Router：旧会话${oldRouter === undefined ? "无" : ` ${oldRouter} 已删除`}，新会话 ${sessionID}`,
    "工单与目录别名保留。",
  ].join("\n")
  return { sessionID, text }
})
