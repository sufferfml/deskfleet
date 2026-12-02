#!/usr/bin/env node
// Standalone & DeskFleet SA-callable Mac acceptance entry point for deskfleet-sa.
// Reuses existing repository checks + desktop build, runs real isolated Electron window verification,
// enforces target authorization & device checks for external Mac SA self-update, separates
// build / install / launch / functional tracks, retains evidence, and cleans up temporary profiles.

import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { runMacWindowVerification, type MacWindowCriterion } from "./acceptance/mac-window-check.ts"
import { assertSupportedSaChannel, currentMacIdentity, matchesTargetMac, runMacSaUpdate, SA_CHANNEL_SPECS, type SaUpdateChannel } from "./mac-sa-updater.ts"

const ROOT_DIR = resolve(import.meta.dirname, "..")
const DEFAULTS_PATH = resolve(import.meta.dirname, "acceptance", "automation-defaults.json")

interface DefaultsManifest {
  schemaVersion: string
  skill: string
  project: string
  description: string
  commands: {
    accept: string
    acceptNonInteractive: string
    automation: string
    updater: string
    checks: string[]
    build: string
  }
  defaults: {
    maxFixRounds: number
    minFixRounds: number
    maxFixRoundsLimit: number
    reviewProvider: string
    reviewReadOnly: boolean
    allowSelfUpdateInstall: boolean
    targetChannel: SaUpdateChannel
    targetAppPath: string
    targetBundleId: string
    allowOnlineDeploy: boolean
    allowRealProviderCalls: boolean
    autoCommitOrPush: boolean
    evidenceDir: string
  }
  workspaceSettingsPath: string
  onboardingChoices: { id: "use_defaults" | "customize" | "defer"; label: string; description: string }[]
}

interface CliOptions {
  help: boolean
  json: boolean
  nonInteractive: boolean
  automation: boolean
  showConfig: boolean
  reconfigureAutomation: boolean
  automationAction?: "use_defaults" | "customize" | "defer"
  skipChecks: boolean
  skipBuild: boolean
  skipWindow: boolean
  maxFixRounds?: number
  targetChannel?: SaUpdateChannel
  targetDevice?: string
  targetAppPath?: string
  selfUpdateApp?: string
  allowSelfUpdateInstall?: boolean
  evidenceDir?: string
  settingsFile?: string
  ticketAuthJson?: string
  criteriaArgs: string[]
  criteriaFile?: string
  criteriaJson?: string
}

function validateRounds(value: unknown): number {
  const num = typeof value === "string" && value.trim() !== "" ? Number(value) : value
  if (typeof num !== "number" || !Number.isInteger(num) || num < 0 || num > 5) {
    throw new Error(`maxFixRounds must be an integer in 0..5 (got ${String(value)})`)
  }
  return num
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    json: false,
    nonInteractive: false,
    automation: false,
    showConfig: false,
    reconfigureAutomation: false,
    skipChecks: false,
    skipBuild: false,
    skipWindow: false,
    criteriaArgs: [],
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    const eq = token.indexOf("=")
    const flag = eq >= 0 ? token.slice(0, eq) : token
    const val = () => (eq >= 0 ? token.slice(eq + 1) : argv[++i]!)
    switch (flag) {
      case "-h": case "--help": opts.help = true; break
      case "--json": opts.json = true; break
      case "--non-interactive": opts.nonInteractive = true; break
      case "--automation": opts.automation = true; break
      case "--show-config": opts.showConfig = true; break
      case "--reconfigure-automation": opts.reconfigureAutomation = true; break
      case "--automation-action": case "--automation-choice": opts.automationAction = val() as CliOptions["automationAction"]; break
      case "--skip-checks": opts.skipChecks = true; break
      case "--skip-build": opts.skipBuild = true; break
      case "--skip-window": opts.skipWindow = true; break
      case "--max-fix-rounds": opts.maxFixRounds = validateRounds(val()); break
      case "--target-channel": opts.targetChannel = assertSupportedSaChannel(val()); break
      case "--target-device": opts.targetDevice = val(); break
      case "--target-app": opts.targetAppPath = val(); break
      case "--self-update-app": opts.selfUpdateApp = val(); break
      case "--allow-self-update-install": opts.allowSelfUpdateInstall = true; break
      case "--evidence-dir": opts.evidenceDir = val(); break
      case "--settings-file": opts.settingsFile = val(); break
      case "--ticket-auth-json": opts.ticketAuthJson = val(); break
      case "--criterion": opts.criteriaArgs.push(val()); break
      case "--criteria-file": opts.criteriaFile = val(); break
      case "--criteria-json": opts.criteriaJson = val(); break
      default: throw new Error(`Unknown option: ${token}`)
    }
  }
  return opts
}

