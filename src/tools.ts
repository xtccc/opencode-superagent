/**
 * The Router tool catalog: one entry per tool the Router session may call.
 *
 * It is the single source of truth for four consumers:
 * - `server.ts` registrations take their description and permission action
 *   from here (`specFor`), which throws when a tool has no entry, so a
 *   registration cannot ship undocumented or invisible;
 * - `context.ts` uses `ROUTER_TOOLS` to strip these router-only tools from a
 *   worker session so it cannot dispatch or mess with tickets;
 * - the Router session's permissions come from `ROUTER_PERMISSIONS` below: the
 *   Router keeps the full host toolset so it can independently verify a
 *   worker's result, and only `ROUTER_PROMPT` keeps it dispatch-first;
 * - the TUI `/tools` command renders the same entries, so a new tool shows up
 *   without touching the command.
 *
 * Parameters are declared for display and checked against the registered input
 * schema in `test/tools.test.ts`, which fails when the two drift apart.
 */

import { DISPATCH_EFFORTS } from "./effort.js"

export type ToolRisk = "read" | "write" | "terminate"
export type ToolGroup = "dispatch" | "query" | "control"

export interface ToolParam {
  readonly name: string
  readonly required: boolean
  readonly type: "string" | "number" | "boolean" | "string[]"
  /** Accepted values when only a fixed set is meaningful. */
  readonly values?: ReadonlyArray<string>
  /** Short note; keep it under one display line (see `describeTool`). */
  readonly note?: string
}

export interface ToolSpec {
  readonly name: string
  readonly group: ToolGroup
  /** Registered verbatim as the description the Router model sees. */
  readonly description: string
  /** One sentence for the `/tools` browser. */
  readonly summary: string
  readonly params: ReadonlyArray<ToolParam>
  readonly risk: ToolRisk
  /**
   * Permission action registered with the tool, which decides catalog
   * visibility. Defaults to the tool name. `Tool.snapshot` drops a tool whose
   * action is wholly denied, so the Router session must allow every action the
   * catalog declares (`ROUTER_PERMISSIONS`), or the tool simply never reaches
   * the model.
   */
  readonly permission?: string
  /** How a call is gated: automatic, or through a permission action. */
  readonly confirmation: string
  /** Extra usage notes for the detail view. */
  readonly usage?: ReadonlyArray<string>
}

export const GROUP_LABELS: Record<ToolGroup, string> = {
  dispatch: "调度类",
  query: "查询类",
  control: "控制类",
}

export const RISK_LABELS: Record<ToolRisk, string> = {
  read: "只读",
  write: "可写",
  terminate: "终止",
}

