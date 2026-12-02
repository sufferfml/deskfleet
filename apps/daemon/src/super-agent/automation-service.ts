import { randomUUID } from "node:crypto"
import type { AgentActor } from "@deskfleet/protocol/agent"
import {
  automationCommand,
  buildAutomationDispatchBrief,
  parseAutomationOnboardingReply,
  type AutomationCommand,
  type AutomationOnboardingChoice,
  type AutomationRunOverrides,
} from "@deskfleet/protocol/automation-command"
import {
  isTerminalAutomationPhase,
  mergeAutomationConfigValues,
  resolveEffectiveAutomationPolicy,
  summarizeAutomationRun,
  type AutomationDeliveryRun,
  type AutomationEffectivePolicy,
  type AutomationProjectDefaults,
  type AutomationTicketAuth,
  type AutomationWorkspaceConfig,
  type AutomationWorkspaceSummary,
  type SuperWorkspace,
  type SuperWorkspaceId,
} from "@deskfleet/protocol/super-agent"
import {
  discoverWorkspaceAutomationDefaults,
  formatAutomationOnboardingPrompt,
} from "./automation-defaults.ts"
import { executeAutomationRun } from "./automation-pipeline.ts"
import { runIndependentCodexReview, type IndependentReviewRunner } from "./automation-review.ts"
import {
  defaultAcceptanceRunner,
  defaultCheckRunner,
  formatAutomationRunSummary,
  isExplicitDeliverableHandback,
  type AutomationAcceptanceRunner,
  type AutomationCheckRunner,
} from "./automation-runners.ts"
import {
  lockCombinedCandidateSnapshot,
  lockSingleCandidateSnapshot,
} from "./automation-snapshot.ts"
import type { SelfUpdateDrainController } from "./self-update-drain.ts"
import { bumpVisibleSeq, errorText, note, roomFor, type StoredSuperTicket, type SuperRoom, type SuperStateStore } from "./state.ts"
import type { SuperWorkers } from "./worker.ts"

export type { AutomationAcceptanceRunner, AutomationCheckRunner } from "./automation-runners.ts"
export { isExplicitDeliverableHandback } from "./automation-runners.ts"

export interface SuperAutomationDependencies {
  store: SuperStateStore
  workers: (uid: string) => Promise<SuperWorkers>
  workspaces: (uid: string) => Promise<SuperWorkspace[]>
  authorize: (actor: AgentActor) => Promise<AgentActor>
  resolveSessionWorktree: (sessionId: string) => Promise<string | undefined>
  notifyChanged: (uid: string, workspaceId: SuperWorkspaceId, sourceMessageId?: string) => void
  drain: SelfUpdateDrainController
  checkRunner?: AutomationCheckRunner
  reviewRunner?: IndependentReviewRunner
  acceptanceRunner?: AutomationAcceptanceRunner
  snapshotLocker?: typeof lockSingleCandidateSnapshot
  combinedSnapshotLocker?: typeof lockCombinedCandidateSnapshot
}

export class SuperAutomationService {
  readonly #deps: SuperAutomationDependencies
  readonly #activeRuns = new Map<string, Promise<void>>()
  readonly #stop = new AbortController()
  readonly #checkRunner: AutomationCheckRunner
  readonly #reviewRunner: IndependentReviewRunner
  readonly #acceptanceRunner: AutomationAcceptanceRunner
  readonly #lockSingle: typeof lockSingleCandidateSnapshot
  readonly #lockCombined: typeof lockCombinedCandidateSnapshot

  constructor(deps: SuperAutomationDependencies) {
    this.#deps = deps
    this.#checkRunner = deps.checkRunner ?? defaultCheckRunner
    this.#reviewRunner = deps.reviewRunner ?? runIndependentCodexReview
    this.#acceptanceRunner = deps.acceptanceRunner ?? defaultAcceptanceRunner
    this.#lockSingle = deps.snapshotLocker ?? lockSingleCandidateSnapshot
    this.#lockCombined = deps.combinedSnapshotLocker ?? lockCombinedCandidateSnapshot
  }

