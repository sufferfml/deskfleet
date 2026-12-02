import { spawn } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type {
  AutomationAcceptanceResult,
  AutomationBlocker,
  AutomationCandidateSnapshot,
  AutomationCheckResult,
  AutomationDeliveryRun,
  AutomationEffectivePolicy,
} from "@deskfleet/protocol/super-agent"
import { automationSkillFilePath } from "../agent/automation-skill.ts"
import { parseProjectAcceptanceReport } from "./automation-defaults.ts"

export interface AutomationCheckExecutionInput {
  repoDir: string
  commands: readonly string[]
  evidenceDir: string
  round: number
  timeoutMs: number
  signal?: AbortSignal
}

export type AutomationCheckRunner = (input: AutomationCheckExecutionInput) => Promise<{
  checks: AutomationCheckResult[]
  blockers: AutomationBlocker[]
  timedOut: boolean
  evidenceFiles: string[]
}>

export interface AutomationAcceptanceExecutionInput {
  repoDir: string
  command?: string
  snapshot: AutomationCandidateSnapshot
  requirements: string
  acceptanceCriteria: readonly string[]
  policy: AutomationEffectivePolicy
  evidenceDir: string
  round: number
  timeoutMs: number
  signal?: AbortSignal
}

export type AutomationAcceptanceRunner = (input: AutomationAcceptanceExecutionInput) => Promise<AutomationAcceptanceResult>

export function isExplicitDeliverableHandback(finalText: string, turnState: string): boolean {
  if (turnState !== "completed") return false
  const text = finalText.trim()
  if (!text) return false
  if (/(?:^|\n)\s*(?:blocked|cannot proceed|need clarification|waiting for your|尚未完成|暂未完成|未就绪|无法继续|需要确认|请确认|请问|遇到阻断)/iu.test(text)) {
    return false
  }
  if (/[？?]\s*$/u.test(text) && !/(?:交付|可交付|已完成|ready for (?:review|delivery|acceptance)|deliverable)/iu.test(text)) {
    return false
  }
  return /(?:交付|可交付|候选版本|已修复|修复完成|已完成|完成实现|提交验收|ready for (?:review|delivery|acceptance|verification)|deliverable|implemented|fixed|completed)/iu.test(text)
}

function runShellCommand(command: string, options: {
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  signal?: AbortSignal
}): Promise<{ ok: boolean; exitCode: number; timedOut: boolean; durationMs: number; output: string }> {
  return new Promise((resolveRun) => {
    const startedAt = Date.now()
    const child = spawn("/bin/zsh", ["-lc", command], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const chunks: string[] = []
    let timedOut = false
    let settled = false
    const finish = (exitCode: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      resolveRun({
        ok: !timedOut && exitCode === 0,
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        output: chunks.join(""),
      })
    }
    const onAbort = () => {
      timedOut = true
      child.kill("SIGKILL")
    }
    options.signal?.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
      setTimeout(() => { if (!settled) child.kill("SIGKILL") }, 2_000).unref?.()
    }, options.timeoutMs)
    timer.unref?.()
    child.stdout?.on("data", chunk => chunks.push(chunk.toString("utf8")))
    child.stderr?.on("data", chunk => chunks.push(chunk.toString("utf8")))
    child.on("error", err => {
      chunks.push(err.message)
      finish(1)
    })
    child.on("close", code => finish(code ?? 1))
  })
}

export const defaultCheckRunner: AutomationCheckRunner = async (input) => {
  await mkdir(input.evidenceDir, { recursive: true })
  const checks: AutomationCheckResult[] = []
  const blockers: AutomationBlocker[] = []
  const evidenceFiles: string[] = []
  if (!input.commands.length) {
    checks.push({
      id: "checks.default",
      command: "(none configured)",
      status: "passed",
      durationMs: 0,
      actual: "No project check commands configured",
    })
    return { checks, blockers, timedOut: false, evidenceFiles }
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DESKFLEET_SA_AUTOMATION_SKILL_PATH: automationSkillFilePath(),
  }
  for (const [idx, command] of input.commands.entries()) {
    const id = `check-${idx + 1}`
    const run = await runShellCommand(command, { cwd: input.repoDir, env, timeoutMs: input.timeoutMs, signal: input.signal })
    const logPath = join(input.evidenceDir, `check-r${input.round}-${idx + 1}.log`)
    await writeFile(logPath, run.output, "utf8")
    evidenceFiles.push(logPath)
    if (run.timedOut) {
      checks.push({ id, command, status: "timed_out", durationMs: run.durationMs, actual: `Timed out after ${input.timeoutMs}ms`, logPath })
      return { checks, blockers, timedOut: true, evidenceFiles }
    }
    checks.push({
      id,
      command,
      status: run.ok ? "passed" : "failed",
      exitCode: run.exitCode,
      durationMs: run.durationMs,
      actual: run.ok ? "Exited 0" : `Exited ${run.exitCode}`,
      logPath,
    })
    if (!run.ok) {
      const tail = run.output.trim().split(/\r?\n/u).slice(-12).join("\n")
      blockers.push({
        id: `check.${idx + 1}.failed`,
        source: "checks",
        severity: "blocking",
        title: `Project check failed: ${command}`,
        detail: tail || `Command exited with code ${run.exitCode}`,
        command,
      })
    }
  }
  return { checks, blockers, timedOut: false, evidenceFiles }
}

