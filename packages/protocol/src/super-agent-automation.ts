import {
  validateAutomationFixRounds,
  type AutomationOnboardingChoice,
  type AutomationRunOverrides,
  type AutomationTargetChannel,
} from "./automation-command.ts"

export type AutomationTrackStatus = "passed" | "failed" | "pending_verification" | "skipped" | "rolled_back"

export type AutomationDeliveryPhase =
  | "armed"
  | "locking_snapshot"
  | "running_checks"
  | "reviewing"
  | "dispatching_fix"
  | "waiting_for_fix"
  | "accepting"
  | "draining_self_update"
  | "installing"
  | "completed"
  | "reported_blockers"
  | "exhausted"
  | "timed_out"
  | "blocked"
  | "cancelled"

export interface AutomationInstallAuthorization {
  allowed: boolean
  targetDevice?: string
  targetChannel?: AutomationTargetChannel
  targetAppPath?: string
  targetBundleId?: string
  targetTeamId?: string
}

export interface AutomationConfigValues {
  maxFixRounds: number
  checkCommands: string[]
  buildCommand?: string
  acceptanceCommand?: string
  reviewProvider: "codex"
  reviewTimeoutMs: number
  checkTimeoutMs: number
  acceptanceTimeoutMs: number
  installAuthorization: AutomationInstallAuthorization
  allowOnlineDeploy: boolean
  allowRealProviderCalls: boolean
  autoCommitOrPush: boolean
  evidenceDir: string
}

export interface AutomationOnboardingChoiceInfo {
  id: AutomationOnboardingChoice
  label: string
  description: string
}

export interface AutomationProjectDefaults {
  schemaVersion: string
  skill: "automation"
  projectKey: string
  defaultsSource: string
  description: string
  commands: {
    accept?: string
    acceptNonInteractive?: string
    automation?: string
    updater?: string
    checks: string[]
    build?: string
  }
  defaults: AutomationConfigValues
  onboardingChoices: AutomationOnboardingChoiceInfo[]
}

export interface AutomationWorkspaceConfig {
  schemaVersion: string
  skill: "automation"
  projectKey: string
  defaultsSource: string
  status: "enabled" | "deferred"
  choice: AutomationOnboardingChoice
  config: AutomationConfigValues
  updatedAt: string
}

export interface AutomationEffectivePolicy {
  config: AutomationConfigValues
  readOnly: boolean
  testOnlyNoInstall: boolean
  targetDevice?: string
  effectiveMaxFixRounds: number
  allowSelfUpdateInstall: boolean
  allowOnlineDeploy: boolean
  allowRealProviderCalls: boolean
  autoCommitOrPush: boolean
  singleRunOverridesApplied: boolean
  allowedOperations: string[]
  forbiddenOperations: string[]
  activeConstraints: string[]
}

export interface AutomationTicketAuth {
  allowAutomation?: boolean
  readOnly?: boolean
  testOnlyNoInstall?: boolean
  maxFixRounds?: number
  allowSelfUpdateInstall?: boolean
  targetDevice?: string
  targetChannel?: AutomationTargetChannel
  targetAppPath?: string
  allowOnlineDeploy?: boolean
  allowRealProviderCalls?: boolean
  autoCommitOrPush?: boolean
}

export interface AutomationSourceSnapshot {
  ticketId: string
  sessionId?: string
  worktreePath: string
  baseCommit: string
  branch: string
  dirty: boolean
  treeId: string
  commitId: string
  refName: string
  changedFiles: string[]
  lockedAt: string
}

export interface AutomationCandidateSnapshot {
  snapshotId: string
  mode: "single" | "combined"
  round: number
  baseCommit: string
  branch: string
  dirty: boolean
  treeId: string
  commitId: string
  refName: string
  changedFiles: string[]
  worktreePath: string
  sourceTicketIds: string[]
  sourceSnapshots?: AutomationSourceSnapshot[]
  lockedAt: string
}

export interface AutomationBlocker {
  id: string
  source: "checks" | "review" | "acceptance"
  severity: "blocking"
  title: string
  detail: string
  file?: string
  line?: number
  criterionId?: string
  suggestedFix?: string
  command?: string
}

export interface AutomationCheckResult {
  id: string
  command: string
  status: "passed" | "failed" | "skipped" | "timed_out" | "unverified"
  exitCode?: number
  durationMs: number
  actual: string
  logPath?: string
}

