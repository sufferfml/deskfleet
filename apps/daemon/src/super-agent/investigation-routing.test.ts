import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import type { AgentActor, AgentCommand, AgentEvent, AgentMethod, AgentReceipt, AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { SuperSnapshot } from "@deskfleet/protocol/super-agent"
import { BackendAgent } from "../../../../scripts/fixtures/backend-agent.ts"
import { AgentChannel } from "../agent/channel.ts"
import { AgentSessions } from "../agent/sessions.ts"
import { DaemonCatalog } from "../machine/catalog.ts"
import { AgentProviders } from "../providers/providers.ts"
import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import {
  formatEvidenceHandoffSummary,
  HANDOFF_EVIDENCE_MAX_ITEM_CHARS,
  HANDOFF_EVIDENCE_MAX_TOTAL_CHARS,
  READ_ONLY_INVESTIGATION_BOUNDARY,
  selectReadOnlyMode,
  type SuperEvidenceEntry,
} from "./evidence-handoff.ts"
import { superDecisionInstructions, superDecisionSchema } from "./model.ts"
import { frontendContext, routeSuperMessage, type SuperRouteContext, type SuperRouteResult } from "./router.ts"
import { SuperAgentService } from "./service.ts"
import { emptyState, type StoredSuperMessage, type StoredSuperTicket, type SuperRoom, type SuperStateStore, type SuperUserState } from "./state.ts"
import { LocalSuperStore } from "./store.ts"
import type { SuperWorkers } from "./worker.ts"
import { superWorkspaces } from "./workspaces.ts"

const actor: AgentActor = { kind: "user", userId: "alice", deviceId: "mac-1" }
const workspaceId = "ws-A"
const time = () => new Date().toISOString()

function baseContext(text: string): SuperRouteContext {
  return {
    workspaceId,
    text,
    focusTicketId: "T17",
    recentTicketIds: ["T17", "T23"],
    recent: [
      { role: "user", text: "之前网络排查结论是什么？", ticketId: "T17" },
      { role: "assistant", text: "已记录历史排查结论。", ticketId: "T17" },
    ],
    workspaces: [
      { id: "ws-A", name: "DeskFleet" },
      { id: "ws-B", name: "DeskFleet", folderHint: "work/deskfleet-b" },
    ],
    providers: [{ id: "codex", name: "Codex" }],
    tickets: [
      { id: "T17", title: "登录超时排查", scope: "只读排查登录超时根因", readOnly: true, summary: "已排除网络原因：内网 RTT < 2ms，超时发生在本地锁竞争。", sessionId: "sess-17" },
      { id: "T23", title: "归档状态排查", scope: "只读排查归档后转圈问题", readOnly: true, status: "working", summary: "正在检查状态同步链路", sessionId: "sess-23" },
    ],
    history: [{ id: "sess-17", title: "历史登录超时排查" }],
  }
}

class MemoryState implements SuperStateStore {
  data = new Map<string, SuperUserState>()
  get(uid: string) { return structuredClone(this.data.get(uid)) }
  users() { return [...this.data.keys()] }
  async update<T>(uid: string, init: () => SuperUserState, edit: (state: SuperUserState) => T) {
    const next = this.get(uid) || init()
    const result = edit(next)
    this.data.set(uid, next)
    return result
  }
}

async function until(check: () => boolean | Promise<boolean>, label = "condition") {
  for (let i = 0; i < 400; i++) {
    if (await check()) return
    await delay(5)
  }
  assert.fail(`Timed out waiting for ${label}`)
}

function unitFixture(providers: { id: string; name: string; template?: string }[] = [{ id: "codex", name: "Codex" }]) {
  const store = new MemoryState()
  const sessions = new Map<string, AgentSnapshot>()
  const receipts = new Map<string, AgentCommand>()
  const events = new Map<string, AgentEvent[]>()
  const listeners = new Set<(event: AgentEvent) => void>()
  const calls: { method: AgentMethod; args: Record<string, unknown> }[] = []
  let route: typeof routeSuperMessage = async ctx => ({
    reason: "read-only investigation",
    actions: [{ kind: "create", title: "归档转圈调查", scope: "只读调查归档后仍转圈的根因", prompt: ctx.text, readOnly: true }],
  })
  let customHandle: ((method: AgentMethod, args: Record<string, unknown>, who: AgentActor, fallback: () => Promise<unknown>) => Promise<unknown>) | undefined

  function createSession(id: string, ws: string, provider = "codex", yolo?: boolean) {
    const session: AgentSessionRecord = {
      id, title: id, workspaceId: ws, provider, providerSessionId: `prov-${id}`,
      context: "directory", lifecycle: "ready", archiveState: "active",
      ...(yolo ? { yolo: true } : {}),
      createdAt: time(), updatedAt: time(), lastEventSeq: "0",
      capabilities: { resume: true, steering: true },
    }
    const snapshot: AgentSnapshot = { session, runs: [], turns: [], inputs: [], permissions: [], elicitations: [] }
    sessions.set(id, snapshot)
    events.set(id, [])
    return snapshot
  }

  const defaultHandle = async (method: AgentMethod, args: Record<string, unknown>, who: AgentActor) => {
    const a = args as Record<string, string>
    calls.push({ method, args: structuredClone(args) })
    let sessionId = a.sessionId
    let result: AgentSnapshot | AgentReceipt
    if (method === "_deskfleet/session/create") {
      sessionId = `session-${a.operationId}`
      result = createSession(sessionId, a.workspaceId!, a.provider, Boolean(args.yolo))
    } else if (method === "_deskfleet/input/submit") {
      const inputId = `input-${a.operationId}`
      const snap = sessions.get(sessionId!)
      if (snap) {
        snap.inputs.push({
          id: inputId, sessionId: sessionId!, submissionCommandId: a.operationId!, author: who,
          content: Array.isArray(args.content) ? args.content as AgentSnapshot["inputs"][number]["content"] : [],
          acceptedSeq: "1", state: "delivered", requestedDelivery: "backlog", createdAt: time(),
        })
      }
      result = { operationId: a.operationId!, sessionId: sessionId!, commandId: a.operationId!, inputId }
    } else {
      result = { operationId: a.operationId!, sessionId: sessionId!, commandId: a.operationId!, inputId: `input-${a.operationId}` }
    }
    receipts.set(a.operationId!, {
      method, actor: who, params: structuredClone(args), id: a.operationId!, operationId: a.operationId!,
      sessionId, status: "completed", result, isCanonical: true, receivedAt: time(),
    })
    return result
  }

  const workers: SuperWorkers = {
    handle(method, args, who) {
      const params = (args ?? {}) as Record<string, unknown>
      if (customHandle) return customHandle(method, params, who, () => defaultHandle(method, params, who)) as Promise<never>
      return defaultHandle(method, params, who) as Promise<never>
    },
    onEvent(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
    journal: {
      async list() { return [...sessions.values()].map(s => structuredClone(s.session)) },
      async read(id) { const s = sessions.get(id); if (!s) throw new Error("Unknown session"); return structuredClone(s) },
      async commands(id) { return [...receipts.values()].filter(r => r.sessionId === id) },
      async command(id) { return structuredClone(receipts.get(id)) || null },
      async history(id, seq, limit = 100) {
        return structuredClone((events.get(id) || []).filter(e => BigInt(e.seq) > BigInt(seq)).slice(0, limit))
      },
    },
  }

  const service = () => new SuperAgentService({
    registration: () => ({ teamId: "team", machineId: "machine" }),
    coordinatorModel: () => async () => ({ reason: "unused", actions: [{ kind: "answer", text: "ok" }] }),
    coordinatorOptions: async () => ({ models: [{ id: "m1", name: "M1", reasoningEfforts: ["low"] }], defaultModel: "m1", defaultReasoningEfforts: ["low"] }),
    agents: workers,
    store,
    authorize: async who => who,
    ensureDefaultWorkspace: async () => "default-ws",
    workspaces: async (_uid, includePrivate) => [
      ...(includePrivate ? [{ id: "default-ws", name: "default-ws", roots: [] }] : []),
      { id: workspaceId, name: "DeskFleet", roots: [] },
    ],
    providers: () => providers,
    route: (ctx, opts) => route(ctx, opts),
  })

  const send = (s: SuperAgentService, messageId: string, text: string, extra: Record<string, unknown> = {}) =>
    s.handle("_deskfleet/super-agent/send", { workspaceId, messageId, text, ...extra }, actor)
  const snap = (s: SuperAgentService) => s.handle("_deskfleet/super-agent/snapshot", { workspaceId }, actor)

  return {
    store, sessions, receipts, calls, workers, service, send, snap,
    setRoute: (fn: typeof route) => { route = fn },
    setHandle: (fn: typeof customHandle) => { customHandle = fn },
  }
}

test("decision schema and instructions encode read-only authority, foreground/worker division, and 5-round/12-item budget", () => {
  assert.match(JSON.stringify(superDecisionSchema), /"readOnly"/u)
  assert.match(superDecisionInstructions, /readOnly=true/u)
  assert.match(superDecisionInstructions, /5 evidence rounds/iu)
  assert.match(superDecisionInstructions, /12 cumulative evidence items/iu)
  assert.match(superDecisionInstructions, /never dispatch a worker merely to gather facts/iu)
  assert.match(superDecisionInstructions, /FIRST decision/u)
  assert.match(superDecisionInstructions, /never by conversation turn count or number of lightweight reads/iu)
  assert.match(superDecisionInstructions, /capability boundaries/iu)
  assert.match(superDecisionInstructions, /continue a single active non-stopped readOnly ticket/iu)
  assert.match(superDecisionInstructions, /never route a read-only check into a write-authorized ticket/iu)
  assert.match(superDecisionInstructions, /without requiring a preliminary read round/iu)
  assert.match(superDecisionInstructions, /create a NEW write ticket/u)
})

test("division of labor: historical conclusion answers directly; unknown root cause dispatches read-only investigation on first pass; continuity & stopped-ticket boundaries hold", async () => {
  // 1. Historical conclusion: "上次为什么排除了网络原因？" -> foreground checks history/ticket and answers directly.
  let historyCalls = 0
  const historicalAnswer = await routeSuperMessage(baseContext("上次为什么排除了网络原因？"), {
    evidence: async req => {
      if (req.kind === "ticket") return JSON.stringify({ title: "登录超时排查", summary: "RTT < 2ms，排除网络原因，根因是本地锁竞争。", sessionId: "sess-17" })
      return JSON.stringify({ messages: [{ role: "assistant", text: "实测 RTT < 2ms，排除网络波动。" }] })
    },
    model: async packet => {
      historyCalls++
      const dir = packet.directory as Array<{ id: string; readOnly?: boolean }>
      assert.equal(dir.find(t => t.id === "T17")?.readOnly, true)
      if (historyCalls === 1) return { reason: "check prior ticket conclusion", actions: [{ kind: "evidence", request: { kind: "ticket", ticketId: "T17" } }] }
      assert.match(JSON.stringify(packet.evidence), /RTT < 2ms/u)
      return { reason: "answered from historical ticket", actions: [{ kind: "answer", ticketId: "T17", text: "上次排查确认内网 RTT < 2ms，排除了网络原因，实际原因是本地锁竞争。" }] }
    },
  })
  assert.equal(historyCalls, 2)
  assert.equal(historicalAnswer.actions[0]?.kind, "answer")

  // 2. Unknown root cause: "这个任务明明已经归档，为什么还在转圈？帮我查清原因" -> first decision creates read-only investigation.
  let rootCauseCalls = 0
  const investigation = await routeSuperMessage(baseContext("这个任务明明已经归档，为什么还在转圈？帮我查清原因"), {
    model: async () => {
      rootCauseCalls++
      return {
        reason: "unknown root cause requires read-only investigation",
        actions: [{
          kind: "create",
          title: "排查归档后仍转圈",
          scope: "只读调查归档后状态仍转圈的根因，不修改代码",
          prompt: "调查任务归档后界面仍在转圈的原因，只查原因不改文件。",
          readOnly: true,
        }],
      }
    },
  })
  assert.equal(rootCauseCalls, 1)
  assert.equal(investigation.actions[0]?.kind, "create")
  assert.equal(investigation.actions[0]?.kind === "create" && investigation.actions[0].readOnly, true)

  // 3. Explicit continuation of the same non-stopped read-only investigation reuses the ticket.
  const continued = await routeSuperMessage({
    ...baseContext("顺便查一下前端快照轮询是不是没清理，先别改代码"),
    quote: { text: "正在检查状态同步链路", ticketId: "T23" },
  }, {
    model: async packet => {
      const cards = packet.cards as Array<{ id: string; readOnly?: boolean }>
      assert.equal(cards.find(c => c.id === "T23")?.readOnly, true)
      return { reason: "same active read-only investigation", actions: [{ kind: "continue", ticketId: "T23", prompt: "顺便检查前端快照轮询是否遗漏清理状态，只读排查" }] }
    },
  })
  assert.equal(continued.actions[0]?.kind, "continue")
  assert.equal(continued.actions[0]?.kind === "continue" && continued.actions[0].ticketId, "T23")

  // 4. Referencing a stopped ticket without explicit resume creates a new read-only investigation and leaves the old ticket stopped.
  const stoppedCtx: SuperRouteContext = {
    ...baseContext("基于刚才那个排查线索，帮我查一下归档后为什么还在转圈"),
    quote: { text: "已停止", ticketId: "T23" },
    tickets: [
      baseContext("").tickets[0]!,
      { ...baseContext("").tickets[1]!, status: "stopped" },
    ],
  }
  let stoppedCalls = 0
  const newFromStopped = await routeSuperMessage(stoppedCtx, {
    model: async packet => {
      stoppedCalls++
      if (stoppedCalls === 1) {
        // Attempting to implicitly continue the stopped ticket MUST be rejected in code.
        return { reason: "try continue stopped", actions: [{ kind: "continue", ticketId: "T23", prompt: "继续查" }] }
      }
      assert.match(String(packet.validationError), /stopped ticket/iu)
      return {
        reason: "open new read-only investigation referencing stopped ticket",
        actions: [{ kind: "create", title: "归档转圈新调查", scope: "只读调查归档转圈根因", prompt: "参考 T23 线索新开只读调查", ticketId: "T23", readOnly: true }],
      }
    },
  })
  assert.equal(stoppedCalls, 2)
  assert.equal(newFromStopped.actions[0]?.kind, "create")
  assert.equal(newFromStopped.actions[0]?.kind === "create" && newFromStopped.actions[0].readOnly, true)
  assert.equal(newFromStopped.actions[0]?.kind === "create" && newFromStopped.actions[0].ticketId, "T23")

  // 5. Explicit resume of the stopped ticket succeeds with resumeStopped: true.
  const resumed = await routeSuperMessage({ ...stoppedCtx, text: "恢复刚才停掉的归档状态排查" }, {
    model: async () => ({
      reason: "user explicitly asked to resume stopped investigation",
      actions: [{ kind: "continue", ticketId: "T23", prompt: "恢复归档状态排查", resumeStopped: true }],
    }),
  })
  assert.equal(resumed.actions[0]?.kind, "continue")
  assert.equal(resumed.actions[0]?.kind === "continue" && resumed.actions[0].resumeStopped, true)

  // 6. Multiple plausible projects or tickets -> clarify.
  const ambiguous = await routeSuperMessage(baseContext("帮我查一下 DeskFleet 里的那个状态问题"), {
    model: async () => ({
      reason: "multiple workspaces match DeskFleet",
      actions: [{ kind: "clarify", text: "有两个同名项目 DeskFleet（ws-A 与 ws-B work/deskfleet-b），请问查哪一个？" }],
    }),
  })
  assert.equal(ambiguous.actions[0]?.kind, "clarify")
})

test("dual evidence budget: 5 rounds x 1 item = 5 delivers last batch for final judgment (answer, read-only handoff, or clarify)", async () => {
  for (const finalKind of ["answer", "create", "clarify"] as const) {
    const readPaths: string[] = []
    const observedBudgets: Array<{ roundsUsed: number; remainingRounds: number; itemsUsed: number; remainingItems: number; exhausted: boolean; remainingReads: number }> = []
    let calls = 0
    const result = await routeSuperMessage(baseContext("排查归档后转圈原因"), {
      evidence: async req => {
        assert.equal(req.kind, "read")
        readPaths.push(req.path!)
        return JSON.stringify({ workspaceId, rootIndex: 0, path: req.path, firstLine: 1, text: `CLUE_${req.path}: archiveState not cleared in ${req.path}`, truncated: false })
      },
      model: async packet => {
        calls++
        const b = packet.evidenceBudget as typeof observedBudgets[number]
        observedBudgets.push({ ...b, remainingReads: packet.remainingReads as number })
        if (calls <= 5) {
          return {
            reason: `round ${calls}`,
            actions: [{ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: `src/file-${calls}.ts` } }],
          }
        }
        // Final judgment pass after round 5 MUST see the 5th batch AND exhausted budget!
        assert.equal((packet.evidence as unknown[]).length, 5)
        assert.match(JSON.stringify(packet.evidence), /CLUE_src\/file-5\.ts/u)
        assert.equal(b.roundsUsed, 5)
        assert.equal(b.remainingRounds, 0)
        assert.equal(b.itemsUsed, 5)
        assert.equal(b.remainingItems, 0)
        assert.equal(b.exhausted, true)
        assert.equal(packet.remainingReads, 0)
        if (finalKind === "answer") return { reason: "enough evidence after 5 rounds", actions: [{ kind: "answer", text: "根据 file-5.ts 已查清原因。" }] }
        if (finalKind === "clarify") return { reason: "missing user-only choice", actions: [{ kind: "clarify", text: "请问要排查桌面端还是 Web 端？" }] }
        return {
          reason: "need deeper worker investigation",
          actions: [{
            kind: "create",
            title: "深入排查归档转圈",
            scope: "只读排查归档后仍转圈根因",
            prompt: "已有 file-1..5 线索，待查线索：核对 snapshot replay 是否漏清 status。",
            readOnly: true,
          }],
        }
      },
    })
    assert.equal(readPaths.length, 5)
    assert.equal(calls, 6)
    assert.equal(result.actions[0]?.kind, finalKind)
    assert.ok(result.evidenceSummary?.includes("CLUE_src/file-5.ts"))
    assert.deepEqual(observedBudgets.map(b => [b.roundsUsed, b.remainingRounds, b.itemsUsed, b.remainingItems, b.exhausted, b.remainingReads]), [
      [0, 5, 0, 12, false, 12],
      [1, 4, 1, 11, false, 11],
      [2, 3, 2, 10, false, 10],
      [3, 2, 3, 9, false, 9],
      [4, 1, 4, 8, false, 8],
      [5, 0, 5, 0, true, 0],
    ])
  }
})

test("dual evidence budget: 2 rounds x 6 items = 12 delivers last batch for final judgment and reports 0 remaining reads", async () => {
  const readPaths: string[] = []
  let calls = 0
  const result = await routeSuperMessage(baseContext("排查归档后转圈原因"), {
    evidence: async req => {
      assert.equal(req.kind, "read")
      readPaths.push(req.path!)
      return JSON.stringify({ workspaceId, rootIndex: 0, path: req.path, firstLine: 1, text: `EVIDENCE_${req.path}`, truncated: false })
    },
    model: async packet => {
      calls++
      const b = packet.evidenceBudget as { roundsUsed: number; remainingRounds: number; itemsUsed: number; remainingItems: number; exhausted: boolean }
      if (calls === 1) {
        assert.deepEqual(b, { roundsUsed: 0, maxRounds: 5, remainingRounds: 5, itemsUsed: 0, maxItems: 12, remainingItems: 12, exhausted: false })
        return {
          reason: "batch 1 of 6",
          actions: Array.from({ length: 6 }, (_, i) => ({
            kind: "evidence",
            request: { kind: "read", workspaceId, rootIndex: 0, path: `src/a${i + 1}.ts` },
          })),
        }
      }
      if (calls === 2) {
        assert.deepEqual(b, { roundsUsed: 1, maxRounds: 5, remainingRounds: 4, itemsUsed: 6, maxItems: 12, remainingItems: 6, exhausted: false })
        return {
          reason: "batch 2 of 6",
          actions: Array.from({ length: 6 }, (_, i) => ({
            kind: "evidence",
            request: { kind: "read", workspaceId, rootIndex: 0, path: `src/b${i + 1}.ts` },
          })),
        }
      }
      // After 2 rounds reading 12 items, budget MUST be exhausted with remainingRounds=0, remainingItems=0, remainingReads=0!
      assert.deepEqual(b, { roundsUsed: 2, maxRounds: 5, remainingRounds: 0, itemsUsed: 12, maxItems: 12, remainingItems: 0, exhausted: true })
      assert.equal(packet.remainingReads, 0)
      assert.equal((packet.evidence as unknown[]).length, 12)
      assert.match(JSON.stringify(packet.evidence), /EVIDENCE_src\/b6\.ts/u)
      return {
        reason: "handoff with all 12 items",
        actions: [{
          kind: "create",
          title: "归档转圈深度调查",
          scope: "只读调查归档后转圈问题",
          prompt: "待查线索：核对 b6.ts 中的 replay 状态回写逻辑。",
          readOnly: true,
        }],
      }
    },
  })
  assert.equal(calls, 3)
  assert.equal(readPaths.length, 12)
  assert.equal(result.actions[0]?.kind, "create")
  assert.ok(result.evidenceSummary)
  assert.ok(result.evidenceSummary.length <= HANDOFF_EVIDENCE_MAX_TOTAL_CHARS)
  assert.match(result.evidenceSummary, /EVIDENCE_src\/b6\.ts/u)
})

test("partial remaining quota: at 10/12 read, requesting 3 reads rejects the entire batch without deducting quota and reports exactly 2 remaining", async () => {
  for (const recoveryMode of ["shrink_to_2", "answer_directly"] as const) {
    const readPaths: string[] = []
    let calls = 0
    const result = await routeSuperMessage(baseContext("查一下 12 条边界"), {
      evidence: async req => {
        assert.equal(req.kind, "read")
        readPaths.push(req.path!)
        return JSON.stringify({ workspaceId, rootIndex: 0, path: req.path, firstLine: 1, text: `DATA_${req.path}`, truncated: false })
      },
      model: async packet => {
        calls++
        const b = packet.evidenceBudget as { roundsUsed: number; remainingRounds: number; itemsUsed: number; remainingItems: number; exhausted: boolean }
        if (calls === 1) {
          return {
            reason: "read 6",
            actions: Array.from({ length: 6 }, (_, i) => ({ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: `r1-${i}.ts` } })),
          }
        }
        if (calls === 2) {
          return {
            reason: "read 4 (total 10)",
            actions: Array.from({ length: 4 }, (_, i) => ({ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: `r2-${i}.ts` } })),
          }
        }
        if (calls === 3) {
          assert.equal(b.itemsUsed, 10)
          assert.equal(b.remainingItems, 2)
          assert.equal(b.roundsUsed, 2)
          assert.equal(b.remainingRounds, 3)
          // Request 3 when only 2 remain -> entire batch must be rejected without reading any!
          return {
            reason: "over-budget batch of 3",
            actions: [
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "over-1.ts" } },
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "over-2.ts" } },
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "over-3.ts" } },
            ],
          }
        }
        if (calls === 4) {
          // Verify ZERO items from the rejected batch were read and NO quota was deducted!
          assert.equal(readPaths.length, 10)
          assert.ok(!readPaths.some(p => p.startsWith("over-")))
          assert.equal(b.itemsUsed, 10)
          assert.equal(b.remainingItems, 2)
          assert.equal(b.roundsUsed, 2)
          assert.equal(b.remainingRounds, 3)
          assert.equal(packet.remainingReads, 2)
          assert.match(String(packet.validationError), /only 2 reads remain/iu)
          assert.match(String(packet.validationError), /0 items were read/iu)
          if (recoveryMode === "answer_directly") {
            return { reason: "enough evidence without reading more", actions: [{ kind: "answer", text: "已有 10 条证据足够直接回答。" }] }
          }
          return {
            reason: "shrink batch to 2",
            actions: [
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "final-1.ts" } },
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "final-2.ts" } },
            ],
          }
        }
        // Pass 5 after shrinking to 2: all 12 items now available, exhausted=true!
        assert.equal(readPaths.length, 12)
        assert.equal(b.itemsUsed, 12)
        assert.equal(b.remainingItems, 0)
        assert.equal(b.exhausted, true)
        assert.match(JSON.stringify(packet.evidence), /DATA_final-2\.ts/u)
        return { reason: "answered after shrinking to 2", actions: [{ kind: "answer", text: "缩减到 2 条后拿到 final-2.ts，已确认原因。" }] }
      },
    })
    assert.equal(result.actions[0]?.kind, "answer")
    assert.equal(readPaths.length, recoveryMode === "shrink_to_2" ? 12 : 10)
  }
})

