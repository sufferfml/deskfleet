import type { AgentInput } from "./agent.ts"

export const automationSkillName = "automation"
export const automationDispatchMarker = "deskfleet/automationDispatch"

export type AutomationOnboardingChoice = "use_defaults" | "customize" | "defer"
export type AutomationTargetChannel = "stable"

export interface AutomationRunOverrides {
  /** Explicitly scoped to this single invocation; never mutates saved workspace defaults. */
  once?: boolean
  /** Explicitly asks to persist changed parameters into workspace project defaults. */
  saveAsProjectDefault?: boolean
  readOnly?: boolean
  testOnlyNoInstall?: boolean
  targetDevice?: string
  targetChannel?: AutomationTargetChannel
  targetAppPath?: string
  allowSelfUpdateInstall?: boolean
  allowOnlineDeploy?: boolean
  allowRealProviderCalls?: boolean
  autoCommitOrPush?: boolean
  maxFixRounds?: number
  mergeTicketIds?: string[]
  acceptanceCriteria?: string[]
  evidenceDir?: string
}

export interface AutomationCommand {
  kind: "run" | "onboard_select" | "configure" | "status" | "resume" | "cancel"
  choice?: AutomationOnboardingChoice
  overrides: AutomationRunOverrides
  task: string
  raw: string
}

export interface AutomationDispatchBriefInput {
  requirements: string
  acceptanceCriteria: readonly string[]
  allowedOperations: readonly string[]
  forbiddenOperations: readonly string[]
  constraintsSummary: readonly string[]
  round?: number
  maxFixRounds?: number
  candidateSnapshotId?: string
  blockers?: readonly { id: string; source: string; title: string; detail: string; file?: string; line?: number; suggestedFix?: string }[]
  isFixRound?: boolean
}

export function validateAutomationFixRounds(value: unknown, field = "maxFixRounds"): number {
  const num = typeof value === "string" && value.trim() !== "" ? Number(value) : value
  if (typeof num !== "number" || !Number.isInteger(num) || num < 0 || num > 5) {
    throw new Error(`${field} must be an integer between 0 and 5`)
  }
  return num
}

