import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { runMacSaUpdate, SA_CHANNEL_SPECS, verifyMacBundle, type SaUpdateChannel } from "./mac-sa-updater.ts"

const isMac = process.platform === "darwin"

function createSignedMockApp(params: {
  dir: string
  bundleName: string
  bundleId: string
  executableName: string
  displayName: string
  version: string
  marker: string
  exitImmediately?: boolean
  sign?: boolean
}): string {
  const appPath = join(params.dir, params.bundleName)
  const macosDir = join(appPath, "Contents", "MacOS")
  const resourcesDir = join(appPath, "Contents", "Resources")
  mkdirSync(macosDir, { recursive: true })
  mkdirSync(resourcesDir, { recursive: true })
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${params.bundleId}</string>
  <key>CFBundleExecutable</key><string>${params.executableName}</string>
  <key>CFBundleDisplayName</key><string>${params.displayName}</string>
  <key>CFBundleName</key><string>${params.displayName}</string>
  <key>CFBundleShortVersionString</key><string>${params.version}</string>
  <key>CFBundleVersion</key><string>${params.version}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict>
</plist>
`
  writeFileSync(join(appPath, "Contents", "Info.plist"), plist, "utf8")
  writeFileSync(join(resourcesDir, "marker.txt"), params.marker, "utf8")
  const execPath = join(macosDir, params.executableName)
  const script = params.exitImmediately
    ? "#!/bin/sh\nexit 1\n"
    : "#!/bin/sh\nexec /bin/sleep 60\n"
  writeFileSync(execPath, script, "utf8")
  chmodSync(execPath, 0o755)
  if (params.sign !== false) {
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", params.bundleId, appPath], { stdio: "pipe" })
  }
  return appPath
}

test("mac-sa-updater enforces authorization, target Mac, SA identity, retired preview rejection, and code signature guardrails", { skip: !isMac }, async () => {
  const root = mkdtempSync(join(tmpdir(), "df-updater-guards-"))
  try {
    const spec = SA_CHANNEL_SPECS.stable
    const targetApp = createSignedMockApp({
      dir: join(root, "apps"),
      bundleName: "DeskFleet SA.app",
      bundleId: spec.bundleId,
      executableName: spec.executableName,
      displayName: spec.displayNames[0]!,
      version: "0.24.0",
      marker: "old-v1",
    })
    const candidateApp = createSignedMockApp({
      dir: join(root, "stage"),
      bundleName: "DeskFleet SA.app",
      bundleId: spec.bundleId,
      executableName: spec.executableName,
      displayName: spec.displayNames[0]!,
      version: "0.24.1",
      marker: "new-v2",
    })

    // 1. Missing authorization -> pending_verification without modifying target.
    const unauth = await runMacSaUpdate({
      candidateAppPath: candidateApp,
      targetAppPath: targetApp,
      channel: "stable",
      authorized: false,
    })
    assert.equal(unauth.status, "pending_verification")
    assert.equal(unauth.reasonCode, "missing_authorization")
    assert.equal(readFileSync(join(targetApp, "Contents", "Resources", "marker.txt"), "utf8"), "old-v1")

    // 2. Mismatched target Mac -> pending_verification (missing_device).
    const wrongMac = await runMacSaUpdate({
      candidateAppPath: candidateApp,
      targetAppPath: targetApp,
      channel: "stable",
      authorized: true,
      targetDevice: "definitely-another-mac.local",
    })
    assert.equal(wrongMac.status, "pending_verification")
    assert.equal(wrongMac.reasonCode, "missing_device")

    // 3. Official DeskFleet bundle rejected unconditionally.
    const officialApp = createSignedMockApp({
      dir: join(root, "official"),
      bundleName: "deskfleet.app",
      bundleId: "io.github.yet-another-ai.deskfleet",
      executableName: "deskfleet",
      displayName: "DeskFleet",
      version: "0.24.0",
      marker: "official",
    })
    assert.throws(() => verifyMacBundle({ appPath: officialApp, channel: "stable" }), /official DeskFleet bundle/iu)

    // 4. Retired SA Preview bundle and retired preview channel rejected unconditionally.
    const retiredPreviewApp = createSignedMockApp({
      dir: join(root, "retired-preview"),
      bundleName: "DeskFleet SA Preview.app",
      bundleId: "io.github.yet-another-ai.deskfleet.workspace-agent.preview",
      executableName: "deskfleet-sa-preview",
      displayName: "DeskFleet SA Preview",
      version: "0.24.1",
      marker: "preview",
    })
    assert.throws(() => verifyMacBundle({ appPath: retiredPreviewApp, channel: "stable" }), /retired macOS SA Preview bundle/iu)
    const retiredChannel = await runMacSaUpdate({
      candidateAppPath: candidateApp,
      targetAppPath: targetApp,
      channel: "preview" as SaUpdateChannel,
      authorized: true,
    })
    assert.equal(retiredChannel.status, "failed")
    assert.equal(retiredChannel.reasonCode, "retired_channel")
    const retiredBundle = await runMacSaUpdate({
      candidateAppPath: retiredPreviewApp,
      targetAppPath: targetApp,
      channel: "stable",
      authorized: true,
    })
    assert.equal(retiredBundle.status, "failed")
    assert.equal(retiredBundle.reasonCode, "candidate_verification_failed")

    // 5. Tampered/unsigned candidate rejected.
    const unsignedApp = createSignedMockApp({
      dir: join(root, "unsigned"),
      bundleName: "DeskFleet SA.app",
      bundleId: spec.bundleId,
      executableName: spec.executableName,
      displayName: spec.displayNames[0]!,
      version: "0.24.1",
      marker: "unsigned",
      sign: false,
    })
    const badSig = await runMacSaUpdate({
      candidateAppPath: unsignedApp,
      targetAppPath: targetApp,
      channel: "stable",
      authorized: true,
    })
    assert.equal(badSig.status, "failed")
    assert.equal(badSig.reasonCode, "candidate_verification_failed")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("mac-sa-updater performs backup, graceful quit, atomic replace, relaunch, and automatic rollback on health failure", { skip: !isMac }, async () => {
  const root = mkdtempSync(join(tmpdir(), "df-updater-e2e-"))
  const spawnedPids: number[] = []
  try {
    const channel: SaUpdateChannel = "stable"
    const spec = SA_CHANNEL_SPECS[channel]
    const targetApp = createSignedMockApp({
      dir: join(root, "apps"),
      bundleName: "DeskFleet SA.app",
      bundleId: spec.bundleId,
      executableName: spec.executableName,
      displayName: spec.displayNames[0]!,
      version: "0.24.0",
      marker: "old-v1",
    })
    const goodCandidate = createSignedMockApp({
      dir: join(root, "good"),
      bundleName: "DeskFleet SA.app",
      bundleId: spec.bundleId,
      executableName: spec.executableName,
      displayName: spec.displayNames[0]!,
      version: "0.24.1",
      marker: "good-v2",
    })
    const badCandidate = createSignedMockApp({
      dir: join(root, "bad"),
      bundleName: "DeskFleet SA.app",
      bundleId: spec.bundleId,
      executableName: spec.executableName,
      displayName: spec.displayNames[0]!,
      version: "0.24.2",
      marker: "bad-v3",
      exitImmediately: true,
    })

    // Start the old app so updater must gracefully quit it first.
    const oldProc = spawn(join(targetApp, "Contents", "MacOS", spec.executableName), [], { stdio: "ignore" })
    assert.ok(oldProc.pid)
    spawnedPids.push(oldProc.pid)

    // Happy path: backup -> graceful quit -> replace -> relaunch from installed path -> healthy.
    const okRes = await runMacSaUpdate({
      candidateAppPath: goodCandidate,
      targetAppPath: targetApp,
      channel,
      authorized: true,
      targetDevice: hostname(),
      backupDir: join(root, "backups"),
      launchMode: "direct",
      healthGraceMs: 800,
    })
    if (okRes.launchedPid) spawnedPids.push(okRes.launchedPid)
    assert.equal(okRes.status, "passed")
    assert.equal(okRes.installStatus, "passed")
    assert.equal(okRes.launchStatus, "passed")
    assert.ok(okRes.backupPath && existsSync(okRes.backupPath))
    assert.equal(readFileSync(join(targetApp, "Contents", "Resources", "marker.txt"), "utf8"), "good-v2")

    // Rollback path: bad candidate exits immediately -> health check fails -> automatic restore to good-v2 & relaunch!
    const rbRes = await runMacSaUpdate({
      candidateAppPath: badCandidate,
      targetAppPath: targetApp,
      channel,
      authorized: true,
      targetDevice: hostname(),
      backupDir: join(root, "backups"),
      launchMode: "direct",
      healthGraceMs: 1_000,
    })
    if (rbRes.rollback?.relaunchPid) spawnedPids.push(rbRes.rollback.relaunchPid)
    assert.equal(rbRes.status, "rolled_back")
    assert.equal(rbRes.installStatus, "rolled_back")
    assert.equal(rbRes.launchStatus, "failed")
    assert.equal(rbRes.rollback?.performed, true)
    assert.equal(rbRes.rollback?.restored, true)
    assert.equal(readFileSync(join(targetApp, "Contents", "Resources", "marker.txt"), "utf8"), "good-v2", "Target must be rolled back to previous verified bundle")
  } finally {
    for (const pid of spawnedPids) {
      try { process.kill(pid, "SIGTERM") } catch { /* already exited */ }
    }
    rmSync(root, { recursive: true, force: true })
  }
})