test("formatEvidenceHandoffSummary compresses 12 verbose items to <= 6,000 total chars and ~400 chars per item while preserving key clues", () => {
  const entries: SuperEvidenceEntry[] = Array.from({ length: 12 }, (_, i) => ({
    request: { kind: "read", workspaceId, rootIndex: 0, path: `apps/daemon/src/super-agent/module-${i + 1}.ts`, line: (i + 1) * 10 },
    result: JSON.stringify({
      workspaceId,
      rootIndex: 0,
      path: `apps/daemon/src/super-agent/module-${i + 1}.ts`,
      firstLine: (i + 1) * 10,
      text: `HEAD_CLUE_${i + 1}: archiveState check in module-${i + 1}.ts\n` + "padding ".repeat(220) + `\nTAIL_CLUE_${i + 1}: status='working' not cleared on archive`,
      truncated: false,
    }),
  }))
  const summary = formatEvidenceHandoffSummary(entries)
  assert.ok(summary.length <= HANDOFF_EVIDENCE_MAX_TOTAL_CHARS, `expected <= ${HANDOFF_EVIDENCE_MAX_TOTAL_CHARS}, got ${summary.length}`)
  const blocks = summary.split("\n\n")
  assert.equal(blocks.length, 12)
  for (let i = 0; i < 12; i++) {
    const [header, ...bodyLines] = blocks[i]!.split("\n")
    const body = bodyLines.join("\n")
    assert.match(header!, new RegExp(`module-${i + 1}\\.ts:${(i + 1) * 10}`, "u"))
    assert.ok(body.length <= HANDOFF_EVIDENCE_MAX_ITEM_CHARS, `item ${i + 1} body length ${body.length} > ${HANDOFF_EVIDENCE_MAX_ITEM_CHARS}`)
    assert.ok(body.includes(`HEAD_CLUE_${i + 1}`), `item ${i + 1} missing head clue`)
    assert.ok(body.includes(`TAIL_CLUE_${i + 1}`), `item ${i + 1} missing tail clue`)
  }
})

