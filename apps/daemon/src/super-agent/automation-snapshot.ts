import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AutomationCandidateSnapshot, AutomationSourceSnapshot } from "@deskfleet/protocol/super-agent-automation"
import { executeGit } from "../git/execution.ts"

export class CombinedSnapshotConflictError extends Error {
  readonly ticketId: string
  readonly conflictFiles: string[]
  constructor(ticketId: string, conflictFiles: string[], detail: string) {
    super(`Combined candidate merge conflict on ticket ${ticketId}: ${detail}`)
    this.ticketId = ticketId
    this.conflictFiles = conflictFiles
  }
}

let emptyHooksDir: Promise<string> | undefined

async function runIsolatedGit(
  cwd: string,
  args: string[],
  options: { indexFile?: string; input?: string; timeout?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  emptyHooksDir ??= mkdtemp(join(tmpdir(), "deskfleet-auto-hooks-"))
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^GIT_/iu.test(key)) delete env[key]
  }
  env.LC_ALL = "C"
  env.GIT_TERMINAL_PROMPT = "0"
  env.GIT_AUTHOR_NAME = "DeskFleet Automation"
  env.GIT_AUTHOR_EMAIL = "automation@deskfleet.local"
  env.GIT_COMMITTER_NAME = "DeskFleet Automation"
  env.GIT_COMMITTER_EMAIL = "automation@deskfleet.local"
  if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile
  const fullArgs = [
    "--no-pager",
    "-c", `core.hooksPath=${await emptyHooksDir}`,
    "-c", "core.fsmonitor=false",
    "-c", "submodule.recurse=false",
    "-c", "maintenance.auto=false",
    "-c", "gc.auto=0",
    "-C", cwd,
    ...args,
  ]
  return new Promise((resolveRun, rejectRun) => {
    const child = execFile("git", fullArgs, {
      env,
      encoding: "utf8",
      timeout: options.timeout ?? 30_000,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        Object.assign(error, { stdout, stderr })
        rejectRun(error)
      } else {
        resolveRun({ stdout, stderr })
      }
    })
    child.stdin?.on("error", () => {})
    child.stdin?.end(options.input)
  })
}

function safeRefSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 64) || "run"
}

function parsePorcelainPaths(output: string): string[] {
  const paths: string[] = []
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine || rawLine.length < 4) continue
    const pathPart = rawLine.slice(3).trim()
    const arrow = pathPart.indexOf(" -> ")
    paths.push(arrow >= 0 ? pathPart.slice(arrow + 4) : pathPart)
  }
  return paths
}

/**
 * Lock a traceable candidate snapshot covering committed, staged, unstaged, and untracked
 * non-ignored changes using an isolated temporary Git index (never touching the real index).
 */