export const ROUTER_TOOL_SPECS: ReadonlyArray<ToolSpec> = [
  {
    name: "dispatch",
    group: "dispatch",
    description:
      "Dispatch one independent task to a background worker session in the given directory (absolute path). ticketID is required and must be an open/in_progress ticket for this thread with no running worker: create it with ticket_create first. effort optionally sets the worker's reasoning level (low/medium/high/max) and must be one the worker model advertises; omit it to inherit the router's current level. Only the router may call it.",
    summary: "把独立任务派给后台 Worker 会话，不阻塞 Router。",
    params: [
      { name: "task", required: true, type: "string", note: "任务内容" },
      { name: "title", required: false, type: "string", note: "会话标题" },
      { name: "threadID", required: false, type: "string", note: "thread 绑定" },
      { name: "agent", required: false, type: "string", note: "覆盖默认 agent" },
      { name: "effort", required: false, type: "string", values: DISPATCH_EFFORTS, note: "推理档位，缺省继承 Router" },
      { name: "directory", required: false, type: "string", note: "绝对路径" },
      { name: "ticketID", required: true, type: "string", note: "必填，先 ticket_create" },
    ],
    risk: "write",
    confirmation: "自动执行，不逐次确认：先校验工单，再创建 Worker 会话并以队列 prompt 投递任务。",
    usage: [
      "强制：必须先 ticket_create 建单，再 dispatch({ ticketID })；缺 ticketID 直接报错。",
      "工单须为 open/in_progress、属于同一 thread、且没有运行中的 Worker；被拒时按报错补救（补建单 / 等原 Worker 结束或 abort_session 后建新单）再派。",
      "effort 影响 Worker 推理档位：只能取该模型 variants 里的档位，否则报错并列出可用档位；缺省继承 Router 当前档位，且不能与 agent 覆盖同用。",
      "每次派发都要带 directory（绝对路径）；Router 会复用 thread 绑定与目录别名。",
      "同一 thread 的后续消息直投该 Worker，不要重复 dispatch。",
      "派发成功即绑定工单：更新 workerSessionID 并追加到 worker 列表。",
      "同时 attempts+1、state → in_progress；Worker 结束自动结单。",
    ],
  },
  {
    name: "sleep",
    group: "control",
    description:
      'Pause the router for a bounded number of seconds (default 30, range 1..3600) with a real timer, never a busy loop, and return "slept Ns". While waiting it checks every 250ms whether a worker finished or a new event was queued and returns early with "slept Ns of Ms (woken: ...)" instead of sleeping the full time. In Goal mode, call it after dispatch to pause and give the Worker execution time before you check in again. Only the router may call it; tracked worker sessions neither see nor may call it.',
    summary: "暂停指定秒数（默认 30，范围 1..3600，可被 Worker 完成或新事件唤醒），给 Worker 预留执行时间。",
    params: [{ name: "seconds", required: false, type: "number", note: "默认 30，1..3600 的整数" }],
    risk: "read",
    permission: "status",
    confirmation: "只读等待，自动执行（permission: status）；非法秒数直接报错。",
    usage: [
      "Goal 模式：dispatch 后先 sleep，再回来汇总，不要空转轮询 Worker。",
      "seconds 缺省 30；必须是 1..3600 的整数，0/负数/超界/非数字都报错。",
      "真实定时器（Effect.sleep）：等待期间 Router 与其他任务照常推进，不会忙等。",
      "每 250ms 检查 Worker 终态与新 trigger，变化即提前返回。",
      "提前返回的 text 含 woken 与实际睡眠秒数，不伪造睡满。",
      "新 trigger 唤醒后以 steer flush pending，下一步即可见。",
      "Worker 完成通知由 watcher 投递，sleep 不重复投递。",
      "仅 Router 可见；Worker 直调会被拒绝。",
    ],
  },
  {
    name: "ticket_create",
    group: "dispatch",
    description:
      "Create a work ticket before dispatching: title, objective, acceptance criteria (1-10) and an absolute working directory are required. The ticket belongs to the calling Router's partition whatever the directory is: you can dispatch it into any directory later. Returns the ticket id and reuses an open ticket with the same dedupe key in the same thread. Only the router may call it.",
    summary: "建工单：写清目标、验收标准与目录，重复任务自动复用。",
    params: [
      { name: "threadID", required: true, type: "string", note: "thread 标识" },
      { name: "title", required: true, type: "string", note: `≤80 字` },
      { name: "objective", required: true, type: "string", note: "要做什么" },
      { name: "acceptance", required: true, type: "string[]", note: "1-10 条验收标准" },
      { name: "directory", required: true, type: "string", note: "绝对路径" },
      { name: "priority", required: false, type: "string", values: ["p0", "p1", "p2"], note: "默认 p1" },
      { name: "parentTicketID", required: false, type: "string", note: "拆单时指向父单" },
      { name: "dedupeKey", required: false, type: "string", note: "默认按来源+thread+目标生成" },
    ],
    risk: "write",
    permission: "status",
    confirmation: "自动执行：仅建单，不派活；authorization 自动取当前触发器的 id 与原话摘要。",
    usage: [
      "acceptance 为空直接拒绝建单：想不出验收标准就先问用户。",
      "同 thread 已有 open/in_progress 同 dedupeKey 的工单会直接复用（reused=true）。",
    ],
  },
  {
    name: "ticket_list",
    group: "query",
    description:
      "List tickets, optionally filtered by thread, state, update time and limit. Returns id/state/title/priority/worker per ticket. Only the router may call it.",
    summary: "按 thread/状态/时间列出工单（默认 20 条）。",
    params: [
      { name: "threadID", required: false, type: "string", note: "只看该 thread" },
      {
        name: "status",
        required: false,
        type: "string",
        values: ["open", "in_progress", "blocked", "done", "failed", "cancelled", "superseded"],
        note: "状态过滤",
      },
      { name: "since", required: false, type: "number", note: "updatedAt 起始毫秒" },
      { name: "limit", required: false, type: "number", note: "默认 20，上限 100" },
    ],
    risk: "read",
    permission: "status",
    confirmation: "只读，自动执行（permission: status）。",
    usage: ["按 updatedAt 倒序；需要某张单的完整验收标准用 /ticket <id>。"],
  },
  {
    name: "ticket_update",
    group: "control",
    description:
      "Move a ticket along its state machine (open → in_progress → blocked/done/failed/cancelled/superseded, and any closed state → in_progress to reopen) and optionally append a note. Illegal transitions are rejected. Only the router may call it.",
    summary: "推进工单状态或追加备注，非法迁移直接报错。",
    params: [
      { name: "ticketID", required: true, type: "string", note: "工单 ID" },
      {
        name: "status",
        required: false,
        type: "string",
        values: ["open", "in_progress", "blocked", "done", "failed", "cancelled", "superseded"],
        note: "目标状态",
      },
      { name: "note", required: false, type: "string", note: "备注，写入 history" },
    ],
    risk: "write",
    permission: "status",
    confirmation: "自动执行：状态按状态机校验；closed → in_progress 即重开，清除原关闭时间与结论。",
    usage: [
      "结束任务优先用 ticket_close（带 outcome 与 summary），不要手动跳到 done。",
      "要在同一张单上继续时，先用 status=in_progress 重开，再 worker_prompt 原 Worker 或重新 dispatch。",
    ],
  },
  {
    name: "ticket_close",
    group: "control",
    description:
      "Close a ticket with an outcome (done, failed or cancelled) and a summary; records closedAt, closeReason and a history entry. Only the router may call it.",
    summary: "结单：写入结论、关闭时间与历史。",
    params: [
      { name: "ticketID", required: true, type: "string", note: "工单 ID" },
      { name: "outcome", required: true, type: "string", values: ["done", "failed", "cancelled"], note: "结果" },
      { name: "summary", required: true, type: "string", note: "结论，≤500 字" },
    ],
    risk: "write",
    permission: "status",
    confirmation: "自动执行：结单后可用 ticket_update 重开同一张单，不必新建。",
    usage: ["Worker 结束会自动结单；只有在 Router 主动放弃/改判时才手动调用。"],
  },
  {
    name: "status",
    group: "query",
    description:
      "Show a compact status summary: plugin version, router, pending triggers, worker and ticket counts. Only active (non-terminal) workers are listed and no lastReport is included by default. Pass includeFinished=true to also list up to 20 finished workers (newest first) with reports shortened to 120 characters. The reply is hard-capped at 2000 characters. Only the router may call it.",
    summary: "查看版本、Router、pending 与活跃 Worker；已结束的需 includeFinished。",
    params: [
      { name: "includeFinished", required: false, type: "boolean", note: "默认 false，最多 20 条" },
    ],
    risk: "read",
    confirmation: "只读，自动执行（permission: status）。",
    usage: [
      "首行是插件版本与「升级后需重启网关」提示，用来判断网关是否还在跑旧代码。",
      "默认只列活跃（非终态）Worker 且不带 lastReport，输出不超过 2000 字符，避免撑爆 Router 历史。",
      "要回看已结束 Worker 才传 includeFinished=true：最多 20 条、报告截断到 120 字符。",
      "system 状态行只给计数，细节用 status / thread_detail。",
      "worker 行可能带 ctx=<token 数>（机械读取的上下文占用）；要看完整分解用 worker_detail。",
    ],
  },
  {
    name: "thread_detail",
    group: "query",
    description: "Show a thread's trigger history plus its subscribed workers. Only the router may call it.",
    summary: "查看某个 thread 的触发器历史（谁在何时说了什么）与订阅它的 Worker。",
    params: [
      { name: "threadID", required: true, type: "string", note: "thread 标识" },
      { name: "limit", required: false, type: "number", note: "默认 20 条，上限 200" },
      { name: "offset", required: false, type: "number", note: "从最新往前跳过 N 条，默认 0" },
    ],
    risk: "read",
    permission: "status",
    confirmation: "只读，自动执行（permission: status）。",
    usage: [
      "详细信息不在 system 里：需要原文时用它，不要猜。",
      "内存只留最近 200 条；offset/limit 超出时按需从 KV 回源，每次最多补 20 条。",
    ],
  },
  {
    name: "worker_detail",
    group: "query",
    description: "Show a worker's state plus its recent assistant messages. Only the router may call it.",
    summary: "查看某个 Worker 的状态与最近几条 assistant 文本。",
    params: [
      { name: "sessionID", required: true, type: "string", note: "Worker 会话 ID" },
      { name: "messages", required: false, type: "number", note: "默认 5，上限 10" },
    ],
    risk: "read",
    permission: "status",
    confirmation: "只读，自动执行（permission: status）。",
    usage: [
      "用于验收 Worker 的中间结论，不必等它结束。",
      "context usage 一行是宿主的 token 计数（机械读取，不是 Worker 自报），运行中也能看到。",
      "单条消息默认截断 1500 字；要看完整报告用 report_read。",
    ],
  },
  {
    name: "report_read",
    group: "query",
    description:
      "Read the full report text a worker produced when it finished, by character range (offset, limit). Returns the slice plus the total length, truncation state and the next offset. Only the router may call it.",
    summary: "分页读取 Worker 结束报告的完整全文（默认 4000 字/页）。",
    params: [
      { name: "sessionID", required: true, type: "string", note: "Worker 会话 ID" },
      { name: "offset", required: false, type: "number", note: "起始字符偏移，默认 0" },
      { name: "limit", required: false, type: "number", note: "默认 4000，上限 20000" },
    ],
    risk: "read",
    permission: "status",
    confirmation: "只读，自动执行（permission: status）。",
    usage: [
      "只存 Worker 结束时捕获的全文；没有全文记录会直接报错，此时用 worker_detail。",
      "按返回的 nextOffset 翻页，到末尾时提示「已到末尾」。",
    ],
  },
  {
    name: "file_read",
    group: "query",
    description:
      "Read a text file inside the router's workspace or known directories (absolute path, or relative to them), with optional character-range paging (offset, limit; default 8000 chars, max 20000). Secret files (.env, credentials, private keys, certificates), sensitive directories (.ssh/.aws/.git/.gnupg) and paths outside known roots are refused. Returns the slice with total length, size and the next offset. Only the router may call it.",
    summary: "分页读取工作区/已知目录内的文本（默认 8000 字/页，上限 20000），拒绝密钥文件。",
    params: [
      { name: "path", required: true, type: "string", note: "绝对路径或相对已知目录" },
      { name: "offset", required: false, type: "number", note: "起始字符偏移，默认 0" },
      { name: "limit", required: false, type: "number", note: "默认 8000，上限 20000" },
    ],
    risk: "read",
    permission: "status",
    confirmation: "只读，自动执行（permission: status）；越界路径或敏感文件直接拒绝。",
    usage: [
      "仅工作区（网关 cwd）与已知目录（thread 绑定、目录别名、Router 分区目录）内可读；其他路径拒绝。",
      "拒绝 .env、credentials、密钥证书（*.key/*.pem）与 .ssh/.aws/.git 等敏感目录；越界符号链接也拒绝。",
      "按返回的 next offset 翻页，到末尾会提示；单文件上限 2MB，超出派 Worker 分段处理。",
      "这是只读工具：要写/改文件仍派 Worker，file_read 无法修改任何内容。",
    ],
  },
  {
    name: "handoff",
    group: "control",
    description:
      "Maintain the Router's per-directory handoff document: append a discovery, breakthrough, decision or pitfall (title + text), read the document by character range, or list every directory that has one. Documents live under $XDG_DATA_HOME/opencode-superagent/handoff (default ~/.local/share/opencode-superagent/handoff), one slug+hash subdirectory per canonical working directory. append puts the newest entry first, skips an identical entry, caps one entry at 8000 chars and rotates the file to HANDOFF.<timestamp>.md at 1MB. directory is an absolute path; omit it to use the Router's own directory. Only the router may call it.",
    summary: "按目录维护 Router 交接文档：记关键发现/突破/决策/坑点，可读可列。",
    params: [
      { name: "action", required: true, type: "string", values: ["append", "read", "list"], note: "动作" },
      {
        name: "kind",
        required: false,
        type: "string",
        values: ["discovery", "breakthrough", "decision", "pitfall"],
        note: "append 默认 discovery",
      },
      { name: "title", required: false, type: "string", note: "append 必填：一行结论" },
      { name: "text", required: false, type: "string", note: "append 必填：事实/证据" },
      { name: "directory", required: false, type: "string", note: "绝对路径；缺省 Router 目录" },
      { name: "offset", required: false, type: "number", note: "read 起始字符，默认 0" },
      { name: "limit", required: false, type: "number", note: "read 默认 8000；list 默认 20" },
    ],
    risk: "write",
    permission: "status",
    confirmation: "自动执行（permission: status）：只写固定数据目录并按目录分区，不触碰工作区。",
    usage: [
      "存储：$XDG_DATA_HOME/opencode-superagent/handoff/<dirKey>/HANDOFF.md（缺省 ~/.local/share/...），一目录一份。",
      "只记结论与证据（路径、命令、commit、原因）；不写常规进度、原始日志和猜测。",
      "必写：已复验的根因/突破、反直觉约束、后续依赖的决策、反复踩的坑、用户要求记住的事实。",
      "接手目录或重启后先 read，避免重复调查；list 看哪些目录已有交接文档。",
      "相同条目自动跳过；单条上限 8000 字，文件到 1MB 自动归档。",
      "跨会话备忘录，不替代工单、report 与 Worker 会话。Router-only。",
    ],
  },
  {
    name: "worker_prompt",
    group: "control",
    description:
      "Append a follow-up prompt to an existing tracked worker session, delivered with queue (default) or steer; interrupt=true first steers the text and then interrupts the worker with resume. Resumes running/idle/done workers (a done session starts a new execution), so accumulated context is kept. A closed ticket is allowed but the reply reminds you to reopen it with ticket_update(status=in_progress); untracked sessions, the router itself, workers without a ticket, and failed/aborted workers are refused. Only the router may call it.",
    summary: "给已有 Worker 追加提示词（queue/steer），可恢复 done 会话复用上下文；结单单允许但会提示先重开。",
    params: [
      { name: "sessionID", required: true, type: "string", note: "必须是已跟踪的 Worker" },
      { name: "text", required: true, type: "string", note: "追加的提示词，非空" },
      { name: "delivery", required: false, type: "string", values: ["queue", "steer"], note: "默认 queue" },
      { name: "interrupt", required: false, type: "boolean", values: ["true"], note: "先 steer 再 interrupt(resume)" },
    ],
    risk: "write",
    permission: "status",
    confirmation: "仅投递提示词；无工单或 failed/aborted 的 Worker 拒绝，done 会话会被恢复执行。",
    usage: [
      "running/idle/done 的 Worker 可 prompt；Router 自身、未知 session、failed/aborted 拒绝。",
      "工单已关闭时不再拒绝：照常投递，并在回复里提醒用 ticket_update(status=in_progress) 重开该单。",
      "没有关联工单仍然拒绝（fail-closed），避免唤醒无工单的 Worker。",
      "同一 Worker 可被多次 prompt，且一张工单会保留所有关联过的 Worker（workerSessionIDs 列表）。",
      "queue=排队到当前执行之后；steer=下一个 step 边界插入；interrupt=true 先以 steer 入队，再 interrupt({ resume: true })。",
      "文本自动加 [router:follow-up] 来源标记。",
    ],
  },
  {
    name: "abort_session",
    group: "control",
    description:
      "Terminate a tracked worker session: interrupt it, wait for it to settle, mark it aborted and detach it from its thread so later messages fall back to the router. Pass sessionID, or all/stale for batch cleanup. Only the router may call it.",
    summary: "终止/清理 Worker：中断执行、等待收敛、标记 aborted 并从 thread 摘除。",
    params: [
      { name: "sessionID", required: false, type: "string", note: "单个 Worker" },
      { name: "reason", required: false, type: "string", note: "终止原因" },
      { name: "all", required: false, type: "boolean", values: ["true"], note: "终止全部" },
      { name: "stale", required: false, type: "boolean", values: ["true"], note: "只清理已结束" },
    ],
    risk: "terminate",
    permission: "status",
    confirmation: "自动执行（permission: status）：只接受插件跟踪的 Worker，Router 自身与用户会话一律拒绝。",
    usage: [
      "sessionID 与 all/stale 二选一；stale 不会中断运行中的 Worker。",
      "终止后该 thread 的下一条消息回落到 Router 重新 dispatch。",
    ],
  },
]