test("selectReadOnlyMode picks advertised read-only or manual approval mode without inferring from provider name", () => {
  assert.equal(selectReadOnlyMode({
    id: "mode",
    currentValue: "agent",
    options: [
      { id: "read-only", name: "Read-only" },
      { id: "workspace-write", name: "Workspace access" },
      { id: "agent", name: "Auto review" },
      { id: "agent-full-access", name: "Full access" },
    ],
  }), "read-only")
  assert.equal(selectReadOnlyMode({
    id: "mode",
    currentValue: "acceptEdits",
    options: [
      { id: "default", name: "Manual" },
      { id: "acceptEdits", name: "Accept edits" },
      { id: "bypassPermissions", name: "Bypass" },
    ],
  }), "default")
  assert.equal(selectReadOnlyMode({
    id: "mode",
    currentValue: "default",
    options: [{ id: "default", name: "Manual" }, { id: "plan", name: "Plan" }],
  }), undefined)
})

test("read-only investigation inherits room auto-approve, strips inherited write mode, preserves readOnly and evidence leads on retry, and reconciles uncertain receipts", async t => {
  const f = unitFixture()
  const service = f.service()
  await service.init()
  t.after(() => service.close())

  // Project normally allows auto-approve and workspace-write mode.
  f.setHandle(async (method, args, _who, fallback) => {
    if (method === "_deskfleet/agent/configuration") {
      return {
        provider: { id: "codex", name: "Codex" },
        models: null,
        reasoningEfforts: null,
        modes: { id: "mode", currentValue: "agent", options: [{ id: "read-only", name: "Read-only" }, { id: "workspace-write", name: "Workspace access" }] },
      }
    }
    return fallback()
  })
  await service.handle("_deskfleet/super-agent/settings", {
    workspaceId,
    workerSelection: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "high" },
    workerMode: { provider: "codex", mode: "workspace-write" },
    workerAutoApprove: true,
  }, actor)

  // 1. Confirmed non-delivery failure on a read-only investigation with foreground evidence -> retry preserves original ticket, readOnly, inherited yolo, stripped mode, and evidence leads!
  let failCreate = true
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/session/create" && failCreate) {
      failCreate = false
      f.receipts.set(String(args.operationId), {
        method, actor: who, params: structuredClone(args), id: String(args.operationId), operationId: String(args.operationId),
        status: "rejected", error: "Temporary worker slot refusal", isCanonical: true, receivedAt: time(),
      })
      throw new Error("Temporary worker slot refusal")
    }
    return fallback()
  })
  const evidenceSummary = "1. [read src/archive.ts:42]\nL42: archiveState leaves status='working' intact"
  f.setRoute(async (): Promise<SuperRouteResult> => ({
    reason: "handoff after evidence",
    evidenceSummary,
    actions: [{
      kind: "create",
      title: "排查归档后转圈",
      scope: "只读排查归档后仍转圈原因",
      prompt: "待查线索：核对 archive 事件和 replay 顺序。",
      readOnly: true,
    }],
  }))

  await f.send(service, "inv-1", "这个任务明明已经归档，为什么还在转圈？帮我查清原因")
  await until(() => f.store.get("alice")?.intents[0]?.phase === "failed", "initial create failure")

  const failedSnap = await f.snap(service)
  assert.equal(failedSnap.tickets.length, 1)
  assert.equal(failedSnap.tickets[0]!.readOnly, true)
  const failedMsg = failedSnap.messages.find(m => m.id === "inv-1")!
  assert.equal(failedMsg.state, "failed")
  assert.equal(failedMsg.retryable, true)
  const failedIntent = f.store.get("alice")!.intents[0]!
  assert.equal(failedIntent.readOnly, true)
  assert.deepEqual(failedIntent.workerSelection, { model: "gpt-6.2-sol", reasoningEffort: "high" })
  assert.ok(failedIntent.prompt.includes("这个任务明明已经归档，为什么还在转圈？帮我查清原因"))
  assert.ok(failedIntent.prompt.includes(evidenceSummary))
  assert.ok(failedIntent.prompt.includes("待查线索：核对 archive 事件和 replay 顺序。"))
  assert.ok(failedIntent.prompt.includes(READ_ONLY_INVESTIGATION_BOUNDARY))

  // Concurrent retry attempts -> only ONE wins, reuses SAME ticket, inherits room yolo=true, strips mode, preserves readOnly & leads, 1 ack & 1 dispatch marker!
  const retryReq = { workspaceId, messageId: "inv-1", text: "这个任务明明已经归档，为什么还在转圈？帮我查清原因", retry: true }
  await Promise.allSettled([
    service.handle("_deskfleet/super-agent/send", retryReq, actor),
    service.handle("_deskfleet/super-agent/send", retryReq, actor),
  ])
  await until(() => f.store.get("alice")?.intents[0]?.phase === "sent", "retried dispatch sent")

  const retriedSnap = await f.snap(service)
  assert.equal(retriedSnap.tickets.length, 1)
  assert.equal(retriedSnap.tickets[0]!.id, failedSnap.tickets[0]!.id)
  assert.equal(retriedSnap.tickets[0]!.readOnly, true)
  assert.equal(retriedSnap.messages.filter(m => m.kind === "dispatch" && m.sourceMessageId === "inv-1").length, 1)
  assert.equal(retriedSnap.feedback?.items.filter(item => item.kind === "ack" && item.sourceMessageId === "inv-1").length, 1)

  const createCalls = f.calls.filter(c => c.method === "_deskfleet/session/create")
  assert.equal(createCalls.length, 1)
  assert.equal(createCalls[0]!.args.readOnly, true)
  assert.equal(createCalls[0]!.args.yolo, true)
  assert.equal(createCalls[0]!.args.mode, undefined)
  assert.equal(createCalls[0]!.args.model, "gpt-6.2-sol")
  assert.equal(createCalls[0]!.args.reasoningEffort, "high")

  // 2. Normal (non-readOnly) task in the SAME project still inherits workerAutoApprove=true and mode="workspace-write"!
  f.setRoute(async ctx => ({
    reason: "authorized edit",
    actions: [{ kind: "create", title: "修复归档转圈", scope: "修改代码修复归档转圈", prompt: ctx.text }],
  }))
  await f.send(service, "write-1", "原因清楚了，现在改代码修掉")
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "write-1")?.phase === "sent", "normal write sent")
  const writeCreate = f.calls.filter(c => c.method === "_deskfleet/session/create").at(-1)!
  assert.equal(writeCreate.args.yolo, true)
  assert.equal(writeCreate.args.mode, "workspace-write")
  assert.equal(writeCreate.args.readOnly, undefined)

  // 3. Uncertain delivery receipt: retry MUST verify journal delivery status first instead of creating a duplicate task!
  f.setRoute(async ctx => ({
    reason: "second investigation",
    actions: [{ kind: "create", title: "排查二次转圈", scope: "只读排查", prompt: ctx.text, readOnly: true }],
  }))
  let uncertainSubmitId = ""
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/input/submit") {
      uncertainSubmitId = String(args.operationId)
      f.receipts.set(uncertainSubmitId, {
        method, actor: who, params: structuredClone(args), id: uncertainSubmitId, operationId: uncertainSubmitId,
        sessionId: String(args.sessionId), status: "uncertain",
        result: { operationId: uncertainSubmitId, sessionId: String(args.sessionId), commandId: uncertainSubmitId, inputId: `input-${uncertainSubmitId}` },
        isCanonical: true, receivedAt: time(),
      })
      throw new Error("Transport dropped before ack")
    }
    return fallback()
  })

  await f.send(service, "unc-1", "再查一下重启后的状态同步")
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "unc-1")?.phase === "uncertain", "uncertain intent")
  const ticketsBeforeUncertainRetry = (await f.snap(service)).tickets.length

  // While still uncertain in journal -> retry refuses and creates ZERO duplicate tasks!
  await assert.rejects(
    service.handle("_deskfleet/super-agent/send", { workspaceId, messageId: "unc-1", text: "再查一下重启后的状态同步", retry: true }, actor),
    /unconfirmed/iu,
  )
  assert.equal((await f.snap(service)).tickets.length, ticketsBeforeUncertainRetry)

  // Once journal confirms completed delivery -> retry reconciles to sent with ZERO extra submit calls!
  f.receipts.get(uncertainSubmitId)!.status = "completed"
  const submitsBeforeReconcile = f.calls.filter(c => c.method === "_deskfleet/input/submit").length
  const reconciled = await service.handle("_deskfleet/super-agent/send", { workspaceId, messageId: "unc-1", text: "再查一下重启后的状态同步", retry: true }, actor)
  assert.equal(reconciled.messages.find(m => m.id === "unc-1")?.state, "assigned")
  assert.equal(reconciled.tickets.length, ticketsBeforeUncertainRetry)
  assert.equal(f.calls.filter(c => c.method === "_deskfleet/input/submit").length, submitsBeforeReconcile)

  // 4. Uncertain receipt where journal later confirms REJECTED -> retry reconciles to failed and retries on original ticket, original read-only permissions, and original session!
  f.setRoute(async ctx => ({
    reason: "third investigation",
    evidenceSummary: "1. [read src/sync.ts:10]\nL10: pending flag stays true",
    actions: [{ kind: "create", title: "排查同步卡死", scope: "只读排查同步卡死", prompt: "待查线索：检查 sync.ts 退出分支。", readOnly: true }],
  }))
  let rejectedSubmitId = ""
  let failOnceSubmit = true
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/input/submit" && failOnceSubmit) {
      failOnceSubmit = false
      rejectedSubmitId = String(args.operationId)
      f.receipts.set(rejectedSubmitId, {
        method, actor: who, params: structuredClone(args), id: rejectedSubmitId, operationId: rejectedSubmitId,
        sessionId: String(args.sessionId), status: "uncertain",
        result: { operationId: rejectedSubmitId, sessionId: String(args.sessionId), commandId: rejectedSubmitId, inputId: `input-${rejectedSubmitId}` },
        isCanonical: true, receivedAt: time(),
      })
      throw new Error("RPC timeout before journal settled")
    }
    return fallback()
  })
  await f.send(service, "unc-rej", "为什么同步一直卡着？帮我查清原因")
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "unc-rej")?.phase === "uncertain", "unc-rej uncertain")
  const uncRejTicket = (await f.snap(service)).tickets.find(tk => tk.title === "排查同步卡死")!
  const uncRejSessionId = uncRejTicket.sessionId!
  const createCountBeforeUncRejRetry = f.calls.filter(c => c.method === "_deskfleet/session/create").length
  f.receipts.get(rejectedSubmitId)!.status = "rejected"
  f.receipts.get(rejectedSubmitId)!.error = "Session busy during handoff"
  await service.handle("_deskfleet/super-agent/send", { workspaceId, messageId: "unc-rej", text: "为什么同步一直卡着？帮我查清原因", retry: true }, actor)
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "unc-rej")?.phase === "sent", "unc-rej retried and sent")
  const afterUncRej = await f.snap(service)
  assert.equal(afterUncRej.tickets.filter(tk => tk.title === "排查同步卡死").length, 1)
  assert.equal(afterUncRej.tickets.find(tk => tk.id === uncRejTicket.id)?.sessionId, uncRejSessionId)
  assert.equal(afterUncRej.tickets.find(tk => tk.id === uncRejTicket.id)?.readOnly, true)
  assert.equal(f.calls.filter(c => c.method === "_deskfleet/session/create").length, createCountBeforeUncRejRetry, "must reuse existing session instead of creating a second one")
  const retriedSubmit = f.calls.filter(c => c.method === "_deskfleet/input/submit").at(-1)!
  assert.equal(retriedSubmit.args.sessionId, uncRejSessionId)
  assert.match(JSON.stringify(retriedSubmit.args.content), /pending flag stays true/u)
  assert.match(JSON.stringify(retriedSubmit.args.content), /待查线索：检查 sync\.ts 退出分支/u)
})