  async close(): Promise<void> {
    this.#stop.abort()
    while (this.#activeRuns.size) {
      await Promise.allSettled([...this.#activeRuns.values()])
    }
  }

  listActiveRuns(exemptRunId?: string): { id: string; workspaceId: SuperWorkspaceId; ticketId: string }[] {
    const active: { id: string; workspaceId: SuperWorkspaceId; ticketId: string }[] = []
    for (const uid of this.#deps.store.users()) {
      const state = this.#deps.store.get(uid)
      for (const room of state?.rooms ?? []) {
        for (const run of room.automationRuns ?? []) {
          if (run.id === exemptRunId) continue
          if (!isTerminalAutomationPhase(run.phase) && run.phase !== "armed") {
            active.push({ id: run.id, workspaceId: room.workspaceId, ticketId: run.ticketId })
          }
        }
      }
    }
    return active
  }

  workspaceSummary(room: SuperRoom): AutomationWorkspaceSummary {
    const cfg = room.automationConfig
    return {
      configured: !!cfg,
      status: cfg ? cfg.status : "unconfigured",
      ...(cfg ? { projectKey: cfg.projectKey, defaultsSource: cfg.defaultsSource, config: structuredClone(cfg) } : {}),
      ...(room.pendingAutomationOnboarding ? { pendingOnboarding: true } : {}),
      ...(this.#deps.drain.draining ? { drainingForSelfUpdate: true } : {}),
    }
  }

  async #workspaceRoots(uid: string, workspaceId: SuperWorkspaceId): Promise<{ roots: string[]; name?: string }> {
    if (workspaceId === null) return { roots: [], name: "default" }
    const workspaces = await this.#deps.workspaces(uid)
    const ws = workspaces.find(item => item.id === workspaceId)
    return { roots: ws?.roots ?? [], name: ws?.name }
  }

  async #discoverDefaults(uid: string, workspaceId: SuperWorkspaceId): Promise<AutomationProjectDefaults> {
    const { roots, name } = await this.#workspaceRoots(uid, workspaceId)
    return discoverWorkspaceAutomationDefaults(roots, name)
  }

  #syncTicketSummary(room: SuperRoom, run: AutomationDeliveryRun): void {
    const summary = summarizeAutomationRun(run)
    const ids = new Set([run.ticketId, ...run.mergeTicketIds])
    for (const ticket of room.tickets) {
      if (ids.has(ticket.id)) {
        ticket.automation = structuredClone(summary)
        ticket.updatedAt = run.updatedAt
      }
    }
  }

