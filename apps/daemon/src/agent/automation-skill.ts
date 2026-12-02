import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { automationDispatchMarker } from "@deskfleet/protocol/automation-command"
import type { AgentInput } from "@deskfleet/protocol/agent"

// Desktop and standalone daemon bundles embed the repo-owned shared automation skill file.
declare const __DESKFLEET_AUTOMATION_SKILL__: string

let cachedSource: string | undefined
let cachedMaterializedPath: string | undefined

export function automationSkillSource(): string {
  if (!cachedSource) {
    cachedSource = typeof __DESKFLEET_AUTOMATION_SKILL__ === "string"
      ? __DESKFLEET_AUTOMATION_SKILL__
      : readFileSync(new URL("../../../../skills/automation/SKILL.md", import.meta.url), "utf8")
  }
  return cachedSource
}

/**
 * Return an on-disk path to the canonical DeskFleet automation SKILL.md for passing
 * to project acceptance runners via DESKFLEET_SA_AUTOMATION_SKILL_PATH.
 */
export function automationSkillFilePath(): string {
  try {
    const repoPath = fileURLToPath(new URL("../../../../skills/automation/SKILL.md", import.meta.url))
    if (existsSync(repoPath)) return repoPath
  } catch {
    // Bundled single-file executable falls through to materialized cache.
  }
  if (!cachedMaterializedPath || !existsSync(cachedMaterializedPath)) {
    const dir = join(tmpdir(), "deskfleet-sa-skills", "automation")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, "SKILL.md")
    writeFileSync(file, automationSkillSource(), "utf8")
    cachedMaterializedPath = file
  }
  return cachedMaterializedPath
}

export function automationSkillInstructions(): string {
  const source = automationSkillSource()
  const bodyStart = source.indexOf("# automation")
  const body = bodyStart >= 0 ? source.slice(bodyStart).trim() : source.trim()
  return `DeskFleet shared automation skill instructions for this dispatched turn. Follow the requirements, acceptance criteria, allowed/forbidden operations, and active constraints below across any execution provider.\n\n${body}`
}

/** Strip internal automation dispatch markers and attach shared skill guidance at the ACP boundary. */
export function workerAutomationPrompt(content: AgentInput["content"]): AgentInput["content"] {
  const marked = content.find(block => block.type === "text" && block._meta?.[automationDispatchMarker] === true)
  if (!marked || marked.type !== "text") return content
  const { _meta, ...plain } = marked
  const rest = { ...(_meta ?? {}) }
  delete rest[automationDispatchMarker]
  const cleaned = Object.keys(rest).length ? { ...plain, _meta: rest } : plain
  return [
    ...content.map(block => block === marked ? cleaned : block),
    { type: "text", text: automationSkillInstructions() },
  ]
}
