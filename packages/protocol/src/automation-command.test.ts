import assert from "node:assert/strict"
import test from "node:test"
import {
  automationCommand,
  buildAutomationDispatchBrief,
  parseAutomationOnboardingReply,
  validateAutomationFixRounds,
} from "./automation-command.ts"
import {
  canEnterInstallGate,
  mergeAutomationConfigValues,
  resolveEffectiveAutomationPolicy,
  type AutomationConfigValues,
  type AutomationWorkspaceConfig,
} from "./super-agent-automation.ts"

const baseDefaults: AutomationConfigValues = {
  maxFixRounds: 3,
  checkCommands: ["pnpm test"],
  buildCommand: "pnpm build",
  acceptanceCommand: "node scripts/accept-mac.ts --non-interactive --json",
  reviewProvider: "codex",
  reviewTimeoutMs: 180_000,
  checkTimeoutMs: 600_000,
  acceptanceTimeoutMs: 600_000,
  installAuthorization: {
    allowed: false,
    targetChannel: "stable",
    targetAppPath: "/Applications/DeskFleet SA.app",
  },
  allowOnlineDeploy: false,
  allowRealProviderCalls: false,
  autoCommitOrPush: false,
  evidenceDir: ".local/automation-evidence",
}

test("automationCommand parses onboarding choices, single-run overrides, and default edits separately", () => {
  assert.equal(automationCommand("hello world"), undefined)

  const bare = automationCommand("/automation")
  assert.equal(bare?.kind, "run")
  assert.equal(bare?.task, "")

  const useDefaults = automationCommand("$automation 使用默认值")
  assert.equal(useDefaults?.kind, "onboard_select")
  assert.equal(useDefaults?.choice, "use_defaults")

  const defer = automationCommand("/automation 暂不开启")
  assert.equal(defer?.kind, "onboard_select")
  assert.equal(defer?.choice, "defer")

  const customize = automationCommand("/automation 修改参数 maxFixRounds=2 targetChannel=stable")
  assert.equal(customize?.kind, "onboard_select")
  assert.equal(customize?.choice, "customize")
  assert.equal(customize?.overrides.saveAsProjectDefault, true)
  assert.equal(customize?.overrides.maxFixRounds, 2)
  assert.equal(customize?.overrides.targetChannel, "stable")

  const oneOff = automationCommand("/automation 仅此一次 只测不装 指定设备=mini-m4 maxFixRounds=1 完成登录验证")
  assert.equal(oneOff?.kind, "run")
  assert.equal(oneOff?.overrides.once, true)
  assert.equal(oneOff?.overrides.saveAsProjectDefault, undefined)
  assert.equal(oneOff?.overrides.testOnlyNoInstall, true)
  assert.equal(oneOff?.overrides.targetDevice, "mini-m4")
  assert.equal(oneOff?.overrides.maxFixRounds, 1)

  const reply = parseAutomationOnboardingReply("2 maxFixRounds=4")
  assert.equal(reply?.choice, "customize")
  assert.equal(reply?.overrides.maxFixRounds, 4)
  assert.equal(reply?.overrides.saveAsProjectDefault, true)

  assert.throws(
    () => automationCommand("/automation 修改参数 targetChannel=preview"),
    /SA Preview channel has been retired/iu,
  )
})