function shellEscape(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export const defaultAcceptanceRunner: AutomationAcceptanceRunner = async (input) => {
  const startedAt = Date.now()
  await mkdir(input.evidenceDir, { recursive: true })
  if (!input.command) {
    return {
      status: "pending_verification",
      candidateVersion: `${input.snapshot.baseCommit.slice(0, 8)}@${input.snapshot.treeId.slice(0, 8)}`,
      tracks: {
        build: { status: "skipped", summary: "No acceptance command configured" },
        install: { status: "pending_verification", summary: "No acceptance/installer entry configured", reasonCode: "missing_acceptance_entry" },
        launch: { status: "pending_verification", summary: "No launch acceptance configured", reasonCode: "missing_acceptance_entry" },
        functional: { status: "pending_verification", summary: "No functional acceptance configured", reasonCode: "missing_acceptance_entry" },
      },
      assertions: [],
      pendingItems: [{ id: "acceptance_entry", category: "environment", reason: "Workspace has no configured acceptance command." }],
      evidenceDir: input.evidenceDir,
      evidenceFiles: [],
      durationMs: Date.now() - startedAt,
      completedAt: new Date().toISOString(),
    }
  }

  const ticketAuth = {
    allowAutomation: true,
    readOnly: input.policy.readOnly,
    testOnlyNoInstall: input.policy.testOnlyNoInstall,
    maxFixRounds: input.policy.effectiveMaxFixRounds,
    allowSelfUpdateInstall: input.policy.allowSelfUpdateInstall,
    ...(input.policy.targetDevice ? { targetDevice: input.policy.targetDevice } : {}),
    ...(input.policy.config.installAuthorization.targetChannel ? { targetChannel: input.policy.config.installAuthorization.targetChannel } : {}),
    ...(input.policy.config.installAuthorization.targetAppPath ? { targetAppPath: input.policy.config.installAuthorization.targetAppPath } : {}),
    allowOnlineDeploy: input.policy.allowOnlineDeploy,
    allowRealProviderCalls: input.policy.allowRealProviderCalls,
    autoCommitOrPush: input.policy.autoCommitOrPush,
  }
  const extraArgs: string[] = [
    "--evidence-dir", shellEscape(input.evidenceDir),
    "--ticket-auth-json", shellEscape(JSON.stringify(ticketAuth)),
  ]
  for (const criterion of input.acceptanceCriteria) {
    extraArgs.push("--criterion", shellEscape(criterion))
  }
  const fullCmd = `${input.command} ${extraArgs.join(" ")}`
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DESKFLEET_SA_AUTOMATION_SKILL_PATH: automationSkillFilePath(),
  }
  const run = await runShellCommand(fullCmd, { cwd: input.repoDir, env, timeoutMs: input.timeoutMs, signal: input.signal })
  const logPath = join(input.evidenceDir, `acceptance-r${input.round}.log`)
  await writeFile(logPath, run.output, "utf8")
  if (run.timedOut) {
    return {
      status: "timed_out",
      tracks: {
        build: { status: "pending_verification", summary: "Acceptance timed out" },
        install: { status: "pending_verification", summary: "Acceptance timed out" },
        launch: { status: "pending_verification", summary: "Acceptance timed out" },
        functional: { status: "pending_verification", summary: "Acceptance timed out" },
      },
      assertions: [],
      pendingItems: [{ id: "acceptance_timeout", category: "environment", reason: `Acceptance timed out after ${input.timeoutMs}ms` }],
      evidenceDir: input.evidenceDir,
      evidenceFiles: [logPath],
      durationMs: run.durationMs,
      completedAt: new Date().toISOString(),
    }
  }

  const trimmed = run.output.trim()
  const jsonStart = trimmed.indexOf("{")
  const jsonEnd = trimmed.lastIndexOf("}")
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1))
      const report = parseProjectAcceptanceReport(parsed, run.durationMs)
      if (!report.evidenceFiles.includes(logPath)) report.evidenceFiles.push(logPath)
      return report
    } catch {
      // Fall through to structured failure.
    }
  }
  return {
    status: "failed",
    tracks: {
      build: { status: run.ok ? "passed" : "failed", summary: run.ok ? "Command exited 0 without JSON report" : `Acceptance exited ${run.exitCode}` },
      install: { status: "pending_verification", summary: "Missing structured acceptance JSON" },
      launch: { status: "pending_verification", summary: "Missing structured acceptance JSON" },
      functional: { status: "failed", summary: "Acceptance output did not contain valid JSON report" },
    },
    assertions: [],
    pendingItems: [],
    evidenceDir: input.evidenceDir,
    evidenceFiles: [logPath],
    durationMs: run.durationMs,
    completedAt: new Date().toISOString(),
  }
}

