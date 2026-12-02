import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { AgentActor, AgentReceipt } from "@deskfleet/protocol/agent"
import { automationDispatchMarker, buildAutomationDispatchBrief } from "@deskfleet/protocol/automation-command"
import {
  canEnterInstallGate,
  isTerminalAutomationPhase,
  type AutomationAcceptanceResult,
  type AutomationBlocker,
  type AutomationCandidateSnapshot,
  type AutomationCheckResult,
  type AutomationDeliveryRun,
  type AutomationFixBatch,
  type AutomationReviewResult,
  type SuperWorkspaceId,
} from "@deskfleet/protocol/super-agent"
import type { IndependentReviewRunner } from "./automation-review.ts"
import {
  formatAutomationBlockerReport,
  formatAutomationRunSummary,
  type AutomationAcceptanceRunner,
  type AutomationCheckRunner,
} from "./automation-runners.ts"
import {
  CombinedSnapshotConflictError,
  type lockCombinedCandidateSnapshot,
  type lockSingleCandidateSnapshot,
} from "./automation-snapshot.ts"
import type { SelfUpdateDrainController } from "./self-update-drain.ts"
import { errorText, type StoredSuperTicket, type SuperRoom, type SuperStateStore } from "./state.ts"
import type { SuperWorkers } from "./worker.ts"

export interface AutomationPipelineHost {
  store: SuperStateStore
  workers: (uid: string) => Promise<SuperWorkers>
  authorize: (actor: AgentActor) => Promise<AgentActor>
  resolveTicketRepoDir: (uid: string, workspaceId: SuperWorkspaceId, ticket: StoredSuperTicket) => Promise<string>
  drain: SelfUpdateDrainController
  checkRunner: AutomationCheckRunner
  reviewRunner: IndependentReviewRunner
  acceptanceRunner: AutomationAcceptanceRunner
  lockSingle: typeof lockSingleCandidateSnapshot
  lockCombined: typeof lockCombinedCandidateSnapshot
  signal: AbortSignal
  updateRun: (uid: string, workspaceId: SuperWorkspaceId, runId: string, edit: (run: AutomationDeliveryRun, room: SuperRoom) => void) => Promise<void>
  postTicketMessage: (room: SuperRoom, run: AutomationDeliveryRun, text: string) => void
}

async function handleStageBlockers(host: AutomationPipelineHost, params: {
  uid: string
  workspaceId: SuperWorkspaceId
  runId: string
  sourceStage: "checks" | "review" | "acceptance"
  blockers: AutomationBlocker[]
  review?: AutomationReviewResult
  acceptance?: AutomationAcceptanceResult
}): Promise<"continue" | "stop"> {
  let outcome: "continue" | "stop" = "stop"
  await host.updateRun(params.uid, params.workspaceId, params.runId, (live, liveRoom) => {
    if (params.review) {
      live.review = params.review
      if (params.review.rawOutputPath && !live.evidenceFiles.includes(params.review.rawOutputPath)) {
        live.evidenceFiles.push(params.review.rawOutputPath)
      }
    }
    if (params.acceptance) {
      live.acceptance = params.acceptance
      live.pendingItems = params.acceptance.pendingItems
      for (const f of params.acceptance.evidenceFiles) if (!live.evidenceFiles.includes(f)) live.evidenceFiles.push(f)
    }
    live.remainingBlockers = params.blockers
    const ticket = liveRoom.tickets.find(t => t.id === live.ticketId)
    const reportOnly = live.effectivePolicy.readOnly || live.maxFixRounds === 0
    if (reportOnly) {
      live.phase = "reported_blockers"
      live.completedAt = new Date().toISOString()
      host.postTicketMessage(liveRoom, live, formatAutomationBlockerReport(live, "仅报告模式（未派回修复）"))
      outcome = "stop"
      return
    }
    if (live.fixRoundsUsed >= live.maxFixRounds) {
      live.phase = "exhausted"
      live.completedAt = new Date().toISOString()
      host.postTicketMessage(liveRoom, live, formatAutomationBlockerReport(live, `修复轮数已耗尽（${live.fixRoundsUsed}/${live.maxFixRounds}）`))
      outcome = "stop"
      return
    }
    if (!ticket?.sessionId) {
      live.phase = "blocked"
      live.lastError = "Original ticket has no bound development worker session for fix dispatch."
      live.completedAt = new Date().toISOString()
      host.postTicketMessage(liveRoom, live, formatAutomationBlockerReport(live, "原事项未绑定开发 Worker 会话，无法自动派回修复"))
      outcome = "stop"
      return
    }

    const nextRound = live.fixRoundsUsed + 1
    const snapId = live.candidateSnapshot?.snapshotId ?? `round-${live.fixRoundsUsed}`
    const batchKey = `${live.id}:r${nextRound}:${snapId}:${params.sourceStage}`
    if (!live.fixBatches.some(b => b.batchKey === batchKey)) {
      const batch: AutomationFixBatch = {
        round: nextRound,
        batchKey,
        sourceStage: params.sourceStage,
        snapshotId: snapId,
        blockers: params.blockers,
        dispatchId: randomUUID(),
        submitId: randomUUID(),
        sessionId: ticket.sessionId,
        dispatchedAt: new Date().toISOString(),
      }
      live.fixBatches.push(batch)
      live.fixRoundsUsed = nextRound
    }
    live.phase = "dispatching_fix"
    outcome = "continue"
  })
  return outcome
}