function loadDefaults(): DefaultsManifest {
  return JSON.parse(readFileSync(DEFAULTS_PATH, "utf8")) as DefaultsManifest
}

function captureCandidateVersion() {
  const safeGit = (args: string[], env?: NodeJS.ProcessEnv) => {
    try {
      return execFileSync("git", args, { cwd: ROOT_DIR, env: env ?? process.env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    } catch {
      return ""
    }
  }
  const commit = safeGit(["rev-parse", "HEAD"]) || "unknown"
  const shortCommit = safeGit(["rev-parse", "--short", "HEAD"]) || "unknown"
  const branch = safeGit(["branch", "--show-current"]) || "detached"
  const dirty = Boolean(safeGit(["status", "--porcelain"]))
  let treeDigest = ""
  const tempIdx = mkdtempSync(join(tmpdir(), "deskfleet-accept-idx-"))
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(tempIdx, "index") }
    safeGit(["read-tree", commit], env)
    safeGit(["add", "--all", "--", "."], env)
    treeDigest = safeGit(["write-tree"], env)
  } finally {
    rmSync(tempIdx, { recursive: true, force: true })
  }
  return {
    commit,
    shortCommit,
    branch,
    dirty,
    treeDigest: treeDigest || "unknown",
    releaseId: dirty ? `${shortCommit}-dirty-${treeDigest.slice(0, 8)}` : shortCommit,
  }
}

function parseCriteria(cli: CliOptions): MacWindowCriterion[] {
  const raw: unknown[] = [...cli.criteriaArgs]
  if (cli.criteriaJson) {
    const parsed = JSON.parse(cli.criteriaJson)
    if (Array.isArray(parsed)) raw.push(...parsed)
    else raw.push(parsed)
  }
  if (cli.criteriaFile) {
    const content = readFileSync(cli.criteriaFile, "utf8").trim()
    if (content.startsWith("[") || content.startsWith("{")) {
      const parsed = JSON.parse(content)
      if (Array.isArray(parsed)) raw.push(...parsed)
      else raw.push(parsed)
    } else {
      for (const line of content.split(/\r?\n/u)) {
        const cleaned = line.replace(/^\s*[-*\d.)]+\s*/u, "").trim()
        if (cleaned) raw.push(cleaned)
      }
    }
  }
  return raw.flatMap((item, idx) => {
    if (typeof item === "string") {
      const trimmed = item.trim()
      if (!trimmed) return []
      if (trimmed.startsWith("{")) {
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>
          return normalizeCriterionObj(obj, idx)
        } catch { /* plain text */ }
      }
      return [{ id: `criterion-${idx + 1}`, kind: "text" as const, description: trimmed }]
    }
    if (item && typeof item === "object") return normalizeCriterionObj(item as Record<string, unknown>, idx)
    return []
  })
}

function normalizeCriterionObj(obj: Record<string, unknown>, idx: number): MacWindowCriterion[] {
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `criterion-${idx + 1}`
  const description = typeof obj.description === "string" && obj.description.trim()
    ? obj.description.trim()
    : (typeof obj.text === "string" && obj.text.trim() ? obj.text.trim() : id)
  if (typeof obj.check === "string" && obj.check.trim()) {
    return [{ id, kind: "check", description, check: obj.check.trim() }]
  }
  if (typeof obj.contains === "string" || typeof obj.notContains === "string") {
    return [{
      id,
      kind: "dom",
      description,
      ...(typeof obj.contains === "string" ? { contains: obj.contains } : {}),
      ...(typeof obj.notContains === "string" ? { notContains: obj.notContains } : {}),
    }]
  }
  return [{ id, kind: "text", description }]
}

