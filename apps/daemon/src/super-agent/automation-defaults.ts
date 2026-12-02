import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { validateAutomationFixRounds } from "@deskfleet/protocol/automation-command"
import {
  DEFAULT_AUTOMATION_ONBOARDING_CHOICES,
  type AutomationAcceptanceAssertion,
  type AutomationAcceptanceResult,
  type AutomationConfigValues,
  type AutomationOnboardingChoiceInfo,
  type AutomationPendingVerificationItem,
  type AutomationProjectDefaults,
  type AutomationTrackStatus,
} from "@deskfleet/protocol/super-agent-automation"

interface RawDefaultsFile {
  schemaVersion?: string
  skill?: string
  project?: string
  description?: string
  commands?: {
    accept?: string
    acceptNonInteractive?: string
    automation?: string
    updater?: string
    checks?: string[]
    test?: string
    lint?: string
    build?: string
    dbTests?: string
  }
  defaults?: Record<string, unknown>
  onboardingChoices?: AutomationOnboardingChoiceInfo[]
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

function parseDefaultsFile(raw: RawDefaultsFile, sourceLabel: string, fallbackKey: string): AutomationProjectDefaults {
  const cmds = raw.commands ?? {}
  const d = raw.defaults ?? {}
  const checkCommands: string[] = []
  if (Array.isArray(cmds.checks)) {
    for (const item of cmds.checks) {
      if (typeof item === "string" && item.trim()) checkCommands.push(item.trim())
    }
  } else {
    if (d.runUnitTests !== false && asString(cmds.test)) checkCommands.push(asString(cmds.test)!)
    if (d.runLint !== false && asString(cmds.lint)) checkCommands.push(asString(cmds.lint)!)
    if (d.runBuild !== false && asString(cmds.build)) checkCommands.push(asString(cmds.build)!)
    if (d.runDbTests === true && asString(cmds.dbTests)) checkCommands.push(asString(cmds.dbTests)!)
  }

  const maxFixRounds = d.maxFixRounds !== undefined ? validateAutomationFixRounds(d.maxFixRounds) : 3
  const targetChannel = d.targetChannel === "stable" || d.targetChannel === "preview" ? d.targetChannel : undefined
  const config: AutomationConfigValues = {
    maxFixRounds,
    checkCommands,
    ...(asString(cmds.build) ? { buildCommand: asString(cmds.build) } : {}),
    ...(asString(cmds.acceptNonInteractive) || asString(cmds.accept) ? { acceptanceCommand: asString(cmds.acceptNonInteractive) ?? asString(cmds.accept) } : {}),
    reviewProvider: "codex",
    reviewTimeoutMs: asNumber(d.reviewTimeoutMs, 180_000),
    checkTimeoutMs: asNumber(d.checkTimeoutMs, 600_000),
    acceptanceTimeoutMs: asNumber(d.acceptanceTimeoutMs, 600_000),
    installAuthorization: {
      allowed: false,
      ...(targetChannel ? { targetChannel } : {}),
      ...(asString(d.targetAppPath) ? { targetAppPath: asString(d.targetAppPath) } : {}),
      ...(asString(d.targetBundleId) ? { targetBundleId: asString(d.targetBundleId) } : {}),
      ...(asString(d.targetDevice) ? { targetDevice: asString(d.targetDevice) } : {}),
    },
    allowOnlineDeploy: false,
    allowRealProviderCalls: false,
    autoCommitOrPush: false,
    evidenceDir: asString(d.evidenceDir) ?? ".local/automation-evidence",
  }

  const choices = Array.isArray(raw.onboardingChoices) && raw.onboardingChoices.length === 3
    ? raw.onboardingChoices
    : DEFAULT_AUTOMATION_ONBOARDING_CHOICES

  return {
    schemaVersion: asString(raw.schemaVersion) ?? "1.0",
    skill: "automation",
    projectKey: asString(raw.project) ?? fallbackKey,
    defaultsSource: sourceLabel,
    description: asString(raw.description) ?? `Workspace automation defaults for ${asString(raw.project) ?? fallbackKey}.`,
    commands: {
      ...(asString(cmds.accept) ? { accept: asString(cmds.accept) } : {}),
      ...(asString(cmds.acceptNonInteractive) ? { acceptNonInteractive: asString(cmds.acceptNonInteractive) } : {}),
      ...(asString(cmds.automation) ? { automation: asString(cmds.automation) } : {}),
      ...(asString(cmds.updater) ? { updater: asString(cmds.updater) } : {}),
      checks: checkCommands,
      ...(asString(cmds.build) ? { build: asString(cmds.build) } : {}),
    },
    defaults: config,
    onboardingChoices: choices,
  }
}

/**
 * Inspect the workspace's real repository files to surface actual project defaults on first onboarding.
 * Supports both EasyChat's and DeskFleet SA's `scripts/acceptance/automation-defaults.json` contract.
 */
export async function discoverWorkspaceAutomationDefaults(
  workspaceRoots: readonly string[],
  workspaceName?: string,
): Promise<AutomationProjectDefaults> {
  const primaryRoot = workspaceRoots[0]
  const fallbackKey = workspaceName?.trim() || (primaryRoot ? basename(primaryRoot) : "workspace")

  if (primaryRoot) {
    const manifestPath = join(primaryRoot, "scripts", "acceptance", "automation-defaults.json")
    if (existsSync(manifestPath)) {
      const raw = JSON.parse(await readFile(manifestPath, "utf8")) as RawDefaultsFile
      return parseDefaultsFile(raw, "scripts/acceptance/automation-defaults.json", fallbackKey)
    }

    const pkgPath = join(primaryRoot, "package.json")
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as { name?: string; scripts?: Record<string, string> }
      const scripts = pkg.scripts ?? {}
      const checks: string[] = []
      if (scripts.test) checks.push("npm test")
      if (scripts.lint) checks.push("npm run lint")
      if (scripts.typecheck) checks.push("npm run typecheck")
      const build = scripts.build ? "npm run build" : undefined
      if (build) checks.push(build)
      const accept = scripts.accept ? "npm run accept" : undefined
      return parseDefaultsFile({
        project: pkg.name || fallbackKey,
        commands: {
          checks,
          build,
          accept,
          acceptNonInteractive: accept ? `${accept} -- --non-interactive --json` : undefined,
        },
        defaults: { maxFixRounds: 3, evidenceDir: ".local/automation-evidence" },
      }, "package.json (detected)", fallbackKey)
    }
  }