async function markTimedOut(host: AutomationPipelineHost, params: {
  uid: string
  workspaceId: SuperWorkspaceId
  runId: string
  stage: "running_checks" | "reviewing" | "accepting"
  reason: string
  checks?: AutomationCheckResult[]
  evidenceFiles?: string[]
}): Promise<void> {
  await host.updateRun(params.uid, params.workspaceId, params.runId, (live, liveRoom) => {
    if (params.checks) live.checks = params.checks
    for (const f of params.evidenceFiles ?? []) if (!live.evidenceFiles.includes(f)) live.evidenceFiles.push(f)
    live.phase = "timed_out"
    live.incompleteStage = params.stage
    live.lastError = params.reason
    host.postTicketMessage(
      liveRoom,
      live,
      `交付流程 \`${live.id}\` 在阶段 \`${params.stage}\` 超时，已保留未完成状态（修复轮数未消耗：${live.fixRoundsUsed}/${live.maxFixRounds}）。原因：${params.reason}。可用 \`/automation resume\` 续跑。`,
    )
  })
}

async function markBlocked(host: AutomationPipelineHost, uid: string, workspaceId: SuperWorkspaceId, runId: string, reason: string): Promise<void> {
  await host.updateRun(uid, workspaceId, runId, (live, liveRoom) => {
    live.phase = "blocked"
    live.lastError = reason
    live.completedAt = new Date().toISOString()
    host.postTicketMessage(liveRoom, live, `交付流程 \`${live.id}\` 受阻停止：${reason}`)
  })
}