const specsByName = new Map(ROUTER_TOOL_SPECS.map((spec) => [spec.name, spec]))

/**
 * Router-only catalog tools; `context.ts` strips these from a worker's toolset.
 * The Router itself also keeps the full host toolset (see `ROUTER_PERMISSIONS`).
 */
export const ROUTER_TOOLS: ReadonlySet<string> = new Set(specsByName.keys())

/** Catalog entry for a registered tool. Throws so a registration can never ship undocumented. */
export function specFor(name: string): ToolSpec {
  const spec = specsByName.get(name)
  if (spec === undefined) throw new Error(`superagent tool ${name} has no entry in src/tools.ts`)
  return spec
}

/** The permission action a tool registers with; absent means its own name. */
export const toolPermission = (spec: ToolSpec): string => spec.permission ?? spec.name

/**
 * The Router session's permission ruleset. The Router deliberately keeps the
 * full host toolset (read/bash/edit/write/grep/...): independently verifying a
 * worker's claim needs real tools, and a hard filter would make the check
 * impossible. The dispatch-first discipline lives in `ROUTER_PROMPT` instead,
 * so the Router can still open a file or run one command when a decision
 * hinges on it.
 */
export const ROUTER_PERMISSIONS: ReadonlyArray<{
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny"
}> = [{ action: "*", resource: "*", effect: "allow" }]