test("duplicate send, retry, and stop concurrency create at most one ticket with one ack/handoff and distinguish 正在转交 vs 已经送达", async t => {
  const f = unitFixture()
  const service = f.service()
  let releaseSubmit!: () => void
  let holdSubmit = true
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/input/submit" && holdSubmit) {
      holdSubmit = false
      await new Promise<void>(resolve => { releaseSubmit = resolve })
    }
    return fallback()
  })
  await service.init()
  t.after(() => { releaseSubmit?.(); return service.close() })

  // Duplicate concurrent send with identical messageId
  await Promise.all([
    f.send(service, "dup-1", "归档后为什么还在转圈？帮我查清原因"),
    f.send(service, "dup-1", "归档后为什么还在转圈？帮我查清原因"),
  ])
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "dup-1")?.phase === "working", "working dispatch")

  // Before delivery confirmation: dispatching=true ("正在转交"), no inputId yet, single ack & single dispatch marker.
  const inFlight = await f.snap(service)
  assert.equal(inFlight.tickets.length, 1)
  const inFlightMarkers = inFlight.messages.filter(m => m.kind === "dispatch" && m.sourceMessageId === "dup-1")
  assert.equal(inFlightMarkers.length, 1)
  assert.equal(inFlightMarkers[0]!.dispatching, true)
  assert.equal(inFlightMarkers[0]!.inputId, undefined)
  assert.equal(inFlight.feedback?.items.filter(item => item.kind === "ack" && item.sourceMessageId === "dup-1").length, 1)

  // Release submit -> delivery confirmed: dispatching cleared ("已经送达"), inputId present.
  releaseSubmit()
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "dup-1")?.phase === "sent", "sent dispatch")
  const delivered = await f.snap(service)
  const confirmedMarker = delivered.messages.find(m => m.kind === "dispatch" && m.sourceMessageId === "dup-1")!
  assert.equal(confirmedMarker.dispatching, undefined)
  assert.ok(confirmedMarker.inputId)
  assert.equal(delivered.messages.filter(m => m.kind === "dispatch" && m.sourceMessageId === "dup-1").length, 1)
  assert.equal(delivered.feedback?.items.filter(item => item.kind === "ack" && item.sourceMessageId === "dup-1").length, 1)

  // Stop racing with a failing submit settles cleanly to stopped (never stuck in unconfirmed) and creates at most 1 ticket.
  let releaseFail!: () => void
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/input/submit") {
      await new Promise<void>(resolve => { releaseFail = resolve })
      throw new Error("Transient submit error")
    }
    return fallback()
  })
  await f.send(service, "race-stop", "查一下另一个转圈问题")
  await until(() => !!releaseFail, "in-flight submit")
  await service.handle("_deskfleet/super-agent/stop", { workspaceId, messageId: "race-stop", revision: 0 }, actor)
  releaseFail()
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "race-stop")?.stop?.state === "stopped", "stop settled after race")
  const afterRace = await f.snap(service)
  assert.equal(afterRace.tickets.filter(tk => tk.title === "归档转圈调查").length, 2)
  const raceMarker = afterRace.messages.find(m => m.kind === "dispatch" && m.sourceMessageId === "race-stop")!
  assert.equal(raceMarker.stopState, "stopped")
  assert.equal(raceMarker.dispatching, undefined)

  // Verify Chinese locale progress copy distinguishes "正在转交" before confirmation vs "已经送达" after confirmation.
  const zhLocale = JSON.parse(await readFile(new URL("../../../../packages/components/locales/zh-cmn-Hans-CN.json", import.meta.url), "utf8")) as {
    superAgent: { progress: { dispatching: string; queued: string } }
  }
  assert.match(zhLocale.superAgent.progress.dispatching, /正在转交/u)
  assert.doesNotMatch(zhLocale.superAgent.progress.dispatching, /已经送达/u)
  assert.match(zhLocale.superAgent.progress.queued, /已经送达/u)
})

test("read-only worker creation and retry inherit project auto-approve (on and off) while preserving readOnly and stripping write mode", async t => {
  const f = unitFixture()
  const service = f.service()
  await service.init()
  t.after(() => service.close())

  let failNextCreate = false
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/agent/configuration") {
      return {
        provider: { id: "codex", name: "Codex" },
        models: null,
        reasoningEfforts: null,
        modes: { id: "mode", currentValue: "agent", options: [{ id: "read-only", name: "Read-only" }, { id: "workspace-write", name: "Workspace access" }] },
      }
    }
    if (method === "_deskfleet/session/create" && failNextCreate) {
      failNextCreate = false
      f.receipts.set(String(args.operationId), {
        method, actor: who, params: structuredClone(args), id: String(args.operationId), operationId: String(args.operationId),
        status: "rejected", error: "Transient create failure", isCanonical: true, receivedAt: time(),
      })
      throw new Error("Transient create failure")
    }
    return fallback()
  })

  f.setRoute(async ctx => ({
    reason: "read-only investigation",
    actions: [{ kind: "create", title: ctx.text, scope: "只读排查原因，不修改文件", prompt: ctx.text, readOnly: true }],
  }))

  await service.handle("_deskfleet/super-agent/settings", {
    workspaceId,
    workerSelection: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "high" },
    workerMode: { provider: "codex", mode: "workspace-write" },
  }, actor)

  for (const autoApprove of [true, false] as const) {
    await service.handle("_deskfleet/super-agent/settings", { workspaceId, workerAutoApprove: autoApprove }, actor)

    // Direct creation
    const directId = `ro-direct-${autoApprove}`
    await f.send(service, directId, `直接创建只读调查 auto=${autoApprove}`)
    await until(() => f.store.get("alice")?.intents.find(i => i.messageId === directId)?.phase === "sent", directId)
    const directCreate = f.calls.filter(c => c.method === "_deskfleet/session/create").at(-1)!
    assert.equal(directCreate.args.readOnly, true)
    assert.equal(directCreate.args.yolo, autoApprove ? true : undefined)
    assert.equal(directCreate.args.mode, undefined)
    assert.equal(directCreate.args.model, "gpt-6.2-sol")
    assert.equal(directCreate.args.reasoningEffort, "high")

    // Failed creation -> retry
    failNextCreate = true
    const retryId = `ro-retry-${autoApprove}`
    await f.send(service, retryId, `重试创建只读调查 auto=${autoApprove}`)
    await until(() => f.store.get("alice")?.intents.find(i => i.messageId === retryId)?.phase === "failed", `${retryId} failed`)
    const failedTicketId = f.store.get("alice")!.intents.find(i => i.messageId === retryId)!.ticketId
    await service.handle("_deskfleet/super-agent/send", { workspaceId, messageId: retryId, text: `重试创建只读调查 auto=${autoApprove}`, retry: true }, actor)
    await until(() => f.store.get("alice")?.intents.find(i => i.messageId === retryId)?.phase === "sent", `${retryId} sent`)
    const retriedIntent = f.store.get("alice")!.intents.find(i => i.messageId === retryId)!
    assert.equal(retriedIntent.ticketId, failedTicketId)
    assert.equal(retriedIntent.readOnly, true)
    assert.ok(retriedIntent.prompt.includes(READ_ONLY_INVESTIGATION_BOUNDARY))
    const retryCreate = f.calls.filter(c => c.method === "_deskfleet/session/create").at(-1)!
    assert.equal(retryCreate.args.readOnly, true)
    assert.equal(retryCreate.args.yolo, autoApprove ? true : undefined)
    assert.equal(retryCreate.args.mode, undefined)
    assert.equal(retryCreate.args.model, "gpt-6.2-sol")
    assert.equal(retryCreate.args.reasoningEffort, "high")
  }
})