export async function executeAutomationRun(
  host: AutomationPipelineHost,
  uid: string,
  workspaceId: SuperWorkspaceId,
  runId: string,
  actor: AgentActor,
): Promise<void> {
  let combinedCleanup: (() => Promise<void>) | undefined
  let enteredDrain = false
  try {
    while (!host.signal.aborted) {
      const state = host.store.get(uid)
      const room = state?.rooms.find(r => r.workspaceId === workspaceId)
      const run = room?.automationRuns?.find(r => r.id === runId)
      if (!room || !run || isTerminalAutomationPhase(run.phase) || run.phase === "armed" || run.phase === "waiting_for_fix") return
      const ticket = room.tickets.find(t => t.id === run.ticketId)
      if (!ticket) return

      if (run.phase === "locking_snapshot") {
        const round = run.fixRoundsUsed
        let locked: AutomationCandidateSnapshot
        try {
          if (run.mergeTicketIds.length > 1) {
            const sources: { ticketId: string; sessionId?: string; worktreePath: string }[] = []
            for (const tid of run.mergeTicketIds) {
              const srcTicket = room.tickets.find(t => t.id === tid)
              if (!srcTicket) throw new Error(`Missing source ticket ${tid}`)
              sources.push({
                ticketId: srcTicket.id,
                sessionId: srcTicket.sessionId,
                worktreePath: await host.resolveTicketRepoDir(uid, workspaceId, srcTicket),
              })
            }
            const combined = await host.lockCombined({ sources, runId: run.id, round })
            combinedCleanup = combined.cleanup
            locked = combined.snapshot
          } else {
            const repoDir = await host.resolveTicketRepoDir(uid, workspaceId, ticket)
            locked = await host.lockSingle({
              worktreePath: repoDir,
              runId: run.id,
              round,
              ticketId: ticket.id,
              sessionId: ticket.sessionId,
            })
          }
        } catch (error) {
          const detail = error instanceof CombinedSnapshotConflictError
            ? `${error.message} (conflicts: ${error.conflictFiles.join(", ") || "unknown"})`
            : errorText(error)
          await markBlocked(host, uid, workspaceId, runId, detail)
          return
        }

        const evidenceBase = resolve(locked.worktreePath, run.effectivePolicy.config.evidenceDir)
        const evidenceDir = join(evidenceBase, `${run.id}-r${round}`)
        await mkdir(evidenceDir, { recursive: true })
        const snapMetaPath = join(evidenceDir, "candidate-snapshot.json")
        await writeFile(snapMetaPath, `${JSON.stringify(locked, null, 2)}\n`, "utf8")

        await host.updateRun(uid, workspaceId, runId, live => {
          live.candidateSnapshot = locked
          live.snapshotHistory.push(locked)
          live.evidenceDir = evidenceDir
          if (!live.evidenceFiles.includes(snapMetaPath)) live.evidenceFiles.push(snapMetaPath)
          live.checks = []
          live.review = undefined
          live.acceptance = undefined
          live.remainingBlockers = []
          live.phase = "running_checks"
        })
        continue
      }

      if (run.phase === "running_checks") {
        const snap = run.candidateSnapshot
        if (!snap) {
          await host.updateRun(uid, workspaceId, runId, live => { live.phase = "locking_snapshot" })
          continue
        }
        const evidenceDir = run.evidenceDir ?? join(resolve(snap.worktreePath, run.effectivePolicy.config.evidenceDir), `${run.id}-r${run.fixRoundsUsed}`)
        const checkOutcome = await host.checkRunner({
          repoDir: snap.worktreePath,
          commands: run.effectivePolicy.config.checkCommands,
          evidenceDir,
          round: run.fixRoundsUsed,
          timeoutMs: run.effectivePolicy.config.checkTimeoutMs,
          signal: host.signal,
        })
        if (checkOutcome.timedOut) {
          await markTimedOut(host, {
            uid, workspaceId, runId, stage: "running_checks", reason: "Project checks timed out",
            checks: checkOutcome.checks, evidenceFiles: checkOutcome.evidenceFiles,
          })
          return
        }
        await host.updateRun(uid, workspaceId, runId, live => {
          live.checks = checkOutcome.checks
          for (const f of checkOutcome.evidenceFiles) if (!live.evidenceFiles.includes(f)) live.evidenceFiles.push(f)
          live.remainingBlockers = checkOutcome.blockers
          live.phase = "reviewing"
        })
        continue
      }

      if (run.phase === "reviewing") {
        const snap = run.candidateSnapshot
        if (!snap) {
          await host.updateRun(uid, workspaceId, runId, live => { live.phase = "locking_snapshot" })
          continue
        }
        const evidenceDir = run.evidenceDir ?? join(resolve(snap.worktreePath, run.effectivePolicy.config.evidenceDir), `${run.id}-r${run.fixRoundsUsed}`)
        const review = await host.reviewRunner({
          repoDir: snap.worktreePath,
          snapshot: snap,
          requirements: run.requirements,
          acceptanceCriteria: run.acceptanceCriteria,
          checks: run.checks,
          evidenceDir,
          round: run.fixRoundsUsed,
          timeoutMs: run.effectivePolicy.config.reviewTimeoutMs,
          signal: host.signal,
        })
        if (review.verdict === "timed_out") {
          await markTimedOut(host, {
            uid, workspaceId, runId, stage: "reviewing", reason: review.summary,
            evidenceFiles: review.rawOutputPath ? [review.rawOutputPath] : [],
          })
          return
        }

        const combinedBlockers = [...run.remainingBlockers, ...review.blockers]
        const gate = canEnterInstallGate({ checks: run.checks, review, blockers: combinedBlockers })
        if (!gate.allowed) {
          const blockers = combinedBlockers.length
            ? combinedBlockers
            : [{ id: "gate.blocked", source: "review" as const, severity: "blocking" as const, title: "Verification gate did not pass", detail: gate.reasons.join("; ") }]
          const next = await handleStageBlockers(host, {
            uid, workspaceId, runId,
            sourceStage: run.remainingBlockers.length ? "checks" : "review",
            blockers, review,
          })
          if (next === "stop") return
          continue
        }

        await host.updateRun(uid, workspaceId, runId, live => {
          live.review = review
          if (review.rawOutputPath && !live.evidenceFiles.includes(review.rawOutputPath)) live.evidenceFiles.push(review.rawOutputPath)
          live.remainingBlockers = []
          live.phase = "accepting"
        })
        continue
      }

      if (run.phase === "dispatching_fix") {
        const batch = run.fixBatches.at(-1)
        if (!batch) {
          await markBlocked(host, uid, workspaceId, runId, "Missing fix batch record before dispatch")
          return
        }
        const workers = await host.workers(uid)
        const existingCommand = await workers.journal.command(batch.submitId)
        if (!existingCommand) {
          const authorizedActor = await host.authorize(actor)
          const brief = buildAutomationDispatchBrief({
            requirements: run.requirements,
            acceptanceCriteria: run.acceptanceCriteria,
            allowedOperations: run.effectivePolicy.allowedOperations,
            forbiddenOperations: run.effectivePolicy.forbiddenOperations,
            constraintsSummary: run.effectivePolicy.activeConstraints,
            round: batch.round,
            maxFixRounds: run.maxFixRounds,
            candidateSnapshotId: batch.snapshotId,
            blockers: batch.blockers,
            isFixRound: true,
          })
          await workers.handle("_deskfleet/input/submit", {
            sessionId: batch.sessionId,
            operationId: batch.submitId,
            delivery: "backlog",
            content: [{ type: "text", text: brief, _meta: { [automationDispatchMarker]: true } }],
          }, authorizedActor) as AgentReceipt
        }
        await host.updateRun(uid, workspaceId, runId, (live, liveRoom) => {
          live.phase = "waiting_for_fix"
          host.postTicketMessage(
            liveRoom,
            live,
            `第 ${batch.round}/${live.maxFixRounds} 轮修复已派回原开发 Worker（来源：${batch.sourceStage}，阻断项 ${batch.blockers.length} 条，快照 \`${batch.snapshotId}\`）。等待修复后重新锁定、测试与复审。`,
          )
        })
        return
      }

      if (run.phase === "accepting") {
        const snap = run.candidateSnapshot!
        const gate = canEnterInstallGate({ checks: run.checks, review: run.review, blockers: run.remainingBlockers })
        if (!gate.allowed) {
          await markBlocked(host, uid, workspaceId, runId, `Blocked before acceptance/install: ${gate.reasons.join("; ")}`)
          return
        }

        if (run.effectivePolicy.allowSelfUpdateInstall && !run.effectivePolicy.testOnlyNoInstall) {
          await host.updateRun(uid, workspaceId, runId, live => { live.phase = "draining_self_update" })
          host.drain.enter(`DeskFleet SA self-update (${run.id})`)
          enteredDrain = true
          const drainResult = await host.drain.waitForIdle({ timeoutMs: 60_000, exemptAutomationRunId: run.id, signal: host.signal })
          if (!drainResult.drained) {
            host.drain.resume()
            enteredDrain = false
            await markTimedOut(host, {
              uid, workspaceId, runId, stage: "accepting",
              reason: `Self-update drain timed out with ${drainResult.status.activeCount} active items`,
            })
            return
          }
        }

        const evidenceDir = run.evidenceDir ?? join(resolve(snap.worktreePath, run.effectivePolicy.config.evidenceDir), `${run.id}-r${run.fixRoundsUsed}`)
        const acceptance = await host.acceptanceRunner({
          repoDir: snap.worktreePath,
          command: run.effectivePolicy.config.acceptanceCommand,
          snapshot: snap,
          requirements: run.requirements,
          acceptanceCriteria: run.acceptanceCriteria,
          policy: run.effectivePolicy,
          evidenceDir,
          round: run.fixRoundsUsed,
          timeoutMs: run.effectivePolicy.config.acceptanceTimeoutMs,
          signal: host.signal,
        })

        if (enteredDrain) {
          host.drain.resume()
          enteredDrain = false
        }

        if (acceptance.status === "timed_out") {
          await markTimedOut(host, {
            uid, workspaceId, runId, stage: "accepting", reason: "Acceptance timed out",
            evidenceFiles: acceptance.evidenceFiles,
          })
          return
        }

        const failedAssertions = acceptance.assertions.filter(a => a.status === "failed")
        const failedTracks = (["build", "install", "launch", "functional"] as const)
          .filter(key => acceptance.tracks[key].status === "failed" || acceptance.tracks[key].status === "rolled_back")
        if (acceptance.status === "failed" || failedAssertions.length > 0 || failedTracks.length > 0) {
          const blockers: AutomationBlocker[] = [
            ...failedAssertions.map(a => ({
              id: `acceptance.${a.id}`,
              source: "acceptance" as const,
              severity: "blocking" as const,
              title: `Acceptance assertion failed: ${a.id}`,
              detail: `Expected: ${a.expected} | Actual: ${a.actual}`,
            })),
            ...failedTracks.map(track => ({
              id: `acceptance.track.${track}`,
              source: "acceptance" as const,
              severity: "blocking" as const,
              title: `Acceptance ${track} track ${acceptance.tracks[track].status}`,
              detail: acceptance.tracks[track].summary,
            })),
          ]
          const next = await handleStageBlockers(host, {
            uid, workspaceId, runId, sourceStage: "acceptance", blockers, acceptance,
          })
          if (next === "stop") return
          continue
        }

        await host.updateRun(uid, workspaceId, runId, (live, liveRoom) => {
          live.acceptance = acceptance
          live.pendingItems = acceptance.pendingItems
          for (const f of acceptance.evidenceFiles) if (!live.evidenceFiles.includes(f)) live.evidenceFiles.push(f)
          live.phase = "completed"
          live.completedAt = new Date().toISOString()
          host.postTicketMessage(liveRoom, live, formatAutomationRunSummary(live))
        })
        return
      }

      return
    }
  } finally {
    if (enteredDrain) host.drain.resume()
    if (combinedCleanup) await combinedCleanup().catch(() => {})
  }
}
