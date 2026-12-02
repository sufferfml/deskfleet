---
name: automation
description: Shared DeskFleet SA delivery automation skill. Configures per-workspace delivery defaults, briefs every execution provider with requirements/acceptance criteria/allowed operations, locks traceable candidate snapshots (including uncommitted changes and multi-ticket combined snapshots), runs project checks and an independent read-only Codex CLI review, batches blocking fixes back to the original development worker within a bounded shared round budget (0-5, default 3), runs Mac acceptance and authorized external self-updates, and writes verifiable evidence back to the original ticket.
---

# automation

Shared delivery automation workflow for DeskFleet SA across all configured execution providers (Codex, Claude Code, Pi, OpenCode, Antigravity, and compatible ACP agents).

## 1. Per-workspace onboarding and configuration

- Configuration is stored per workspace inside the DeskFleet SA host state.
- On the first invocation in an unconfigured workspace, inspect the workspace's actual defaults (preferring `scripts/acceptance/automation-defaults.json` when present) and present:
  1. **使用默认值** (`use_defaults`) — enable automation with the project's actual defaults.
  2. **修改参数** (`customize`) — adjust allowed project defaults (e.g. `maxFixRounds` in `0..5`, target channel, target device, install authorization, evidence directory).
  3. **暂不开启** (`defer`) — persist deferred state for this workspace without running automation.
- Always distinguish **single-run overrides** (e.g. `本次只读`, `只测不装`, `仅此一次 maxFixRounds=1`, `指定设备=...`) from **modifying project defaults** (`修改项目默认值` / `--reconfigure`).
- **Per-request constraint precedence**: explicit current-request restrictions (`read-only`, `test-only / no-install`, `targetDevice`, no commit/push/deploy) ALWAYS override saved workspace defaults.

## 2. Provider dispatch brief

Every execution provider dispatched for development or fix rounds receives explicit structured sections:
1. **Requirements** — the user objective and scope.
2. **Acceptance criteria** — concrete verifiable pass/fail criteria for this delivery.
3. **Allowed operations & active constraints** — what writes, tests, acceptance runs, or installs are authorized, and what is forbidden (e.g. read-only, test-only-no-install, no commit/push/publish, target device constraint).
4. **Deliverable handback** — explicitly state when a deliverable candidate version is ready for snapshot locking, and never claim tests, installs, or cross-project checks passed without execution evidence.

## 3. Ticket-bound delivery and candidate snapshot locking

- Attach delivery progress, fix rounds, candidate snapshot metadata, and evidence directly to the **original development Ticket**. Do not spawn an unrelated delivery ticket.
- Only lock a candidate snapshot after the development Worker explicitly hands back a deliverable version (never on errors, stops, blockers, or clarification questions).
- Lock a traceable Git snapshot covering uncommitted and untracked non-ignored changes using an isolated temporary index (never mutating the developer's index or working tree).
- For multi-ticket combined delivery (`合装`), apply each ticket's locked snapshot into an isolated staging worktree and lock the combined snapshot.

## 4. Checks, independent read-only Codex review, and bounded fix loop

- Run the project's required checks against the locked candidate snapshot.
- Run an **independent, ephemeral, read-only Codex CLI** review against the requirements, acceptance criteria, candidate diff, and check results.
- Initial verification counts as **round 0**. Only actually dispatching a batch of blocking issues back to the original development Worker consumes **1 fix round**.
- Default `maxFixRounds` is `3` (project-configurable `0..5`). Setting `0` enters report-only mode (no automatic fix dispatch).
- Checks, independent review, and post-install/functional acceptance **share** the same fix-round budget.
- Retries, duplicate events, and daemon restarts NEVER double-count fix rounds or duplicate dispatches.
- Timeouts preserve an incomplete `timed_out` state without consuming a fix round.
- Budget exhaustion stops dispatch and lists every remaining blocking issue on the original ticket.
- Installation / acceptance replacement may proceed ONLY when:
  1. Required checks pass,
  2. A valid independent review result is returned, AND
  3. Zero blocking issues remain.

## 5. Mac acceptance and DeskFleet SA self-update safety

- Run the project's standalone Mac acceptance entry point (`scripts/accept-mac.ts` for DeskFleet SA; `scripts/accept.mjs` for EasyChat when invoked with `DESKFLEET_SA_AUTOMATION_SKILL_PATH`).
- For DeskFleet SA self-update:
  1. Pause starting new tasks/schedules and wait until active work across all projects finishes.
  2. Hand off to the external out-of-app Mac updater (`scripts/mac-sa-updater.ts`) which verifies target authorization, target Mac identity, personal SA bundle identity, the `stable` channel (rejecting official DeskFleet and retired SA Preview), and macOS code signature.
  3. Backup the existing bundle, wait for normal graceful quit, atomically replace, relaunch from the installed path, and automatically roll back on post-launch health-check failure.
- Record **build**, **install**, **launch**, and **functional** results separately on the original ticket. Keep steps lacking device, authorization, or human judgment in `pending_verification`.
