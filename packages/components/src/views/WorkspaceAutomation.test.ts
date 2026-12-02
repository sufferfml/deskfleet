// @vitest-environment happy-dom
import { mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { expect, test, vi } from "vitest"
import { nextTick } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { SuperSnapshot } from "@deskfleet/protocol/super-agent"
import { i18n } from "../i18n/index.ts"
import WorkspaceAgentView from "./WorkspaceAgentView.vue"

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

test("WorkspaceAgentView offers built-in /automation and $automation and renders delivery evidence on the original ticket", async () => {
  const workspaceId = "ws-auto-1"
  const snap: SuperSnapshot = {
    workspaceId,
    provider: "codex",
    coordinator: "codex",
    coordinatorProviders: [{ id: "codex", name: "Codex" }],
    workerProviders: [{ id: "codex", name: "Codex" }],
    supportsWorkerCommands: true,
    supportsComposerMentions: true,
    supportsAdhdSkill: true,
    supportsAutomationSkill: true,
    automation: {
      configured: true,
      status: "enabled",
      projectKey: "deskfleet-sa",
      defaultsSource: "scripts/acceptance/automation-defaults.json",
    },
    messages: [],
    tickets: [{
      id: "ticket-orig-1",
      title: "Implement automation delivery",
      scope: "Ship shared automation skill and Mac acceptance",
      summary: "Delivered candidate",
      provider: "codex",
      sessionId: "sess-1",
      workerContext: "worktree",
      automation: {
        runId: "auto-demo1",
        phase: "completed",
        fixRoundsUsed: 1,
        maxFixRounds: 3,
        candidateSnapshot: {
          snapshotId: "auto-demo1-r1-abcdef123456",
          mode: "single",
          round: 1,
          baseCommit: "175c5d8700000000000000000000000000000000",
          treeId: "abcdef1234567890abcdef1234567890abcdef12",
          commitId: "fedcba6543210987fedcba6543210987fedcba65",
          refName: "refs/deskfleet/automation-snapshots/auto-demo1-r1-abcdef123456",
          dirty: true,
          changedFileCount: 3,
        },
        checksPassed: true,
        reviewValid: true,
        reviewVerdict: "pass",
        tracks: {
          build: "passed",
          install: "pending_verification",
          launch: "passed",
          functional: "passed",
        },
        remainingBlockerCount: 0,
        pendingItems: [{
          id: "real_app_replace",
          category: "missing_authorization",
          reason: "Real /Applications/DeskFleet SA.app replacement requires explicit authorization.",
        }],
        evidenceDir: "/tmp/evidence/auto-demo1-r1",
        evidenceFiles: ["/tmp/evidence/auto-demo1-r1/report.json"],
        updatedAt: "2026-11-30T00:00:00.000Z",
      },
      updatedAt: "2026-11-30T00:00:00.000Z",
    }],
  }

  const send = vi.fn(async () => snap)
  const api: NonNullable<DeskfleetDesktopApi["superAgent"]> = {
    snapshot: vi.fn(async () => snap),
    send,
    correct: vi.fn(async () => snap),
    settings: vi.fn(async () => snap),
  }

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: { template: "<div />" } },
      { path: "/workspace/:workspaceId", name: "workspace-agent", component: WorkspaceAgentView },
      { path: "/session/:sessionId", name: "session", component: { template: "<div />" } },
    ],
  })
  await router.push(`/workspace/${workspaceId}`)
  await router.isReady()

  const wrapper = mount(WorkspaceAgentView, {
    props: { api, workspaceId },
    attachTo: document.body,
    global: { plugins: [createPinia(), router, i18n] },
  })
  await flush()

  // 1. Composer offers built-in /automation and $automation and sends directly without needing provider command discovery.
  const textarea = wrapper.get<HTMLTextAreaElement>("textarea")
  await textarea.trigger("focus")
  await textarea.setValue("$auto")
  textarea.element.setSelectionRange(5, 5)
  await textarea.trigger("input")
  await flush()

  const option = document.body.querySelector("[role='option']")
  expect(option?.textContent).toContain("$automation")
  await textarea.trigger("keydown", { key: "Enter" })
  await flush()
  expect(textarea.element.value).toBe("$automation ")
  await textarea.trigger("keydown", { key: "Enter" })
  await flush()
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ workspaceId, text: "$automation" }))

  // 2. Original Ticket card renders attached automation progress, rounds, candidate snapshot, tracks, pending items & evidence.
  await wrapper.get("[data-tickets-menu]").trigger("click")
  await flush()

  const panel = document.body.querySelector("[data-ticket-automation]")
  expect(panel).not.toBeNull()
  expect(panel?.querySelector("[data-ticket-automation-phase]")?.textContent).toContain("completed")
  expect(panel?.querySelector("[data-ticket-automation-rounds]")?.textContent).toContain("1/3")
  expect(panel?.querySelector("[data-ticket-automation-snapshot]")?.textContent).toContain("auto-demo1-r1-abcdef123456")
  expect(panel?.querySelector("[data-ticket-automation-tracks]")?.textContent).toContain("build=passed")
  expect(panel?.querySelector("[data-ticket-automation-tracks]")?.textContent).toContain("install=pending_verification")
  expect(panel?.querySelector("[data-ticket-automation-pending]")?.textContent).toContain("missing_authorization")
  expect(panel?.querySelector("[data-ticket-automation-evidence]")?.textContent).toContain("/tmp/evidence/auto-demo1-r1")

  wrapper.unmount()
})