/** Behavioral boundaries the Router keeps even though it now has every tool. */
export const ROUTER_LIMITS: ReadonlyArray<string> = [
  "默认不亲自干活：实现、调查、修复、测试与批量改动一律派 Worker；Router 只做对话、分派与验收。",
  "复验是抽样核验，不是重跑：只抽查影响决策的关键步骤，不重做整套测试，也不通读 Worker 已处理的内容。",
  "工具调用要克制：能派 Worker 就不自己动手，读输出只取必要片段，别把大段日志读进上下文。",
  "不能操作非 superagent 会话：abort_session 只接受插件自己创建的 Worker，用户会话、Router 自身和未知 sessionID 一律拒绝。",
  "不能修改自身：改不了自己的 prompt、工具集或配置，也不能终止自己所在的 Router 会话。",
  "不能直接和 Worker 的模型对话：只能 dispatch 任务，或读它的状态、最近 assistant 消息与报告全文（report_read）。",
  "不能跨网关或跨进程：状态存在网关进程内存与 KV，重启后按 KV 恢复，不跨机器同步。",
]

/** Detail views render inside the medium dialog, so keep lines inside its text column. */
const DETAIL_WIDTH = 52

/** Terminal cells a string occupies: CJK and fullwidth forms take two. */
export function displayWidth(text: string): number {
  let width = 0
  for (const char of text) width += fullWidth(char.codePointAt(0) ?? 0) ? 2 : 1
  return width
}

