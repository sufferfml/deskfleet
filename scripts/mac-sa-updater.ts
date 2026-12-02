#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

export type SaUpdateChannel = "stable"

export interface SaChannelSpec {
  channel: SaUpdateChannel
  bundleId: string
  executableName: string
  displayNames: readonly string[]
  defaultAppPath: string
  userDataDirName: string
  defaultTeamId?: string
}

export const SA_CHANNEL_SPECS: Record<SaUpdateChannel, SaChannelSpec> = {
  stable: {
    channel: "stable",
    bundleId: "io.github.yet-another-ai.deskfleet.workspace-agent",
    executableName: "deskfleet-workspace-agent",
    displayNames: ["DeskFleet SA", "DeskFleet Workspace Agent"],
    defaultAppPath: "/Applications/DeskFleet SA.app",
    userDataDirName: "DeskFleet Workspace Agent",
    defaultTeamId: "F4JU7KUCD5",
  },
}

const OFFICIAL_BUNDLE_ID = "io.github.yet-another-ai.deskfleet"
const RETIRED_PREVIEW_BUNDLE_ID = "io.github.yet-another-ai.deskfleet.workspace-agent.preview"

export function assertSupportedSaChannel(channel: string): SaUpdateChannel {
  if (channel === "stable") return "stable"
  if (channel === "preview") {
    throw new Error("The macOS SA Preview channel has been retired; use the stable DeskFleet SA channel.")
  }
  throw new Error(`Unsupported DeskFleet SA update channel "${channel}"; only "stable" is supported.`)
}

export interface VerifiedBundleInfo {
  appPath: string
  bundleId: string
  executableName: string
  displayName: string
  version: string
  sourceRevision?: string
  sourceDigest?: string
  cdhash: string
  teamIdentifier?: string
}

export interface MacSaUpdateOptions {
  candidateAppPath: string
  targetAppPath: string
  channel: SaUpdateChannel
  authorized: boolean
  targetDevice?: string
  expectedTeamId?: string
  expectedSourceRevision?: string
  expectedSourceDigest?: string
  backupDir?: string
  quitTimeoutMs?: number
  healthGraceMs?: number
  /** Launch mode: "open" uses macOS /usr/bin/open; "direct" launches Contents/MacOS/<exec> directly (for isolated testing). */
  launchMode?: "open" | "direct"
  /** Optional custom command to validate post-launch health (exit 0 = healthy). */
  healthCommand?: string
  /** Optional callback for programmatic tests. */
  healthCheck?: (context: { appPath: string; executablePath: string; pid?: number }) => Promise<{ healthy: boolean; detail: string }>
  /** Optional custom signal/process inspector for deterministic testing. */
  inspectProcesses?: (targetAppPath: string) => { pid: number; command: string }[]
}

export interface MacSaUpdateResult {
  status: "passed" | "failed" | "rolled_back" | "pending_verification"
  reasonCode?: string
  summary: string
  channel: SaUpdateChannel
  targetDevice: { expected?: string; actualHost: string; localHostName?: string; matched: boolean }
  targetAppPath: string
  candidate?: VerifiedBundleInfo
  previous?: VerifiedBundleInfo
  backupPath?: string
  installStatus: "passed" | "failed" | "rolled_back" | "pending_verification"
  launchStatus: "passed" | "failed" | "pending_verification"
  launchedPid?: number
  healthDetail?: string
  rollback?: {
    performed: boolean
    restored: boolean
    backupPath?: string
    relaunchPid?: number
    reason: string
  }
  steps: { step: string; status: "passed" | "failed" | "skipped" | "pending_verification"; detail: string }[]
}

