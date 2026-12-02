import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentActor, AgentCommand, AgentEvent, AgentInput, AgentReceipt, AgentSessionRecord, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import type { SuperSnapshot } from "@deskfleet/protocol/super-agent"
import { workerAutomationPrompt } from "../agent/automation-skill.ts"
import { discoverWorkspaceAutomationDefaults, parseProjectAcceptanceReport } from "./automation-defaults.ts"
import { parseIndependentReviewOutput } from "./automation-review.ts"
import { SelfUpdateDrainController } from "./self-update-drain.ts"
import { SuperAgentService, type SuperUserState } from "./service.ts"
import type { SuperStateStore } from "./state.ts"
import type { SuperWorkers } from "./worker.ts"

class MemorySuperStore implements SuperStateStore {
  readonly rows = new Map<string, SuperUserState>()
  get(uid: string) { return structuredClone(this.rows.get(uid)) }
  users() { return [...this.rows.keys()] }
  async update<R>(uid: string, initial: () => SuperUserState, edit: (state: SuperUserState) => R): Promise<R> {
    const state = this.rows.has(uid) ? structuredClone(this.rows.get(uid)!) : initial()
    const result = edit(state)
    this.rows.set(uid, structuredClone(state))
    return structuredClone(result)
  }
}

function initTempGitRepo(dir: string, files: Record<string, string>) {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" })
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    execFileSync("mkdir", ["-p", join(full, "..")], { stdio: "ignore" })
    execFileSync("sh", ["-c", `cat > ${JSON.stringify(full)}`], { input: content })
  }
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" })
}

function createFakeWorkers(workspaceId: string) {
  const listeners = new Set<(event: AgentEvent) => void>()
  const sessions = new Map<string, AgentSnapshot>()
  const commands = new Map<string, AgentCommand>()
  const submittedPrompts: { sessionId: string; operationId: string; content: AgentInput["content"] }[] = []
  let seq = 0
  const nextSeq = () => String(++seq)

  const registerSession = (sessionId: string, provider = "codex"): AgentSessionRecord => {
    const now = new Date().toISOString()
    const session: AgentSessionRecord = {
      id: sessionId,
      workspaceId,
      provider,
      title: "Dev Worker",
      context: "worktree",
      lifecycle: "ready",
      archiveState: "active",
      lastEventSeq: "0",
      createdAt: now,
      updatedAt: now,
    }
    sessions.set(sessionId, { session, runs: [], inputs: [], turns: [], permissions: [], elicitations: [] })
    return session
  }

  const emitTurnCompleted = (sessionId: string, turnId: string, text: string, inputId = "in-1") => {
    const snap = sessions.get(sessionId)!
    const now = new Date().toISOString()
    const turn: AgentTurn = { id: turnId, sessionId, initialInputId: inputId, dispatchCommandId: "cmd-1", runGeneration: 1, state: "completed", consumed: true, startedAt: now, endedAt: now }
    snap.turns.push(turn)
    const acpSeq = nextSeq()
    const turnSeq = nextSeq()
    snap.session.lastEventSeq = turnSeq
    const events: AgentEvent[] = [
      { seq: acpSeq, sessionId, turnId, kind: "acp", createdAt: now, payload: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } },
      { seq: turnSeq, sessionId, turnId, kind: "turn", createdAt: now, payload: turn },
    ]
    const list = (snap as AgentSnapshot & { _events?: AgentEvent[] })._events ?? []
    list.push(...events)
    ;(snap as AgentSnapshot & { _events?: AgentEvent[] })._events = list
    for (const ev of events) {
      for (const listener of listeners) listener(ev)
    }
    return { acpSeq, turnSeq }
  }

  const workers: SuperWorkers = {
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    journal: {
      async list() { return [...sessions.values()].map(s => structuredClone(s.session)) },
      async read(sessionId) {
        const found = sessions.get(sessionId)
        if (!found) throw new Error(`Unknown session ${sessionId}`)
        return structuredClone(found)
      },
      async command(opId) { return commands.get(opId) ?? null },
      async commands() { return [...commands.values()] },
      async history(sessionId, afterSeq) {
        const snap = sessions.get(sessionId) as (AgentSnapshot & { _events?: AgentEvent[] }) | undefined
        return (snap?._events ?? []).filter(ev => BigInt(ev.seq) > BigInt(afterSeq || "0"))
      },
    },
    async handle(method, params, actor) {
      const obj = (params ?? {}) as Record<string, unknown>
      if (method === "_deskfleet/session/create") {
        const sid = `sess-${sessions.size + 1}`
        registerSession(sid, String(obj.provider ?? "codex"))
        const snap = sessions.get(sid)!
        commands.set(String(obj.operationId), {
          id: randomUUID(), operationId: String(obj.operationId), method, sessionId: sid, actor,
          params: obj, isCanonical: true, status: "completed", result: snap, receivedAt: new Date().toISOString(),
        })
        return structuredClone(snap)
      }
      if (method === "_deskfleet/input/submit") {
        const sid = String(obj.sessionId)
        const opId = String(obj.operationId)
        const content = obj.content as AgentInput["content"]
        const inputId = `input-${submittedPrompts.length + 1}`
        submittedPrompts.push({ sessionId: sid, operationId: opId, content })
        const receipt: AgentReceipt = { operationId: opId, commandId: randomUUID(), sessionId: sid, inputId }
        commands.set(opId, {
          id: receipt.commandId, operationId: opId, method, sessionId: sid, actor,
          params: obj, isCanonical: true, status: "completed", result: receipt, receivedAt: new Date().toISOString(),
        })
        return receipt
      }
      throw new Error(`Unexpected worker RPC in test: ${method}`)
    },
  }

  return { workers, registerSession, emitTurnCompleted, submittedPrompts, commands }
}