export async function lockSingleCandidateSnapshot(params: {
  worktreePath: string
  runId: string
  round: number
  ticketId: string
  sessionId?: string
}): Promise<AutomationCandidateSnapshot> {
  // Validate repository safety policy via DeskFleet's standard Git executor first.
  const baseCommit = (await executeGit(["-C", params.worktreePath, "rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim()
  const branch = (await executeGit(["-C", params.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim() || "HEAD"
  const statusOut = (await executeGit(["-C", params.worktreePath, "status", "--porcelain", "-uall"])).stdout
  const changedFiles = parsePorcelainPaths(statusOut)
  const dirty = changedFiles.length > 0

  const tempIndexDir = await mkdtemp(join(tmpdir(), "deskfleet-auto-idx-"))
  const indexFile = join(tempIndexDir, "index")
  try {
    await runIsolatedGit(params.worktreePath, ["read-tree", baseCommit], { indexFile })
    await runIsolatedGit(params.worktreePath, ["add", "--all", "--", "."], { indexFile })
    const treeId = (await runIsolatedGit(params.worktreePath, ["write-tree"], { indexFile })).stdout.trim()
    const commitMsg = `deskfleet automation candidate snapshot\n\nrun-id: ${params.runId}\nticket-id: ${params.ticketId}\nround: ${params.round}\nbase-commit: ${baseCommit}\ndirty: ${dirty}`
    const commitId = (await runIsolatedGit(params.worktreePath, ["commit-tree", treeId, "-p", baseCommit, "-m", commitMsg])).stdout.trim()
    const refName = `refs/deskfleet/automation-snapshots/${safeRefSegment(params.runId)}-r${params.round}-${treeId.slice(0, 12)}`
    await runIsolatedGit(params.worktreePath, ["update-ref", refName, commitId])
    const lockedAt = new Date().toISOString()
    return {
      snapshotId: `${safeRefSegment(params.runId)}-r${params.round}-${treeId.slice(0, 12)}`,
      mode: "single",
      round: params.round,
      baseCommit,
      branch,
      dirty,
      treeId,
      commitId,
      refName,
      changedFiles,
      worktreePath: params.worktreePath,
      sourceTicketIds: [params.ticketId],
      lockedAt,
    }
  } finally {
    await rm(tempIndexDir, { recursive: true, force: true })
  }
}

export interface CombinedCandidateLockResult {
  snapshot: AutomationCandidateSnapshot
  worktreeDir: string
  cleanup: () => Promise<void>
}

/**
 * Lock individual source snapshots (including uncommitted edits) from multiple tickets,
 * combine them into an isolated staging worktree, and lock the resulting combined snapshot.
 */
export async function lockCombinedCandidateSnapshot(params: {
  sources: readonly { ticketId: string; sessionId?: string; worktreePath: string }[]
  runId: string
  round: number
  stagingRoot?: string
}): Promise<CombinedCandidateLockResult> {
  if (params.sources.length < 2) {
    throw new Error("Combined snapshot requires at least two source tickets")
  }
  const sourceSnapshots: AutomationSourceSnapshot[] = []
  for (const source of params.sources) {
    const locked = await lockSingleCandidateSnapshot({
      worktreePath: source.worktreePath,
      runId: `${params.runId}-${source.ticketId}`,
      round: params.round,
      ticketId: source.ticketId,
      sessionId: source.sessionId,
    })
    sourceSnapshots.push({
      ticketId: source.ticketId,
      sessionId: source.sessionId,
      worktreePath: source.worktreePath,
      baseCommit: locked.baseCommit,
      branch: locked.branch,
      dirty: locked.dirty,
      treeId: locked.treeId,
      commitId: locked.commitId,
      refName: locked.refName,
      changedFiles: locked.changedFiles,
      lockedAt: locked.lockedAt,
    })
  }

  const primary = sourceSnapshots[0]!
  const baseRoot = params.stagingRoot ?? join(tmpdir(), "deskfleet-auto-combined")
  await mkdir(baseRoot, { recursive: true })
  const stageDir = await mkdtemp(join(baseRoot, `stage-${safeRefSegment(params.runId)}-`))
  const cleanup = async () => {
    try {
      await runIsolatedGit(primary.worktreePath, ["worktree", "remove", "--force", stageDir])
    } catch {
      await rm(stageDir, { recursive: true, force: true })
    }
  }

  try {
    await runIsolatedGit(primary.worktreePath, ["worktree", "add", "--detach", stageDir, primary.baseCommit])
    for (const src of sourceSnapshots) {
      const diff = (await runIsolatedGit(src.worktreePath, ["diff", "--binary", src.baseCommit, src.commitId])).stdout
      if (!diff.trim()) continue
      try {
        await runIsolatedGit(stageDir, ["apply", "--3way", "--index", "--whitespace=nowarn"], { input: diff })
      } catch (error) {
        const conflictOut = await runIsolatedGit(stageDir, ["diff", "--name-only", "--diff-filter=U"]).catch(() => ({ stdout: "" }))
        const conflicts = conflictOut.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)
        throw new CombinedSnapshotConflictError(
          src.ticketId,
          conflicts,
          error instanceof Error ? error.message : String(error),
        )
      }
    }

    const statusOut = (await runIsolatedGit(stageDir, ["status", "--porcelain", "-uall"])).stdout
    const changedFiles = parsePorcelainPaths(statusOut)
    const dirty = changedFiles.length > 0
    const tempIndexDir = await mkdtemp(join(tmpdir(), "deskfleet-auto-combined-idx-"))
    const indexFile = join(tempIndexDir, "index")
    try {
      await runIsolatedGit(stageDir, ["read-tree", primary.baseCommit], { indexFile })
      await runIsolatedGit(stageDir, ["add", "--all", "--", "."], { indexFile })
      const treeId = (await runIsolatedGit(stageDir, ["write-tree"], { indexFile })).stdout.trim()
      const ticketIds = sourceSnapshots.map(s => s.ticketId)
      const commitMsg = `deskfleet automation combined candidate snapshot\n\nrun-id: ${params.runId}\ntickets: ${ticketIds.join(",")}\nround: ${params.round}\nbase-commit: ${primary.baseCommit}`
      const commitId = (await runIsolatedGit(stageDir, ["commit-tree", treeId, "-p", primary.baseCommit, "-m", commitMsg])).stdout.trim()
      const refName = `refs/deskfleet/automation-snapshots/${safeRefSegment(params.runId)}-r${params.round}-combined-${treeId.slice(0, 12)}`
      await runIsolatedGit(primary.worktreePath, ["update-ref", refName, commitId])
      const lockedAt = new Date().toISOString()
      return {
        snapshot: {
          snapshotId: `${safeRefSegment(params.runId)}-r${params.round}-combined-${treeId.slice(0, 12)}`,
          mode: "combined",
          round: params.round,
          baseCommit: primary.baseCommit,
          branch: "detached-combined",
          dirty,
          treeId,
          commitId,
          refName,
          changedFiles,
          worktreePath: stageDir,
          sourceTicketIds: ticketIds,
          sourceSnapshots,
          lockedAt,
        },
        worktreeDir: stageDir,
        cleanup,
      }
    } finally {
      await rm(tempIndexDir, { recursive: true, force: true })
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export async function buildCandidateDiffExcerpt(
  repoDir: string,
  baseCommit: string,
  commitId: string,
  maxBytes = 64 * 1024,
): Promise<{ stat: string; diff: string; truncated: boolean }> {
  const [statRes, diffRes] = await Promise.all([
    runIsolatedGit(repoDir, ["diff", "--stat", baseCommit, commitId]).catch(() => ({ stdout: "" })),
    runIsolatedGit(repoDir, ["diff", "--no-ext-diff", "--no-textconv", baseCommit, commitId]).catch(() => ({ stdout: "" })),
  ])
  const truncated = Buffer.byteLength(diffRes.stdout, "utf8") > maxBytes
  const diff = truncated ? `${diffRes.stdout.slice(0, maxBytes)}\n... [diff truncated at ${maxBytes} bytes]` : diffRes.stdout
  return { stat: statRes.stdout.trim(), diff, truncated }
}