export function formatAutomationBlockerReport(run: AutomationDeliveryRun, heading: string): string {
  const snap = run.candidateSnapshot
  const lines = [
    `## Automation 交付结果：${heading}`,
    `- Run ID: \`${run.id}\` | 阶段: \`${run.phase}\` | 修复轮数: \`${run.fixRoundsUsed}/${run.maxFixRounds}\``,
    ...(snap ? [`- 候选快照: \`${snap.snapshotId}\` (base=\`${snap.baseCommit.slice(0, 8)}\`, tree=\`${snap.treeId.slice(0, 12)}\`, ref=\`${snap.refName}\`)`] : []),
    `- 剩余阻断项（${run.remainingBlockers.length} 条）：`,
    ...run.remainingBlockers.map((b, i) => `  ${i + 1}. [${b.source}] \`${b.id}\`${b.file ? ` (${b.file}${b.line ? `:${b.line}` : ""})` : ""}: ${b.title} — ${b.detail}`),
    ...(run.evidenceDir ? [`- 证据目录: \`${run.evidenceDir}\``] : []),
  ]
  return lines.join("\n")
}

export function formatAutomationRunSummary(run: AutomationDeliveryRun): string {
  const snap = run.candidateSnapshot
  const acc = run.acceptance
  const lines = [
    `## Automation 交付证据（\`${run.phase}\`）`,
    `- Run ID: \`${run.id}\` | 修复轮数: \`${run.fixRoundsUsed}/${run.maxFixRounds}\`${run.mergeTicketIds.length > 1 ? ` | 合装事项: ${run.mergeTicketIds.join(", ")}` : ""}`,
    ...(snap ? [`- 候选快照: \`${snap.snapshotId}\` (${snap.mode}, base=\`${snap.baseCommit.slice(0, 8)}\`, tree=\`${snap.treeId.slice(0, 12)}\`, ref=\`${snap.refName}\`, dirty=${snap.dirty})`] : []),
    `- 项目检查: ${run.checks.filter(c => c.status === "passed").length}/${run.checks.length} 通过`,
    `- 独立只读 Codex 审查: ${run.review ? `${run.review.verdict} (valid=${run.review.valid})` : "未运行"}`,
    ...(acc ? [
      `- 验收结果（分项记录）：构建=\`${acc.tracks.build.status}\` | 安装=\`${acc.tracks.install.status}\` | 启动=\`${acc.tracks.launch.status}\` | 功能=\`${acc.tracks.functional.status}\``,
      ...(acc.assertions.length ? [`- 实际断言: ${acc.assertions.filter(a => a.status === "passed").length}/${acc.assertions.length} 通过`] : []),
    ] : []),
    ...(run.pendingItems.length ? [
      `- 待验项（${run.pendingItems.length}）：`,
      ...run.pendingItems.map(item => `  - [${item.category}] ${item.id}: ${item.reason}`),
    ] : []),
    ...(run.evidenceDir ? [`- 证据目录: \`${run.evidenceDir}\``] : []),
  ]
  return lines.join("\n")
}