function parseOverridesFromText(body: string): AutomationRunOverrides {
  const overrides: AutomationRunOverrides = {}
  if (/(?:^|\s)(?:--once|仅此一次|单次覆盖|本次覆盖|只这一次|for this run only)(?=\s|$|[，,。；;])/iu.test(body)) {
    overrides.once = true
  }
  if (/(?:修改项目默认值|保存为项目默认|更新项目默认|保存为默认|--save-defaults?|--set-defaults?)/iu.test(body)) {
    overrides.saveAsProjectDefault = true
  }
  if (/(?:^|\s)(?:--read-?only|只读|本次只读|仅只读|read[- ]only)(?=\s|$|[，,。；;])/iu.test(body)) {
    overrides.readOnly = true
  }
  if (/(?:^|\s)(?:--test-only|--no-install|只测不装|仅测试不安装|不安装|test[- ]only|no[- ]install)(?=\s|$|[，,。；;])/iu.test(body)) {
    overrides.testOnlyNoInstall = true
  }
  if (/(?:--allow-install|--allow-self-update-install|授权真实替换|允许覆盖安装|允许真实安装)/iu.test(body)) {
    overrides.allowSelfUpdateInstall = true
  }
  if (/(?:--no-allow-install|关闭覆盖安装|禁止覆盖安装)/iu.test(body)) {
    overrides.allowSelfUpdateInstall = false
  }
  const roundsMatch = /(?:--max-fix-rounds|maxFixRounds|修复轮数|最多修复)[=:\s]+(\d+)/iu.exec(body)
  if (roundsMatch) {
    overrides.maxFixRounds = validateAutomationFixRounds(roundsMatch[1], "maxFixRounds")
  }
  const deviceMatch = /(?:--target-device|targetDevice|指定设备|目标设备)[=:\s]+([^\s，,。；;]+)/iu.exec(body)
  if (deviceMatch?.[1]) {
    overrides.targetDevice = deviceMatch[1].trim()
  }
  const channelMatch = /(?:--target-channel|targetChannel|目标渠道|渠道)[=:\s]+(preview|stable)/iu.exec(body)
  if (channelMatch?.[1]) {
    const channel = channelMatch[1].toLowerCase()
    if (channel === "preview") {
      throw new Error("The macOS SA Preview channel has been retired; use targetChannel=stable")
    }
    overrides.targetChannel = "stable"
  }
  const appPathMatch = /(?:--target-app|targetAppPath)[=:\s]+("[^"]+"|'[^']+'|[^\s，,。；;]+)/iu.exec(body)
  if (appPathMatch?.[1]) {
    overrides.targetAppPath = appPathMatch[1].replace(/^["']|["']$/gu, "").trim()
  }
  const evidenceMatch = /(?:--evidence-dir|evidenceDir)[=:\s]+([^\s，,。；;]+)/iu.exec(body)
  if (evidenceMatch?.[1]) {
    overrides.evidenceDir = evidenceMatch[1].trim()
  }
  const mergeMatch = /(?:--merge-tickets|--tickets|合装)[=:\s]+([a-zA-Z0-9_,-]+)/iu.exec(body)
  if (mergeMatch?.[1]) {
    const ids = mergeMatch[1].split(",").map(item => item.trim()).filter(Boolean)
    if (ids.length) overrides.mergeTicketIds = ids
  }
  const criteria: string[] = []
  for (const match of body.matchAll(/(?:--criterion|验收条件)[=:\s]+(?:"([^"]+)"|'([^']+)'|([^;\n]+))/giu)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim()
    if (value) criteria.push(value)
  }
  if (criteria.length) overrides.acceptanceCriteria = criteria
  return overrides
}

function parseChoiceToken(text: string): AutomationOnboardingChoice | undefined {
  const trimmed = text.trim()
  if (/^(?:1|use_defaults|use-defaults|defaults|使用默认值|默认)(?:\s|$)/iu.test(trimmed)) return "use_defaults"
  if (/^(?:2|customize|modify|修改参数|自定义)(?:\s|$)/iu.test(trimmed)) return "customize"
  if (/^(?:3|defer|skip|disable|暂不开启|稍后)(?:\s|$)/iu.test(trimmed)) return "defer"
  return undefined
}

/** Parse a direct reply when the workspace has a pending first-time automation onboarding prompt. */
export function parseAutomationOnboardingReply(text: string): { choice: AutomationOnboardingChoice; overrides: AutomationRunOverrides } | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const choice = parseChoiceToken(trimmed)
  if (!choice) return undefined
  const overrides = parseOverridesFromText(trimmed)
  if (choice === "customize") overrides.saveAsProjectDefault = true
  return { choice, overrides }
}

/** Only an explicit leading /automation or $automation invocation activates the built-in automation skill. */
export function automationCommand(text: string): AutomationCommand | undefined {
  const value = text.trim()
  const match = /^[/$]automation(?:\s+([\s\S]*))?$/iu.exec(value)
  if (!match) return undefined
  const rest = (match[1] ?? "").trim()
  const overrides = parseOverridesFromText(rest)
  if (!rest) {
    return { kind: "run", overrides, task: "", raw: value }
  }
  if (/^(?:status|状态|进度)(?:\s|$)/iu.test(rest)) {
    return { kind: "status", overrides, task: rest.replace(/^(?:status|状态|进度)\s*/iu, "").trim(), raw: value }
  }
  if (/^(?:resume|续跑|恢复)(?:\s|$)/iu.test(rest)) {
    return { kind: "resume", overrides, task: rest.replace(/^(?:resume|续跑|恢复)\s*/iu, "").trim(), raw: value }
  }
  if (/^(?:cancel|stop|取消)(?:\s|$)/iu.test(rest)) {
    return { kind: "cancel", overrides, task: rest.replace(/^(?:cancel|stop|取消)\s*/iu, "").trim(), raw: value }
  }
  const choice = parseChoiceToken(rest)
  if (choice) {
    if (choice === "customize") overrides.saveAsProjectDefault = true
    return { kind: "onboard_select", choice, overrides, task: "", raw: value }
  }
  if (/^(?:configure|reconfigure|config|设置|配置|修改项目默认值)(?:\s|$)/iu.test(rest) || overrides.saveAsProjectDefault) {
    overrides.saveAsProjectDefault = true
    return { kind: "configure", overrides, task: rest.replace(/^(?:configure|reconfigure|config|设置|配置)\s*/iu, "").trim(), raw: value }
  }
  return { kind: "run", overrides, task: rest, raw: value }
}

export function hasAutomationDispatchMarker(content: AgentInput["content"]): boolean {
  return content.some(block => block.type === "text" && block._meta?.[automationDispatchMarker] === true)
}

/**
 * Build a provider-agnostic structured dispatch brief so every execution provider
 * (Codex, Claude Code, Pi, OpenCode, Antigravity, etc.) receives explicit requirements,
 * acceptance criteria, allowed/forbidden operations, and active constraints.
 */
export function buildAutomationDispatchBrief(input: AutomationDispatchBriefInput): string {
  const criteria = input.acceptanceCriteria.length
    ? input.acceptanceCriteria.map((item, idx) => `${idx + 1}. ${item}`).join("\n")
    : "1. Meet the user requirement and pass all configured project checks and independent review."
  const allowed = input.allowedOperations.length
    ? input.allowedOperations.map(item => `- ${item}`).join("\n")
    : "- Inspect repository and report findings."
  const forbidden = input.forbiddenOperations.length
    ? input.forbiddenOperations.map(item => `- ${item}`).join("\n")
    : "- Do not commit, push, publish, or overwrite installed applications without explicit authorization."
  const constraints = input.constraintsSummary.length
    ? `\n### 优先约束（本次生效）\n${input.constraintsSummary.map(item => `- ${item}`).join("\n")}`
    : ""
  const header = input.isFixRound
    ? `## DeskFleet Automation 修复派工（第 ${input.round ?? 1}/${input.maxFixRounds ?? 3} 轮）`
    : `## DeskFleet Automation 派工说明`
  const snapshotLine = input.candidateSnapshotId
    ? `\n候选快照：\`${input.candidateSnapshotId}\``
    : ""
  const blockersSection = input.blockers?.length
    ? `\n### 待修复阻断项（请成批全部修复后重新交回）\n${input.blockers.map((b, i) => {
      const loc = b.file ? ` (${b.file}${b.line ? `:${b.line}` : ""})` : ""
      const fix = b.suggestedFix ? ` | 建议：${b.suggestedFix}` : ""
      return `${i + 1}. [${b.source}] ${b.id}${loc}: ${b.title} — ${b.detail}${fix}`
    }).join("\n")}`
    : ""
  return [
    `${header}${snapshotLine}`,
    `### 本次需求\n${input.requirements.trim()}`,
    `### 验收条件\n${criteria}`,
    `### 允许的操作\n${allowed}`,
    `### 禁止的操作\n${forbidden}${constraints}${blockersSection}`,
    `### 交付回执要求\n完成后请明确说明已交付候选版本（或列出未解决阻断项），不要在未实测的情况下宣称测试、安装或联调通过。`,
  ].join("\n\n")
}
