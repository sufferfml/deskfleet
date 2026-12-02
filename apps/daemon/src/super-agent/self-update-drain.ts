import type { AutomationDrainStatus } from "@deskfleet/protocol/super-agent-automation"

export interface SelfUpdateDrainProbe {
  listActiveWork(exemptAutomationRunId?: string): Promise<AutomationDrainStatus["activeItems"]>
}

/**
 * Coordinates DeskFleet SA self-update draining:
 * 1. Immediately pauses starting new tasks/schedules across all workspaces.
 * 2. Waits until active routes, intents, worker turns, schedule runs, and automation runs complete.
 * 3. Allows clean resume if the update is aborted or fails preflight before quit.
 */
export class SelfUpdateDrainController {
  #draining = false
  #reason?: string
  #startedAt?: string
  readonly #probes = new Set<SelfUpdateDrainProbe>()

  get draining(): boolean { return this.#draining }

  registerProbe(probe: SelfUpdateDrainProbe): () => void {
    this.#probes.add(probe)
    return () => { this.#probes.delete(probe) }
  }

  enter(reason = "DeskFleet SA self-update"): AutomationDrainStatus {
    if (!this.#draining) {
      this.#draining = true
      this.#reason = reason
      this.#startedAt = new Date().toISOString()
    }
    return {
      draining: this.#draining,
      reason: this.#reason,
      startedAt: this.#startedAt,
      activeCount: 0,
      activeItems: [],
    }
  }

  resume(): AutomationDrainStatus {
    this.#draining = false
    this.#reason = undefined
    this.#startedAt = undefined
    return { draining: false, activeCount: 0, activeItems: [] }
  }

  async status(exemptAutomationRunId?: string): Promise<AutomationDrainStatus> {
    const activeItems: AutomationDrainStatus["activeItems"] = []
    for (const probe of this.#probes) {
      activeItems.push(...await probe.listActiveWork(exemptAutomationRunId))
    }
    return {
      draining: this.#draining,
      ...(this.#reason ? { reason: this.#reason } : {}),
      ...(this.#startedAt ? { startedAt: this.#startedAt } : {}),
      activeCount: activeItems.length,
      activeItems,
    }
  }

  async waitForIdle(options: {
    timeoutMs?: number
    pollIntervalMs?: number
    exemptAutomationRunId?: string
    signal?: AbortSignal
  } = {}): Promise<{ drained: boolean; status: AutomationDrainStatus }> {
    const timeoutMs = options.timeoutMs ?? 60_000
    const pollIntervalMs = options.pollIntervalMs ?? 200
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const current = await this.status(options.exemptAutomationRunId)
      if (current.activeCount === 0) return { drained: true, status: current }
      if (options.signal?.aborted || Date.now() >= deadline) {
        return { drained: false, status: current }
      }
      await new Promise<void>(resolveWait => {
        const timer = setTimeout(resolveWait, Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())))
        timer.unref?.()
      })
    }
  }
}