function runShellStep(command: string, env: NodeJS.ProcessEnv): Promise<{ ok: boolean; exitCode: number; durationMs: number; output: string }> {
  return new Promise(resolveRun => {
    const startedAt = Date.now()
    const child = spawn("/bin/zsh", ["-c", command], { cwd: ROOT_DIR, env, stdio: ["ignore", "pipe", "pipe"] })
    const chunks: string[] = []
    child.stdout.on("data", chunk => chunks.push(chunk.toString("utf8")))
    child.stderr.on("data", chunk => chunks.push(chunk.toString("utf8")))
    child.on("close", code => resolveRun({ ok: code === 0, exitCode: code ?? 1, durationMs: Date.now() - startedAt, output: chunks.join("") }))
  })
}

function buildToolchainEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  const localToolchainRoot = existsSync(join(ROOT_DIR, "toolchain"))
    ? join(ROOT_DIR, "toolchain")
    : "/Users/morrow/coding/deskfleet-sa/toolchain"
  const localToolchainBin = join(localToolchainRoot, "bin")
  const miseShims = join(process.env.HOME ?? "", ".local", "share", "mise", "shims")
  const prependPaths: string[] = []
  if (existsSync(miseShims) && !(env.PATH ?? "").split(":").includes(miseShims)) {
    prependPaths.push(miseShims)
  }
  if (existsSync(localToolchainBin) && !(env.PATH ?? "").split(":").includes(localToolchainBin)) {
    prependPaths.push(localToolchainBin)
  }
  if (prependPaths.length) {
    env.PATH = `${prependPaths.join(":")}:${env.PATH ?? ""}:/opt/homebrew/bin`
  }
  if (existsSync(join(localToolchainRoot, "mise-cache")) && !env.MISE_CACHE_DIR) {
    env.MISE_CACHE_DIR = join(localToolchainRoot, "mise-cache")
  }
  if (existsSync(join(localToolchainRoot, "cargo")) && !env.CARGO_HOME) {
    env.CARGO_HOME = join(localToolchainRoot, "cargo")
  }
  if (!env.MISE_TRUSTED_CONFIG_PATHS) {
    env.MISE_TRUSTED_CONFIG_PATHS = ROOT_DIR
  }
  env.DESKFLEET_SA_AUTOMATION_SKILL_PATH = resolve(ROOT_DIR, "skills", "automation", "SKILL.md")
  return env
}

function saveSettings(settingsPath: string, defaults: DefaultsManifest, action: "use_defaults" | "customize" | "defer", cli: CliOptions) {
  const payload = {
    schemaVersion: defaults.schemaVersion,
    skill: defaults.skill,
    project: defaults.project,
    enabled: action !== "defer",
    choice: action,
    updatedAt: new Date().toISOString(),
    config: {
      ...defaults.defaults,
      ...(action === "customize" && cli.maxFixRounds !== undefined ? { maxFixRounds: cli.maxFixRounds } : {}),
      ...(action === "customize" && cli.targetChannel ? { targetChannel: cli.targetChannel } : {}),
      ...(action === "customize" && cli.targetDevice ? { targetDevice: cli.targetDevice } : {}),
      ...(action === "customize" && cli.targetAppPath ? { targetAppPath: cli.targetAppPath } : {}),
      ...(action === "customize" && cli.evidenceDir ? { evidenceDir: cli.evidenceDir } : {}),
      allowSelfUpdateInstall: action === "customize" ? Boolean(cli.allowSelfUpdateInstall) : false,
      allowOnlineDeploy: false,
      allowRealProviderCalls: false,
      autoCommitOrPush: false,
    },
  }
  mkdirSync(dirname(settingsPath), { recursive: true })
  writeFileSync(settingsPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
  return payload
}

async function interactiveOnboard(defaults: DefaultsManifest, settingsPath: string, cli: CliOptions) {
  console.log(`[${defaults.project} · automation 首次配置]`)
  console.log(`检查命令: ${defaults.commands.checks.join(" && ")}`)
  console.log(`构建命令: ${defaults.commands.build}`)
  console.log(`修复轮数上限: ${defaults.defaults.maxFixRounds} (0–5)`)
  console.log(`真实覆盖安装: 默认关闭 (channel=${defaults.defaults.targetChannel})`)
  defaults.onboardingChoices.forEach((choice, idx) => console.log(`  ${idx + 1}. ${choice.label} (${choice.id}) — ${choice.description}`))
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const ans = (await rl.question("选择 [1=使用默认值 / 2=修改参数 / 3=暂不开启] (默认 1): ")).trim()
    if (!ans || ans === "1" || ans === "use_defaults" || ans === "使用默认值") return saveSettings(settingsPath, defaults, "use_defaults", cli)
    if (ans === "3" || ans === "defer" || ans === "暂不开启") return saveSettings(settingsPath, defaults, "defer", cli)
    const roundsRaw = (await rl.question(`修复轮数上限 (0-5, 默认 ${defaults.defaults.maxFixRounds}): `)).trim()
    const channelRaw = (await rl.question(`目标渠道 (仅支持 stable, 默认 ${defaults.defaults.targetChannel}): `)).trim()
    const deviceRaw = (await rl.question("目标设备主机名 (留空表示不限制): ")).trim()
    const installRaw = (await rl.question("是否授权真实覆盖安装? [y/N] (默认 N): ")).trim().toLowerCase()
    cli.maxFixRounds = roundsRaw ? validateRounds(roundsRaw) : defaults.defaults.maxFixRounds
    if (channelRaw) cli.targetChannel = assertSupportedSaChannel(channelRaw)
    if (deviceRaw) cli.targetDevice = deviceRaw
    cli.allowSelfUpdateInstall = installRaw === "y" || installRaw === "yes"
    return saveSettings(settingsPath, defaults, "customize", cli)
  } finally {
    rl.close()
  }
}