test("integration: read-only investigation with real AgentSessions clamps mode to read-only and inherits project auto-approve on both creation and retry (on and off)", async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-readonly-int-"))
  const root = join(directory, "project")
  await mkdir(root)
  const backend = new BackendAgent()
  const originalConnect = backend.connect.bind(backend)
  const modesAtPrompt: string[] = []
  backend.connect = async (config, client) => {
    const connection = await originalConnect(config, {
      ...client,
      ...(client.requestPermission ? {
        requestPermission: (params, signal) => client.requestPermission!({
          ...params,
          options: params.options.some(option => option.optionId === "deny")
            ? params.options
            : [...params.options, { optionId: "deny", name: "Reject", kind: "reject_once" }],
        }, signal),
      } : {}),
    })
    let mode = "agent" // Simulates Codex default Auto review (workspace-write)
    const options = () => [{
      id: "mode", name: "Mode", type: "select" as const, category: "mode", currentValue: mode,
      options: [
        { value: "read-only", name: "Read-only" },
        { value: "workspace-write", name: "Workspace access" },
        { value: "agent", name: "Auto review" },
      ],
    }]
    const create = connection.newSession.bind(connection)
    connection.newSession = async params => ({ ...await create(params), configOptions: options() })
    connection.resume = async () => ({ configOptions: options() })
    connection.setConfigOption = async params => { mode = String(params.value); return { configOptions: options() } }
    const prompt = connection.prompt.bind(connection)
    connection.prompt = params => { modesAtPrompt.push(mode); return prompt(params) }
    return connection
  }

  const catalog = new DaemonCatalog(directory)
  await catalog.init()
  const store = new LocalSuperStore<SuperUserState>(catalog.native)
  await store.init()
  const providers = new AgentProviders(directory, backend)
  await providers.init()
  const workers = new AgentSessions(catalog, catalog.native, backend, providers, undefined, undefined, new TestAgentQuotas())
  await workers.init()
  let failNextWorkerCreate = false
  const workerFacade: SuperWorkers = {
    journal: workers.journal,
    onEvent: fn => workers.onEvent(fn),
    handle(method, params, who) {
      if (method === "_deskfleet/session/create" && failNextWorkerCreate) {
        failNextWorkerCreate = false
        return Promise.reject(new Error("Simulated transient create error")) as Promise<never>
      }
      return workers.handle(method, params, who)
    },
  }
  const service = new SuperAgentService({
    registration: () => ({ teamId: "team", machineId: "machine" }),
    coordinatorOptions: async () => ({ models: [], defaultReasoningEfforts: [] }),
    coordinatorModel: () => async () => { throw new Error("unused") },
    agents: workerFacade,
    store,
    providers: () => providers.metadata().providers,
    ...superWorkspaces(catalog, directory),
    authorize: async who => who,
    route: async ctx => ({
      reason: ctx.text.includes("修复") ? "write fix" : "read-only investigation",
      actions: [{
        kind: "create",
        title: ctx.text.slice(0, 30),
        scope: ctx.text.includes("修复") ? "修改代码修复问题" : "只读排查归档后转圈原因",
        prompt: ctx.text,
        context: "directory",
        ...(ctx.text.includes("修复") ? {} : { readOnly: true }),
      }],
    }),
  })
  await service.init()
  const replies = new Map<number, { result?: unknown; error?: { message: string } }>()
  let buffer = "", seq = 0
  const channel = new AgentChannel({
    journal: workers.journal,
    onEvent: fn => workers.onEvent(fn),
    handle: (method, params, who) => workers.handle(method, params, who),
    superAgent: (method, params, who) => service.handle(method, params, who),
  }, actor, async bytes => {
    buffer += Buffer.from(bytes).toString()
    let idx: number
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const reply = JSON.parse(buffer.slice(0, idx))
      buffer = buffer.slice(idx + 1)
      if (typeof reply.id === "number") replies.set(reply.id, reply)
    }
  }, err => { throw err })
  async function call<T>(method: string, params: object): Promise<T> {
    const id = ++seq
    channel.receive(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"))
    await until(() => replies.has(id), `rpc ${method}`)
    const response = replies.get(id)!
    replies.delete(id)
    if (response.error) throw new Error(response.error.message)
    return response.result as T
  }
  t.after(async () => {
    channel.close()
    try { await Promise.all([service.close(), workers.close()]); await store.close() } finally { await catalog.close(); await rm(directory, { recursive: true, force: true }) }
  })

  await call("initialize", { protocolVersion: 1 })
  const wsId = (await catalog.native.createWorkspace("Project", [{ path: root }])).id
  const { id: provider } = await providers.create({ template: "codex", name: "Fixture Codex", env: {}, inheritShellEnvironment: false })

  // Enable project-level auto-approve and workspace-write default mode.
  await call("_deskfleet/super-agent/settings", {
    workspaceId: wsId,
    workerMode: { provider, mode: "workspace-write" },
    workerAutoApprove: true,
  })

  // 1a. Auto-approve ON, direct creation: inherits yolo=true while clamping mode to read-only!
  const roOnText = "归档后为什么还在转圈？帮我查清原因"
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: randomUUID(), text: roOnText })
  let roOnTicket!: SuperSnapshot["tickets"][number]
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    const found = snap.tickets.find(tk => tk.title === roOnText.slice(0, 30))
    if (found?.sessionId && !found.status) { roOnTicket = found; return true }
    return false
  }, "read-only worker with auto-approve ON completed")
  assert.equal(roOnTicket.readOnly, true)
  const roOnSession = await workers.journal.read(roOnTicket.sessionId!)
  assert.equal(roOnSession.session.yolo, true)
  assert.equal(modesAtPrompt[0], "read-only")

  // 1b. Auto-approve ON, failed creation -> retry: reuses same ticket, inherits yolo=true, clamps mode to read-only!
  failNextWorkerCreate = true
  const roOnRetryMsgId = randomUUID()
  const roOnRetryText = "重试排查归档状态为何未清"
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: roOnRetryMsgId, text: roOnRetryText })
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    return snap.messages.find(m => m.id === roOnRetryMsgId)?.state === "failed"
  }, "roOnRetry failed")
  const roOnRetryTicketBefore = (await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId }))
    .tickets.find(tk => tk.title === roOnRetryText.slice(0, 30))!
  assert.equal(roOnRetryTicketBefore.readOnly, true)
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: roOnRetryMsgId, text: roOnRetryText, retry: true })
  let roOnRetryTicket!: SuperSnapshot["tickets"][number]
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    const found = snap.tickets.find(tk => tk.id === roOnRetryTicketBefore.id)
    if (found?.sessionId && !found.status) { roOnRetryTicket = found; return true }
    return false
  }, "roOnRetry completed")
  assert.equal(roOnRetryTicket.readOnly, true)
  const roOnRetrySession = await workers.journal.read(roOnRetryTicket.sessionId!)
  assert.equal(roOnRetrySession.session.yolo, true)
  assert.equal(modesAtPrompt[1], "read-only")

  // 1c. Normal authorized fix task in the SAME project still inherits yolo=true and workspace-write!
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: randomUUID(), text: "修复归档状态" })
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    return snap.tickets.some(tk => tk.title.includes("修复") && tk.sessionId && !tk.status)
  }, "normal write task auto-approved and completed")
  assert.equal(modesAtPrompt[2], "workspace-write")

  // Turn project auto-approve OFF. Existing read-only sessions MUST NOT be retroactively mutated!
  await call("_deskfleet/super-agent/settings", { workspaceId: wsId, workerAutoApprove: false })
  assert.equal((await workers.journal.read(roOnTicket.sessionId!)).session.yolo, true)
  assert.equal((await workers.journal.read(roOnRetryTicket.sessionId!)).session.yolo, true)

  // 2a. Auto-approve OFF, direct creation: yolo OFF, mode clamped to read-only, awaits human approval!
  const roOffText = "关闭自动批准后排查转圈原因"
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: randomUUID(), text: roOffText })
  let roOffTicket!: SuperSnapshot["tickets"][number]
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    const found = snap.tickets.find(tk => tk.title === roOffText.slice(0, 30))
    if (found?.sessionId && found.status === "attention" && snap.pendingRequests?.some(req => req.ticketId === found.id)) {
      roOffTicket = found
      return true
    }
    return false
  }, "read-only worker with auto-approve OFF awaiting human approval")
  assert.equal(roOffTicket.readOnly, true)
  const roOffSession = await workers.journal.read(roOffTicket.sessionId!)
  assert.equal(roOffSession.session.yolo, undefined)
  assert.equal(roOffSession.permissions[0]!.state, "pending")
  assert.equal(modesAtPrompt[3], "read-only")

  // 2b. Auto-approve OFF, failed creation -> retry: reuses same ticket, yolo OFF, mode clamped to read-only, awaits human approval!
  failNextWorkerCreate = true
  const roOffRetryMsgId = randomUUID()
  const roOffRetryText = "关闭自动批准后重试只读调查"
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: roOffRetryMsgId, text: roOffRetryText })
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    return snap.messages.find(m => m.id === roOffRetryMsgId)?.state === "failed"
  }, "roOffRetry failed")
  const roOffRetryTicketBefore = (await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId }))
    .tickets.find(tk => tk.title === roOffRetryText.slice(0, 30))!
  assert.equal(roOffRetryTicketBefore.readOnly, true)
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: roOffRetryMsgId, text: roOffRetryText, retry: true })
  let roOffRetryTicket!: SuperSnapshot["tickets"][number]
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    const found = snap.tickets.find(tk => tk.id === roOffRetryTicketBefore.id)
    if (found?.sessionId && found.status === "attention" && snap.pendingRequests?.some(req => req.ticketId === found.id)) {
      roOffRetryTicket = found
      return true
    }
    return false
  }, "roOffRetry awaiting human approval")
  assert.equal(roOffRetryTicket.readOnly, true)
  const roOffRetrySession = await workers.journal.read(roOffRetryTicket.sessionId!)
  assert.equal(roOffRetrySession.session.yolo, undefined)
  assert.equal(roOffRetrySession.permissions[0]!.state, "pending")
  assert.equal(modesAtPrompt[4], "read-only")

  assert.deepEqual(modesAtPrompt, ["read-only", "read-only", "workspace-write", "read-only", "read-only"])
})

test("exhausted evidence budget validation feedback guides honest direct answers and active readOnly continuation", async () => {
  for (const extraBatchSize of [1, 13] as const) {
    let calls = 0
    let observedError = ""
    const result = await routeSuperMessage(baseContext("排查能力边界与未验证假设"), {
      evidence: async req => JSON.stringify({ path: req.kind === "read" ? req.path : "ticket", text: "partial clue" }),
      model: async packet => {
        calls++
        if (calls <= 5) {
          return {
            reason: `evidence round ${calls}`,
            actions: [{ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: `src/step-${calls}.ts` } }],
          }
        }
        if (calls === 6) {
          assert.equal((packet.evidenceBudget as { exhausted: boolean }).exhausted, true)
          return {
            reason: "try extra read after budget exhausted",
            actions: Array.from({ length: extraBatchSize }, (_, i) => ({
              kind: "evidence",
              request: { kind: "read", workspaceId, rootIndex: 0, path: `src/extra-${i}.ts` },
            })),
          }
        }
        observedError = String(packet.validationError ?? "")
        return {
          reason: "continue matching active readOnly investigation with collected clues",
          actions: [{
            kind: "continue",
            ticketId: "T23",
            prompt: "前台已读 step-1..5，剩余线索请核查跨层工具契约。",
            acceptanceUpdate: "继续只读核查跨层工具契约并回报能力边界。",
          }],
        }
      },
    })
    assert.equal(calls, 7)
    assert.match(observedError, /answer directly only if verified evidence suffices without unverified assumptions/u)
    assert.match(observedError, /continue a single matching active readOnly ticket or create a new readOnly=true ticket/u)
    assert.equal(result.actions[0]?.kind, "continue")
    assert.equal(result.actions[0]?.kind === "continue" && result.actions[0].ticketId, "T23")
  }
})

function replayTicket(ticket: Omit<StoredSuperTicket, "provider" | "summary"> & { provider?: string; summary?: string }): StoredSuperTicket {
  return { provider: "codex", summary: "", ...ticket }
}

function replayRoom(tickets: StoredSuperTicket[], messages: StoredSuperMessage[], focusTicketId?: string): SuperRoom {
  return {
    workspaceId,
    provider: "codex",
    messages,
    tickets,
    recentTicketIds: tickets.filter(t => !t.archiveState).map(t => t.id).slice(-5),
    ...(focusTicketId ? { focusTicketId } : {}),
  }
}

function replayHistory(tickets: StoredSuperTicket[]): AgentSessionRecord[] {
  return tickets.flatMap(ticket => ticket.sessionId ? [{
    id: ticket.sessionId,
    title: ticket.title,
    workspaceId,
    provider: "codex",
    context: "worktree" as const,
    lifecycle: "ready" as const,
    archiveState: ticket.archiveState ? "archived" as const : "active" as const,
    createdAt: ticket.updatedAt,
    updatedAt: ticket.updatedAt,
    lastEventSeq: "100",
  }] : [])
}

function replayContextFor(room: SuperRoom, userMessage: StoredSuperMessage): SuperRouteContext {
  return frontendContext(
    room,
    userMessage,
    [{ id: workspaceId, name: "DeskFleet", roots: ["/workspace/deskfleet"] }],
    [{ id: "codex", name: "Codex" }],
    replayHistory(room.tickets),
  )
}