  return parseDefaultsFile({
    project: fallbackKey,
    commands: { checks: [] },
    defaults: { maxFixRounds: 3, evidenceDir: ".local/automation-evidence" },
  }, "workspace-fallback", fallbackKey)
}

export function formatAutomationOnboardingPrompt(defaults: AutomationProjectDefaults): string {
  const d = defaults.defaults
  const checks = d.checkCommands.length ? d.checkCommands.join(" -> ") : "（未检测到预设检查命令，可在修改参数时指定）"
  const accept = d.acceptanceCommand ?? "（未配置独立验收入口）"
  const installLine = d.installAuthorization.allowed
    ? `已授权（channel=${d.installAuthorization.targetChannel ?? "preview"}）`
    : `默认关闭（channel=${d.installAuthorization.targetChannel ?? "preview"}，真实替换需显式目标授权）`
  const lines = [
    `[${defaults.projectKey} · automation 首次配置]`,
    `默认配置来源：${defaults.defaultsSource}`,
    `- 项目检查命令：${checks}`,
    `- 验收入口：${accept}`,
    `- 独立审查：只读 Codex CLI（与开发 Worker 隔离）`,
    `- 修复轮数上限：${d.maxFixRounds}（可设 0–5；0 表示仅报告不派回修复；测试/审查/功能验收共用额度）`,
    `- 真实覆盖安装：${installLine}`,
    `- 线上部署 / 真实供应商调用 / 自动提交推送：默认全部关闭`,
    `- 证据输出目录：${d.evidenceDir}`,
    ``,
    `请选择本工作区的配置方式（直接回复编号或选项名，如「修改参数 maxFixRounds=2」）：`,
    ...defaults.onboardingChoices.map((choice, idx) => `${idx + 1}. ${choice.label}（${choice.id}）— ${choice.description}`),
    ``,
    `说明：日常执行可用「仅此一次 / 只读 / 只测不装 / 指定设备=<名称>」做单次覆盖（不改项目默认值）；如需修改项目默认值，请使用「/automation 修改项目默认值 ...」。`,
  ]
  return lines.join("\n")
}