export function currentMacIdentity(): { hostname: string; localHostName?: string } {
  const host = hostname()
  let localHostName: string | undefined
  if (process.platform === "darwin") {
    try {
      localHostName = execFileSync("/usr/sbin/scutil", ["--get", "LocalHostName"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined
    } catch {
      localHostName = undefined
    }
  }
  return { hostname: host, ...(localHostName ? { localHostName } : {}) }
}

export function matchesTargetMac(expected: string | undefined, actual = currentMacIdentity()): boolean {
  if (!expected?.trim()) return true
  const want = expected.trim().toLowerCase()
  const candidates = [
    actual.hostname.toLowerCase(),
    actual.hostname.toLowerCase().replace(/\.local$/u, ""),
    ...(actual.localHostName ? [actual.localHostName.toLowerCase(), `${actual.localHostName.toLowerCase()}.local`] : []),
  ]
  return candidates.includes(want)
}

function readInfoPlist(appPath: string): Record<string, unknown> {
  const plistPath = join(appPath, "Contents", "Info.plist")
  if (!existsSync(plistPath)) throw new Error(`Missing Info.plist at ${plistPath}`)
  const json = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  return JSON.parse(json) as Record<string, unknown>
}

export function verifyMacBundle(params: {
  appPath: string
  channel: SaUpdateChannel
  expectedTeamId?: string
  expectedSourceRevision?: string
  expectedSourceDigest?: string
}): VerifiedBundleInfo {
  const resolvedPath = resolve(params.appPath)
  if (!existsSync(resolvedPath)) throw new Error(`App bundle does not exist: ${resolvedPath}`)
  if (lstatSync(resolvedPath).isSymbolicLink()) throw new Error(`Refusing symlink app bundle path: ${resolvedPath}`)
  if (!statSync(resolvedPath).isDirectory()) throw new Error(`App bundle path is not a directory: ${resolvedPath}`)

  const channel = assertSupportedSaChannel(params.channel)
  const spec = SA_CHANNEL_SPECS[channel]
  const plist = readInfoPlist(resolvedPath)
  const bundleId = String(plist.CFBundleIdentifier ?? "")
  const executableName = String(plist.CFBundleExecutable ?? "")
  const displayName = String(plist.CFBundleDisplayName ?? plist.CFBundleName ?? "")
  const version = String(plist.CFBundleShortVersionString ?? plist.CFBundleVersion ?? "")
  const sourceRevision = typeof plist.DeskFleetSourceRevision === "string" ? plist.DeskFleetSourceRevision : undefined
  const sourceDigest = typeof plist.DeskFleetSourceDigest === "string" ? plist.DeskFleetSourceDigest : undefined

  if (bundleId === OFFICIAL_BUNDLE_ID) {
    throw new Error(`Refusing to operate on official DeskFleet bundle (${bundleId}); updater is restricted to personal DeskFleet SA editions.`)
  }
  if (bundleId === RETIRED_PREVIEW_BUNDLE_ID) {
    throw new Error(`Refusing to operate on retired macOS SA Preview bundle (${bundleId}); use the stable DeskFleet SA bundle.`)
  }
  if (bundleId !== spec.bundleId) {
    throw new Error(`Bundle ID mismatch for channel=${params.channel}: expected ${spec.bundleId}, got ${bundleId || "(empty)"}`)
  }
  if (executableName !== spec.executableName) {
    throw new Error(`Executable mismatch for channel=${params.channel}: expected ${spec.executableName}, got ${executableName || "(empty)"}`)
  }
  if (displayName && !spec.displayNames.includes(displayName)) {
    throw new Error(`Display name "${displayName}" does not match personal SA edition (${spec.displayNames.join(" / ")})`)
  }
  if (params.expectedSourceRevision && sourceRevision !== params.expectedSourceRevision) {
    throw new Error(`DeskFleetSourceRevision mismatch: expected ${params.expectedSourceRevision}, got ${sourceRevision ?? "(missing)"}`)
  }
  if (params.expectedSourceDigest && sourceDigest !== params.expectedSourceDigest) {
    throw new Error(`DeskFleetSourceDigest mismatch: expected ${params.expectedSourceDigest}, got ${sourceDigest ?? "(missing)"}`)
  }

  const execPath = join(resolvedPath, "Contents", "MacOS", executableName)
  if (!existsSync(execPath)) throw new Error(`Bundle executable missing: ${execPath}`)

  const verifyArgs = ["--verify", "--deep", "--strict"]
  if (params.expectedTeamId) {
    const req = `anchor apple generic and identifier "${spec.bundleId}" and certificate leaf[subject.OU] = "${params.expectedTeamId}"`
    verifyArgs.push(`-R=${req}`)
  }
  verifyArgs.push(resolvedPath)
  try {
    execFileSync("/usr/bin/codesign", verifyArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  } catch (error) {
    const detail = error instanceof Error && "stderr" in error ? String((error as { stderr?: string }).stderr ?? error.message) : String(error)
    throw new Error(`codesign verification failed for ${resolvedPath}: ${detail.trim()}`)
  }

  let cdhash = ""
  let teamIdentifier: string | undefined
  try {
    const dv = execFileSync("/usr/bin/codesign", ["-dv", "--verbose=4", resolvedPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    // codesign writes -dv metadata to stderr; capture both via spawnSync fallback if stdout is empty.
    for (const line of dv.split(/\r?\n/u)) {
      if (line.startsWith("CDHash=")) cdhash = line.slice(7).trim()
      if (line.startsWith("TeamIdentifier=")) teamIdentifier = line.slice(15).trim()
    }
  } catch {
    // Handled below via stderr inspection.
  }
  if (!cdhash) {
    const res = execFileSync("/bin/sh", ["-c", `/usr/bin/codesign -dv --verbose=4 ${JSON.stringify(resolvedPath)} 2>&1`], { encoding: "utf8" })
    for (const line of res.split(/\r?\n/u)) {
      if (line.startsWith("CDHash=")) cdhash = line.slice(7).trim()
      if (line.startsWith("TeamIdentifier=")) teamIdentifier = line.slice(15).trim()
    }
  }

  return {
    appPath: resolvedPath,
    bundleId,
    executableName,
    displayName: displayName || spec.displayNames[0]!,
    version,
    ...(sourceRevision ? { sourceRevision } : {}),
    ...(sourceDigest ? { sourceDigest } : {}),
    cdhash,
    ...(teamIdentifier && teamIdentifier !== "not set" ? { teamIdentifier } : {}),
  }
}

export function inspectRunningBundleProcesses(targetAppPath: string): { pid: number; command: string }[] {
  const resolved = resolve(targetAppPath)
  const prefixes = new Set([`${resolved}/Contents/`])
  try {
    prefixes.add(`${realpathSync(resolved)}/Contents/`)
  } catch {
    // Target path may not exist yet on fresh install.
  }
  const out = execFileSync("/bin/ps", ["-axo", "pid=,state=,command="], { encoding: "utf8" })
  const found: { pid: number; command: string }[] = []
  for (const raw of out.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\S+)\s+([\s\S]+)$/u.exec(raw)
    if (!match) continue
    const pid = Number(match[1])
    const state = match[2]!
    const command = match[3]!.trim()
    if (state.startsWith("Z")) continue
    if (pid > 0 && pid !== process.pid && [...prefixes].some(prefix => command.startsWith(prefix))) {
      found.push({ pid, command })
    }
  }
  return found
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const state = execFileSync("/bin/ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    if (!state || state.startsWith("Z")) return false
  } catch {
    return false
  }
  return true
}

function copyBundle(src: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dirname(dest), { recursive: true })
  execFileSync("/usr/bin/ditto", [src, dest], { stdio: ["ignore", "pipe", "pipe"] })
}

async function launchInstalledBundle(appPath: string, executableName: string, mode: "open" | "direct"): Promise<{ pid?: number; alive: () => boolean }> {
  const execPath = join(appPath, "Contents", "MacOS", executableName)
  if (mode === "direct") {
    const child = spawn(execPath, [], { detached: true, stdio: "ignore" })
    let exited = false
    child.once("exit", () => { exited = true })
    child.once("error", () => { exited = true })
    child.unref()
    return {
      pid: child.pid,
      alive: () => !exited && child.exitCode === null && child.signalCode === null && Boolean(child.pid && isPidAlive(child.pid)),
    }
  }
  execFileSync("/usr/bin/open", ["-n", appPath], { stdio: ["ignore", "pipe", "pipe"] })
  await delay(500)
  const procs = inspectRunningBundleProcesses(appPath)
  const main = procs.find(p => p.command.startsWith(execPath))
  const pid = main?.pid ?? procs[0]?.pid
  return {
    pid,
    alive: () => (pid ? isPidAlive(pid) : inspectRunningBundleProcesses(appPath).length > 0),
  }
}

async function stopProcessGracefully(pid: number | undefined, timeoutMs = 8_000): Promise<void> {
  if (!pid || !isPidAlive(pid)) return
  try { process.kill(pid, "SIGTERM") } catch { return }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await delay(150)
  }
  try { process.kill(pid, "SIGKILL") } catch { /* already gone */ }
}

/**
 * External out-of-app Mac updater for DeskFleet SA:
 * Verifies authorization, target Mac, SA personal identity, channel, and signature;
 * creates a verified backup, waits for normal graceful quit, atomically replaces,
 * relaunches from the installed path, runs health checks, and rolls back automatically on failure.
 */
export async function runMacSaUpdate(options: MacSaUpdateOptions): Promise<MacSaUpdateResult> {
  const steps: MacSaUpdateResult["steps"] = []
  const mac = currentMacIdentity()
  const deviceMatched = matchesTargetMac(options.targetDevice, mac)
  const targetAppPath = resolve(options.targetAppPath)
  const candidateAppPath = resolve(options.candidateAppPath)
  const inspectProcs = options.inspectProcesses ?? inspectRunningBundleProcesses

  const baseResult = (): MacSaUpdateResult => ({
    status: "pending_verification",
    summary: "",
    channel: options.channel,
    targetDevice: { expected: options.targetDevice, actualHost: mac.hostname, localHostName: mac.localHostName, matched: deviceMatched },
    targetAppPath,
    installStatus: "pending_verification",
    launchStatus: "pending_verification",
    steps,
  })

  let spec: SaChannelSpec
  try {
    spec = SA_CHANNEL_SPECS[assertSupportedSaChannel(options.channel)]
  } catch (error) {
    const res = baseResult()
    res.status = "failed"
    res.installStatus = "failed"
    res.reasonCode = "retired_channel"
    res.summary = error instanceof Error ? error.message : String(error)
    steps.push({ step: "channel", status: "failed", detail: res.summary })
    return res
  }

  if (process.platform !== "darwin") {
    const res = baseResult()
    res.reasonCode = "unsupported_platform"
    res.summary = `Mac SA updater requires macOS (current platform: ${process.platform}).`
    steps.push({ step: "platform", status: "pending_verification", detail: res.summary })
    return res
  }

  // 1. Explicit target authorization gate.
  if (!options.authorized) {
    const res = baseResult()
    res.reasonCode = "missing_authorization"
    res.summary = `Real replacement of ${targetAppPath} (${options.channel}) requires explicit target authorization.`
    steps.push({ step: "authorization", status: "pending_verification", detail: res.summary })
    return res
  }
  steps.push({ step: "authorization", status: "passed", detail: `Target replacement authorized for ${targetAppPath} (${options.channel})` })

  // 2. Target Mac identity verification.
  if (!deviceMatched) {
    const res = baseResult()
    res.reasonCode = "missing_device"
    res.summary = `Target Mac mismatch: expected "${options.targetDevice}", actual host "${mac.hostname}"${mac.localHostName ? ` (${mac.localHostName})` : ""}.`
    steps.push({ step: "target_device", status: "pending_verification", detail: res.summary })
    return res
  }
  steps.push({ step: "target_device", status: "passed", detail: `Matched Mac ${mac.hostname}${mac.localHostName ? ` (${mac.localHostName})` : ""}` })

  // 3. Verify candidate bundle identity, channel, and signature.
  let candidate: VerifiedBundleInfo
  try {
    candidate = verifyMacBundle({
      appPath: candidateAppPath,
      channel: options.channel,
      expectedTeamId: options.expectedTeamId,
      expectedSourceRevision: options.expectedSourceRevision,
      expectedSourceDigest: options.expectedSourceDigest,
    })
    steps.push({ step: "verify_candidate", status: "passed", detail: `Verified ${candidate.bundleId} v${candidate.version} (cdhash=${candidate.cdhash || "ad-hoc"})` })
  } catch (error) {
    const res = baseResult()
    res.status = "failed"
    res.installStatus = "failed"
    res.reasonCode = "candidate_verification_failed"
    res.summary = error instanceof Error ? error.message : String(error)
    steps.push({ step: "verify_candidate", status: "failed", detail: res.summary })
    return res
  }

  // 4. Verify existing target bundle (if present) matches the SAME SA edition & channel.
  let previous: VerifiedBundleInfo | undefined
  const targetExists = existsSync(targetAppPath) || (() => { try { lstatSync(targetAppPath); return true } catch { return false } })()
  if (targetExists) {
    try {
      previous = verifyMacBundle({
        appPath: targetAppPath,
        channel: options.channel,
        expectedTeamId: options.expectedTeamId,
      })
      steps.push({ step: "verify_target", status: "passed", detail: `Verified existing target ${previous.bundleId} v${previous.version}` })
    } catch (error) {
      const res = baseResult()
      res.status = "failed"
      res.installStatus = "failed"
      res.candidate = candidate
      res.reasonCode = "target_verification_failed"
      res.summary = error instanceof Error ? error.message : String(error)
      steps.push({ step: "verify_target", status: "failed", detail: res.summary })
      return res
    }
  } else {
    steps.push({ step: "verify_target", status: "skipped", detail: `Fresh install: ${targetAppPath} does not exist yet` })
  }

  // 5. Create verified backup BEFORE stopping or touching the existing bundle.
  let backupPath: string | undefined
  if (previous) {
    const backupRoot = options.backupDir ? resolve(options.backupDir) : join(dirname(targetAppPath), ".deskfleet-sa-backups")
    const stamp = new Date().toISOString().replace(/[:.]/gu, "-")
    backupPath = join(backupRoot, `${basename(targetAppPath, ".app")}-backup-${stamp}.app`)
    try {
      copyBundle(targetAppPath, backupPath)
      verifyMacBundle({ appPath: backupPath, channel: options.channel, expectedTeamId: options.expectedTeamId })
      steps.push({ step: "backup", status: "passed", detail: `Created verified backup at ${backupPath}` })
    } catch (error) {
      const res = baseResult()
      res.status = "failed"
      res.installStatus = "failed"
      res.candidate = candidate
      res.previous = previous
      res.reasonCode = "backup_failed"
      res.summary = `Failed to create verified backup: ${error instanceof Error ? error.message : String(error)}`
      steps.push({ step: "backup", status: "failed", detail: res.summary })
      return res
    }
  }

  // 6. Request normal graceful quit and wait until every process inside targetAppPath exits.
  const initialProcs = inspectProcs(targetAppPath)
  const wasRunning = initialProcs.length > 0
  if (wasRunning) {
    const expectedMain = join(targetAppPath, "Contents", "MacOS", spec.executableName)
    let mainPid = initialProcs.find(p => p.command.startsWith(expectedMain))?.pid
    if (!mainPid) {
      const lockPath = join(homedir(), "Library", "Application Support", spec.userDataDirName, "SingletonLock")
      try {
        const linked = readlinkSync(lockPath)
        const parsed = Number(linked.split("-").at(-1))
        if (initialProcs.some(p => p.pid === parsed)) mainPid = parsed
      } catch {
        // Fallback to first matching process inside target bundle.
      }
    }
    const quitTargetPid = mainPid ?? initialProcs[0]!.pid
    try {
      process.kill(quitTargetPid, "SIGTERM")
    } catch {
      // Process may have exited already.
    }
    const deadline = Date.now() + (options.quitTimeoutMs ?? 30_000)
    let remaining = inspectProcs(targetAppPath)
    while (remaining.length > 0 && Date.now() < deadline) {
      await delay(200)
      remaining = inspectProcs(targetAppPath)
    }
    if (remaining.length > 0) {
      const res = baseResult()
      res.status = "failed"
      res.installStatus = "failed"
      res.candidate = candidate
      res.previous = previous
      res.backupPath = backupPath
      res.reasonCode = "graceful_quit_timeout"
      res.summary = `Target app did not exit cleanly within ${options.quitTimeoutMs ?? 30_000}ms (remaining PIDs: ${remaining.map(p => p.pid).join(", ")}); refused hot overwrite.`
      steps.push({ step: "graceful_quit", status: "failed", detail: res.summary })
      return res
    }
    steps.push({ step: "graceful_quit", status: "passed", detail: `Stopped PID ${quitTargetPid} gracefully and confirmed 0 running processes` })
  } else {
    steps.push({ step: "graceful_quit", status: "passed", detail: "No running target processes before replacement" })
  }

  // 7. Stage candidate on the same parent directory and atomically replace target.
  const parentDir = dirname(targetAppPath)
  mkdirSync(parentDir, { recursive: true })
  const stagePath = join(parentDir, `.${basename(targetAppPath)}.stage-${Date.now()}`)
  const displacedPath = join(parentDir, `.${basename(targetAppPath)}.previous-${Date.now()}`)
  let replaced = false
  try {
    copyBundle(candidateAppPath, stagePath)
    verifyMacBundle({
      appPath: stagePath,
      channel: options.channel,
      expectedTeamId: options.expectedTeamId,
      expectedSourceRevision: options.expectedSourceRevision,
      expectedSourceDigest: options.expectedSourceDigest,
    })
    if (inspectProcs(targetAppPath).length > 0) {
      throw new Error("Target app restarted before replacement swap; aborting safely.")
    }
    if (existsSync(targetAppPath)) {
      renameSync(targetAppPath, displacedPath)
    }
    try {
      renameSync(stagePath, targetAppPath)
      replaced = true
    } catch (swapErr) {
      if (existsSync(displacedPath) && !existsSync(targetAppPath)) {
        renameSync(displacedPath, targetAppPath)
      }
      throw swapErr
    }
    verifyMacBundle({
      appPath: targetAppPath,
      channel: options.channel,
      expectedTeamId: options.expectedTeamId,
      expectedSourceRevision: options.expectedSourceRevision,
      expectedSourceDigest: options.expectedSourceDigest,
    })
    steps.push({ step: "replace", status: "passed", detail: `Replaced ${targetAppPath} and re-verified signature & metadata` })
  } catch (error) {
    rmSync(stagePath, { recursive: true, force: true })
    if (replaced && existsSync(displacedPath)) {
      rmSync(targetAppPath, { recursive: true, force: true })
      renameSync(displacedPath, targetAppPath)
    }
    const res = baseResult()
    res.status = "failed"
    res.installStatus = "failed"
    res.candidate = candidate
    res.previous = previous
    res.backupPath = backupPath
    res.reasonCode = "replace_failed"
    res.summary = `Replacement failed: ${error instanceof Error ? error.message : String(error)}`
    steps.push({ step: "replace", status: "failed", detail: res.summary })
    return res
  }

  // 8. Relaunch from the installed path and run health check.
  const launchMode = options.launchMode ?? "open"
  const installedExecPath = join(targetAppPath, "Contents", "MacOS", spec.executableName)
  let launchedPid: number | undefined
  let healthy = false
  let healthDetail = ""

  try {
    const launched = await launchInstalledBundle(targetAppPath, spec.executableName, launchMode)
    launchedPid = launched.pid
    await delay(options.healthGraceMs ?? 1_500)
    if (options.healthCheck) {
      const check = await options.healthCheck({ appPath: targetAppPath, executablePath: installedExecPath, pid: launchedPid })
      healthy = check.healthy
      healthDetail = check.detail
    } else if (options.healthCommand) {
      try {
        execFileSync("/bin/zsh", ["-lc", options.healthCommand], {
          env: { ...process.env, DESKFLEET_SA_APP_PATH: targetAppPath, DESKFLEET_SA_PID: String(launchedPid ?? "") },
          encoding: "utf8",
          timeout: 15_000,
        })
        healthy = true
        healthDetail = `Health command exited 0 (pid=${launchedPid ?? "unknown"})`
      } catch (err) {
        healthy = false
        healthDetail = `Health command failed: ${err instanceof Error ? err.message : String(err)}`
      }
    } else {
      const alive = launched.alive()
      healthy = alive
      healthDetail = alive
        ? `Process alive from ${installedExecPath} (pid=${launchedPid ?? "detected"})`
        : `Installed app process exited prematurely after launch from ${installedExecPath}`
    }
  } catch (error) {
    healthy = false
    healthDetail = `Launch/health check failed: ${error instanceof Error ? error.message : String(error)}`
  }

  if (healthy) {
    rmSync(displacedPath, { recursive: true, force: true })
    steps.push({ step: "relaunch_and_health", status: "passed", detail: healthDetail })
    return {
      status: "passed",
      summary: `Updated ${targetAppPath} (${options.channel}) and verified post-launch health.`,
      channel: options.channel,
      targetDevice: { expected: options.targetDevice, actualHost: mac.hostname, localHostName: mac.localHostName, matched: true },
      targetAppPath,
      candidate,
      previous,
      backupPath,
      installStatus: "passed",
      launchStatus: "passed",
      launchedPid,
      healthDetail,
      steps,
    }
  }

  // 9. Health check failed -> stop unhealthy new instance & roll back to verified backup!
  steps.push({ step: "relaunch_and_health", status: "failed", detail: healthDetail })
  await stopProcessGracefully(launchedPid)
  for (const proc of inspectProcs(targetAppPath)) {
    await stopProcessGracefully(proc.pid)
  }

  let restored = false
  let relaunchPid: number | undefined
  const rollbackSource = existsSync(displacedPath) ? displacedPath : backupPath
  if (rollbackSource && existsSync(rollbackSource)) {
    try {
      const brokenPath = join(parentDir, `.${basename(targetAppPath)}.failed-${Date.now()}`)
      if (existsSync(targetAppPath)) renameSync(targetAppPath, brokenPath)
      if (rollbackSource === displacedPath) {
        renameSync(displacedPath, targetAppPath)
      } else {
        copyBundle(rollbackSource, targetAppPath)
      }
      rmSync(brokenPath, { recursive: true, force: true })
      verifyMacBundle({ appPath: targetAppPath, channel: options.channel, expectedTeamId: options.expectedTeamId })
      restored = true
      if (wasRunning) {
        relaunchPid = (await launchInstalledBundle(targetAppPath, spec.executableName, launchMode)).pid
      }
      steps.push({ step: "rollback", status: "passed", detail: `Restored previous bundle from ${rollbackSource}${relaunchPid ? ` and relaunched PID ${relaunchPid}` : ""}` })
    } catch (rollbackError) {
      steps.push({ step: "rollback", status: "failed", detail: `Rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}` })
    }
  } else {
    rmSync(targetAppPath, { recursive: true, force: true })
    steps.push({ step: "rollback", status: "passed", detail: "Removed failed fresh install (no previous bundle existed)" })
    restored = true
  }

  return {
    status: restored ? "rolled_back" : "failed",
    reasonCode: "health_check_failed",
    summary: `Post-launch health check failed (${healthDetail}); ${restored ? "rolled back to previous verified bundle" : "rollback failed"}.`,
    channel: options.channel,
    targetDevice: { expected: options.targetDevice, actualHost: mac.hostname, localHostName: mac.localHostName, matched: true },
    targetAppPath,
    candidate,
    previous,
    backupPath,
    installStatus: restored ? "rolled_back" : "failed",
    launchStatus: "failed",
    launchedPid,
    healthDetail,
    rollback: {
      performed: true,
      restored,
      backupPath,
      ...(relaunchPid ? { relaunchPid } : {}),
      reason: healthDetail,
    },
    steps,
  }
}

function parseCli(argv: string[]) {
  const opts: Partial<MacSaUpdateOptions> & { json?: boolean; help?: boolean; reportPath?: string } = {
    authorized: false,
    channel: "stable",
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    const eq = token.indexOf("=")
    const flag = eq >= 0 ? token.slice(0, eq) : token
    const nextVal = () => (eq >= 0 ? token.slice(eq + 1) : argv[++i]!)
    switch (flag) {
      case "-h":
      case "--help":
        opts.help = true
        break
      case "--json":
        opts.json = true
        break
      case "--authorized":
        opts.authorized = true
        break
      case "--candidate-app":
        opts.candidateAppPath = nextVal()
        break
      case "--target-app":
        opts.targetAppPath = nextVal()
        break
      case "--channel":
        opts.channel = nextVal() as SaUpdateChannel
        break
      case "--target-device":
        opts.targetDevice = nextVal()
        break
      case "--expected-team-id":
        opts.expectedTeamId = nextVal()
        break
      case "--expected-revision":
        opts.expectedSourceRevision = nextVal()
        break
      case "--expected-digest":
        opts.expectedSourceDigest = nextVal()
        break
      case "--backup-dir":
        opts.backupDir = nextVal()
        break
      case "--launch-mode":
        opts.launchMode = nextVal() as "open" | "direct"
        break
      case "--health-cmd":
        opts.healthCommand = nextVal()
        break
      case "--report-file":
        opts.reportPath = nextVal()
        break
      default:
        throw new Error(`Unknown flag: ${token}`)
    }
  }
  return opts
}

if (import.meta.main) {
  const cli = parseCli(process.argv.slice(2))
  if (cli.help) {
    console.log(`DeskFleet SA External Mac Updater

Usage:
  node scripts/mac-sa-updater.ts --candidate-app <path.app> [--channel stable] [options]

Options:
  --authorized                Confirm explicit target replacement authorization
  --target-app <path.app>     Destination .app path (defaults to channel path)
  --target-device <hostname>  Require exact target Mac hostname / LocalHostName
  --expected-team-id <id>     Verify Apple Developer TeamIdentifier (OU)
  --expected-revision <sha>   Verify Info.plist DeskFleetSourceRevision
  --expected-digest <sha>     Verify Info.plist DeskFleetSourceDigest
  --backup-dir <dir>          Backup directory for previous bundle
  --launch-mode <open|direct> Launch via macOS open (default) or direct binary
  --health-cmd <cmd>          Post-launch health check command (exit 0 = healthy)
  --report-file <path>        Write JSON report to file
  --json                      Print JSON report to stdout`)
    process.exit(0)
  }
  if (!cli.candidateAppPath) {
    console.error("Missing required --candidate-app <path.app>")
    process.exit(1)
  }
  const channel = assertSupportedSaChannel(cli.channel ?? "stable")
  const spec = SA_CHANNEL_SPECS[channel]
  const result = await runMacSaUpdate({
    candidateAppPath: cli.candidateAppPath,
    targetAppPath: cli.targetAppPath ?? spec.defaultAppPath,
    channel,
    authorized: cli.authorized === true,
    targetDevice: cli.targetDevice,
    expectedTeamId: cli.expectedTeamId ?? spec.defaultTeamId,
    expectedSourceRevision: cli.expectedSourceRevision,
    expectedSourceDigest: cli.expectedSourceDigest,
    backupDir: cli.backupDir,
    launchMode: cli.launchMode,
    healthCommand: cli.healthCommand,
  })
  if (cli.reportPath) {
    mkdirSync(dirname(resolve(cli.reportPath)), { recursive: true })
    writeFileSync(resolve(cli.reportPath), `${JSON.stringify(result, null, 2)}\n`, "utf8")
  }
  if (cli.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`[${result.status}] ${result.summary}`)
  }
  if (result.status === "pending_verification") process.exit(2)
  if (result.status !== "passed") process.exit(1)
}