test("resolveEffectiveAutomationPolicy gives precedence to read-only, test-only-no-install, and target device without mutating defaults", () => {
  const saved: AutomationWorkspaceConfig = {
    schemaVersion: "1.0",
    skill: "automation",
    projectKey: "deskfleet-sa",
    defaultsSource: "scripts/acceptance/automation-defaults.json",
    status: "enabled",
    choice: "customize",
    config: mergeAutomationConfigValues(baseDefaults, {
      maxFixRounds: 4,
      allowSelfUpdateInstall: true,
      targetDevice: "studio-mac",
      targetChannel: "stable",
    }),
    updatedAt: "2026-11-30T00:00:00.000Z",
  }

  const testOnly = resolveEffectiveAutomationPolicy({
    defaults: baseDefaults,
    workspaceConfig: saved,
    overrides: { once: true, testOnlyNoInstall: true, targetDevice: "other-mac", maxFixRounds: 2 },
  })
  assert.equal(testOnly.allowSelfUpdateInstall, false)
  assert.equal(testOnly.testOnlyNoInstall, true)
  assert.equal(testOnly.targetDevice, "other-mac")
  assert.equal(testOnly.effectiveMaxFixRounds, 2)
  assert.equal(testOnly.singleRunOverridesApplied, true)
  // Saved workspace defaults must remain untouched.
  assert.equal(saved.config.maxFixRounds, 4)
  assert.equal(saved.config.installAuthorization.allowed, true)
  assert.equal(saved.config.installAuthorization.targetDevice, "studio-mac")

  const readOnly = resolveEffectiveAutomationPolicy({
    defaults: baseDefaults,
    workspaceConfig: saved,
    overrides: { readOnly: true },
  })
  assert.equal(readOnly.readOnly, true)
  assert.equal(readOnly.effectiveMaxFixRounds, 0)
  assert.equal(readOnly.allowSelfUpdateInstall, false)
})

test("validateAutomationFixRounds enforces 0..5 range", () => {
  assert.equal(validateAutomationFixRounds(0), 0)
  assert.equal(validateAutomationFixRounds(3), 3)
  assert.equal(validateAutomationFixRounds(5), 5)
  assert.throws(() => validateAutomationFixRounds(-1))
  assert.throws(() => validateAutomationFixRounds(6))
  assert.throws(() => validateAutomationFixRounds(1.5))
})

test("canEnterInstallGate requires passing checks, valid passing review, and zero blockers", () => {
  const passCheck = [{ id: "test", command: "pnpm test", status: "passed" as const, durationMs: 10, actual: "ok" }]
  const passReview = { valid: true, verdict: "pass" as const, provider: "codex" as const, readOnly: true as const, summary: "ok", blockers: [], durationMs: 10, completedAt: "2026-11-30T00:00:00.000Z" }

  assert.equal(canEnterInstallGate({ checks: passCheck, review: passReview, blockers: [] }).allowed, true)
  assert.equal(canEnterInstallGate({ checks: passCheck, review: { ...passReview, valid: false, verdict: "invalid" }, blockers: [] }).allowed, false)
  assert.equal(canEnterInstallGate({ checks: [{ ...passCheck[0]!, status: "failed" }], review: passReview, blockers: [] }).allowed, false)
  assert.equal(canEnterInstallGate({
    checks: passCheck,
    review: passReview,
    blockers: [{ id: "b1", source: "review", severity: "blocking", title: "bug", detail: "detail" }],
  }).allowed, false)
})

test("buildAutomationDispatchBrief explicitly specifies requirements, acceptance criteria, allowed/forbidden operations, and blockers", () => {
  const brief = buildAutomationDispatchBrief({
    requirements: "Add automation onboarding",
    acceptanceCriteria: ["Shows actual project defaults", "Saves per workspace"],
    allowedOperations: ["Edit deskfleet-sa files", "Run unit tests"],
    forbiddenOperations: ["Do not commit or push", "Do not touch EasyChat"],
    constraintsSummary: ["只测不装"],
    isFixRound: true,
    round: 1,
    maxFixRounds: 3,
    candidateSnapshotId: "snap-r0",
    blockers: [{ id: "B1", source: "review", title: "Missing null check", detail: "Handle empty workspace", file: "a.ts", line: 12 }],
  })
  assert.match(brief, /第 1\/3 轮/)
  assert.match(brief, /本次需求[\s\S]*Add automation onboarding/)
  assert.match(brief, /验收条件[\s\S]*Shows actual project defaults/)
  assert.match(brief, /允许的操作[\s\S]*Edit deskfleet-sa files/)
  assert.match(brief, /禁止的操作[\s\S]*Do not commit or push/)
  assert.match(brief, /优先约束[\s\S]*只测不装/)
  assert.match(brief, /B1 \(a\.ts:12\): Missing null check/)
})