function buildSummaryMarkdown(report: Record<string, unknown>): string {
  const tracks = report.tracks as Record<string, { status: string; summary: string }>
  const assertions = report.assertions as { id: string; expected: string; actual: string; status: string }[]
  const pendingItems = report.pendingItems as { id: string; category: string; reason: string }[]
  const evidence = report.evidence as { dir: string; files: string[] }
  const candidate = report.candidate as { releaseId: string; branch: string; commit: string; treeDigest: string }
  return [
    `# DeskFleet SA Mac 验收报告`,
    ``,
    `- Run ID: \`${String(report.runId)}\``,
    `- 总结: **${String(report.status)}**`,
    `- 候选版本: \`${candidate.releaseId}\` (branch=\`${candidate.branch}\`, commit=\`${candidate.commit}\`, tree=\`${candidate.treeDigest}\`)`,
    `- 证据目录: \`${evidence.dir}\``,
    ``,
    `## 分项结果（构建 / 安装 / 启动 / 功能）`,
    ``,
    `| 环节 | 状态 | 说明 |`,
    `| --- | --- | --- |`,
    `| build（构建） | ${tracks.build!.status} | ${tracks.build!.summary} |`,
    `| install（安装） | ${tracks.install!.status} | ${tracks.install!.summary} |`,
    `| launch（启动） | ${tracks.launch!.status} | ${tracks.launch!.summary} |`,
    `| functional（功能） | ${tracks.functional!.status} | ${tracks.functional!.summary} |`,
    ``,
    `## 实际断言`,
    ``,
    ...(assertions.length
      ? [`| ID | 预期 | 实际 | 状态 |`, `| --- | --- | --- | --- |`, ...assertions.map(a => `| ${a.id} | ${a.expected} | ${a.actual} | ${a.status} |`)]
      : [`无运行断言。`]),
    ``,
    `## 待验项`,
    ``,
    ...(pendingItems.length ? pendingItems.map(p => `- **[${p.category}] ${p.id}**: ${p.reason}`) : [`无。`]),
    ``,
    `## 证据文件`,
    ``,
    ...evidence.files.map(f => `- \`${f}\``),
    ``,
  ].join("\n")
}

