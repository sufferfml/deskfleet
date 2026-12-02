import { spawn, type ChildProcess } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { DaemonClient } from "../../apps/daemon/src/control/client.ts"

export interface MacWindowAssertion {
  id: string
  expected: string
  actual: string
  status: "passed" | "failed" | "pending_verification" | "skipped"
}

export interface MacWindowCriterion {
  id: string
  kind: "check" | "dom" | "text"
  description: string
  check?: string
  contains?: string
  notContains?: string
}

export interface MacWindowVerificationResult {
  launchStatus: "passed" | "failed"
  launchSummary: string
  functionalStatus: "passed" | "failed"
  functionalSummary: string
  assertions: MacWindowAssertion[]
  criteriaResults: MacWindowAssertion[]
  pendingItems: { id: string; category: "manual_judgment" | "environment"; reason: string }[]
  evidenceFiles: string[]
  cleanup: { processExited: boolean; profileRemoved: boolean }
  error?: string
}

export async function runMacWindowVerification(options: {
  rootDir: string
  evidenceDir: string
  criteria?: readonly MacWindowCriterion[]
  timeoutMs?: number
}): Promise<MacWindowVerificationResult> {
  const desktopDir = resolve(options.rootDir, "apps", "desktop")
  const mainEntry = join(desktopDir, "out", "main", "index.js")
  const electronExe = createRequire(join(desktopDir, "package.json"))("electron") as string
  const tempRoot = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-mac-accept-")))
  const profileDir = join(tempRoot, "profile")
  const daemonDir = join(profileDir, "daemon")
  const evidenceFiles: string[] = []
  const assertions: MacWindowAssertion[] = []
  const criteriaResults: MacWindowAssertion[] = []
  const pendingItems: { id: string; category: "manual_judgment" | "environment"; reason: string }[] = []

  let child: ChildProcess | undefined
  let exited: Promise<void> | undefined
  let socket: WebSocket | undefined
  let diagnostics = ""
  let nextId = 0
  const uncaughtErrors: string[] = []
  const domSnapshots: Record<string, string> = {}

  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.DESKFLEET_RENDERER_URL

  const launch = (args: string[]) => {
    diagnostics = ""
    const proc = spawn(electronExe, [desktopDir, ...args], { env, stdio: ["ignore", "ignore", "pipe"] })
    child = proc
    exited = new Promise(resolveExit => {
      proc.once("exit", () => resolveExit())
      proc.once("error", () => resolveExit())
    })
    proc.stderr?.setEncoding("utf8").on("data", chunk => { diagnostics += chunk })
  }

  const stop = async (): Promise<boolean> => {
    socket?.close()
    socket = undefined
    if (!child || child.exitCode !== null || child.signalCode !== null) return true
    child.kill("SIGTERM")
    const timer = setTimeout(() => child?.kill("SIGKILL"), 6_000)
    try { await exited } finally { clearTimeout(timer) }
    return child.exitCode !== null || child.signalCode !== null
  }

  const until = async <T>(read: () => Promise<T | undefined>, label: string, waitMs = 25_000): Promise<T> => {
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      if (child?.exitCode !== null || child?.signalCode !== null || diagnostics.includes("App threw an error during load")) {
        throw new Error(`Electron exited before ${label}: ${diagnostics.slice(-600)}`)
      }
      const value = await read()
      if (value !== undefined) return value
      await delay(60)
    }
    throw new Error(`Timed out waiting for ${label}`)
  }

  const cdp = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const id = ++nextId
    return new Promise<T>((resolveResult, rejectResult) => {
      const timer = setTimeout(() => finish(new Error(`CDP ${method} timed out`)), 10_000)
      const finish = (err?: Error, value?: T) => {
        clearTimeout(timer)
        socket?.removeEventListener("message", onMessage)
        if (err) rejectResult(err)
        else resolveResult(value!)
      }
      const onMessage = (event: MessageEvent) => {
        const msg = JSON.parse(String(event.data)) as { id?: number; method?: string; params?: { exceptionDetails?: { text?: string } }; error?: unknown; result?: { exceptionDetails?: unknown } }
        if (msg.method === "Runtime.exceptionThrown") {
          uncaughtErrors.push(msg.params?.exceptionDetails?.text ?? "Runtime.exceptionThrown")
          return
        }
        if (msg.id !== id) return
        if (msg.error || msg.result?.exceptionDetails) finish(new Error(JSON.stringify(msg.error ?? msg.result?.exceptionDetails)))
        else finish(undefined, msg.result as T)
      }
      socket!.addEventListener("message", onMessage)
      socket!.send(JSON.stringify({ id, method, params }))
    })
  }

  const evaluate = async <T>(expression: string): Promise<T> => {
    const res = await cdp<{ result: { value: T } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    return res.result.value
  }

  const screenshot = async (name: string): Promise<string> => {
    await mkdir(options.evidenceDir, { recursive: true })
    const res = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    const file = join(options.evidenceDir, `${name}.png`)
    await writeFile(file, Buffer.from(res.data, "base64"))
    evidenceFiles.push(file)
    return file
  }

  const openWindow = async (): Promise<void> => {
    await rm(join(profileDir, "DevToolsActivePort"), { force: true })
    launch([`--user-data-dir=${profileDir}`, "--remote-debugging-port=0"])
    const port = await until(async () => {
      const content = await readFile(join(profileDir, "DevToolsActivePort"), "utf8").catch(() => "")
      const parsed = Number(content.split("\n")[0])
      return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
    }, "DevToolsActivePort")
    const target = await until(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await res.json() as { type: string; url: string; webSocketDebuggerUrl: string }[]
      return targets.find(item => item.type === "page" && item.url.startsWith("deskfleet-app://bundle/index.html"))
    }, "Electron renderer page target")
    socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise<void>((resolveOpen, rejectOpen) => {
      socket!.addEventListener("open", () => resolveOpen(), { once: true })
      socket!.addEventListener("error", () => rejectOpen(new Error("WebSocket error connecting to Electron renderer")), { once: true })
    })
    await cdp("Runtime.enable")
    await until(async () => await evaluate<boolean>("document.readyState === 'complete' && !!document.querySelector('#root h1') && !!window.deskfleet?.onboarding") ? true : undefined, "renderer hydration")
  }

  let launchStatus: "passed" | "failed" = "failed"
  let launchSummary = "Electron window did not launch"
  let fatalError: string | undefined

  try {
    await stat(mainEntry)
    await mkdir(profileDir, { recursive: true })

    // 1. Real Mac window launch & initial welcome render.
    await openWindow()
    const initialTitle = await evaluate<string>("document.querySelector('#root h1')?.textContent?.trim() ?? ''")
    const initialStep = await evaluate<{ step: string; permissionSteps: string[] }>("window.deskfleet.onboarding.get()")
    domSnapshots.initial = await evaluate<string>("document.body.innerText")
    await screenshot("mac-window-initial")
    const launchOk = initialStep.step === "account" && initialTitle.length > 0
    launchStatus = launchOk ? "passed" : "failed"
    launchSummary = launchOk
      ? `Real Electron window launched in isolated profile (pid=${child?.pid}, h1="${initialTitle}", step=${initialStep.step})`
      : `Unexpected initial window state (h1="${initialTitle}", step=${initialStep.step})`
    assertions.push({
      id: "window.launched_and_rendered",
      expected: "Built Electron desktop window opens deskfleet-app://bundle/index.html with welcome heading and onboarding API",
      actual: launchSummary,
      status: launchOk ? "passed" : "failed",
    })
    if (!launchOk) throw new Error(launchSummary)

    // 2. Real window interaction: advance onboarding & enable hosted local daemon.
    const afterAccount = await evaluate<{ step: string }>("window.deskfleet.onboarding.advanceAccount()")
    await until(async () => (await evaluate<{ step: string }>("window.deskfleet.onboarding.get()")).step === "machineControl" ? true : undefined, "machineControl step")
    const afterEnable = await evaluate<{ step: string; permissionSteps: string[] }>("window.deskfleet.onboarding.setMachineControlEnabled(true)")
    const settingsRunning = await evaluate<{ status: string }>("window.deskfleet.settings.get()")
    await stat(join(daemonDir, "daemon.json"))
    const control = await DaemonClient.connect(() => {}, () => {}, daemonDir)
    let daemonHealthy = false
    try {
      const centralStatus = await control.call("centralStatus", {})
      daemonHealthy = Array.isArray(centralStatus.registrations)
    } finally {
      control.close()
    }
    for (const perm of afterEnable.permissionSteps) {
      await evaluate(`window.deskfleet.onboarding.advancePermission(${JSON.stringify(perm)})`)
    }
    await delay(250)
    domSnapshots.after_onboarding = await evaluate<string>("document.body.innerText")
    await screenshot("mac-window-after-onboarding")

    const interactionOk = afterAccount.step === "machineControl" && settingsRunning.status === "running" && daemonHealthy
    assertions.push({
      id: "window.real_interaction_and_hosted_daemon",
      expected: "Real window onboarding transitions account -> machineControl -> complete and starts an isolated hosted daemon responding to control IPC",
      actual: `afterAccount=${afterAccount.step}, settings.status=${settingsRunning.status}, daemonIpcOk=${daemonHealthy}`,
      status: interactionOk ? "passed" : "failed",
    })
    if (!interactionOk) throw new Error("Real window onboarding / hosted daemon interaction failed")

    // 3. Real graceful quit & restart persistence verification.
    const stoppedCleanly = await stop()
    const daemonCleaned = await stat(join(daemonDir, "daemon.json")).then(() => false, () => true)
    await openWindow()
    const restartedStep = await evaluate<{ step: string }>("window.deskfleet.onboarding.get()")
    const restartedSettings = await evaluate<{ status: string }>("window.deskfleet.settings.get()")
    domSnapshots.after_restart = await evaluate<string>("document.body.innerText")
    await screenshot("mac-window-after-restart")

    const persistOk = stoppedCleanly && daemonCleaned && restartedStep.step === "complete" && restartedSettings.status === "running"
    assertions.push({
      id: "window.persists_state_across_restart",
      expected: "Graceful SIGTERM stops hosted daemon cleanly; relaunched window retains onboarding=complete and localAgent=running",
      actual: `stoppedCleanly=${stoppedCleanly}, daemonDiscoveryCleaned=${daemonCleaned}, restartedStep=${restartedStep.step}, restartedStatus=${restartedSettings.status}`,
      status: persistOk ? "passed" : "failed",
    })
    if (!persistOk) throw new Error("Restart persistence assertion failed")

    // 4. Zero uncaught renderer exceptions.
    assertions.push({
      id: "window.zero_uncaught_errors",
      expected: "Zero uncaught Runtime.exceptionThrown events during real window launch, interaction, and restart",
      actual: uncaughtErrors.length === 0 ? "0 uncaught exceptions" : `${uncaughtErrors.length} uncaught exceptions: ${uncaughtErrors.join("; ")}`,
      status: uncaughtErrors.length === 0 ? "passed" : "failed",
    })

    // 5. Evaluate optional user-supplied acceptance criteria against actual window assertions & DOM snapshots.
    const assertionsById = new Map(assertions.map(a => [a.id, a]))
    const combinedDom = Object.values(domSnapshots).join("\n")
    for (const criterion of options.criteria ?? []) {
      if (criterion.kind === "check" && criterion.check) {
        const matched = assertionsById.get(criterion.check)
        criteriaResults.push({
          id: criterion.id,
          expected: criterion.description,
          actual: matched ? matched.actual : `Unknown Mac window check id: ${criterion.check}`,
          status: matched ? matched.status : "failed",
        })
      } else if (criterion.kind === "dom") {
        const okContains = !criterion.contains || combinedDom.includes(criterion.contains)
        const okNotContains = !criterion.notContains || !combinedDom.includes(criterion.notContains)
        criteriaResults.push({
          id: criterion.id,
          expected: criterion.description,
          actual: okContains && okNotContains ? "Matched real Electron window DOM text" : `DOM text did not satisfy contains="${criterion.contains ?? ""}" / notContains="${criterion.notContains ?? ""}"`,
          status: okContains && okNotContains ? "passed" : "failed",
        })
      } else {
        const direct = assertionsById.get(criterion.description)
        if (direct) {
          criteriaResults.push({ id: criterion.id, expected: criterion.description, actual: direct.actual, status: direct.status })
        } else {
          criteriaResults.push({
            id: criterion.id,
            expected: criterion.description,
            actual: "Free-text requirement requires human verification or structured criterion JSON ({id, check} or {id, contains}).",
            status: "pending_verification",
          })
          pendingItems.push({
            id: `criterion.${criterion.id}`,
            category: "manual_judgment",
            reason: `自由文本验收条件需人工复核或提供结构化断言：${criterion.description}`,
          })
        }
      }
    }
  } catch (error) {
    fatalError = error instanceof Error ? error.message : String(error)
    if (diagnostics) {
      const diagPath = join(options.evidenceDir, "mac-window-stderr.log")
      await mkdir(options.evidenceDir, { recursive: true })
      await writeFile(diagPath, diagnostics, "utf8")
      evidenceFiles.push(diagPath)
    }
  } finally {
    const processExited = await stop()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    const profileRemoved = await stat(tempRoot).then(() => false, () => true)
    const allAssertions = [...assertions, ...criteriaResults]
    const anyFailed = Boolean(fatalError) || allAssertions.some(a => a.status === "failed")
    const passedCount = assertions.filter(a => a.status === "passed").length
    return {
      launchStatus,
      launchSummary,
      functionalStatus: anyFailed ? "failed" : "passed",
      functionalSummary: anyFailed
        ? (fatalError ?? "One or more real window assertions failed")
        : `${passedCount}/${assertions.length} real Mac window assertions passed`,
      assertions,
      criteriaResults,
      pendingItems,
      evidenceFiles,
      cleanup: { processExited, profileRemoved },
      ...(fatalError ? { error: fatalError } : {}),
    }
  }
}