export interface AutomationReviewCriterionResult {
  criterion: string
  status: "met" | "unmet" | "unverified"
  note: string
}

export interface AutomationReviewResult {
  valid: boolean
  verdict: "pass" | "block" | "invalid" | "timed_out"
  provider: "codex"
  readOnly: true
  summary: string
  blockers: AutomationBlocker[]
  nonBlockingNotes?: string[]
  checkedCriteria?: AutomationReviewCriterionResult[]
  rawOutputPath?: string
  durationMs: number
  completedAt: string
}

export interface AutomationTrackOutcome {
  status: AutomationTrackStatus
  summary: string
  reasonCode?: string
  details?: Record<string, unknown>
}

export interface AutomationAcceptanceAssertion {
  id: string
  expected: string
  actual: string
  status: "passed" | "failed" | "pending_verification" | "skipped"
}

export interface AutomationPendingVerificationItem {
  id: string
  category: "missing_device" | "missing_authorization" | "manual_judgment" | "cross_project_integration" | "environment"
  reason: string
}

export interface AutomationAcceptanceResult {
  status: "passed" | "failed" | "pending_verification" | "timed_out"
  candidateVersion?: string
  tracks: {
    build: AutomationTrackOutcome
    install: AutomationTrackOutcome
    launch: AutomationTrackOutcome
    functional: AutomationTrackOutcome
  }
  assertions: AutomationAcceptanceAssertion[]
  pendingItems: AutomationPendingVerificationItem[]
  evidenceDir: string
  evidenceFiles: string[]
  reportPath?: string
  summaryPath?: string
  durationMs: number
  completedAt: string
}

export interface AutomationFixBatch {
  round: number
  batchKey: string
  sourceStage: "checks" | "review" | "acceptance"
  snapshotId: string
  blockers: AutomationBlocker[]
  dispatchId: string
  submitId: string
  sessionId: string
  dispatchedAt: string
  workerTurnId?: string
  resolvedAt?: string
}

export interface AutomationDeliveryRun {
  id: string
  workspaceId: string | null
  ticketId: string
  mergeTicketIds: string[]
  sourceMessageId?: string
  requirements: string
  acceptanceCriteria: string[]
  phase: AutomationDeliveryPhase
  incompleteStage?: AutomationDeliveryPhase
  /** Initial pass is round 0; incremented ONLY when a fix batch is actually dispatched back to the worker. */
  fixRoundsUsed: number
  maxFixRounds: number
  effectivePolicy: AutomationEffectivePolicy
  candidateSnapshot?: AutomationCandidateSnapshot
  snapshotHistory: AutomationCandidateSnapshot[]
  checks: AutomationCheckResult[]
  review?: AutomationReviewResult
  acceptance?: AutomationAcceptanceResult
  fixBatches: AutomationFixBatch[]
  remainingBlockers: AutomationBlocker[]
  pendingItems: AutomationPendingVerificationItem[]
  evidenceDir?: string
  evidenceFiles: string[]
  processedTurnIds: string[]
  lastProcessedWorkerSeq?: string
  lastError?: string
  createdAt: string
  updatedAt: string
  completedAt?: string
}

export interface SuperTicketAutomationSummary {
  runId: string
  phase: AutomationDeliveryPhase
  incompleteStage?: AutomationDeliveryPhase
  fixRoundsUsed: number
  maxFixRounds: number
  mergeTicketIds?: string[]
  candidateSnapshot?: {
    snapshotId: string
    mode: "single" | "combined"
    round: number
    baseCommit: string
    treeId: string
    commitId: string
    refName: string
    dirty: boolean
    changedFileCount: number
  }
  checksPassed?: boolean
  reviewValid?: boolean
  reviewVerdict?: AutomationReviewResult["verdict"]
  tracks?: {
    build: AutomationTrackStatus
    install: AutomationTrackStatus
    launch: AutomationTrackStatus
    functional: AutomationTrackStatus
  }
  remainingBlockerCount: number
  remainingBlockers?: AutomationBlocker[]
  pendingItems?: AutomationPendingVerificationItem[]
  evidenceDir?: string
  evidenceFiles?: string[]
  lastError?: string
  updatedAt: string
}

export interface AutomationPendingOnboarding {
  projectKey: string
  defaultsSource: string
  defaults: AutomationProjectDefaults
  promptedAt: string
  pendingTaskText?: string
  pendingOverrides?: AutomationRunOverrides
  pendingTicketId?: string
}