function normalizeTrackStatus(value: unknown, fallback: AutomationTrackStatus): AutomationTrackStatus {
  if (value === "passed" || value === "failed" || value === "pending_verification" || value === "skipped" || value === "rolled_back") {
    return value
  }
  if (value === "unverified" || value === "unverified_manual") return "pending_verification"
  return fallback
}

/**
 * Parse acceptance JSON returned by either DeskFleet SA (`scripts/accept-mac.ts --json`)
 * or EasyChat (`scripts/accept.mjs --non-interactive --json`) into one unified structure.
 */
export function parseProjectAcceptanceReport(raw: unknown, durationMs = 0): AutomationAcceptanceResult {
  if (!raw || typeof raw !== "object") {
    throw new Error("Acceptance runner returned non-object JSON payload")
  }
  const obj = raw as Record<string, unknown>
  const evidence = (obj.evidence && typeof obj.evidence === "object" ? obj.evidence : {}) as Record<string, unknown>
  const evidenceDir = asString(evidence.dir) ?? ""
  const evidenceFiles = Array.isArray(evidence.files) ? evidence.files.filter((f): f is string => typeof f === "string") : []
  const now = new Date().toISOString()

  // DeskFleet SA Mac acceptance native track format.
  if (obj.tracks && typeof obj.tracks === "object") {
    const tracks = obj.tracks as Record<string, Record<string, unknown>>
    const toTrack = (key: "build" | "install" | "launch" | "functional") => {
      const item = tracks[key] ?? {}
      return {
        status: normalizeTrackStatus(item.status, "pending_verification"),
        summary: asString(item.summary) ?? String(item.status ?? "pending_verification"),
        ...(asString(item.reasonCode) ? { reasonCode: asString(item.reasonCode) } : {}),
        ...(item.details && typeof item.details === "object" ? { details: item.details as Record<string, unknown> } : {}),
      }
    }
    const assertions: AutomationAcceptanceAssertion[] = Array.isArray(obj.assertions)
      ? obj.assertions.map((item, idx) => {
          const rec = (item && typeof item === "object" ? item : {}) as Record<string, unknown>
          return {
            id: asString(rec.id) ?? `assertion-${idx + 1}`,
            expected: asString(rec.expected) ?? "",
            actual: asString(rec.actual) ?? "",
            status: rec.status === "passed" || rec.status === "failed" || rec.status === "skipped" ? rec.status : "pending_verification",
          }
        })
      : []
    const pendingItems: AutomationPendingVerificationItem[] = Array.isArray(obj.pendingItems)
      ? obj.pendingItems.map((item, idx) => {
          const rec = (item && typeof item === "object" ? item : {}) as Record<string, unknown>
          const cat = rec.category
          const category = cat === "missing_device" || cat === "missing_authorization" || cat === "manual_judgment" || cat === "cross_project_integration" || cat === "environment"
            ? cat : "manual_judgment"
          return {
            id: asString(rec.id) ?? `pending-${idx + 1}`,
            category,
            reason: asString(rec.reason) ?? "Pending verification",
          }
        })
      : []
    const rawStatus = obj.status
    const status = rawStatus === "passed" || rawStatus === "failed" || rawStatus === "pending_verification" || rawStatus === "timed_out"
      ? rawStatus : "failed"
    return {
      status,
      ...(asString(obj.candidateVersion) ? { candidateVersion: asString(obj.candidateVersion) } : {}),
      tracks: {
        build: toTrack("build"),
        install: toTrack("install"),
        launch: toTrack("launch"),
        functional: toTrack("functional"),
      },
      assertions,
      pendingItems,
      evidenceDir,
      evidenceFiles,
      ...(asString(evidence.reportPath) ? { reportPath: asString(evidence.reportPath) } : {}),
      ...(asString(evidence.summaryPath) ? { summaryPath: asString(evidence.summaryPath) } : {}),
      durationMs,
      completedAt: asString(obj.timestamp) ?? now,
    }
  }

  // EasyChat `scripts/accept.mjs --json` format adapter.
  const checks = Array.isArray(obj.checks) ? obj.checks as Record<string, unknown>[] : []
  const browserAssertions = Array.isArray(obj.browserAssertions) ? obj.browserAssertions as Record<string, unknown>[] : []
  const criteriaResults = Array.isArray(obj.criteriaResults) ? obj.criteriaResults as Record<string, unknown>[] : []
  const unverifiedSteps = Array.isArray(obj.unverifiedSteps) ? obj.unverifiedSteps as Record<string, unknown>[] : []

  const buildCheck = checks.find(c => c.id === "checks.build")
  const launchCheck = checks.find(c => c.id === "server.candidate_started")
  const functionalFailed = browserAssertions.some(a => a.status === "failed") || criteriaResults.some(c => c.status === "failed")
  const functionalPassed = browserAssertions.length > 0 && !functionalFailed
  const assertions: AutomationAcceptanceAssertion[] = [
    ...browserAssertions.map((a, idx) => ({
      id: asString(a.id) ?? `browser-${idx + 1}`,
      expected: asString(a.expected) ?? "",
      actual: asString(a.actual) ?? "",
      status: a.status === "passed" ? "passed" as const : a.status === "failed" ? "failed" as const : "pending_verification" as const,
    })),
    ...criteriaResults.map((c, idx) => ({
      id: asString(c.id) ?? `criterion-${idx + 1}`,
      expected: asString(c.description) ?? "",
      actual: asString(c.actual) ?? "",
      status: c.status === "passed" ? "passed" as const : c.status === "failed" ? "failed" as const : "pending_verification" as const,
    })),
  ]
  const pendingItems: AutomationPendingVerificationItem[] = unverifiedSteps.map((step, idx) => {
    const id = asString(step.id) ?? `unverified-${idx + 1}`
    return {
      id,
      category: id.includes("shared_automation_skill") ? "cross_project_integration" : id.includes("online") ? "missing_authorization" : "manual_judgment",
      reason: asString(step.reason) ?? "Unverified step",
    }
  })
  const candidate = (obj.candidate && typeof obj.candidate === "object" ? obj.candidate : {}) as Record<string, unknown>
  const status = obj.status === "passed" ? "passed" : "failed"
  return {
    status,
    ...(asString(candidate.releaseId) ? { candidateVersion: asString(candidate.releaseId) } : {}),
    tracks: {
      build: {
        status: normalizeTrackStatus(buildCheck?.status, status === "passed" ? "passed" : "failed"),
        summary: asString(buildCheck?.actual) ?? "Build check",
      },
      install: {
        status: "skipped",
        summary: "Web candidate acceptance does not install a local Mac .app bundle",
        reasonCode: "not_applicable",
      },
      launch: {
        status: normalizeTrackStatus(launchCheck?.status, status === "passed" ? "passed" : "failed"),
        summary: asString(launchCheck?.actual) ?? "Local candidate server launch",
      },
      functional: {
        status: functionalFailed ? "failed" : functionalPassed ? "passed" : "pending_verification",
        summary: `${browserAssertions.filter(a => a.status === "passed").length}/${browserAssertions.length} browser assertions passed`,
      },
    },
    assertions,
    pendingItems,
    evidenceDir,
    evidenceFiles,
    reportPath: evidenceFiles.find(file => file.endsWith("report.json")),
    summaryPath: evidenceFiles.find(file => file.endsWith("summary.md")),
    durationMs,
    completedAt: asString(obj.timestamp) ?? now,
  }
}