test("replay sample 1 ([537]-[543]): foreground stays on known conclusions & concept tradeoffs, then hands off capability-boundary check directly to active readOnly ticket", async t => {
  const roAutoTicket = replayTicket({
    id: "T-RO-121",
    title: "查明从需求到部署的自动化流程在哪里中断",
    scope: "目标：定位自动化流程首个断点并给出最小纠正建议。授权：只读核对文档、skill、源码、运行版本、配置及会话记录。边界：不改文件或配置，不触发真实流程。",
    readOnly: true,
    sessionId: "sess-121",
    summary: "第一个断点在需求进入与首次触发入口：现版仅认消息开头的 /automation 或 $automation，普通开发需求默认不挂载自动化流水线。",
    updatedAt: "2026-12-01T16:12:52.682Z",
  })
  const writeAutoTicket = replayTicket({
    id: "T-W-117",
    title: "在项目助手接入自动化交付与验收",
    scope: "目标：接入自动化流程。授权：修改源码、测试与文档。边界：不安装或发布。",
    sessionId: "sess-117",
    summary: "已完成后台流程引擎雏形，暂缓进一步开发。",
    updatedAt: "2026-12-01T10:00:00.000Z",
  })
  const unrelatedWriteTicket = replayTicket({
    id: "T-W-114",
    title: "修复已归档 Worker 仍让侧栏显示执行中的问题",
    scope: "修改侧栏状态判断与测试。",
    sessionId: "sess-114",
    updatedAt: "2026-12-01T15:00:00.000Z",
  })
  const archivedTicket = replayTicket({
    id: "T-ARCH-115",
    title: "实现只读调查分工与取证触顶交接",
    scope: "修改只读调查路由并本地提交。",
    sessionId: "sess-115",
    archiveState: "archived",
    updatedAt: "2026-12-01T16:38:16.255Z",
  })

  const messages: StoredSuperMessage[] = [
    {
      id: "worker:T-RO-121:628",
      role: "worker",
      workerEvent: "result",
      ticketId: roAutoTicket.id,
      sessionId: roAutoTicket.sessionId,
      text: "第一个断点在需求进入与首次触发入口：普通需求默认不挂载自动化流水线，仅认消息开头的 /automation 或 $automation。",
      createdAt: "2026-12-01T16:12:52.682Z",
    },
  ]
  const room = replayRoom([roAutoTicket, writeAutoTicket, unrelatedWriteTicket, archivedTicket], messages, roAutoTicket.id)

  // Turn 1 [537]: classify fix ownership from T-RO-121 conclusion -> foreground direct answer.
  const msg537: StoredSuperMessage = {
    id: "msg-537",
    role: "user",
    replyTo: "worker:T-RO-121:628",
    text: "修复这些断点，是需要改造 automation skill 还是在 Deskfleet SA 的代码上改？",
    createdAt: "2026-12-01T17:46:49.532Z",
  }
  messages.push(msg537)
  const r537 = await routeSuperMessage(replayContextFor(room, msg537), {
    model: async packet => {
      const dir = packet.directory as Array<{ id: string; readOnly?: boolean }>
      assert.equal(dir.some(item => item.id === archivedTicket.id), false, "archived tickets must not enter directory")
      assert.equal(dir.find(item => item.id === roAutoTicket.id)?.readOnly, true)
      assert.equal(dir.find(item => item.id === writeAutoTicket.id)?.readOnly, undefined)
      assert.equal((packet.recent as Array<{ role: string }>).some(m => m.role === "worker"), false)
      assert.equal((packet.quote as { ticketId?: string } | undefined)?.ticketId, roAutoTicket.id)
      return {
        reason: "现有 T-RO-121 只读报告已查明断点归属，无代码修改授权，前台直答。",
        actions: [{ kind: "answer", text: "首要修复在调度入口代码，skill 仅需同步交付规范。" }],
      }
    },
  })
  assert.equal(r537.actions[0]?.kind, "answer")
  messages.push({ id: "msg-538", role: "assistant", sourceMessageId: msg537.id, text: r537.actions[0].text, createdAt: "2026-12-01T17:47:18.755Z" })

  // Turn 2 [539]: product vs skill boundary + check whether explicit entry was proven broken -> lightweight read-only lookup -> foreground answer.
  const msg539: StoredSuperMessage = {
    id: "msg-539",
    role: "user",
    replyTo: "msg-538",
    text: "为什么要让一个产品迁就一个 skill。还是说不改 Deskfleet SA，就不可能跑通整个自动化流程？",
    createdAt: "2026-12-01T17:50:25.858Z",
  }
  messages.push(msg539)
  let calls539 = 0
  const r539 = await routeSuperMessage(replayContextFor(room, msg539), {
    evidence: async req => {
      assert.equal(req.kind, "history")
      assert.equal(req.sessionId, "sess-121")
      return JSON.stringify({
        messages: [{ role: "assistant", text: "121 报告明确区分：显式 /automation 入口已有引擎支持，仅普通需求未自动挂载。" }],
      })
    },
    model: async packet => {
      calls539++
      if (calls539 === 1) {
        return { reason: "复核 121 完整记录以区分显式入口与普通需求", actions: [{ kind: "evidence", request: { kind: "history", sessionId: "sess-121" } }] }
      }
      assert.match(JSON.stringify(packet.evidence), /显式 \/automation/u)
      return {
        reason: "121 记录已覆盖设计边界与显式入口差异，前台直答。",
        actions: [{ kind: "answer", text: "显式 /automation 入口已存在；只有想让普通需求不写命令自动进入流程时才涉及产品层。" }],
      }
    },
  })
  assert.equal(calls539, 2)
  assert.equal(r539.actions[0]?.kind, "answer")
  messages.push({ id: "msg-540", role: "assistant", sourceMessageId: msg539.id, text: r539.actions[0].text, createdAt: "2026-12-01T17:50:55.596Z" })

  // Turn 3 [541]: plain-language conceptual explanation & user-impact tradeoff -> foreground direct answer.
  const msg541: StoredSuperMessage = {
    id: "msg-541",
    role: "user",
    replyTo: "msg-540",
    text: "我的目标确实是「「普通需求也可以自动进入流程」，但我不知道为什么需要在 Deskfleet SA 的产品层做改动？以及这样的改动是否会影响到不走自动化流程的其他用户。用非程序员也能听懂的话向我详细解释。",
    createdAt: "2026-12-01T17:55:04.311Z",
  }
  messages.push(msg541)
  const r541 = await routeSuperMessage(replayContextFor(room, msg541), {
    model: async () => ({
      reason: "概念原理解释与产品影响取舍，无新代码核验需求，前台直答。",
      actions: [{ kind: "answer", text: "产品也可以只提供一个更小、更通用的能力：让你为自己选定的项目保存一条规则，不影响其他用户。" }],
    }),
  })
  assert.equal(r541.actions[0]?.kind, "answer")
  messages.push({ id: "msg-542", role: "assistant", sourceMessageId: msg541.id, text: r541.actions[0].text, createdAt: "2026-12-01T17:55:59.526Z" })

  // Turn 4 [543]: challenges premise & demands verifying current agent tool capability boundaries -> FIRST decision continues active readOnly T-RO-121!
  const msg543: StoredSuperMessage = {
    id: "msg-543",
    role: "user",
    text: "「产品也可以只提供一个更小、更通用的能力：让你为自己选定的项目保存一条规则」，为什么需要产品提供这个能力？目前给 agent 开启的调用工具的能力还不够吗？",
    createdAt: "2026-12-01T17:59:22.974Z",
  }
  messages.push(msg543)
  let calls543 = 0
  const ctx543 = replayContextFor(room, msg543)
  const r543 = await routeSuperMessage(ctx543, {
    model: async packet => {
      calls543++
      const dir = packet.directory as Array<{ id: string; readOnly?: boolean }>
      assert.equal(dir.some(item => item.id === "T-FUTURE-124"), false, "future tickets must not be visible")
      assert.equal(dir.find(item => item.id === roAutoTicket.id)?.readOnly, true)
      assert.equal(dir.find(item => item.id === writeAutoTicket.id)?.readOnly, undefined)
      return {
        reason: "需跨层核验前台调度器隔离机制与 Worker MCP 工具能力边界，当前存在唯一匹配的活跃只读事项 T-RO-121，首轮直接接回。",
        actions: [{
          kind: "continue",
          ticketId: roAutoTicket.id,
          prompt: "只读核验：现有 OA 调度器与 Worker MCP 工具调用能力是否足以替代产品级规则存储，给出可核对代码证据，不改文件。",
          acceptanceUpdate: "补充核验当前 OA 与 Worker 工具调用能力边界，确认能否不改产品仅靠现有工具替代，仍保持只读。",
        }],
      }
    },
  })
  assert.equal(calls543, 1, "must hand off on FIRST decision without preliminary read round")
  assert.equal(r543.actions[0]?.kind, "continue")
  assert.equal(r543.actions[0]?.kind === "continue" && r543.actions[0].ticketId, roAutoTicket.id)
  assert.ok(r543.actions[0]?.kind === "continue" && r543.actions[0].acceptanceUpdate)

  // Verify end-to-end in SuperAgentService: continuing active readOnly ticket keeps readOnly=true, updates acceptance, creates no duplicate ticket, and never touches write ticket T-W-117.
  const f = unitFixture()
  const service = f.service()
  await service.init()
  t.after(() => service.close())
  f.setRoute(async () => ({
    reason: "initial read-only investigation",
    actions: [{ kind: "create", title: roAutoTicket.title, scope: roAutoTicket.scope, prompt: "调查断点", readOnly: true }],
  }))
  await f.send(service, "init-ro-121", "查明自动化流程在哪里中断")
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "init-ro-121")?.phase === "sent", "initial T-RO-121 sent")
  const initialSnap = await f.snap(service)
  const liveRoId = initialSnap.tickets[0]!.id
  const liveRoSessionId = initialSnap.tickets[0]!.sessionId!
  assert.equal(initialSnap.tickets[0]!.readOnly, true)

  f.setRoute(async () => ({
    reason: "continue read-only investigation for capability boundary check",
    actions: [{
      kind: "continue",
      ticketId: liveRoId,
      prompt: "核验现有工具能力边界，仍保持只读。",
      acceptanceUpdate: "补充核验 OA 与 Worker 工具调用能力边界，不修改任何文件。",
    }],
  }))
  await f.send(service, "turn-543", msg543.text)
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "turn-543")?.phase === "sent", "turn-543 continuation sent")
  const afterSnap = await f.snap(service)
  assert.equal(afterSnap.tickets.length, 1, "continuing active readOnly ticket must not create a second ticket")
  assert.equal(afterSnap.tickets[0]!.id, liveRoId)
  assert.equal(afterSnap.tickets[0]!.sessionId, liveRoSessionId)
  assert.equal(afterSnap.tickets[0]!.readOnly, true)
  assert.match(afterSnap.tickets[0]!.latestAcceptance ?? "", /工具调用能力边界/u)
})