  #postTicketMessage(room: SuperRoom, run: AutomationDeliveryRun, text: string): void {
    const ticket = room.tickets.find(t => t.id === run.ticketId)
    const msg = note(room, text, {
      role: "assistant",
      ticketId: run.ticketId,
      sessionId: ticket?.sessionId,
      ...(run.sourceMessageId ? { sourceMessageId: run.sourceMessageId } : {}),
    })
    bumpVisibleSeq(room, msg)
  }

  async configureWorkspace(
    uid: string,
    workspaceId: SuperWorkspaceId,
    choice: AutomationOnboardingChoice,
    overrides: AutomationRunOverrides = {},
    sourceMessageId?: string,
  ): Promise<AutomationWorkspaceConfig> {
    const defaults = await this.#discoverDefaults(uid, workspaceId)
    const now = new Date().toISOString()
    const config = choice === "customize"
      ? mergeAutomationConfigValues(defaults.defaults, overrides)
      : mergeAutomationConfigValues(defaults.defaults)
    const saved: AutomationWorkspaceConfig = {
      schemaVersion: defaults.schemaVersion,
      skill: "automation",
      projectKey: defaults.projectKey,
      defaultsSource: defaults.defaultsSource,
      status: choice === "defer" ? "deferred" : "enabled",
      choice,
      config,
      updatedAt: now,
    }
    await this.#deps.store.update(uid, () => ({ rooms: [], intents: [] }), state => {
      const room = roomFor(state, workspaceId)
      room.automationConfig = saved
      room.pendingAutomationOnboarding = undefined
      const summaryText = choice === "defer"
        ? `已保存本工作区（${saved.projectKey}）automation 配置：**暂不开启**。后续可用 \`/automation reconfigure\` 重新开启。`
        : [
            `已保存本工作区（${saved.projectKey}）automation 项目默认值（${choice === "use_defaults" ? "使用默认值" : "修改参数"}）：`,
            `- 修复轮数上限：${saved.config.maxFixRounds}（0–5，首次检查为第 0 轮）`,
            `- 真实覆盖安装授权：${saved.config.installAuthorization.allowed ? `已开启（channel=${saved.config.installAuthorization.targetChannel ?? "preview"}${saved.config.installAuthorization.targetDevice ? `, device=${saved.config.installAuthorization.targetDevice}` : ""}）` : "关闭（真实替换须显式目标授权）"}`,
            `- 证据目录：${saved.config.evidenceDir}`,
          ].join("\n")
      const reply = note(room, summaryText, { ...(sourceMessageId ? { sourceMessageId } : {}) })
      bumpVisibleSeq(room, reply)
    })
    this.#deps.notifyChanged(uid, workspaceId, sourceMessageId)
    return saved
  }

  async handleUserMessage(params: {
    uid: string
    workspaceId: SuperWorkspaceId
    messageId: string
    text: string
    replyTo?: string
    actor: AgentActor
    targetTicketId?: string
  }): Promise<{ handled: boolean; armedDispatchBrief?: string; effectivePolicy?: AutomationEffectivePolicy; taskText?: string }> {
    const state = this.#deps.store.get(params.uid)
    const room = state?.rooms.find(r => r.workspaceId === params.workspaceId)
    const pending = room?.pendingAutomationOnboarding
    const cmd: AutomationCommand | undefined = automationCommand(params.text)

    if (!cmd && pending) {
      const reply = parseAutomationOnboardingReply(params.text)
      if (!reply) return { handled: false }
      const saved = await this.configureWorkspace(params.uid, params.workspaceId, reply.choice, reply.overrides, params.messageId)
      if (saved.status === "enabled" && pending.pendingTicketId) {
        await this.triggerDelivery({
          uid: params.uid,
          workspaceId: params.workspaceId,
          ticketId: pending.pendingTicketId,
          actor: params.actor,
          sourceMessageId: params.messageId,
          overrides: pending.pendingOverrides,
          explicitHandback: true,
        })
      }
      return { handled: true }
    }

    if (!cmd) return { handled: false }

    if (cmd.kind === "onboard_select" && cmd.choice) {
      await this.configureWorkspace(params.uid, params.workspaceId, cmd.choice, cmd.overrides, params.messageId)
      return { handled: true }
    }

    if (cmd.kind === "configure") {
      const hasExplicitChanges = cmd.overrides.maxFixRounds !== undefined
        || cmd.overrides.allowSelfUpdateInstall !== undefined
        || cmd.overrides.targetChannel !== undefined
        || cmd.overrides.targetDevice !== undefined
        || cmd.overrides.targetAppPath !== undefined
        || cmd.overrides.evidenceDir !== undefined
      if (hasExplicitChanges) {
        await this.configureWorkspace(params.uid, params.workspaceId, "customize", cmd.overrides, params.messageId)
        return { handled: true }
      }
      const defaults = await this.#discoverDefaults(params.uid, params.workspaceId)
      await this.#promptOnboarding(params.uid, params.workspaceId, defaults, params.messageId, undefined, undefined, params.targetTicketId)
      return { handled: true }
    }

    if (cmd.kind === "status") {
      await this.#postStatusReply(params.uid, params.workspaceId, params.messageId, params.targetTicketId)
      return { handled: true }
    }

    if (cmd.kind === "resume") {
      await this.resumeDelivery({ uid: params.uid, workspaceId: params.workspaceId, ticketId: params.targetTicketId, actor: params.actor })
      return { handled: true }
    }

    if (cmd.kind === "cancel") {
      await this.#cancelActiveRun(params.uid, params.workspaceId, params.messageId, params.targetTicketId)
      return { handled: true }
    }

    const existingConfig = room?.automationConfig
    if (!existingConfig) {
      const defaults = await this.#discoverDefaults(params.uid, params.workspaceId)
      await this.#promptOnboarding(params.uid, params.workspaceId, defaults, params.messageId, cmd.task, cmd.overrides, params.targetTicketId)
      return { handled: true }
    }

    if (existingConfig.status === "deferred") {
      await this.#deps.store.update(params.uid, () => ({ rooms: [], intents: [] }), s => {
        const r = roomFor(s, params.workspaceId)
        const reply = note(r, "本工作区已选择「暂不开启」automation。如需开启，请发送 `/automation reconfigure` 或 `/automation 使用默认值`。", { sourceMessageId: params.messageId })
        bumpVisibleSeq(r, reply)
      })
      this.#deps.notifyChanged(params.uid, params.workspaceId, params.messageId)
      return { handled: true }
    }

    const targetTicketId = cmd.overrides.mergeTicketIds?.[0] ?? params.targetTicketId
    if (targetTicketId && (!cmd.task || cmd.overrides.mergeTicketIds?.length)) {
      await this.triggerDelivery({
        uid: params.uid,
        workspaceId: params.workspaceId,
        ticketId: targetTicketId,
        mergeTicketIds: cmd.overrides.mergeTicketIds,
        requirements: cmd.task || undefined,
        acceptanceCriteria: cmd.overrides.acceptanceCriteria,
        overrides: cmd.overrides,
        actor: params.actor,
        sourceMessageId: params.messageId,
        explicitHandback: true,
      })
      return { handled: true }
    }

    const defaults = await this.#discoverDefaults(params.uid, params.workspaceId)
    const effectivePolicy = resolveEffectiveAutomationPolicy({
      defaults: defaults.defaults,
      workspaceConfig: existingConfig,
      overrides: cmd.overrides,
    })
    const brief = buildAutomationDispatchBrief({
      requirements: cmd.task || "Complete the requested work and hand back a verifiable candidate version.",
      acceptanceCriteria: cmd.overrides.acceptanceCriteria ?? [],
      allowedOperations: effectivePolicy.allowedOperations,
      forbiddenOperations: effectivePolicy.forbiddenOperations,
      constraintsSummary: effectivePolicy.activeConstraints,
    })
    return { handled: false, armedDispatchBrief: brief, effectivePolicy, taskText: cmd.task }
  }

  async #promptOnboarding(
    uid: string,
    workspaceId: SuperWorkspaceId,
    defaults: AutomationProjectDefaults,
    sourceMessageId: string,
    pendingTaskText?: string,
    pendingOverrides?: AutomationRunOverrides,
    pendingTicketId?: string,
  ): Promise<void> {
    await this.#deps.store.update(uid, () => ({ rooms: [], intents: [] }), state => {
      const room = roomFor(state, workspaceId)
      room.pendingAutomationOnboarding = {
        projectKey: defaults.projectKey,
        defaultsSource: defaults.defaultsSource,
        defaults,
        promptedAt: new Date().toISOString(),
        ...(pendingTaskText ? { pendingTaskText } : {}),
        ...(pendingOverrides ? { pendingOverrides } : {}),
        ...(pendingTicketId ? { pendingTicketId } : {}),
      }
      const reply = note(room, formatAutomationOnboardingPrompt(defaults), {
        sourceMessageId,
        options: defaults.onboardingChoices.map(c => c.label),
      })
      bumpVisibleSeq(room, reply)
    })
    this.#deps.notifyChanged(uid, workspaceId, sourceMessageId)
  }

  async #postStatusReply(uid: string, workspaceId: SuperWorkspaceId, sourceMessageId: string, ticketId?: string): Promise<void> {
    await this.#deps.store.update(uid, () => ({ rooms: [], intents: [] }), state => {
      const room = roomFor(state, workspaceId)
      const runs = room.automationRuns ?? []
      const run = ticketId ? runs.findLast(r => r.ticketId === ticketId || r.mergeTicketIds.includes(ticketId)) : runs.at(-1)
      const text = !room.automationConfig
        ? "本工作区尚未配置 automation（发送 `/automation` 可查看默认参数并配置）。"
        : !run
          ? `automation 已配置（${room.automationConfig.status}，maxFixRounds=${room.automationConfig.config.maxFixRounds}），当前尚无交付记录。`
          : formatAutomationRunSummary(run)
      const reply = note(room, text, { sourceMessageId, ...(run ? { ticketId: run.ticketId } : {}) })
      bumpVisibleSeq(room, reply)
    })
    this.#deps.notifyChanged(uid, workspaceId, sourceMessageId)
  }

  async #cancelActiveRun(uid: string, workspaceId: SuperWorkspaceId, sourceMessageId: string, ticketId?: string): Promise<void> {
    await this.#deps.store.update(uid, () => ({ rooms: [], intents: [] }), state => {
      const room = roomFor(state, workspaceId)
      const run = (room.automationRuns ?? []).findLast(r => (!ticketId || r.ticketId === ticketId) && !isTerminalAutomationPhase(r.phase))
      if (!run) {
        const reply = note(room, "当前没有正在进行的 automation 交付流程。", { sourceMessageId })
        bumpVisibleSeq(room, reply)
        return
      }
      run.phase = "cancelled"
      run.updatedAt = new Date().toISOString()
      run.completedAt = run.updatedAt
      this.#syncTicketSummary(room, run)
      this.#postTicketMessage(room, run, `已取消交付流程 \`${run.id}\`（已消耗修复轮数：${run.fixRoundsUsed}/${run.maxFixRounds}）。`)
    })
    this.#deps.notifyChanged(uid, workspaceId, sourceMessageId)
  }

  async armTicketForDelivery(params: {
    uid: string
    workspaceId: SuperWorkspaceId
    ticketId: string
    requirements: string
    acceptanceCriteria?: string[]
    overrides?: AutomationRunOverrides
    ticketAuth?: AutomationTicketAuth
    sourceMessageId?: string
  }): Promise<AutomationDeliveryRun> {
    const defaults = await this.#discoverDefaults(params.uid, params.workspaceId)
    const now = new Date().toISOString()
    const run = await this.#deps.store.update(params.uid, () => ({ rooms: [], intents: [] }), state => {
      const room = roomFor(state, params.workspaceId)
      const policy = resolveEffectiveAutomationPolicy({
        defaults: defaults.defaults,
        workspaceConfig: room.automationConfig,
        overrides: params.overrides,
        ticketAuth: params.ticketAuth,
      })
      const created: AutomationDeliveryRun = {
        id: `auto-${randomUUID().slice(0, 8)}`,
        workspaceId: params.workspaceId,
        ticketId: params.ticketId,
        mergeTicketIds: [params.ticketId],
        ...(params.sourceMessageId ? { sourceMessageId: params.sourceMessageId } : {}),
        requirements: params.requirements,
        acceptanceCriteria: params.acceptanceCriteria ?? [],
        phase: "armed",
        fixRoundsUsed: 0,
        maxFixRounds: policy.effectiveMaxFixRounds,
        effectivePolicy: policy,
        snapshotHistory: [],
        checks: [],
        fixBatches: [],
        remainingBlockers: [],
        pendingItems: [],
        evidenceFiles: [],
        processedTurnIds: [],
        createdAt: now,
        updatedAt: now,
      }
      room.automationRuns ??= []
      room.automationRuns.push(created)
      this.#syncTicketSummary(room, created)
      return created
    })
    this.#deps.notifyChanged(params.uid, params.workspaceId, params.sourceMessageId)
    return run
  }

  async triggerDelivery(params: {
    uid: string
    workspaceId: SuperWorkspaceId
    ticketId: string
    mergeTicketIds?: string[]
    requirements?: string
    acceptanceCriteria?: string[]
    overrides?: AutomationRunOverrides
    ticketAuth?: AutomationTicketAuth
    actor: AgentActor
    sourceMessageId?: string
    explicitHandback?: boolean
  }): Promise<AutomationDeliveryRun> {
    if (this.#deps.drain.draining) {
      throw new Error("DeskFleet SA is draining active tasks for self-update; new automation deliveries are paused.")
    }
    const defaults = await this.#discoverDefaults(params.uid, params.workspaceId)
    const now = new Date().toISOString()
    const run = await this.#deps.store.update(params.uid, () => ({ rooms: [], intents: [] }), state => {
      const room = roomFor(state, params.workspaceId)
      const ticket = room.tickets.find(t => t.id === params.ticketId)
      if (!ticket) throw new Error(`Unknown ticket for automation delivery: ${params.ticketId}`)
      const mergeIds = params.mergeTicketIds?.length ? [...new Set([params.ticketId, ...params.mergeTicketIds])] : [params.ticketId]
      for (const id of mergeIds) {
        if (!room.tickets.some(t => t.id === id)) throw new Error(`Unknown merge ticket: ${id}`)
      }
      const policy = resolveEffectiveAutomationPolicy({
        defaults: defaults.defaults,
        workspaceConfig: room.automationConfig,
        overrides: params.overrides,
        ticketAuth: params.ticketAuth,
      })
      room.automationRuns ??= []
      const existing = room.automationRuns.findLast(r => r.ticketId === params.ticketId && r.phase === "armed" && mergeIds.length === 1)
      if (existing) {
        existing.phase = "locking_snapshot"
        existing.effectivePolicy = policy
        existing.maxFixRounds = policy.effectiveMaxFixRounds
        if (params.requirements) existing.requirements = params.requirements
        if (params.acceptanceCriteria?.length) existing.acceptanceCriteria = params.acceptanceCriteria
        existing.updatedAt = now
        this.#syncTicketSummary(room, existing)
        return existing
      }
      const created: AutomationDeliveryRun = {
        id: `auto-${randomUUID().slice(0, 8)}`,
        workspaceId: params.workspaceId,
        ticketId: params.ticketId,
        mergeTicketIds: mergeIds,
        ...(params.sourceMessageId ? { sourceMessageId: params.sourceMessageId } : {}),
        requirements: params.requirements || ticket.scope || ticket.title,
        acceptanceCriteria: params.acceptanceCriteria?.length ? params.acceptanceCriteria : ticket.latestAcceptance ? [ticket.latestAcceptance] : [],
        phase: "locking_snapshot",
        fixRoundsUsed: 0,
        maxFixRounds: policy.effectiveMaxFixRounds,
        effectivePolicy: policy,
        snapshotHistory: [],
        checks: [],
        fixBatches: [],
        remainingBlockers: [],
        pendingItems: [],
        evidenceFiles: [],
        processedTurnIds: [],
        createdAt: now,
        updatedAt: now,
      }
      room.automationRuns.push(created)
      this.#syncTicketSummary(room, created)
      return created
    })
    this.#deps.notifyChanged(params.uid, params.workspaceId, params.sourceMessageId)
    this.#scheduleRun(params.uid, params.workspaceId, run.id, params.actor)
    return run
  }

  async observeWorkerTurnCompleted(params: {
    uid: string
    workspaceId: SuperWorkspaceId
    ticketId: string
    turnId: string
    eventSeq: string
    turnState: string
    finalText: string
    actor: AgentActor
  }): Promise<boolean> {
    if (!isExplicitDeliverableHandback(params.finalText, params.turnState)) return false
    const now = new Date().toISOString()
    const runId = await this.#deps.store.update(params.uid, () => ({ rooms: [], intents: [] }), state => {
      const room = roomFor(state, params.workspaceId)
      const run = (room.automationRuns ?? []).findLast(r => r.ticketId === params.ticketId && (r.phase === "armed" || r.phase === "waiting_for_fix"))
      if (!run) return undefined
      if (run.processedTurnIds.includes(params.turnId)) return undefined
      if (run.lastProcessedWorkerSeq) {
        try { if (BigInt(params.eventSeq) <= BigInt(run.lastProcessedWorkerSeq)) return undefined } catch { /* ignore */ }
      }
      run.processedTurnIds.push(params.turnId)
      run.lastProcessedWorkerSeq = params.eventSeq
      if (run.phase === "waiting_for_fix") {
        const activeBatch = run.fixBatches.at(-1)
        if (activeBatch && !activeBatch.resolvedAt) {
          activeBatch.workerTurnId = params.turnId
          activeBatch.resolvedAt = now
        }
      }
      run.phase = "locking_snapshot"
      run.incompleteStage = undefined
      run.updatedAt = now
      this.#syncTicketSummary(room, run)
      return run.id
    })
    if (!runId) return false
    this.#deps.notifyChanged(params.uid, params.workspaceId)
    this.#scheduleRun(params.uid, params.workspaceId, runId, params.actor)
    return true
  }

  async resumeDelivery(params: {
    uid: string
    workspaceId: SuperWorkspaceId
    runId?: string
    ticketId?: string
    actor: AgentActor
  }): Promise<AutomationDeliveryRun | undefined> {
    const now = new Date().toISOString()
    const target = await this.#deps.store.update(params.uid, () => ({ rooms: [], intents: [] }), state => {
      const room = roomFor(state, params.workspaceId)
      const runs = room.automationRuns ?? []
      const run = params.runId
        ? runs.find(r => r.id === params.runId)
        : runs.findLast(r => (!params.ticketId || r.ticketId === params.ticketId) && (r.phase === "timed_out" || !isTerminalAutomationPhase(r.phase)))
      if (!run) return undefined
      if (run.phase === "timed_out") {
        run.phase = run.incompleteStage ?? (run.candidateSnapshot ? "running_checks" : "locking_snapshot")
        run.incompleteStage = undefined
        run.lastError = undefined
        run.updatedAt = now
        this.#syncTicketSummary(room, run)
      }
      return structuredClone(run)
    })
    if (!target) return undefined
    this.#deps.notifyChanged(params.uid, params.workspaceId)
    if (target.phase !== "armed" && target.phase !== "waiting_for_fix" && !isTerminalAutomationPhase(target.phase)) {
      this.#scheduleRun(params.uid, params.workspaceId, target.id, params.actor)
    }
    return target
  }

  async recoverPendingRuns(actorFor: (uid: string, room: SuperRoom, ticketId: string) => AgentActor | undefined): Promise<void> {
    for (const uid of this.#deps.store.users()) {
      const state = this.#deps.store.get(uid)
      if (!state) continue
      for (const room of state.rooms) {
        for (const run of room.automationRuns ?? []) {
          if (isTerminalAutomationPhase(run.phase) || run.phase === "armed") continue
          const actor = actorFor(uid, room, run.ticketId)
          if (!actor) continue
          if (run.phase === "waiting_for_fix") {
            const ticket = room.tickets.find(t => t.id === run.ticketId)
            if (ticket?.sessionId) {
              const workers = await this.#deps.workers(uid)
              const snap = await workers.journal.read(ticket.sessionId).catch(() => undefined)
              const lastTurn = snap?.turns.at(-1)
              if (snap && lastTurn && lastTurn.state === "completed" && !run.processedTurnIds.includes(lastTurn.id)) {
                const latestWorkerMsg = room.messages.findLast(m => m.ticketId === ticket.id && m.turnId === lastTurn.id && m.workerEvent === "result")
                if (latestWorkerMsg) {
                  await this.observeWorkerTurnCompleted({
                    uid,
                    workspaceId: room.workspaceId,
                    ticketId: ticket.id,
                    turnId: lastTurn.id,
                    eventSeq: snap.session.lastEventSeq,
                    turnState: lastTurn.state,
                    finalText: latestWorkerMsg.text,
                    actor,
                  })
                }
              }
            }
            continue
          }
          this.#scheduleRun(uid, room.workspaceId, run.id, actor)
        }
      }
    }
  }

  async waitForRun(runId: string): Promise<void> {
    const active = this.#activeRuns.get(runId)
    if (active) await active
  }

  #scheduleRun(uid: string, workspaceId: SuperWorkspaceId, runId: string, actor: AgentActor): void {
    if (this.#activeRuns.has(runId) || this.#stop.signal.aborted) return
    const host = {
      store: this.#deps.store,
      workers: this.#deps.workers,
      authorize: this.#deps.authorize,
      resolveTicketRepoDir: (u: string, w: SuperWorkspaceId, t: StoredSuperTicket) => this.#resolveTicketRepoDir(u, w, t),
      drain: this.#deps.drain,
      checkRunner: this.#checkRunner,
      reviewRunner: this.#reviewRunner,
      acceptanceRunner: this.#acceptanceRunner,
      lockSingle: this.#lockSingle,
      lockCombined: this.#lockCombined,
      signal: this.#stop.signal,
      updateRun: (u: string, w: SuperWorkspaceId, id: string, edit: (run: AutomationDeliveryRun, room: SuperRoom) => void) => this.#updateRun(u, w, id, edit),
      postTicketMessage: (room: SuperRoom, run: AutomationDeliveryRun, text: string) => this.#postTicketMessage(room, run, text),
    }
    const job = executeAutomationRun(host, uid, workspaceId, runId, actor)
      .catch(error => console.error(`Automation run ${runId} failed:`, errorText(error)))
      .finally(() => { this.#activeRuns.delete(runId) })
    this.#activeRuns.set(runId, job)
  }

  async #resolveTicketRepoDir(uid: string, workspaceId: SuperWorkspaceId, ticket: StoredSuperTicket): Promise<string> {
    if (ticket.sessionId) {
      const worktreeDir = await this.#deps.resolveSessionWorktree(ticket.sessionId)
      if (worktreeDir) return worktreeDir
    }
    const { roots } = await this.#workspaceRoots(uid, workspaceId)
    if (roots[0]) return roots[0]
    throw new Error(`Cannot locate repository checkout for ticket ${ticket.id}`)
  }

  async #updateRun(
    uid: string,
    workspaceId: SuperWorkspaceId,
    runId: string,
    edit: (run: AutomationDeliveryRun, room: SuperRoom) => void,
  ): Promise<void> {
    await this.#deps.store.update(uid, () => ({ rooms: [], intents: [] }), state => {
      const room = roomFor(state, workspaceId)
      const run = room.automationRuns?.find(r => r.id === runId)
      if (!run) return
      edit(run, room)
      run.updatedAt = new Date().toISOString()
      this.#syncTicketSummary(room, run)
    })
    this.#deps.notifyChanged(uid, workspaceId)
  }
}
