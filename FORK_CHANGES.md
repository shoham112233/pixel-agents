# Fork Changes — Auto-Track External Sessions

This document tracks all changes made in this fork relative to the upstream `pixel-agents` repo. Its purpose is twofold:

1. **Guide future development** — understand what we changed and why, so we can keep evolving the feature.
2. **Ease upstream syncing** — know exactly which files diverge, so merge conflicts can be resolved quickly.

---

## Feature: Automatic External Session Tracking

### Problem

Upstream requires users to click "+ Agent" to launch a `claude --session-id <uuid>` terminal inside VS Code. Sessions started externally (from a separate terminal, CLI, another tool) are invisible to the extension — the project scanner only adopts new JSONL files if a matching unowned VS Code terminal happens to be focused.

### Solution

Any Claude session running in the workspace directory — including worktrees — is now automatically detected and displayed as a character in the pixel office, regardless of how it was started. These "external agents" have no VS Code terminal — they are view-only (you can see their activity but can't interact with their terminal).

### How It Works

1. **Startup scan**: When the extension activates, `ensureProjectScan()` checks all `.jsonl` files in `~/.claude/projects/<project-hash>/` **and** all matching worktree dirs (`<project-hash>--claude-worktrees-*/`). Files currently held open by a process (via `lsof`) or modified within the last 5 minutes (`EXTERNAL_AGENT_RECENT_THRESHOLD_MS`) get an external agent created for them.

2. **Runtime detection**: The 1-second project scan (`scanForNewJsonlFiles()`) monitors the base project dir + all worktree dirs. New JSONL files are adopted as external agents. Files in worktree dirs always become external agents (no `/clear` reassignment or terminal adoption — those only apply to the base dir).

3. **Staleness cleanup**: A 10-second interval (`startExternalStaleCheck()`) checks if a claude process is running with a CWD that hashes to the JSONL's project dir (via `lsof -c claude -d cwd`). If no matching process exists AND there's been no activity for 60 seconds, the agent is removed. This means idle sessions (waiting for user input) stay visible — they're only removed when the Claude process actually exits. Process CWD results are cached for 5 seconds to avoid excessive `lsof` calls.

4. **Persistence**: External agents are persisted with `isExternal: true` and `terminalName: null`. On restore, they skip terminal matching and just verify the JSONL file still exists.

---

## Changed Files

### `src/types.ts`

| Change | Details |
|--------|---------|
| `AgentState.terminalRef` | `vscode.Terminal` → `vscode.Terminal \| null` |
| `AgentState.isExternal` | New optional `boolean` — true for auto-detected agents |
| `AgentState.lastActivityTime` | New optional `number` — epoch ms of last JSONL data |
| `PersistedAgent.terminalName` | `string` → `string \| null` |
| `PersistedAgent.isExternal` | New optional `boolean` |

**Upstream sync note**: If upstream adds fields to `AgentState` or `PersistedAgent`, merge normally — our additions are new fields, not modifications to existing ones (except `terminalRef` nullability).

### `src/constants.ts`

Added three constants at the end of the timing section:

- `EXTERNAL_AGENT_STALE_MS = 60_000` — inactivity threshold before removing external agents
- `EXTERNAL_AGENT_RECENT_THRESHOLD_MS = 300_000` — how recent a JSONL must be to auto-adopt on startup
- `EXTERNAL_AGENT_STALE_CHECK_INTERVAL_MS = 10_000` — cleanup check interval

**Upstream sync note**: Pure additions — no conflict expected unless upstream adds constants with the same names.

### `src/fileWatcher.ts`

| Change | Details |
|--------|---------|
| `readNewLines()` | Added `agent.lastActivityTime = Date.now()` when new lines arrive |
| `ensureProjectScan()` | Scans base project dir + all worktree dirs (`<hash>--claude-worktrees-*/`). Uses `lsof` + mtime to detect active sessions |
| `scanForNewJsonlFiles()` | Scans base + worktree dirs. Worktree files always become external agents (no `/clear` reassignment). Base dir files still support terminal adoption |
| `getWorktreeDirs()` | **New function** — finds worktree project dirs matching the base project hash |
| `collectJsonlFiles()` | **New function** — lists `.jsonl` files in a directory |
| `getClaudeCwds()` | **New function** — gets CWDs of all running claude processes (cached 5s) |
| `cwdToProjectDir()` | **New function** — computes project hash from a CWD path |
| `isSessionAlive()` | **New function** — checks if a claude process is running for a JSONL file's project dir |
| `createExternalAgent()` | **New function** — creates an `AgentState` with `terminalRef: null, isExternal: true`, starts file watching, posts `agentCreated` to webview |

**Upstream sync note**: This is the most divergent file. The `ensureProjectScan` seed loop and the `scanForNewJsonlFiles` else-branch are structurally modified. If upstream changes these functions, manual merge will be needed. The new `createExternalAgent()` function is self-contained and unlikely to conflict.

### `src/agentManager.ts`

| Change | Details |
|--------|---------|
| `persistAgents()` | `agent.terminalRef.name` → `agent.terminalRef?.name ?? null`, added `isExternal` field |
| `restoreAgents()` | External agents skip terminal matching — restored if JSONL file exists. Added null-guard on `terminalName` for index parsing |

**Upstream sync note**: Small surgical changes. The `persistAgents` change is a one-liner. The `restoreAgents` change adds a branch at the top of the loop — if upstream restructures the loop, manual merge needed.

### `src/PixelAgentsViewProvider.ts`

| Change | Details |
|--------|---------|
| `focusAgent` handler | Guarded with `agent?.terminalRef` — no-op for external agents |
| `closeAgent` handler | External agents call `removeAgent()` directly instead of `terminal.dispose()` |
| `externalStaleTimer` | New class field for the cleanup interval |
| `startExternalStaleCheck()` | **New method** — periodic removal of stale external agents |
| `dispose()` | Cleans up `externalStaleTimer` |
| Imports | Added `EXTERNAL_AGENT_STALE_CHECK_INTERVAL_MS`, `EXTERNAL_AGENT_STALE_MS` |

**Upstream sync note**: The `focusAgent`/`closeAgent` guard changes are small. The new method and field are additive. If upstream modifies the message handler switch, the guards need to be re-applied.

---

## Unchanged Files (no fork divergence)

- `src/extension.ts` — no changes
- `src/transcriptParser.ts` — no changes
- `src/timerManager.ts` — no changes
- `src/assetLoader.ts` — no changes
- All `webview-ui/` files — no changes (external agents appear as normal characters)

---

## Tuning

The staleness thresholds can be adjusted in `src/constants.ts`:

- **`EXTERNAL_AGENT_STALE_MS`** (default 60s): Lower this if stale characters linger too long. Raise it if active sessions with long pauses (e.g., waiting for user input) get removed prematurely.
- **`EXTERNAL_AGENT_RECENT_THRESHOLD_MS`** (default 5min): Controls startup auto-adoption window. Raise if you want older sessions picked up on VS Code restart.

---

## Future Work

- **Visual indicator**: External agents could show a subtle badge or different overlay to distinguish them from terminal-backed agents.
- **Adopt terminal later**: If a user opens a terminal for an external session, the agent could be "upgraded" from external to terminal-backed.
- **Configurable**: The auto-tracking could be toggled on/off in settings for users who prefer manual-only.