function fullWidth(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3fffd)
  )
}

/** CJK punctuation that must not start a line, so it stays attached to the previous unit. */
const NO_BREAK_BEFORE = "，。、；：！？）》」』】…"

/** Atomic wrap units: Latin words stay whole, CJK breaks between characters. */
function tokens(text: string): Array<string> {
  const result: Array<string> = []
  let word = ""
  for (const char of text) {
    if (char === " " || fullWidth(char.codePointAt(0) ?? 0)) {
      if (word !== "") result.push(word)
      word = ""
      const previous = result.at(-1)
      if (NO_BREAK_BEFORE.includes(char) && previous !== undefined) {
        result[result.length - 1] = `${previous}${char}`
        continue
      }
      result.push(char)
      continue
    }
    word += char
  }
  if (word !== "") result.push(word)
  return result
}

/**
 * Wrap by cell width: Latin words stay whole, CJK text has no spaces so it
 * breaks between characters, and a word wider than the line is split.
 */
export function wrapText(text: string, width: number): Array<string> {
  const lines: Array<string> = []
  let line = ""
  let cells = 0
  const push = (unit: string) => {
    const unitWidth = displayWidth(unit)
    if (cells + unitWidth > width && line !== "") {
      lines.push(line.trimEnd())
      line = ""
      cells = 0
    }
    line += unit
    cells += unitWidth
  }
  for (const token of tokens(text)) {
    if (token === " ") {
      if (line !== "") push(token)
      continue
    }
    if (displayWidth(token) > width) for (const char of token) push(char)
    else push(token)
  }
  if (line !== "") lines.push(line.trimEnd())
  return lines
}