export interface AutomationWorkspaceSummary {
  configured: boolean
  status: "unconfigured" | "enabled" | "deferred"
  projectKey?: string
  defaultsSource?: string
  config?: AutomationWorkspaceConfig
  pendingOnboarding?: boolean
  drainingForSelfUpdate?: boolean
}

export interface AutomationConfigureParams {
  workspaceId: string | null
  choice: AutomationOnboardingChoice
  overrides?: AutomationRunOverrides
}

export interface AutomationRunParams {
  workspaceId: string | null
  ticketId: string
  mergeTicketIds?: string[]
  requirements?: string
  acceptanceCriteria?: string[]
  overrides?: AutomationRunOverrides
  ticketAuth?: AutomationTicketAuth
  /** Optional explicit handback marker when invoked programmatically after worker completion. */
  explicitHandback?: boolean
}

export interface AutomationResumeParams {
  workspaceId: string | null
  runId?: string
  ticketId?: string
}

export interface AutomationDrainParams {
  action: "status" | "enter" | "resume" | "wait"
  reason?: string
  timeoutMs?: number
}

export interface AutomationDrainStatus {
  draining: boolean
  reason?: string
  startedAt?: string
  activeCount: number
  activeItems: { kind: "route" | "intent" | "worker_turn" | "schedule_run" | "automation_run"; id: string; workspaceId?: string | null; ticketId?: string; sessionId?: string }[]
}

export const DEFAULT_AUTOMATION_ONBOARDING_CHOICES: AutomationOnboardingChoiceInfo[] = [
  { id: "use_defaults", label: "使用默认值", description: "按本项目实际默认参数启用本工作区 automation 交付流程。" },
  { id: "customize", label: "修改参数", description: "调整本工作区默认参数（修复轮数 0–5、目标渠道、目标设备、真实安装授权及证据目录）。" },
  { id: "defer", label: "暂不开启", description: "保存本工作区暂不开启状态，后续可随时重新配置开启。" },
]

export function isTerminalAutomationPhase(phase: AutomationDeliveryPhase): boolean {
  return phase === "completed"
    || phase === "reported_blockers"
    || phase === "exhausted"
    || phase === "timed_out"
    || phase === "blocked"
    || phase === "cancelled"
}

export function canEnterInstallGate(params: {
  checks: readonly AutomationCheckResult[]
  review?: AutomationReviewResult
  blockers: readonly AutomationBlocker[]
}): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = []
  const requiredChecks = params.checks.filter(c => c.status !== "skipped")
  if (requiredChecks.length === 0) {
    reasons.push("No required project checks have passed")
  } else if (requiredChecks.some(c => c.status !== "passed")) {
    reasons.push("Required project checks have not all passed")
  }
  if (!params.review || !params.review.valid) {
    reasons.push("Independent read-only Codex review did not return a valid result")
  } else if (params.review.verdict !== "pass") {
    reasons.push(`Independent review verdict is ${params.review.verdict}`)
  }
  if (params.blockers.length > 0 || (params.review?.blockers.length ?? 0) > 0) {
    reasons.push("Blocking issues remain unresolved")
  }
  return { allowed: reasons.length === 0, reasons }
}

export function mergeAutomationConfigValues(
  base: AutomationConfigValues,
  overrides: AutomationRunOverrides = {},
): AutomationConfigValues {
  const maxFixRounds = overrides.maxFixRounds !== undefined
    ? validateAutomationFixRounds(overrides.maxFixRounds, "maxFixRounds")
    : validateAutomationFixRounds(base.maxFixRounds, "maxFixRounds")
  const installAuthorization: AutomationInstallAuthorization = {
    ...base.installAuthorization,
    ...(overrides.allowSelfUpdateInstall !== undefined ? { allowed: overrides.allowSelfUpdateInstall } : {}),
    ...(overrides.targetDevice !== undefined ? { targetDevice: overrides.targetDevice } : {}),
    ...(overrides.targetChannel !== undefined ? { targetChannel: overrides.targetChannel } : {}),
    ...(overrides.targetAppPath !== undefined ? { targetAppPath: overrides.targetAppPath } : {}),
  }
  return {
    ...base,
    maxFixRounds,
    installAuthorization,
    evidenceDir: overrides.evidenceDir?.trim() || base.evidenceDir,
    // Dangerous remote/git mutations stay off in saved project defaults unless explicitly opted in per-run & authorized.
    allowOnlineDeploy: false,
    allowRealProviderCalls: false,
    autoCommitOrPush: false,
  }
}

