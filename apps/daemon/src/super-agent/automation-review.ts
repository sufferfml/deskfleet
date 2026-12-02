import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  AutomationBlocker,
  AutomationCandidateSnapshot,
  AutomationCheckResult,
  AutomationReviewCriterionResult,
  AutomationReviewResult,
} from "@deskfleet/protocol/super-agent-automation"
import { superModelBinary } from "./model.ts"
import { buildCandidateDiffExcerpt } from "./automation-snapshot.ts"

const REVIEW_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "blockers", "nonBlockingNotes", "checkedCriteria"],
  properties: {
    verdict: { type: "string", enum: ["pass", "block"] },
    summary: { type: "string" },
    blockers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "detail", "file", "line", "criterionId", "suggestedFix"],
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          detail: { type: "string" },
          file: { anyOf: [{ type: "string" }, { type: "null" }] },
          line: { anyOf: [{ type: "integer" }, { type: "null" }] },
          criterionId: { anyOf: [{ type: "string" }, { type: "null" }] },
          suggestedFix: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
      },
    },
    nonBlockingNotes: { type: "array", items: { type: "string" } },
    checkedCriteria: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["criterion", "status", "note"],
        properties: {
          criterion: { type: "string" },
          status: { type: "string", enum: ["met", "unmet", "unverified"] },
          note: { type: "string" },
        },
      },
    },
  },
} as const

export interface IndependentReviewInput {
  repoDir: string
  snapshot: AutomationCandidateSnapshot
  requirements: string
  acceptanceCriteria: readonly string[]
  checks: readonly AutomationCheckResult[]
  evidenceDir?: string
  round: number
  timeoutMs: number
  signal?: AbortSignal
  codexBinaryPath?: string
  env?: NodeJS.ProcessEnv
}

export type IndependentReviewRunner = (input: IndependentReviewInput) => Promise<AutomationReviewResult>

function readOnlyReviewEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of [
    "PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP",
    "CODEX_HOME", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy",
    "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  ]) {
    if (source[key] !== undefined) env[key] = source[key]
  }
  return env
}

export function buildIndependentReviewPrompt(params: {
  requirements: string
  acceptanceCriteria: readonly string[]
  snapshot: AutomationCandidateSnapshot
  checks: readonly AutomationCheckResult[]
  diffStat: string
  diffExcerpt: string
}): string {
  const criteria = params.acceptanceCriteria.length
    ? params.acceptanceCriteria.map((item, idx) => `${idx + 1}. ${item}`).join("\n")
    : "1. Requirements satisfied without regressions."
  const checksText = params.checks.length
    ? params.checks.map(item => `- [${item.status}] ${item.id}: ${item.command} (${item.actual})`).join("\n")
    : "- No checks executed yet."
  return [
    "You are an independent read-only Codex code reviewer for DeskFleet SA.",
    "You MUST NOT modify any files or run mutating commands. Evaluate the candidate snapshot strictly against the requirements, acceptance criteria, and check results.",
    "Return JSON strictly matching the supplied schema.",
    "Rules:",
    "- Set verdict=\"pass\" ONLY when all requirements and acceptance criteria are met with zero blocking issues.",
    "- Set verdict=\"block\" when any requirement is missing, broken, unsafe, untested, or any check failed; include at least one concrete item in blockers[].",
    "- Distinguish verified facts from unverified items; never invent passing behavior.",
    "",
    `## Candidate Snapshot`,
    `- Snapshot ID: ${params.snapshot.snapshotId}`,
    `- Mode: ${params.snapshot.mode} (round ${params.snapshot.round})`,
    `- Base commit: ${params.snapshot.baseCommit}`,
    `- Snapshot commit: ${params.snapshot.commitId} (tree ${params.snapshot.treeId})`,
    `- Changed files (${params.snapshot.changedFiles.length}): ${params.snapshot.changedFiles.slice(0, 80).join(", ") || "(none)"}`,
    "",
    `## Requirements`,
    params.requirements,
    "",
    `## Acceptance Criteria`,
    criteria,
    "",
    `## Project Check Results`,
    checksText,
    "",
    `## Diff Stat`,
    params.diffStat || "(no diff stat)",
    "",
    `## Candidate Unified Diff`,
    params.diffExcerpt || "(no diff)",
  ].join("\n")
}