/** One bulleted item, with continuation lines indented under the text. */
function bullet(text: string, width: number): Array<string> {
  // Wrap two cells narrower than the column: continuation lines pay the two
  // cells of indentation, so the rendered line must not exceed `width`.
  return wrapText(`· ${text}`, width - 2).map((line, index) => (index === 0 ? line : `  ${line}`))
}

/** A labelled paragraph whose continuation lines line up under the text. */
function labelled(label: string, text: string, width: number): Array<string> {
  const indent = " ".repeat(displayWidth(label))
  return wrapText(`${label}${text}`, width).map((line, index) => (index === 0 ? line : `${indent}${line}`))
}

function pad(text: string, width: number): string {
  return `${text}${" ".repeat(Math.max(0, width - displayWidth(text)))}`
}

function paramLine(param: ToolParam, nameWidth: number): string {
  const required = param.required ? "必填" : "可选"
  const type = param.values === undefined ? param.type : `${param.type} ${param.values.join("|")}`
  const note = param.note === undefined ? "" : `  ${param.note}`
  return `${pad(param.name, nameWidth)}${required} ${type}${note}`
}

/** Full description of one tool: summary, parameter table, risk and usage notes. */
export function describeTool(spec: ToolSpec, width = DETAIL_WIDTH): string {
  const lines = [`${spec.name} · ${GROUP_LABELS[spec.group]} · ${RISK_LABELS[spec.risk]}`]
  lines.push(...wrapText(spec.summary, width))
  if (spec.params.length === 0) {
    lines.push("", "参数：无")
  } else {
    const nameWidth = Math.max(...spec.params.map((param) => displayWidth(param.name))) + 2
    const indent = " ".repeat(nameWidth + 7)
    lines.push("", "参数")
    for (const param of spec.params) {
      const [head, ...rest] = wrapText(paramLine(param, nameWidth), width - 2)
      if (head !== undefined) lines.push(`  ${head}`)
      // Continuation lines sit under the type column, so re-wrap them at the
      // remaining width or a long token would overflow the dialog.
      for (const line of rest.length === 0 ? [] : wrapText(rest.join(" "), width - indent.length)) {
        lines.push(`${indent}${line}`)
      }
    }
  }
  lines.push("", ...labelled("确认：", spec.confirmation, width))
  for (const note of spec.usage ?? []) lines.push(...bullet(note, width))
  return lines.join("\n")
}

/** The capability-boundary section shared by `/tools`. */
export function describeLimits(width = DETAIL_WIDTH): string {
  const lines = ["Router 以调度为主。明确的边界：", ""]
  for (const limit of ROUTER_LIMITS) lines.push(...bullet(limit, width))
  return lines.join("\n")
}