/**
 * Resolve effective execution policy for one delivery run.
 * Explicit current-request constraints (read-only, test-only/no-install, target device,
 * and per-ticket authorization) ALWAYS take precedence over saved workspace defaults.
 */
export function resolveEffectiveAutomationPolicy(params: {
  defaults: AutomationConfigValues
  workspaceConfig?: AutomationWorkspaceConfig
  overrides?: AutomationRunOverrides
  ticketAuth?: AutomationTicketAuth
}): AutomationEffectivePolicy {
  const saved = params.workspaceConfig?.config ?? params.defaults
  const ov = params.overrides ?? {}
  const auth = params.ticketAuth ?? {}

  const readOnly = Boolean(ov.readOnly || auth.readOnly)
  const testOnlyNoInstall = Boolean(readOnly || ov.testOnlyNoInstall || auth.testOnlyNoInstall)
  const targetDevice = ov.targetDevice ?? auth.targetDevice ?? saved.installAuthorization.targetDevice
  const targetChannel = ov.targetChannel ?? auth.targetChannel ?? saved.installAuthorization.targetChannel
  const targetAppPath = ov.targetAppPath ?? auth.targetAppPath ?? saved.installAuthorization.targetAppPath

  let effectiveMaxFixRounds = ov.maxFixRounds !== undefined
    ? validateAutomationFixRounds(ov.maxFixRounds, "overrides.maxFixRounds")
    : validateAutomationFixRounds(saved.maxFixRounds, "workspaceConfig.maxFixRounds")

  if (auth.maxFixRounds !== undefined) {
    effectiveMaxFixRounds = Math.min(effectiveMaxFixRounds, validateAutomationFixRounds(auth.maxFixRounds, "ticketAuth.maxFixRounds"))
  }
  if (readOnly) {
    effectiveMaxFixRounds = 0
  }

  // Real self-update replacement requires explicit target authorization and is blocked by read-only or test-only-no-install.
  const workspaceAllowsInstall = saved.installAuthorization.allowed === true
  const authAllowsInstall = auth.allowSelfUpdateInstall !== undefined ? auth.allowSelfUpdateInstall : workspaceAllowsInstall
  const overrideInstall = ov.allowSelfUpdateInstall !== undefined ? ov.allowSelfUpdateInstall : authAllowsInstall
  const allowSelfUpdateInstall = !testOnlyNoInstall && !readOnly && authAllowsInstall && overrideInstall

  const allowOnlineDeploy = !readOnly && Boolean(ov.allowOnlineDeploy) && auth.allowOnlineDeploy === true
  const allowRealProviderCalls = !readOnly && Boolean(ov.allowRealProviderCalls) && auth.allowRealProviderCalls === true
  const autoCommitOrPush = !readOnly && Boolean(ov.autoCommitOrPush) && auth.autoCommitOrPush === true

  const effectiveConfig: AutomationConfigValues = {
    ...saved,
    maxFixRounds: effectiveMaxFixRounds,
    evidenceDir: ov.evidenceDir?.trim() || saved.evidenceDir,
    installAuthorization: {
      ...saved.installAuthorization,
      allowed: allowSelfUpdateInstall,
      ...(targetDevice ? { targetDevice } : {}),
      ...(targetChannel ? { targetChannel } : {}),
      ...(targetAppPath ? { targetAppPath } : {}),
    },
    allowOnlineDeploy,
    allowRealProviderCalls,
    autoCommitOrPush,
  }

  const allowedOperations: string[] = []
  const forbiddenOperations: string[] = []
  const activeConstraints: string[] = []

  if (readOnly) {
    allowedOperations.push("Read-only workspace inspection, candidate snapshot verification, checks, and independent review")
    forbiddenOperations.push("Modify repository files or dispatch code-editing fix rounds (read-only constraint active)")
    activeConstraints.push("本次只读（read-only）：禁止改写代码、禁止派发修复、禁止安装替换")
  } else {
    allowedOperations.push("Edit workspace files inside assigned ticket scope to fulfill requirements and fix blocking issues")
    allowedOperations.push("Run configured local project checks and isolated acceptance verification")
    if (effectiveMaxFixRounds === 0) {
      forbiddenOperations.push("Dispatch automatic fix rounds (maxFixRounds=0 report-only mode)")
      activeConstraints.push("修复轮数上限=0：仅报告阻断项，不自动派回修复")
    } else {
      allowedOperations.push(`Return batched blocking fixes to the original development worker (up to ${effectiveMaxFixRounds} shared fix rounds)`)
    }
  }

  if (testOnlyNoInstall) {
    forbiddenOperations.push("Perform real application replacement / installation (test-only / no-install constraint active)")
    if (!readOnly) activeConstraints.push("只测不装（test-only / no-install）：仅执行检查、审查与隔离验证，禁止真实覆盖安装")
  } else if (allowSelfUpdateInstall) {
    allowedOperations.push(`Authorized Mac self-update replacement on channel=${targetChannel ?? "preview"}${targetDevice ? ` device=${targetDevice}` : ""}`)
  } else {
    forbiddenOperations.push("Overwrite installed /Applications DeskFleet SA app (missing target install authorization)")
  }

  if (targetDevice) {
    activeConstraints.push(`指定设备：${targetDevice}`)
  }
  if (!allowOnlineDeploy) forbiddenOperations.push("Trigger online/cloud deployment")
  if (!allowRealProviderCalls) forbiddenOperations.push("Invoke paid real third-party API providers during acceptance")
  if (!autoCommitOrPush) forbiddenOperations.push("Run git commit, git push, or release publication")

  const singleRunOverridesApplied = Boolean(
    !ov.saveAsProjectDefault && (
      ov.once
      || ov.readOnly
      || ov.testOnlyNoInstall
      || ov.targetDevice !== undefined
      || ov.targetChannel !== undefined
      || ov.targetAppPath !== undefined
      || ov.allowSelfUpdateInstall !== undefined
      || ov.maxFixRounds !== undefined
      || ov.evidenceDir !== undefined
    ),
  )

  return {
    config: effectiveConfig,
    readOnly,
    testOnlyNoInstall,
    ...(targetDevice ? { targetDevice } : {}),
    effectiveMaxFixRounds,
    allowSelfUpdateInstall,
    allowOnlineDeploy,
    allowRealProviderCalls,
    autoCommitOrPush,
    singleRunOverridesApplied,
    allowedOperations,
    forbiddenOperations,
    activeConstraints,
  }
}