const actor: AgentActor = { kind: "user", userId: "user-1", deviceId: "dev-1" }

test("onboarding displays real defaults, saves per workspace, separates single-run overrides, and builds cross-provider dispatch briefs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "df-auto-onboard-"))
  try {
    initTempGitRepo(dir, {
      "package.json": JSON.stringify({ name: "sample-app", scripts: { test: "echo ok", build: "echo build" } }),
      "scripts/acceptance/automation-defaults.json": JSON.stringify({
        schemaVersion: "1.0",
        skill: "automation",
        project: "sample-app",
        commands: { checks: ["npm test"], build: "npm run build", acceptNonInteractive: "npm run accept -- --non-interactive --json" },
        defaults: { maxFixRounds: 3, targetChannel: "preview", allowSelfUpdateInstall: false, evidenceDir: ".local/ev" },
      }),
    })
    const store = new MemorySuperStore()
    const fake = createFakeWorkers("ws-1")
    const service = new SuperAgentService({
      store,
      agents: fake.workers,
      defaultCoordinator: "codex",
      authorize: async a => a,
      workspaces: async () => [{ id: "ws-1", name: "sample-app", roots: [dir] }],
      providers: () => [{ id: "codex", name: "Codex" }, { id: "claude-code", name: "Claude Code" }],
      ensureDefaultWorkspace: async () => "ws-1",
      coordinatorOptions: async () => ({ models: [], defaultReasoningEfforts: [] }),
      coordinatorModel: () => async () => ({ reason: "route", actions: [{ kind: "create", title: "Build feature", scope: "Build login", prompt: "Implement login" }] }),
      route: async () => ({ reason: "route", actions: [{ kind: "create", title: "Build feature", scope: "Build login", prompt: "Implement login" }] }),
    })
    await service.init()

    // First invocation in unconfigured workspace displays actual defaults and 3 onboarding options.
    const first = await service.handle("_deskfleet/super-agent/send", {
      workspaceId: "ws-1", messageId: "m-1", text: "/automation",
    }, actor) as SuperSnapshot
    assert.equal(first.supportsAutomationSkill, true)
    assert.equal(first.automation?.status, "unconfigured")
    assert.equal(first.automation?.pendingOnboarding, true)
    const onboardMsg = first.messages.at(-1)?.text ?? ""
    assert.match(onboardMsg, /sample-app/)
    assert.match(onboardMsg, /npm test/)
    assert.match(onboardMsg, /使用默认值/)
    assert.match(onboardMsg, /修改参数/)
    assert.match(onboardMsg, /暂不开启/)

    // Choose "暂不开启" -> persisted deferred state.
    const deferred = await service.handle("_deskfleet/super-agent/send", {
      workspaceId: "ws-1", messageId: "m-2", text: "暂不开启",
    }, actor) as SuperSnapshot
    assert.equal(deferred.automation?.status, "deferred")

    // Reconfigure with "修改参数 maxFixRounds=2" -> persists workspace default = 2.
    const customized = await service.handle("_deskfleet/super-agent/send", {
      workspaceId: "ws-1", messageId: "m-3", text: "/automation 修改参数 maxFixRounds=2 targetChannel=stable",
    }, actor) as SuperSnapshot
    assert.equal(customized.automation?.status, "enabled")
    assert.equal(customized.automation?.config?.config.maxFixRounds, 2)
    assert.equal(customized.automation?.config?.config.installAuthorization.targetChannel, "stable")

    // Single-run override (`仅此一次 只测不装 指定设备=mini-m4 maxFixRounds=1`) must NOT mutate saved project defaults.
    await service.handle("_deskfleet/super-agent/send", {
      workspaceId: "ws-1",
      messageId: "m-4",
      text: "/automation 仅此一次 只测不装 指定设备=mini-m4 maxFixRounds=1 实现登录页",
    }, actor)
    // Wait for async route + worker dispatch.
    for (let i = 0; i < 40 && fake.submittedPrompts.length === 0; i++) await new Promise(r => setTimeout(r, 25))
    assert.equal(fake.submittedPrompts.length, 1)

    const afterSingle = await service.handle("_deskfleet/super-agent/snapshot", { workspaceId: "ws-1" }, actor) as SuperSnapshot
    assert.equal(afterSingle.automation?.config?.config.maxFixRounds, 2, "Single-run override must not mutate saved project defaults")

    // Every execution provider receives explicit requirements, acceptance criteria, allowed/forbidden ops, and ACP strips marker & appends skill.
    const rawContent = fake.submittedPrompts[0]!.content
    const acpPrompt = workerAutomationPrompt(rawContent)
    const combinedText = acpPrompt.map(b => b.type === "text" ? b.text : "").join("\n")
    assert.match(combinedText, /本次需求[\s\S]*实现登录页/)
    assert.match(combinedText, /验收条件/)
    assert.match(combinedText, /允许的操作/)
    assert.match(combinedText, /只测不装/)
    assert.match(combinedText, /指定设备：mini-m4/)
    assert.match(combinedText, /# automation/)
    assert.equal(acpPrompt.some(b => b.type === "text" && b._meta?.["deskfleet/automationDispatch"]), false)

    await service.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("controlled full loop: blocker found -> original worker fixes -> re-lock snapshot (uncommitted) -> re-review passes -> Mac acceptance -> original ticket displays evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "df-auto-loop-"))
  try {
    initTempGitRepo(dir, { "app.txt": "v0\n" })
    // Uncommitted change representing initial worker deliverable.
    await writeFile(join(dir, "app.txt"), "v1-buggy\n", "utf8")
    await writeFile(join(dir, "untracked-note.txt"), "draft\n", "utf8")

    const store = new MemorySuperStore()
    const fake = createFakeWorkers("ws-1")
    fake.registerSession("sess-dev", "claude-code")

    let reviewCalls = 0
    let acceptanceCalls = 0
    const service = new SuperAgentService({
      store,
      agents: fake.workers,
      defaultCoordinator: "codex",
      authorize: async a => a,
      workspaces: async () => [{ id: "ws-1", name: "deskfleet-sa", roots: [dir] }],
      providers: () => [{ id: "claude-code", name: "Claude Code" }],
      ensureDefaultWorkspace: async () => "ws-1",
      resolveSessionWorktree: async () => dir,
      coordinatorOptions: async () => ({ models: [], defaultReasoningEfforts: [] }),
      coordinatorModel: () => async () => ({ reason: "unused", actions: [] }),
      automationCheckRunner: async ({ round, evidenceDir }) => {
        await mkdir(evidenceDir, { recursive: true })
        const log = join(evidenceDir, `check-r${round}.log`)
        await writeFile(log, "ok\n", "utf8")
        return {
          checks: [{ id: "check-1", command: "node --test", status: "passed", exitCode: 0, durationMs: 12, actual: "Exited 0", logPath: log }],
          blockers: [],
          timedOut: false,
          evidenceFiles: [log],
        }
      },
      automationReviewRunner: async ({ snapshot, round, evidenceDir }) => {
        reviewCalls += 1
        await mkdir(evidenceDir!, { recursive: true })
        const file = join(evidenceDir!, `review-r${round}.json`)
        const content = await readFile(join(dir, "app.txt"), "utf8")
        if (content.includes("buggy")) {
          const out = {
            valid: true,
            verdict: "block" as const,
            provider: "codex" as const,
            readOnly: true as const,
            summary: `Snapshot ${snapshot.snapshotId} still contains buggy marker`,
            blockers: [{ id: "REV-1", source: "review" as const, severity: "blocking" as const, title: "Remove buggy marker in app.txt", detail: "app.txt must say v2-fixed", file: "app.txt", line: 1 }],
            rawOutputPath: file,
            durationMs: 20,
            completedAt: new Date().toISOString(),
          }
          await writeFile(file, JSON.stringify(out), "utf8")
          return out
        }
        const pass = {
          valid: true,
          verdict: "pass" as const,
          provider: "codex" as const,
          readOnly: true as const,
          summary: `Snapshot ${snapshot.snapshotId} meets requirements`,
          blockers: [],
          rawOutputPath: file,
          durationMs: 18,
          completedAt: new Date().toISOString(),
        }
        await writeFile(file, JSON.stringify(pass), "utf8")
        return pass
      },
      automationAcceptanceRunner: async ({ snapshot, evidenceDir }) => {
        acceptanceCalls += 1
        await mkdir(evidenceDir, { recursive: true })
        const reportPath = join(evidenceDir, "report.json")
        await writeFile(reportPath, JSON.stringify({ ok: true, snapshot: snapshot.snapshotId }), "utf8")
        return {
          status: "passed",
          candidateVersion: snapshot.snapshotId,
          tracks: {
            build: { status: "passed", summary: "desktop build passed" },
            install: { status: "pending_verification", reasonCode: "missing_authorization", summary: "Awaiting real replacement authorization" },
            launch: { status: "passed", summary: "Real Mac Electron window launched" },
            functional: { status: "passed", summary: "Real window interaction verified" },
          },
          assertions: [{ id: "window.launched_and_rendered", expected: "Window renders", actual: "Rendered cleanly", status: "passed" }],
          pendingItems: [{ id: "real_install", category: "missing_authorization", reason: "Real replacement requires explicit target authorization" }],
          evidenceDir,
          evidenceFiles: [reportPath],
          reportPath,
          durationMs: 35,
          completedAt: new Date().toISOString(),
        }
      },
    })
    await service.init()
    await service.handle("_deskfleet/super-agent/automationConfigure", { workspaceId: "ws-1", choice: "use_defaults" }, actor)

    // Seed an existing original development Ticket bound to sess-dev.
    await store.update("user-1", () => ({ rooms: [], intents: [] }), state => {
      const room = state.rooms.find(r => r.workspaceId === "ws-1")!
      room.tickets.push({
        id: "ticket-orig",
        title: "Fix app.txt output",
        scope: "app.txt must contain v2-fixed",
        summary: "Working",
        provider: "claude-code",
        sessionId: "sess-dev",
        executionWorkspaceId: "ws-1",
        updatedAt: new Date().toISOString(),
      })
    })
    await service.automation.armTicketForDelivery({
      uid: "user-1",
      workspaceId: "ws-1",
      ticketId: "ticket-orig",
      requirements: "app.txt must say v2-fixed",
      acceptanceCriteria: ["app.txt has v2-fixed", "Mac window check passes"],
    })

    // Non-deliverable clarifying question MUST NOT trigger snapshot lock.
    const ignored = await service.automation.observeWorkerTurnCompleted({
      uid: "user-1", workspaceId: "ws-1", ticketId: "ticket-orig",
      turnId: "turn-q", eventSeq: "1", turnState: "completed",
      finalText: "请问你希望使用哪个文件名？", actor,
    })
    assert.equal(ignored, false)

    // Worker explicitly hands back deliverable -> locks round-0 snapshot (covering uncommitted + untracked files).
    const started = await service.automation.observeWorkerTurnCompleted({
      uid: "user-1", workspaceId: "ws-1", ticketId: "ticket-orig",
      turnId: "turn-1", eventSeq: "2", turnState: "completed",
      finalText: "已完成实现，提交可交付候选版本。", actor,
    })
    assert.equal(started, true)
    const runId = store.get("user-1")!.rooms[0]!.automationRuns![0]!.id
    await service.automation.waitForRun(runId)

    // Verify round 0 found blocker and dispatched fix round 1 back to original worker sess-dev!
    let snap = await service.handle("_deskfleet/super-agent/snapshot", { workspaceId: "ws-1" }, actor) as SuperSnapshot
    let ticket = snap.tickets.find(t => t.id === "ticket-orig")!
    assert.equal(ticket.automation?.phase, "waiting_for_fix")
    assert.equal(ticket.automation?.fixRoundsUsed, 1)
    assert.equal(ticket.automation?.candidateSnapshot?.dirty, true)
    assert.equal(acceptanceCalls, 0, "Install/acceptance must NOT run while blockers exist")
    assert.equal(fake.submittedPrompts.length, 1)
    assert.equal(fake.submittedPrompts[0]!.sessionId, "sess-dev")
    const fixText = fake.submittedPrompts[0]!.content[0]!.type === "text" ? fake.submittedPrompts[0]!.content[0]!.text : ""
    assert.match(fixText, /REV-1/)
    assert.match(fixText, /第 1\/3 轮/)

    // Duplicate event for turn-1 must be ignored (no extra round, no extra dispatch).
    const dup = await service.automation.observeWorkerTurnCompleted({
      uid: "user-1", workspaceId: "ws-1", ticketId: "ticket-orig",
      turnId: "turn-1", eventSeq: "2", turnState: "completed",
      finalText: "已完成实现，提交可交付候选版本。", actor,
    })
    assert.equal(dup, false)
    assert.equal(fake.submittedPrompts.length, 1)

    // Original worker fixes the file and hands back updated deliverable -> re-lock, re-test, re-review, Mac acceptance!
    await writeFile(join(dir, "app.txt"), "v2-fixed\n", "utf8")
    const fixed = await service.automation.observeWorkerTurnCompleted({
      uid: "user-1", workspaceId: "ws-1", ticketId: "ticket-orig",
      turnId: "turn-2", eventSeq: "5", turnState: "completed",
      finalText: "已修复全部阻断项，交付更新后的候选版本。", actor,
    })
    assert.equal(fixed, true)
    await service.automation.waitForRun(runId)

    snap = await service.handle("_deskfleet/super-agent/snapshot", { workspaceId: "ws-1" }, actor) as SuperSnapshot
    ticket = snap.tickets.find(t => t.id === "ticket-orig")!
    assert.equal(ticket.automation?.phase, "completed")
    assert.equal(ticket.automation?.fixRoundsUsed, 1)
    assert.equal(ticket.automation?.remainingBlockerCount, 0)
    assert.equal(ticket.automation?.reviewValid, true)
    assert.equal(ticket.automation?.reviewVerdict, "pass")
    assert.equal(ticket.automation?.tracks?.build, "passed")
    assert.equal(ticket.automation?.tracks?.install, "pending_verification")
    assert.equal(ticket.automation?.tracks?.launch, "passed")
    assert.equal(ticket.automation?.tracks?.functional, "passed")
    assert.ok(ticket.automation?.evidenceDir)
    assert.equal(reviewCalls, 2)
    assert.equal(acceptanceCalls, 1)

    // Verify traceable Git snapshot ref actually exists in repo and preserved uncommitted file!
    const lockedRef = ticket.automation!.candidateSnapshot!.refName
    const committedContent = execFileSync("git", ["show", `${lockedRef}:app.txt`], { cwd: dir, encoding: "utf8" })
    assert.equal(committedContent, "v2-fixed\n")
    const untrackedInSnapshot = execFileSync("git", ["show", `${lockedRef}:untracked-note.txt`], { cwd: dir, encoding: "utf8" })
    assert.equal(untrackedInSnapshot, "draft\n")

    // Verify evidence message is attached to original ticket in the room timeline.
    const evidenceMsg = snap.messages.findLast(m => m.ticketId === "ticket-orig" && m.text.includes("Automation 交付证据"))
    assert.ok(evidenceMsg)
    assert.match(evidenceMsg!.text, /build=`passed`|构建=`passed`/)

    await service.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("multi-ticket combined delivery locks combined uncommitted snapshot across two worktrees", async () => {
  const root = await mkdtemp(join(tmpdir(), "df-auto-merge-"))
  const mainRepo = join(root, "main")
  const wtA = join(root, "wt-a")
  const wtB = join(root, "wt-b")
  try {
    await mkdir(mainRepo)
    initTempGitRepo(mainRepo, { "base.txt": "base\n" })
    execFileSync("git", ["worktree", "add", "-b", "feat/a", wtA], { cwd: mainRepo, stdio: "ignore" })
    execFileSync("git", ["worktree", "add", "-b", "feat/b", wtB], { cwd: mainRepo, stdio: "ignore" })
    await writeFile(join(wtA, "feature-a.txt"), "from ticket A\n", "utf8")
    await writeFile(join(wtB, "feature-b.txt"), "from ticket B\n", "utf8")

    const store = new MemorySuperStore()
    const fake = createFakeWorkers("ws-1")
    fake.registerSession("sess-a")
    fake.registerSession("sess-b")
    const worktreeBySession: Record<string, string> = { "sess-a": wtA, "sess-b": wtB }

    const service = new SuperAgentService({
      store,
      agents: fake.workers,
      defaultCoordinator: "codex",
      authorize: async a => a,
      workspaces: async () => [{ id: "ws-1", name: "deskfleet-sa", roots: [mainRepo] }],
      providers: () => [{ id: "codex", name: "Codex" }],
      ensureDefaultWorkspace: async () => "ws-1",
      resolveSessionWorktree: async sid => worktreeBySession[sid],
      coordinatorOptions: async () => ({ models: [], defaultReasoningEfforts: [] }),
      coordinatorModel: () => async () => ({ reason: "unused", actions: [] }),
      automationCheckRunner: async () => ({
        checks: [{ id: "c1", command: "true", status: "passed", exitCode: 0, durationMs: 1, actual: "ok" }],
        blockers: [], timedOut: false, evidenceFiles: [],
      }),
      automationReviewRunner: async () => ({
        valid: true, verdict: "pass", provider: "codex", readOnly: true, summary: "Combined OK", blockers: [], durationMs: 1, completedAt: new Date().toISOString(),
      }),
      automationAcceptanceRunner: async ({ evidenceDir }) => ({
        status: "passed",
        tracks: { build: { status: "passed", summary: "ok" }, install: { status: "skipped", summary: "n/a" }, launch: { status: "passed", summary: "ok" }, functional: { status: "passed", summary: "ok" } },
        assertions: [], pendingItems: [], evidenceDir, evidenceFiles: [], durationMs: 1, completedAt: new Date().toISOString(),
      }),
    })
    await service.init()
    await service.handle("_deskfleet/super-agent/automationConfigure", { workspaceId: "ws-1", choice: "use_defaults" }, actor)
    await store.update("user-1", () => ({ rooms: [], intents: [] }), state => {
      const room = state.rooms.find(r => r.workspaceId === "ws-1")!
      room.tickets.push(
        { id: "t-a", title: "Ticket A", scope: "Add A", summary: "", provider: "codex", sessionId: "sess-a", executionWorkspaceId: "ws-1", updatedAt: new Date().toISOString() },
        { id: "t-b", title: "Ticket B", scope: "Add B", summary: "", provider: "codex", sessionId: "sess-b", executionWorkspaceId: "ws-1", updatedAt: new Date().toISOString() },
      )
    })

    await service.handle("_deskfleet/super-agent/automationRun", {
      workspaceId: "ws-1", ticketId: "t-a", mergeTicketIds: ["t-a", "t-b"], explicitHandback: true,
    }, actor)
    const runId = store.get("user-1")!.rooms[0]!.automationRuns![0]!.id
    await service.automation.waitForRun(runId)

    const snap = await service.handle("_deskfleet/super-agent/snapshot", { workspaceId: "ws-1" }, actor) as SuperSnapshot
    const tA = snap.tickets.find(t => t.id === "t-a")!
    const tB = snap.tickets.find(t => t.id === "t-b")!
    assert.equal(tA.automation?.phase, "completed")
    assert.equal(tA.automation?.candidateSnapshot?.mode, "combined")
    assert.deepEqual(tA.automation?.mergeTicketIds, ["t-a", "t-b"])
    assert.equal(tB.automation?.runId, tA.automation?.runId)

    const ref = tA.automation!.candidateSnapshot!.refName
    assert.equal(execFileSync("git", ["show", `${ref}:feature-a.txt`], { cwd: mainRepo, encoding: "utf8" }), "from ticket A\n")
    assert.equal(execFileSync("git", ["show", `${ref}:feature-b.txt`], { cwd: mainRepo, encoding: "utf8" }), "from ticket B\n")
    await service.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("shared round budget exhaustion across review and acceptance, maxFixRounds=0 report-only, and invalid review gate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "df-auto-budget-"))
  try {
    initTempGitRepo(dir, { "index.ts": "export const x = 1\n" })
    const store = new MemorySuperStore()
    const fake = createFakeWorkers("ws-1")
    fake.registerSession("sess-1")

    let roundCounter = 0
    const service = new SuperAgentService({
      store,
      agents: fake.workers,
      defaultCoordinator: "codex",
      authorize: async a => a,
      workspaces: async () => [{ id: "ws-1", name: "deskfleet-sa", roots: [dir] }],
      providers: () => [{ id: "codex", name: "Codex" }],
      ensureDefaultWorkspace: async () => "ws-1",
      resolveSessionWorktree: async () => dir,
      coordinatorOptions: async () => ({ models: [], defaultReasoningEfforts: [] }),
      coordinatorModel: () => async () => ({ reason: "unused", actions: [] }),
      automationCheckRunner: async () => ({
        checks: [{ id: "c1", command: "true", status: "passed", exitCode: 0, durationMs: 1, actual: "ok" }],
        blockers: [], timedOut: false, evidenceFiles: [],
      }),
      automationReviewRunner: async () => {
        roundCounter += 1
        if (roundCounter === 1) {
          // Round 0: invalid review output must block install and trigger round 1 fix.
          return parseIndependentReviewOutput("not-valid-json", 10)
        }
        return {
          valid: true, verdict: "pass", provider: "codex", readOnly: true, summary: "Review passed", blockers: [], durationMs: 5, completedAt: new Date().toISOString(),
        }
      },
      automationAcceptanceRunner: async ({ evidenceDir }) => ({
        status: "failed",
        tracks: { build: { status: "passed", summary: "ok" }, install: { status: "pending_verification", summary: "no auth" }, launch: { status: "passed", summary: "ok" }, functional: { status: "failed", summary: "Button click did not update state" } },
        assertions: [{ id: "ui.click", expected: "Updated", actual: "Stale", status: "failed" }],
        pendingItems: [], evidenceDir, evidenceFiles: [], durationMs: 5, completedAt: new Date().toISOString(),
      }),
    })
    await service.init()
    await service.handle("_deskfleet/super-agent/automationConfigure", {
      workspaceId: "ws-1", choice: "customize", overrides: { maxFixRounds: 2 },
    }, actor)
    await store.update("user-1", () => ({ rooms: [], intents: [] }), state => {
      const room = state.rooms.find(r => r.workspaceId === "ws-1")!
      room.tickets.push({
        id: "t-budget", title: "Budget test", scope: "Test shared budget", summary: "", provider: "codex", sessionId: "sess-1", executionWorkspaceId: "ws-1", updatedAt: new Date().toISOString(),
      })
    })

    // First test maxFixRounds=0 single-run override -> report-only, 0 dispatches.
    await service.handle("_deskfleet/super-agent/automationRun", {
      workspaceId: "ws-1", ticketId: "t-budget", overrides: { once: true, maxFixRounds: 0 }, explicitHandback: true,
    }, actor)
    let runId = store.get("user-1")!.rooms[0]!.automationRuns!.at(-1)!.id
    await service.automation.waitForRun(runId)
    let snap = await service.handle("_deskfleet/super-agent/snapshot", { workspaceId: "ws-1" }, actor) as SuperSnapshot
    assert.equal(snap.tickets[0]!.automation?.phase, "reported_blockers")
    assert.equal(snap.tickets[0]!.automation?.fixRoundsUsed, 0)
    assert.equal(fake.submittedPrompts.length, 0)

    // Now run with project maxFixRounds=2: round 0 invalid review -> fix 1; round 1 acceptance fail -> fix 2; round 2 acceptance fail -> exhausted!
    roundCounter = 0
    await service.handle("_deskfleet/super-agent/automationRun", {
      workspaceId: "ws-1", ticketId: "t-budget", explicitHandback: true,
    }, actor)
    runId = store.get("user-1")!.rooms[0]!.automationRuns!.at(-1)!.id
    await service.automation.waitForRun(runId)
    assert.equal(fake.submittedPrompts.length, 1, "Round 1 fix dispatched for invalid review")

    await service.automation.observeWorkerTurnCompleted({
      uid: "user-1", workspaceId: "ws-1", ticketId: "t-budget", turnId: "fix-1", eventSeq: "10", turnState: "completed", finalText: "已修复，提交候选版本。", actor,
    })
    await service.automation.waitForRun(runId)
    assert.equal(fake.submittedPrompts.length, 2, "Round 2 fix dispatched for functional acceptance failure (shared budget)")

    await service.automation.observeWorkerTurnCompleted({
      uid: "user-1", workspaceId: "ws-1", ticketId: "t-budget", turnId: "fix-2", eventSeq: "20", turnState: "completed", finalText: "再次修复，提交候选版本。", actor,
    })
    await service.automation.waitForRun(runId)

    snap = await service.handle("_deskfleet/super-agent/snapshot", { workspaceId: "ws-1" }, actor) as SuperSnapshot
    assert.equal(snap.tickets[0]!.automation?.phase, "exhausted")
    assert.equal(snap.tickets[0]!.automation?.fixRoundsUsed, 2)
    assert.equal(snap.tickets[0]!.automation?.maxFixRounds, 2)
    assert.equal(fake.submittedPrompts.length, 2, "Must not dispatch beyond maxFixRounds")
    assert.ok((snap.tickets[0]!.automation?.remainingBlockers?.length ?? 0) > 0)
    await service.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("timeout preserves incomplete state without burning rounds, and restart resumes idempotently without duplicate dispatch or double counting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "df-auto-recover-"))
  try {
    initTempGitRepo(dir, { "main.ts": "export const ok = true\n" })
    const store = new MemorySuperStore()
    const fake = createFakeWorkers("ws-1")
    fake.registerSession("sess-rec")

    let failTimeout = true
    const makeService = () => new SuperAgentService({
      store,
      agents: fake.workers,
      authorize: async a => a,
      workspaces: async () => [{ id: "ws-1", name: "deskfleet-sa", roots: [dir] }],
      providers: () => [{ id: "codex", name: "Codex" }],
      ensureDefaultWorkspace: async () => "ws-1",
      resolveSessionWorktree: async () => dir,
      coordinatorOptions: async () => ({ models: [], defaultReasoningEfforts: [] }),
      coordinatorModel: () => async () => ({ reason: "unused", actions: [] }),
      automationCheckRunner: async () => ({
        checks: [{ id: "c1", command: "true", status: "passed", exitCode: 0, durationMs: 1, actual: "ok" }],
        blockers: [], timedOut: false, evidenceFiles: [],
      }),
      automationReviewRunner: async () => {
        if (failTimeout) {
          return {
            valid: false, verdict: "timed_out", provider: "codex", readOnly: true,
            summary: "Review timed out", blockers: [], durationMs: 100, completedAt: new Date().toISOString(),
          }
        }
        return {
          valid: true, verdict: "pass", provider: "codex", readOnly: true,
          summary: "Passed after resume", blockers: [], durationMs: 10, completedAt: new Date().toISOString(),
        }
      },
      automationAcceptanceRunner: async ({ evidenceDir }) => ({
        status: "passed",
        tracks: { build: { status: "passed", summary: "ok" }, install: { status: "pending_verification", summary: "no auth" }, launch: { status: "passed", summary: "ok" }, functional: { status: "passed", summary: "ok" } },
        assertions: [], pendingItems: [], evidenceDir, evidenceFiles: [], durationMs: 5, completedAt: new Date().toISOString(),
      }),
    })

    const svc1 = makeService()
    await svc1.init()
    await svc1.handle("_deskfleet/super-agent/automationConfigure", { workspaceId: "ws-1", choice: "use_defaults" }, actor)
    await store.update("user-1", () => ({ rooms: [], intents: [] }), state => {
      const room = state.rooms.find(r => r.workspaceId === "ws-1")!
      room.tickets.push({
        id: "t-rec", title: "Recovery ticket", scope: "Test timeout & restart", summary: "", provider: "codex", sessionId: "sess-rec", executionWorkspaceId: "ws-1", updatedAt: new Date().toISOString(),
      })
    })
    await svc1.handle("_deskfleet/super-agent/automationRun", { workspaceId: "ws-1", ticketId: "t-rec", explicitHandback: true }, actor)
    const runId = store.get("user-1")!.rooms[0]!.automationRuns![0]!.id
    await svc1.automation.waitForRun(runId)

    let snap = await svc1.handle("_deskfleet/super-agent/snapshot", { workspaceId: "ws-1" }, actor) as SuperSnapshot
    assert.equal(snap.tickets[0]!.automation?.phase, "timed_out")
    assert.equal(snap.tickets[0]!.automation?.incompleteStage, "reviewing")
    assert.equal(snap.tickets[0]!.automation?.fixRoundsUsed, 0, "Timeout must NOT consume a fix round")
    await svc1.close()

    // Simulate restart during an in-progress run: mark phase back to "reviewing" and restart a brand new service over same persisted store.
    failTimeout = false
    const svc2 = makeService()
    await svc2.init()
    // Timed-out runs remain preserved across restart until explicitly resumed!
    snap = await svc2.handle("_deskfleet/super-agent/snapshot", { workspaceId: "ws-1" }, actor) as SuperSnapshot
    assert.equal(snap.tickets[0]!.automation?.phase, "timed_out")

    // Now explicitly resume -> resumes from reviewing without consuming any fix round and completes!
    await svc2.handle("_deskfleet/super-agent/automationResume", { workspaceId: "ws-1", runId }, actor)
    await svc2.automation.waitForRun(runId)
    snap = await svc2.handle("_deskfleet/super-agent/snapshot", { workspaceId: "ws-1" }, actor) as SuperSnapshot
    assert.equal(snap.tickets[0]!.automation?.phase, "completed")
    assert.equal(snap.tickets[0]!.automation?.fixRoundsUsed, 0)
    await svc2.close()

    // Simulate crash during dispatching_fix after submitId was already accepted in worker journal -> restart must NOT duplicate submit or round count.
    const existingSubmitId = randomUUID()
    await fake.workers.handle("_deskfleet/input/submit", {
      sessionId: "sess-rec", operationId: existingSubmitId, delivery: "backlog", content: [{ type: "text", text: "already submitted" }],
    }, actor)
    const beforeCount = fake.submittedPrompts.length
    await store.update("user-1", () => ({ rooms: [], intents: [] }), state => {
      const room = state.rooms.find(r => r.workspaceId === "ws-1")!
      const run = room.automationRuns![0]!
      run.phase = "dispatching_fix"
      run.completedAt = undefined
      run.fixRoundsUsed = 1
      run.fixBatches.push({
        round: 1, batchKey: `${run.id}:r1:snap:review`, sourceStage: "review", snapshotId: "snap",
        blockers: [{ id: "B1", source: "review", severity: "blocking", title: "t", detail: "d" }],
        dispatchId: randomUUID(), submitId: existingSubmitId, sessionId: "sess-rec", dispatchedAt: new Date().toISOString(),
      })
    })
    const svc3 = makeService()
    await svc3.init()
    await svc3.automation.waitForRun(runId)
    assert.equal(fake.submittedPrompts.length, beforeCount, "Restart must reconcile journal command and never resend fix")
    assert.equal(store.get("user-1")!.rooms[0]!.automationRuns![0]!.fixRoundsUsed, 1)
    assert.equal(store.get("user-1")!.rooms[0]!.automationRuns![0]!.phase, "waiting_for_fix")
    await svc3.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("self-update drain pauses new tasks and waits for active project work to finish", async () => {
  const drain = new SelfUpdateDrainController()
  let active = true
  drain.registerProbe({
    listActiveWork: async () => active ? [{ kind: "worker_turn", id: "t1:s1", workspaceId: "ws-1", ticketId: "t1", sessionId: "s1" }] : [],
  })

  const store = new MemorySuperStore()
  const fake = createFakeWorkers("ws-1")
  const service = new SuperAgentService({
    store,
    agents: fake.workers,
    drain,
    authorize: async a => a,
    workspaces: async () => [{ id: "ws-1", name: "deskfleet-sa", roots: [] }],
    providers: () => [{ id: "codex", name: "Codex" }],
    ensureDefaultWorkspace: async () => "ws-1",
    coordinatorOptions: async () => ({ models: [], defaultReasoningEfforts: [] }),
    coordinatorModel: () => async () => ({ reason: "unused", actions: [] }),
  })
  await service.init()

  const entered = await service.handle("_deskfleet/super-agent/automationDrain", { action: "enter", reason: "upgrade" }, actor)
  assert.equal(entered.draining, true)
  assert.equal(entered.activeCount, 1)

  // New user tasks are paused while draining.
  await assert.rejects(
    service.handle("_deskfleet/super-agent/send", { workspaceId: "ws-1", messageId: "m-block", text: "start new work" }, actor),
    /draining active tasks for self-update/iu,
  )

  setTimeout(() => { active = false }, 80)
  const drained = await drain.waitForIdle({ timeoutMs: 2_000, pollIntervalMs: 20 })
  assert.equal(drained.drained, true)
  assert.equal(drained.status.activeCount, 0)

  const resumed = await service.handle("_deskfleet/super-agent/automationDrain", { action: "resume" }, actor)
  assert.equal(resumed.draining, false)
  await service.close()
})

test("EasyChat automation-defaults.json and report.json schema compatibility (read-only contract test)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "df-auto-easychat-compat-"))
  try {
    await mkdir(join(dir, "scripts", "acceptance"), { recursive: true })
    await writeFile(join(dir, "scripts", "acceptance", "automation-defaults.json"), JSON.stringify({
      schemaVersion: "1.0",
      skill: "automation",
      project: "easychat",
      commands: {
        accept: "npm run accept",
        acceptNonInteractive: "npm run accept -- --non-interactive --json",
        automation: "npm run accept:automation",
        test: "npm test",
        lint: "npm run lint",
        build: "npm run build",
      },
      defaults: { maxFixRounds: 3, runUnitTests: true, runLint: true, runBuild: true, runDbTests: false, evidenceDir: ".local/acceptance-evidence" },
    }), "utf8")

    const discovered = await discoverWorkspaceAutomationDefaults([dir], "easychat")
    assert.equal(discovered.projectKey, "easychat")
    assert.deepEqual(discovered.defaults.checkCommands, ["npm test", "npm run lint", "npm run build"])
    assert.equal(discovered.defaults.acceptanceCommand, "npm run accept -- --non-interactive --json")
    assert.equal(discovered.defaults.maxFixRounds, 3)

    const parsed = parseProjectAcceptanceReport({
      schemaVersion: "1.0",
      status: "passed",
      timestamp: "2026-11-29T20:59:31.646Z",
      candidate: { releaseId: "63d52b2-dirty" },
      checks: [
        { id: "checks.build", status: "passed", actual: "next build exited 0" },
        { id: "server.candidate_started", status: "passed", actual: "listening" },
      ],
      browserAssertions: [
        { id: "host.sees_guest_joined", expected: "Host sees guest", actual: "guest_joined", status: "passed" },
      ],
      criteriaResults: [],
      unverifiedSteps: [
        { id: "online_deployment", reason: "disabled by default" },
      ],
      evidence: { dir: "/tmp/ev", files: ["/tmp/ev/report.json"] },
    }, 1000)
    assert.equal(parsed.status, "passed")
    assert.equal(parsed.tracks.build.status, "passed")
    assert.equal(parsed.tracks.install.status, "skipped")
    assert.equal(parsed.tracks.launch.status, "passed")
    assert.equal(parsed.tracks.functional.status, "passed")
    assert.equal(parsed.pendingItems.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