/**
 * Strictly parse independent Codex review JSON. Malformed, empty, or inconsistent
 * outputs are returned as valid=false so they can never bypass the install gate.
 */
export function parseIndependentReviewOutput(rawText: string, durationMs: number, rawOutputPath?: string): AutomationReviewResult {
  const completedAt = new Date().toISOString()
  const invalid = (summary: string): AutomationReviewResult => ({
    valid: false,
    verdict: "invalid",
    provider: "codex",
    readOnly: true,
    summary,
    blockers: [{
      id: "review.invalid_output",
      source: "review",
      severity: "blocking",
      title: "Independent Codex review did not return a valid structured verdict",
      detail: summary,
    }],
    ...(rawOutputPath ? { rawOutputPath } : {}),
    durationMs,
    completedAt,
  })

  if (!rawText.trim()) return invalid("Codex reviewer returned empty output.")
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    return invalid(`Codex reviewer output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return invalid("Codex reviewer output must be a JSON object.")
  }
  const obj = parsed as Record<string, unknown>
  if (obj.verdict !== "pass" && obj.verdict !== "block") {
    return invalid(`Unsupported review verdict: ${String(obj.verdict)}`)
  }
  if (typeof obj.summary !== "string" || !obj.summary.trim()) {
    return invalid("Codex reviewer output is missing summary.")
  }
  if (!Array.isArray(obj.blockers)) {
    return invalid("Codex reviewer output is missing blockers array.")
  }
  const blockers: AutomationBlocker[] = []
  for (const [idx, rawItem] of obj.blockers.entries()) {
    if (!rawItem || typeof rawItem !== "object") return invalid(`Invalid blocker entry at index ${idx}`)
    const item = rawItem as Record<string, unknown>
    if (typeof item.title !== "string" || !item.title.trim() || typeof item.detail !== "string" || !item.detail.trim()) {
      return invalid(`Blocker entry ${idx} must include non-empty title and detail`)
    }
    blockers.push({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `review-blocker-${idx + 1}`,
      source: "review",
      severity: "blocking",
      title: item.title.trim(),
      detail: item.detail.trim(),
      ...(typeof item.file === "string" && item.file.trim() ? { file: item.file.trim() } : {}),
      ...(typeof item.line === "number" && Number.isInteger(item.line) && item.line > 0 ? { line: item.line } : {}),
      ...(typeof item.criterionId === "string" && item.criterionId.trim() ? { criterionId: item.criterionId.trim() } : {}),
      ...(typeof item.suggestedFix === "string" && item.suggestedFix.trim() ? { suggestedFix: item.suggestedFix.trim() } : {}),
    })
  }
  if (obj.verdict === "pass" && blockers.length > 0) {
    return invalid("Review reported verdict=pass while still listing blocking issues.")
  }
  if (obj.verdict === "block" && blockers.length === 0) {
    return invalid("Review reported verdict=block without listing any blocking issue.")
  }
  const nonBlockingNotes = Array.isArray(obj.nonBlockingNotes)
    ? obj.nonBlockingNotes.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
    : []
  const checkedCriteria: AutomationReviewCriterionResult[] = Array.isArray(obj.checkedCriteria)
    ? obj.checkedCriteria.flatMap(entry => {
        if (!entry || typeof entry !== "object") return []
        const rec = entry as Record<string, unknown>
        if (typeof rec.criterion !== "string" || !["met", "unmet", "unverified"].includes(String(rec.status))) return []
        return [{
          criterion: rec.criterion,
          status: rec.status as AutomationReviewCriterionResult["status"],
          note: typeof rec.note === "string" ? rec.note : "",
        }]
      })
    : []

  return {
    valid: true,
    verdict: obj.verdict,
    provider: "codex",
    readOnly: true,
    summary: obj.summary.trim(),
    blockers,
    nonBlockingNotes,
    checkedCriteria,
    ...(rawOutputPath ? { rawOutputPath } : {}),
    durationMs,
    completedAt,
  }
}

export function buildIndependentCodexReviewArgs(params: {
  repoDir: string
  schemaFile: string
  resultFile: string
}): string[] {
  return [
    "exec",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--sandbox", "read-only",
    "-c", 'approval_policy="never"',
    "-c", 'web_search="disabled"',
    "-c", 'history.persistence="none"',
    "-C", params.repoDir,
    "--output-schema", params.schemaFile,
    "--json",
    "-o", params.resultFile,
    "-",
  ]
}

/**
 * Execute an independent, ephemeral, read-only Codex CLI review isolated from the development worker.
 */
export const runIndependentCodexReview: IndependentReviewRunner = async (input) => {
  const startedAt = Date.now()
  const workDir = await mkdtemp(join(tmpdir(), "deskfleet-auto-review-"))
  const schemaFile = join(workDir, "review-schema.json")
  const resultFile = join(workDir, "review-result.json")
  const rawOutputPath = input.evidenceDir ? join(input.evidenceDir, `codex-review-r${input.round}.json`) : undefined
  try {
    const binary = await superModelBinary("codex", input.codexBinaryPath ? { binaryPath: input.codexBinaryPath, env: input.env } : { env: input.env })
    await writeFile(schemaFile, JSON.stringify(REVIEW_OUTPUT_SCHEMA), "utf8")
    const excerpt = await buildCandidateDiffExcerpt(input.repoDir, input.snapshot.baseCommit, input.snapshot.commitId)
    const prompt = buildIndependentReviewPrompt({
      requirements: input.requirements,
      acceptanceCriteria: input.acceptanceCriteria,
      snapshot: input.snapshot,
      checks: input.checks,
      diffStat: excerpt.stat,
      diffExcerpt: excerpt.diff,
    })
    const codexArgs = buildIndependentCodexReviewArgs({ repoDir: input.repoDir, schemaFile, resultFile })

    // On macOS, additionally enforce OS-level read-only denial on the repository directory.
    const useDarwinSandbox = process.platform === "darwin"
    const escapedRepo = input.repoDir.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")
    const command = useDarwinSandbox ? "/usr/bin/sandbox-exec" : binary
    const args = useDarwinSandbox
      ? ["-p", `(version 1)(allow default)(deny file-write* (subpath "${escapedRepo}"))`, binary, ...codexArgs]
      : codexArgs

    const execOutcome = await new Promise<{ ok: boolean; timedOut: boolean; stderr: string; stdout: string; error?: string }>((resolveRun) => {
      const child = execFile(command, args, {
        cwd: workDir,
        env: readOnlyReviewEnv(input.env),
        encoding: "utf8",
        timeout: input.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        killSignal: "SIGKILL",
        signal: input.signal,
      }, (error, stdout, stderr) => {
        if (error) {
          const timedOut = Boolean((error as NodeJS.ErrnoException & { killed?: boolean }).killed)
            || error.name === "AbortError"
            || /timed?\s*out/iu.test(error.message)
          resolveRun({ ok: false, timedOut, stdout, stderr, error: error.message })
        } else {
          resolveRun({ ok: true, timedOut: false, stdout, stderr })
        }
      })
      child.stdin?.on("error", () => {})
      child.stdin?.end(prompt)
    })

    const durationMs = Date.now() - startedAt
    if (execOutcome.timedOut) {
      return {
        valid: false,
        verdict: "timed_out",
        provider: "codex",
        readOnly: true,
        summary: `Independent read-only Codex review timed out after ${input.timeoutMs}ms.`,
        blockers: [],
        ...(rawOutputPath ? { rawOutputPath } : {}),
        durationMs,
        completedAt: new Date().toISOString(),
      }
    }

    const rawResult = await readFile(resultFile, "utf8").catch(() => "")
    if (rawOutputPath && input.evidenceDir) {
      await mkdir(input.evidenceDir, { recursive: true })
      await writeFile(rawOutputPath, rawResult || JSON.stringify({ error: execOutcome.error, stderr: execOutcome.stderr }), "utf8")
    }
    if (!execOutcome.ok && !rawResult.trim()) {
      return parseIndependentReviewOutput("", durationMs, rawOutputPath)
    }
    return parseIndependentReviewOutput(rawResult, durationMs, rawOutputPath)
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}