async function main() {
  const cli = parseArgs(process.argv.slice(2))
  if (cli.help) {
    console.log(`DeskFleet SA Standalone Mac Acceptance Runner

Usage:
  node scripts/accept-mac.ts [options]
  mise run accept:mac -- [options]

Options:
  --non-interactive              Never prompt on TTY
  --json                         Print machine-readable JSON report to stdout
  --automation                   Enable workspace onboarding / saved settings check
  --show-config                  Print project defaults & workspace config and exit
  --reconfigure-automation       Force re-onboarding
  --automation-action <choice>   use_defaults | customize | defer
  --skip-checks                  Skip repository check commands
  --skip-build                   Skip desktop build step
  --skip-window                  Skip live Mac Electron window check
  --criterion <text|json>        Add requirement criterion (repeatable)
  --criteria-file <path>         Load criteria from JSON or text file
  --criteria-json <json>         Structured criteria JSON array
  --ticket-auth-json <json>      Per-ticket authorization & precedence constraints JSON
  --self-update-app <path.app>   Packaged .app bundle for authorized Mac self-update
  --target-channel <stable>
  --target-device <hostname>
  --target-app <path.app>
  --evidence-dir <dir>`)
    return
  }

  const defaults = loadDefaults()
  const settingsPath = resolve(ROOT_DIR, cli.settingsFile ?? defaults.workspaceSettingsPath)
  let workspaceSettings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown> : null
  const ticketAuth = cli.ticketAuthJson ? JSON.parse(cli.ticketAuthJson) as Record<string, unknown> : {}

  if (cli.showConfig) {
    if (cli.automationAction) workspaceSettings = saveSettings(settingsPath, defaults, cli.automationAction, cli)
    console.log(JSON.stringify({
      schemaVersion: defaults.schemaVersion,
      skill: defaults.skill,
      project: defaults.project,
      settingsPath,
      onboardingRequired: !workspaceSettings,
      onboardingChoices: defaults.onboardingChoices,
      defaults: defaults.defaults,
      commands: defaults.commands,
      workspaceSettings,
      sharedSkillPath: resolve(ROOT_DIR, "skills", "automation", "SKILL.md"),
    }, null, 2))
    return
  }

  if (cli.automation || cli.automationAction || cli.reconfigureAutomation) {
    const needsOnboard = !workspaceSettings || cli.reconfigureAutomation
    if (cli.automationAction) {
      workspaceSettings = saveSettings(settingsPath, defaults, cli.automationAction, cli)
    } else if (needsOnboard) {
      if (cli.nonInteractive || !process.stdin.isTTY) {
        console.log(JSON.stringify({
          status: "onboarding_required",
          skill: defaults.skill,
          project: defaults.project,
          settingsPath,
          defaults: defaults.defaults,
          commands: defaults.commands,
          choices: defaults.onboardingChoices,
        }, null, 2))
        process.exitCode = 2
        return
      }
      workspaceSettings = await interactiveOnboard(defaults, settingsPath, cli)
    }
    if (workspaceSettings && workspaceSettings.enabled === false) {
      const deferred = { status: "deferred", project: defaults.project, settingsPath, message: "本工作区已选择「暂不开启」automation。" }
      console.log(cli.json ? JSON.stringify(deferred, null, 2) : deferred.message)
      return
    }
  }

  const savedCfg = (workspaceSettings?.config && typeof workspaceSettings.config === "object" ? workspaceSettings.config : {}) as Record<string, unknown>
  const readOnly = Boolean(ticketAuth.readOnly)
  const testOnlyNoInstall = Boolean(readOnly || ticketAuth.testOnlyNoInstall)
  const rawChannel = cli.targetChannel
    ?? (typeof ticketAuth.targetChannel === "string" ? ticketAuth.targetChannel : undefined)
    ?? (typeof savedCfg.targetChannel === "string" ? savedCfg.targetChannel : defaults.defaults.targetChannel)
  const targetChannel = assertSupportedSaChannel(rawChannel)
  const targetDevice = cli.targetDevice
    ?? (typeof ticketAuth.targetDevice === "string" ? ticketAuth.targetDevice : undefined)
    ?? (typeof savedCfg.targetDevice === "string" ? savedCfg.targetDevice : undefined)
  const targetAppPath = cli.targetAppPath
    ?? (typeof ticketAuth.targetAppPath === "string" ? ticketAuth.targetAppPath : undefined)
    ?? (typeof savedCfg.targetAppPath === "string" ? savedCfg.targetAppPath : SA_CHANNEL_SPECS[targetChannel].defaultAppPath)
  const allowSelfUpdateInstall = !testOnlyNoInstall && !readOnly && (
    ticketAuth.allowSelfUpdateInstall === true
    || (ticketAuth.allowSelfUpdateInstall === undefined && (cli.allowSelfUpdateInstall === true || savedCfg.allowSelfUpdateInstall === true))
  )

  const candidate = captureCandidateVersion()
  const runId = `mac-accept-${new Date().toISOString().replace(/[:.]/gu, "-")}-${candidate.shortCommit}`
  const evidenceBase = resolve(ROOT_DIR, cli.evidenceDir ?? (typeof savedCfg.evidenceDir === "string" ? savedCfg.evidenceDir : defaults.defaults.evidenceDir))
  const evidenceDir = join(evidenceBase, runId)
  mkdirSync(evidenceDir, { recursive: true })
  const env = buildToolchainEnv()
  const criteria = parseCriteria(cli)

  const checkResults: { id: string; command: string; status: string; durationMs: number; actual: string; logPath?: string }[] = []
  const assertions: { id: string; expected: string; actual: string; status: string }[] = []
  const pendingItems: { id: string; category: string; reason: string }[] = []
  const evidenceFiles: string[] = []

  const tracks = {
    build: { status: "skipped", summary: "Not run yet" } as { status: string; summary: string; reasonCode?: string; details?: Record<string, unknown> },
    install: { status: "pending_verification", summary: "Pending verification" } as { status: string; summary: string; reasonCode?: string; details?: Record<string, unknown> },
    launch: { status: "pending_verification", summary: "Pending verification" } as { status: string; summary: string; reasonCode?: string; details?: Record<string, unknown> },
    functional: { status: "pending_verification", summary: "Pending verification" } as { status: string; summary: string; reasonCode?: string; details?: Record<string, unknown> },
  }

  let failed = false

  // 1. Reuse existing repository checks.
  if (!cli.skipChecks) {
    for (const [idx, cmd] of defaults.commands.checks.entries()) {
      const res = await runShellStep(cmd, env)
      const logPath = join(evidenceDir, `check-${idx + 1}.log`)
      writeFileSync(logPath, res.output, "utf8")
      evidenceFiles.push(logPath)
      checkResults.push({
        id: `check-${idx + 1}`,
        command: cmd,
        status: res.ok ? "passed" : "failed",
        durationMs: res.durationMs,
        actual: res.ok ? "Exited 0" : `Exited ${res.exitCode}`,
        logPath,
      })
      if (!res.ok) {
        failed = true
        break
      }
    }
  }

  // 2. Build track (reuse existing desktop build).
  if (!failed) {
    if (cli.skipBuild) {
      tracks.build = { status: "skipped", summary: "Skipped via --skip-build" }
    } else {
      const buildRes = await runShellStep(defaults.commands.build, env)
      const logPath = join(evidenceDir, "desktop-build.log")
      writeFileSync(logPath, buildRes.output, "utf8")
      evidenceFiles.push(logPath)
      tracks.build = {
        status: buildRes.ok ? "passed" : "failed",
        summary: buildRes.ok ? `desktop build passed (${buildRes.durationMs}ms)` : `desktop build failed (exit ${buildRes.exitCode})`,
      }
      if (!buildRes.ok) failed = true
    }
  } else {
    tracks.build = { status: "skipped", summary: "Skipped because prerequisite checks failed" }
  }

  // 3. Target device & Install track (strictly gated by authorization & device).
  const mac = currentMacIdentity()
  const deviceMatched = matchesTargetMac(targetDevice, mac)
  if (!deviceMatched) {
    tracks.install = { status: "pending_verification", reasonCode: "missing_device", summary: `Target Mac "${targetDevice}" does not match current host "${mac.hostname}"` }
    tracks.launch = { status: "pending_verification", reasonCode: "missing_device", summary: "Target Mac mismatch" }
    tracks.functional = { status: "pending_verification", reasonCode: "missing_device", summary: "Target Mac mismatch" }
    pendingItems.push({ id: "target_device_mismatch", category: "missing_device", reason: `指定目标设备 ${targetDevice} 与当前主机 ${mac.hostname} 不一致，已保留待验状态。` })
  } else if (!failed) {
    if (testOnlyNoInstall) {
      tracks.install = { status: "pending_verification", reasonCode: "test_only_no_install", summary: "Skipped real replacement (test-only / no-install constraint active)" }
      pendingItems.push({ id: "real_install", category: "missing_authorization", reason: "本次约束为只测不装（testOnlyNoInstall=true），未覆盖真实安装路径。" })
    } else if (!allowSelfUpdateInstall) {
      tracks.install = { status: "pending_verification", reasonCode: "missing_authorization", summary: `Real replacement of ${targetAppPath} (${targetChannel}) awaits explicit target authorization` }
      pendingItems.push({ id: "real_install", category: "missing_authorization", reason: `未授予 ${targetAppPath}（${targetChannel}）真实覆盖安装授权，已保留待验状态。` })
    } else if (!cli.selfUpdateApp) {
      tracks.install = { status: "pending_verification", reasonCode: "missing_packaged_bundle", summary: "Authorized, but no packaged signed --self-update-app .app bundle was supplied" }
      pendingItems.push({ id: "packaged_bundle", category: "environment", reason: "已授权安装，但未提供打包签名后的 --self-update-app 候选 .app 包，真实覆盖安装保留待验。" })
    } else {
      const updateResult = await runMacSaUpdate({
        candidateAppPath: cli.selfUpdateApp,
        targetAppPath,
        channel: targetChannel,
        authorized: true,
        targetDevice,
        expectedTeamId: SA_CHANNEL_SPECS[targetChannel].defaultTeamId,
      })
      const updaterLog = join(evidenceDir, "mac-updater-report.json")
      writeFileSync(updaterLog, `${JSON.stringify(updateResult, null, 2)}\n`, "utf8")
      evidenceFiles.push(updaterLog)
      tracks.install = { status: updateResult.installStatus, summary: updateResult.summary, ...(updateResult.reasonCode ? { reasonCode: updateResult.reasonCode } : {}) }
      if (updateResult.status !== "passed") failed = true
    }

    // 4. Launch & Functional tracks (real isolated Mac Electron window verification).
    if (!failed && !cli.skipWindow && process.platform === "darwin") {
      const windowRes = await runMacWindowVerification({ rootDir: ROOT_DIR, evidenceDir, criteria })
      tracks.launch = { status: windowRes.launchStatus, summary: windowRes.launchSummary }
      tracks.functional = { status: windowRes.functionalStatus, summary: windowRes.functionalSummary }
      assertions.push(...windowRes.assertions, ...windowRes.criteriaResults)
      pendingItems.push(...windowRes.pendingItems)
      evidenceFiles.push(...windowRes.evidenceFiles)
      if (windowRes.launchStatus === "failed" || windowRes.functionalStatus === "failed") failed = true
    } else if (cli.skipWindow) {
      tracks.launch = { status: "skipped", summary: "Skipped via --skip-window" }
      tracks.functional = { status: "skipped", summary: "Skipped via --skip-window" }
    } else if (process.platform !== "darwin") {
      tracks.launch = { status: "pending_verification", reasonCode: "missing_device", summary: "Mac window check requires macOS" }
      tracks.functional = { status: "pending_verification", reasonCode: "missing_device", summary: "Mac window check requires macOS" }
      pendingItems.push({ id: "mac_window", category: "missing_device", reason: "非 macOS 环境，无法执行真实 Mac 窗口验收。" })
    }
  }

  const overallStatus = failed
    ? "failed"
    : (tracks.launch.status === "passed" && tracks.functional.status === "passed")
      ? "passed"
      : "pending_verification"

  const reportPath = join(evidenceDir, "report.json")
  const summaryPath = join(evidenceDir, "summary.md")
  evidenceFiles.push(reportPath, summaryPath)

  const report = {
    schemaVersion: "1.0",
    runId,
    status: overallStatus,
    timestamp: new Date().toISOString(),
    candidateVersion: candidate.releaseId,
    candidate,
    host: mac,
    policy: {
      readOnly,
      testOnlyNoInstall,
      allowSelfUpdateInstall,
      targetChannel,
      targetDevice: targetDevice ?? null,
      targetAppPath,
    },
    checks: checkResults,
    tracks,
    assertions,
    pendingItems,
    evidence: {
      dir: evidenceDir,
      files: evidenceFiles,
      reportPath,
      summaryPath,
    },
  }

  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  writeFileSync(summaryPath, buildSummaryMarkdown(report), "utf8")

  if (cli.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(readFileSync(summaryPath, "utf8"))
  }
  if (overallStatus === "failed") process.exitCode = 1
}

if (import.meta.main) {
  await main()
}