export function summarizeAutomationRun(run: AutomationDeliveryRun): SuperTicketAutomationSummary {
  return {
    runId: run.id,
    phase: run.phase,
    ...(run.incompleteStage ? { incompleteStage: run.incompleteStage } : {}),
    fixRoundsUsed: run.fixRoundsUsed,
    maxFixRounds: run.maxFixRounds,
    ...(run.mergeTicketIds.length > 1 ? { mergeTicketIds: [...run.mergeTicketIds] } : {}),
    ...(run.candidateSnapshot ? {
      candidateSnapshot: {
        snapshotId: run.candidateSnapshot.snapshotId,
        mode: run.candidateSnapshot.mode,
        round: run.candidateSnapshot.round,
        baseCommit: run.candidateSnapshot.baseCommit,
        treeId: run.candidateSnapshot.treeId,
        commitId: run.candidateSnapshot.commitId,
        refName: run.candidateSnapshot.refName,
        dirty: run.candidateSnapshot.dirty,
        changedFileCount: run.candidateSnapshot.changedFiles.length,
      },
    } : {}),
    ...(run.checks.length ? { checksPassed: run.checks.filter(c => c.status !== "skipped").every(c => c.status === "passed") } : {}),
    ...(run.review ? { reviewValid: run.review.valid, reviewVerdict: run.review.verdict } : {}),
    ...(run.acceptance ? {
      tracks: {
        build: run.acceptance.tracks.build.status,
        install: run.acceptance.tracks.install.status,
        launch: run.acceptance.tracks.launch.status,
        functional: run.acceptance.tracks.functional.status,
      },
    } : {}),
    remainingBlockerCount: run.remainingBlockers.length,
    ...(run.remainingBlockers.length ? { remainingBlockers: run.remainingBlockers.map(item => ({ ...item })) } : {}),
    ...(run.pendingItems.length ? { pendingItems: run.pendingItems.map(item => ({ ...item })) } : {}),
    ...(run.evidenceDir ? { evidenceDir: run.evidenceDir } : {}),
    ...(run.evidenceFiles.length ? { evidenceFiles: [...run.evidenceFiles] } : {}),
    ...(run.lastError ? { lastError: run.lastError } : {}),
    updatedAt: run.updatedAt,
  }
}