test("replay sample 2 ([505]-[513]): 3 consecutive foreground turns with multi-round lightweight reads stay in foreground, then [513] hands off immediately to active write ticket", async t => {
  const writeRoutingTicket = replayTicket({
    id: "T-W-115",
    title: "实现 DeskFleet SA 只读调查分工与取证触顶交接",
    scope: "目标：实现只读调查分工、双维度取证预算与安全重试。授权：修改源码、测试与文档。边界：不推送、不发布。",
    sessionId: "sess-115",
    summary: "已实现 readOnly: true 只读调查分工；为防止只读调查继承项目默认自动批准，创建与重试只读 Worker 时屏蔽了项目自动批准。",
    updatedAt: "2026-12-01T15:40:00.000Z",
  })
  const roAutoTicket = replayTicket({
    id: "T-RO-121",
    title: "查明从需求到部署的自动化流程在哪里中断",
    scope: "只读核对自动化流程断点，不改文件。",
    readOnly: true,
    sessionId: "sess-121",
    updatedAt: "2026-12-01T15:55:32.573Z",
  })
  const roNamingTicket = replayTicket({
    id: "T-RO-122",
    title: "对照官方与实验室 Super Agent 的架构，为实验室功能命名",
    scope: "只读分析官方与实验室源码并给命名建议，不改文件。",
    readOnly: true,
    sessionId: "sess-122",
    updatedAt: "2026-12-01T15:57:35.120Z",
  })
  const archivedDesignTicket = replayTicket({
    id: "T-ARCH-113",
    title: "只读设计调查分工方案",
    scope: "只读设计，不改代码。",
    readOnly: true,
    sessionId: "sess-113",
    archiveState: "archived",
    updatedAt: "2026-11-30T20:31:19.000Z",
  })

  const messages: StoredSuperMessage[] = [
    { id: "worker:T-RO-121:27", role: "worker", workerEvent: "permission", ticketId: roAutoTicket.id, sessionId: "sess-121", text: "Allow · Run deskfleet_context", createdAt: "2026-12-01T15:57:21.966Z" },
    { id: "worker:T-RO-122:28", role: "worker", workerEvent: "permission", ticketId: roNamingTicket.id, sessionId: "sess-122", text: "Allow · git status", createdAt: "2026-12-01T15:59:43.221Z" },
  ]
  const room = replayRoom([writeRoutingTicket, roAutoTicket, roNamingTicket, archivedDesignTicket], messages, roNamingTicket.id)

  // Turn 1 [505]: surface "why did it pop up?" answered from existing ticket + session history + static file read across 2 lightweight read rounds.
  const msg505: StoredSuperMessage = {
    id: "msg-505",
    role: "user",
    text: "为什么工具授权选了自动授权还是会有授权请求弹出？这个自动授权和 YOLO 模式有什么区别？",
    createdAt: "2026-12-01T16:01:49.784Z",
  }
  messages.push(msg505)
  let calls505 = 0
  const reads505: string[] = []
  const r505 = await routeSuperMessage(replayContextFor(room, msg505), {
    evidence: async req => {
      reads505.push(req.kind)
      if (req.kind === "ticket") return JSON.stringify(writeRoutingTicket)
      if (req.kind === "history") return JSON.stringify({ messages: [{ role: "assistant", text: "只读 Worker 创建与重试均关闭自动批准，防止继承项目默认自动批准。" }] })
      return JSON.stringify({ path: "apps/daemon/src/super-agent/worker.ts", firstLine: 66, text: "autoApproveNewWorker() sets yolo: true for normal workers" })
    },
    model: async packet => {
      calls505++
      const dir = packet.directory as Array<{ id: string }>
      assert.equal(dir.some(item => item.id === archivedDesignTicket.id), false)
      assert.equal((packet.recent as Array<{ role: string }>).some(m => m.role === "worker"), false)
      if (calls505 === 1) {
        return {
          reason: "查 T-W-115 卡片与会话历史确认只读例外",
          actions: [
            { kind: "evidence", request: { kind: "ticket", ticketId: writeRoutingTicket.id } },
            { kind: "evidence", request: { kind: "history", sessionId: "sess-115" } },
          ],
        }
      }
      if (calls505 === 2) {
        return {
          reason: "补充核对 worker.ts 自动批准与 YOLO 映射",
          actions: [{ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "apps/daemon/src/super-agent/worker.ts", line: 66 } }],
        }
      }
      assert.equal((packet.evidence as unknown[]).length, 3)
      return {
        reason: "已有实现记录与静态读取足以直接答清默认值、YOLO 与只读例外，并标出反例边界。",
        actions: [{ kind: "answer", text: "自动批准即新普通 Worker 默认 yolo: true（worker.ts:68）；当前 121/122 为只读调查，按 115 设计关闭自动批准。若弹窗来自普通非只读会话则属异常需另查。" }],
      }
    },
  })
  assert.equal(calls505, 3, "multi-round lightweight reads must be allowed in foreground")
  assert.deepEqual(reads505, ["ticket", "history", "read"])
  assert.equal(r505.actions[0]?.kind, "answer")
  messages.push({ id: "msg-506", role: "assistant", sourceMessageId: msg505.id, text: r505.actions[0].text, createdAt: "2026-12-01T16:03:15.766Z" })

  // Turn 2 [507]: explain design rationale of the read-only protection -> lightweight lookup -> foreground answer.
  const msg507: StoredSuperMessage = {
    id: "msg-507",
    role: "user",
    replyTo: "msg-506",
    text: "「 为防止「只查原因」继承项目的自动批准」是为什么？详细解释一下",
    createdAt: "2026-12-01T16:04:34.554Z",
  }
  messages.push(msg507)
  let calls507 = 0
  const r507 = await routeSuperMessage(replayContextFor(room, msg507), {
    evidence: async () => JSON.stringify(writeRoutingTicket),
    model: async () => {
      calls507++
      if (calls507 === 1) return { reason: "轻量核对 T-W-115 说明", actions: [{ kind: "evidence", request: { kind: "ticket", ticketId: writeRoutingTicket.id } }] }
      return { reason: "设计原理解释，前台直答。", actions: [{ kind: "answer", text: "自动批准只决定是否跳过弹窗，不区分单个命令是否只读；关闭它是额外保护层。" }] }
    },
  })
  assert.equal(r507.actions[0]?.kind, "answer")
  messages.push({ id: "msg-508", role: "assistant", sourceMessageId: msg507.id, text: r507.actions[0].text, createdAt: "2026-12-01T16:05:21.357Z" })

  // Turn 3 [509]: 3rd consecutive foreground turn with lightweight lookup -> still stays in foreground (no turn-count threshold!).
  const msg509: StoredSuperMessage = {
    id: "msg-509",
    role: "user",
    replyTo: "msg-508",
    text: "我还是没懂为什么需要这层保护，去掉这层保护的代价是什么？能举个具体的 case 吗",
    createdAt: "2026-12-01T16:07:05.967Z",
  }
  messages.push(msg509)
  let calls509 = 0
  const r509 = await routeSuperMessage(replayContextFor(room, msg509), {
    evidence: async () => JSON.stringify({ path: "apps/daemon/src/super-agent/worker.ts", firstLine: 66, text: "readOnly skips yolo" }),
    model: async () => {
      calls509++
      if (calls509 === 1) return { reason: "轻量复核 worker.ts 逻辑", actions: [{ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "apps/daemon/src/super-agent/worker.ts", line: 66 } }] }
      return { reason: "风险取舍与具体反例，无修改授权，连续第 3 轮仍留前台直答。", actions: [{ kind: "answer", text: "去掉这层保护后，若只读调查调用具副作用工具且只差弹窗拦截，可能提前放行；代价是普通查询不再被打断。" }] }
    },
  })
  assert.equal(r509.actions[0]?.kind, "answer")
  messages.push({ id: "msg-510", role: "assistant", sourceMessageId: msg509.id, text: r509.actions[0].text, createdAt: "2026-12-01T16:07:55.681Z" })

  // Turn 4 [513]: explicit code edit instruction -> FIRST decision hands off directly to active write ticket T-W-115!
  const msg513: StoredSuperMessage = {
    id: "msg-513",
    role: "user",
    replyTo: "msg-510",
    text: "那把这个改了吧。改成去掉这层保护。简单点，统一继承「自动批准」的设置。不要打补丁的修复，而是去掉不必要的逻辑。",
    createdAt: "2026-12-01T16:19:10.825Z",
  }
  messages.push(msg513)
  let calls513 = 0
  const r513 = await routeSuperMessage(replayContextFor(room, msg513), {
    model: async packet => {
      calls513++
      const dir = packet.directory as Array<{ id: string; readOnly?: boolean }>
      assert.equal(dir.find(item => item.id === writeRoutingTicket.id)?.readOnly, undefined)
      assert.equal(dir.some(item => item.id === archivedDesignTicket.id), false)
      return {
        reason: "用户明确授权删去只读 Worker 特判逻辑，活跃写事项 T-W-115 唯一拥有该交付物与分支，首轮直接接回。",
        actions: [{
          kind: "continue",
          ticketId: writeRoutingTicket.id,
          prompt: "去掉只读 Worker 屏蔽自动批准的特判逻辑，统一继承项目自动批准设置，不打补丁，更新测试。",
          acceptanceUpdate: "只读 Worker 统一继承项目自动批准设置，去掉额外屏蔽逻辑并回归测试。",
        }],
      }
    },
  })
  assert.equal(calls513, 1, "write handoff must not require a preliminary read round")
  assert.equal(r513.actions[0]?.kind, "continue")
  assert.equal(r513.actions[0]?.kind === "continue" && r513.actions[0].ticketId, writeRoutingTicket.id)

  // Verify end-to-end in SuperAgentService: continuing active write ticket preserves write authority (readOnly=undefined), reuses session, updates acceptance.
  const f = unitFixture()
  const service = f.service()
  await service.init()
  t.after(() => service.close())
  f.setRoute(async () => ({
    reason: "initial write ticket",
    actions: [{ kind: "create", title: writeRoutingTicket.title, scope: writeRoutingTicket.scope, prompt: "实现只读路由分工" }],
  }))
  await f.send(service, "init-w-115", "实现只读调查分工")
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "init-w-115")?.phase === "sent", "initial T-W-115 sent")
  const liveWriteId = (await f.snap(service)).tickets[0]!.id
  const liveWriteSessionId = (await f.snap(service)).tickets[0]!.sessionId!

  f.setRoute(async () => ({
    reason: "continue write ticket to remove extra guard",
    actions: [{
      kind: "continue",
      ticketId: liveWriteId,
      prompt: "去掉只读 Worker 屏蔽自动批准的额外逻辑，统一继承项目自动批准设置。",
      acceptanceUpdate: "只读 Worker 统一继承项目自动批准设置，去掉不必要的特判逻辑。",
    }],
  }))
  await f.send(service, "turn-513", msg513.text)
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "turn-513")?.phase === "sent", "turn-513 continuation sent")
  const afterSnap = await f.snap(service)
  assert.equal(afterSnap.tickets.length, 1)
  assert.equal(afterSnap.tickets[0]!.id, liveWriteId)
  assert.equal(afterSnap.tickets[0]!.sessionId, liveWriteSessionId)
  assert.equal(afterSnap.tickets[0]!.readOnly, undefined)
  assert.match(afterSnap.tickets[0]!.latestAcceptance ?? "", /统一继承项目自动批准设置/u)
})

test("replay sample 3 ([516]-[528]): 4 foreground fusion/naming turns + interleaved [517] write continuation, then [527] crosses readOnly->write boundary and creates a NEW referenced write ticket", async t => {
  const roNamingTicket = replayTicket({
    id: "T-RO-122",
    title: "对照官方与实验室 Super Agent 的架构，为实验室功能命名",
    scope: "目标：解释两种 Super Agent 的职责差异，为实验室功能推荐一个名称。授权：只读分析实验室实现和可核对的官方源码。边界：只提命名建议，不改代码、界面、配置或文档。",
    readOnly: true,
    sessionId: "sess-122",
    summary: "官方支持团队内多段独立 Super Agent 对话并区分普通执行会话；实验室项目主对话与事项台账为本地分支独有。本次为只读源码分析，未修改任何文件。",
    updatedAt: "2026-12-01T16:09:49.116Z",
  })
  const writeRoutingTicket = replayTicket({
    id: "T-W-115",
    title: "实现 DeskFleet SA 只读调查分工与取证触顶交接",
    scope: "授权：修改源码、测试、文档并本地提交分支。",
    sessionId: "sess-115",
    summary: "已去掉只读 Worker 屏蔽自动批准的特判逻辑，等待核对验证并提交分支。",
    updatedAt: "2026-12-01T16:26:18.000Z",
  })
  const archivedLabsTicket = replayTicket({
    id: "T-ARCH-106",
    title: "将 Super Agent 设置移入一级菜单「实验室」",
    scope: "修改设置菜单结构。",
    sessionId: "sess-106",
    archiveState: "archived",
    updatedAt: "2026-12-01T09:02:11.000Z",
  })
  const archivedStoppedDefaults = replayTicket({
    id: "T-ARCH-102",
    title: "为新会话设置默认权限",
    scope: "修改新会话默认权限设置。",
    sessionId: "sess-102",
    status: "stopped",
    archiveState: "archived",
    updatedAt: "2026-11-29T18:39:42.000Z",
  })
  const unrelatedActiveWrite = replayTicket({
    id: "T-W-114",
    title: "修复已归档 Worker 仍让侧栏显示执行中的问题",
    scope: "修改侧栏转圈状态判断与测试。",
    sessionId: "sess-114",
    updatedAt: "2026-12-01T15:00:00.000Z",
  })

  const messages: StoredSuperMessage[] = [
    {
      id: "worker:T-RO-122:583",
      role: "worker",
      workerEvent: "result",
      ticketId: roNamingTicket.id,
      sessionId: "sess-122",
      text: "官方支持多段团队级 Super Agent 对话（apps/server/src/cloud_agent/mod.rs:210-365），与普通执行会话区分；实验室项目主对话为本地独有。",
      createdAt: "2026-12-01T16:09:49.116Z",
    },
    {
      id: "worker:T-W-115:1404",
      role: "worker",
      workerEvent: "result",
      ticketId: writeRoutingTicket.id,
      sessionId: "sess-115",
      text: "已完成修改并准备就绪，请确认是否查看验证后提交分支。",
      createdAt: "2026-12-01T16:26:18.000Z",
    },
  ]
  const room = replayRoom([roNamingTicket, writeRoutingTicket, archivedLabsTicket, archivedStoppedDefaults, unrelatedActiveWrite], messages, roNamingTicket.id)

  // Main turn 1 [516]: calibrate 3 facts from T-RO-122 report + discuss fusion -> foreground answer.
  const msg516: StoredSuperMessage = {
    id: "msg-516",
    role: "user",
    replyTo: "worker:T-RO-122:583",
    text: "那能否融合呢？目前官方是不管是否打开开关都会有且只有一个 super agent 会话对吧？然后其余的新建会话都是按照旧的单层 session 的逻辑使用？官方版目前也兼容了项目的 super agent 的逻辑对吧，只不过没有放到实验室里。能否用一个让用户更好理解的方式来去融合？",
    createdAt: "2026-12-01T16:29:33.028Z",
  }
  messages.push(msg516)
  let calls516 = 0
  const r516 = await routeSuperMessage(replayContextFor(room, msg516), {
    evidence: async req => {
      assert.equal(req.kind, "history")
      assert.equal(req.sessionId, "sess-122")
      return JSON.stringify({
        messages: [{ role: "assistant", text: "官方 apps/server/src/cloud_agent/mod.rs:210-365 支持团队内多段 SA 对话；实验室项目主对话为分支独有。" }],
      })
    },
    model: async packet => {
      calls516++
      assert.equal((packet.quote as { ticketId?: string } | undefined)?.ticketId, roNamingTicket.id)
      if (calls516 === 1) return { reason: "读取 122 完整只读报告以校准 3 项现状", actions: [{ kind: "evidence", request: { kind: "history", sessionId: "sess-122" } }] }
      return { reason: "3 项现状已落在 122 报告内，诉求为入口融合方案讨论，前台直答。", actions: [{ kind: "answer", text: "可以融合入口；先校准 3 项现状（依据 122 对官方源码的核对）。" }] }
    },
  })
  assert.equal(r516.actions[0]?.kind, "answer")

  // Interleaved [517]: quotes T-W-115 result while T-W-115 is still active -> continues T-W-115 without interfering with the naming thread!
  const msg517: StoredSuperMessage = {
    id: "msg-517",
    role: "user",
    replyTo: "worker:T-W-115:1404",
    text: "你直接查看并验证，通过后提交分支",
    createdAt: "2026-12-01T16:30:28.496Z",
  }
  messages.push(msg517)
  let calls517 = 0
  const r517 = await routeSuperMessage(replayContextFor(room, msg517), {
    model: async packet => {
      calls517++
      assert.equal((packet.quote as { ticketId?: string } | undefined)?.ticketId, writeRoutingTicket.id)
      return {
        reason: "明确引用活跃写事项 T-W-115 的分支并授权验证及本地提交，直接接回 T-W-115。",
        actions: [{ kind: "continue", ticketId: writeRoutingTicket.id, prompt: "直接查看并验证改动，通过后本地提交分支。" }],
      }
    },
  })
  assert.equal(calls517, 1)
  assert.equal(r517.actions[0]?.kind, "continue")
  assert.equal(r517.actions[0]?.kind === "continue" && r517.actions[0].ticketId, writeRoutingTicket.id)
  messages.push({ id: "msg-518", role: "assistant", kind: "dispatch", sourceMessageId: msg517.id, ticketId: writeRoutingTicket.id, text: writeRoutingTicket.title, createdAt: "2026-12-01T16:30:50.917Z" })
  messages.push({ id: "msg-519", role: "worker", workerEvent: "result", sourceMessageId: msg517.id, ticketId: writeRoutingTicket.id, sessionId: "sess-115", text: "已完成本地提交。", createdAt: "2026-12-01T16:34:05.846Z" })

  // Mirror real timeline: T-W-115 is archived at 16:38:16Z before [520]-[527].
  writeRoutingTicket.archiveState = "archived"
  messages.push({ id: "msg-520", role: "assistant", sourceMessageId: msg516.id, text: r516.actions[0].text, createdAt: "2026-12-01T16:39:45.107Z" })

  // Main turns 2-4 ([521], [523], [525]): 3 consecutive pure naming turns -> all stay in foreground (4 foreground turns total, no turn-count handoff).
  const namingTurns: Array<{ id: string; replyTo: string; text: string; replyId: string; replyText: string; at: string; replyAt: string }> = [
    {
      id: "msg-521", replyTo: "msg-520", text: "实验室开关的改叫 owner agent 是否合适？",
      replyId: "msg-522", replyText: "建议开关叫「启用项目事项跟进」，不建议直接叫 Owner Agent。",
      at: "2026-12-01T16:44:27.826Z", replyAt: "2026-12-01T16:44:54.714Z",
    },
    {
      id: "msg-523", replyTo: "msg-522", text: "这个名字「启用项目事项跟进」，用户很难理解。或者叫「project owner」「project agent」？",
      replyId: "msg-524", replyText: "相比 Project Owner，更推荐「项目助手」（Project Agent）。",
      at: "2026-12-01T16:47:37.947Z", replyAt: "2026-12-01T16:47:53.961Z",
    },
    {
      id: "msg-525", replyTo: "msg-524", text: "沿着这个思路，有没有其他名称更好？",
      replyId: "msg-526", replyText: "候选包括「项目助手」「项目搭档」「项目协调员」。",
      at: "2026-12-01T16:48:24.371Z", replyAt: "2026-12-01T16:48:55.192Z",
    },
  ]
  for (const turn of namingTurns) {
    const userMsg: StoredSuperMessage = { id: turn.id, role: "user", replyTo: turn.replyTo, text: turn.text, createdAt: turn.at }
    messages.push(userMsg)
    const routed = await routeSuperMessage(replayContextFor(room, userMsg), {
      model: async () => ({ reason: "纯命名与文案推敲，无代码核验或修改授权，留前台直答。", actions: [{ kind: "answer", text: turn.replyText }] }),
    })
    assert.equal(routed.actions[0]?.kind, "answer")
    messages.push({ id: turn.replyId, role: "assistant", sourceMessageId: turn.id, text: turn.replyText, createdAt: turn.replyAt })
  }

  // Main turn 5 [527]: explicit write authorization for UI copy rename -> source T-RO-122 is active but readOnly=true, archived 106/115 excluded -> FIRST decision creates a NEW write ticket referencing T-RO-122!
  const msg527: StoredSuperMessage = {
    id: "msg-527",
    role: "user",
    replyTo: "msg-526",
    text: "不必考虑功能融合了。super agent 的定位就留给团队间协作。实验室的功能改名叫：「在项目中使用Owner Agent」，以及其他设置的文案也都按照owner agent 修改。",
    createdAt: "2026-12-01T17:01:22.535Z",
  }
  messages.push(msg527)
  let calls527 = 0
  const r527 = await routeSuperMessage(replayContextFor(room, msg527), {
    model: async packet => {
      calls527++
      const dir = packet.directory as Array<{ id: string; readOnly?: boolean }>
      assert.equal(dir.find(item => item.id === roNamingTicket.id)?.readOnly, true)
      assert.equal(dir.some(item => item.id === archivedLabsTicket.id), false, "archived 106 must not be visible")
      assert.equal(dir.some(item => item.id === writeRoutingTicket.id), false, "archived 115 must not be visible")
      assert.equal(dir.some(item => item.id === archivedStoppedDefaults.id), false, "stopped/archived 102 must not be visible")
      return {
        reason: "用户已确定命名并下达设置文案写入授权；源事项 T-RO-122 虽仍活跃但严格只读，且无其他匹配目标的活跃写事项，首轮另建写事项并引用 T-RO-122。",
        actions: [{
          kind: "create",
          title: "将项目级助手的设置文案统一为 Owner Agent",
          scope: "目标：在设置中区分项目级 Owner Agent 与团队协作的 Super Agent。授权：修改实验室开关、相关设置文案、翻译及文案测试。边界：不融合功能，不改开关行为或团队入口。",
          prompt: "将实验室开关中文标题改为「在项目中使用Owner Agent」，其他指代项目级助手的设置文案统一改为 Owner Agent，团队协作保留 Super Agent，不融合功能。",
          ticketId: roNamingTicket.id,
          sourceDiscussionMessageIds: ["msg-525", "msg-526"],
        }],
      }
    },
  })
  assert.equal(calls527, 1, "write authorization handoff must occur on FIRST decision")
  assert.equal(r527.actions[0]?.kind, "create")
  assert.equal(r527.actions[0]?.kind === "create" && r527.actions[0].readOnly, undefined)
  assert.equal(r527.actions[0]?.kind === "create" && r527.actions[0].ticketId, roNamingTicket.id)

  // Verify end-to-end in SuperAgentService: creating a referenced write ticket leaves T-RO-122 untouched & readOnly=true, and spawns a fresh write ticket & session with referenceTicketId!
  const f = unitFixture()
  const service = f.service()
  await service.init()
  t.after(() => service.close())
  f.setRoute(async () => ({
    reason: "initial read-only naming analysis",
    actions: [{ kind: "create", title: roNamingTicket.title, scope: roNamingTicket.scope, prompt: "只读对照命名", readOnly: true }],
  }))
  await f.send(service, "init-ro-122", "对照两种 Super Agent 架构并给命名建议")
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "init-ro-122")?.phase === "sent", "initial T-RO-122 sent")
  const liveRo122 = (await f.snap(service)).tickets[0]!
  assert.equal(liveRo122.readOnly, true)

  f.setRoute(async () => ({
    reason: "cross readOnly->write boundary: create new write ticket referencing readOnly analysis",
    actions: [{
      kind: "create",
      title: "将项目级助手的设置文案统一为 Owner Agent",
      scope: "修改实验室开关与设置文案为 Owner Agent，不融合功能。",
      prompt: msg527.text,
      ticketId: liveRo122.id,
    }],
  }))
  await f.send(service, "turn-527", msg527.text)
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "turn-527")?.phase === "sent", "turn-527 new write ticket sent")
  const afterSnap = await f.snap(service)
  assert.equal(afterSnap.tickets.length, 2, "must create a separate write ticket instead of continuing readOnly ticket")
  const originalRo = afterSnap.tickets.find(tk => tk.id === liveRo122.id)!
  const createdWrite = afterSnap.tickets.find(tk => tk.id !== liveRo122.id)!
  assert.equal(originalRo.readOnly, true)
  assert.equal(createdWrite.readOnly, undefined)
  assert.equal(createdWrite.referenceTicketId, liveRo122.id)
  assert.notEqual(createdWrite.sessionId, originalRo.sessionId)
})
