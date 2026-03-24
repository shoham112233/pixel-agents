import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import {
  EXTERNAL_AGENT_RECENT_THRESHOLD_MS,
  FILE_WATCHER_POLL_INTERVAL_MS,
  PROJECT_SCAN_INTERVAL_MS,
} from './constants.js';
import { cancelPermissionTimer, cancelWaitingTimer, clearAgentActivity } from './timerManager.js';
import { processTranscriptLine } from './transcriptParser.js';
import type { AgentState } from './types.js';

export function startFileWatching(
  agentId: number,
  filePath: string,
  agents: Map<number, AgentState>,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  webview: vscode.Webview | undefined,
): void {
  // Primary: fs.watch (unreliable on macOS — may miss events)
  try {
    const watcher = fs.watch(filePath, () => {
      readNewLines(agentId, agents, waitingTimers, permissionTimers, webview);
    });
    fileWatchers.set(agentId, watcher);
  } catch (e) {
    console.log(`[Pixel Agents] fs.watch failed for agent ${agentId}: ${e}`);
  }

  // Secondary: fs.watchFile (stat-based polling, reliable on macOS)
  try {
    fs.watchFile(filePath, { interval: FILE_WATCHER_POLL_INTERVAL_MS }, () => {
      readNewLines(agentId, agents, waitingTimers, permissionTimers, webview);
    });
  } catch (e) {
    console.log(`[Pixel Agents] fs.watchFile failed for agent ${agentId}: ${e}`);
  }

  // Tertiary: manual poll as last resort
  const interval = setInterval(() => {
    if (!agents.has(agentId)) {
      clearInterval(interval);
      try {
        fs.unwatchFile(filePath);
      } catch {
        /* ignore */
      }
      return;
    }
    readNewLines(agentId, agents, waitingTimers, permissionTimers, webview);
  }, FILE_WATCHER_POLL_INTERVAL_MS);
  pollingTimers.set(agentId, interval);
}

export function readNewLines(
  agentId: number,
  agents: Map<number, AgentState>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  webview: vscode.Webview | undefined,
): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  try {
    const stat = fs.statSync(agent.jsonlFile);
    if (stat.size <= agent.fileOffset) return;

    const buf = Buffer.alloc(stat.size - agent.fileOffset);
    const fd = fs.openSync(agent.jsonlFile, 'r');
    fs.readSync(fd, buf, 0, buf.length, agent.fileOffset);
    fs.closeSync(fd);
    agent.fileOffset = stat.size;

    const text = agent.lineBuffer + buf.toString('utf-8');
    const lines = text.split('\n');
    agent.lineBuffer = lines.pop() || '';

    const hasLines = lines.some((l) => l.trim());
    if (hasLines) {
      // Track last activity for external agent staleness detection
      agent.lastActivityTime = Date.now();
      // New data arriving — cancel timers (data flowing means agent is still active)
      cancelWaitingTimer(agentId, waitingTimers);
      cancelPermissionTimer(agentId, permissionTimers);
      if (agent.permissionSent) {
        agent.permissionSent = false;
        webview?.postMessage({ type: 'agentToolPermissionClear', id: agentId });
      }
    }

    for (const line of lines) {
      if (!line.trim()) continue;
      processTranscriptLine(agentId, line, agents, waitingTimers, permissionTimers, webview);
    }
  } catch (e) {
    console.log(`[Pixel Agents] Read error for agent ${agentId}: ${e}`);
  }
}

export function ensureProjectScan(
  projectDir: string,
  knownJsonlFiles: Set<string>,
  projectScanTimerRef: { current: ReturnType<typeof setInterval> | null },
  activeAgentIdRef: { current: number | null },
  nextAgentIdRef: { current: number },
  agents: Map<number, AgentState>,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  webview: vscode.Webview | undefined,
  persistAgents: () => void,
): void {
  if (projectScanTimerRef.current) return;
  console.log(`[Pixel Agents] ensureProjectScan called with projectDir: ${projectDir}`);
  // Seed with existing JSONL files; auto-adopt recent/active ones as external agents
  // Scan the base project dir + all worktree dirs
  const worktreeDirs = getWorktreeDirs(projectDir);
  const allDirs = [projectDir, ...worktreeDirs];
  console.log(
    `[Pixel Agents] Scanning ${allDirs.length} dirs (1 base + ${worktreeDirs.length} worktrees)`,
  );
  const now = Date.now();
  let totalFiles = 0;
  let adoptedCount = 0;
  for (const dir of allDirs) {
    const files = collectJsonlFiles(dir);
    totalFiles += files.length;
    for (const f of files) {
      knownJsonlFiles.add(f);
      // Skip files already tracked by an agent
      let alreadyTracked = false;
      for (const agent of agents.values()) {
        if (agent.jsonlFile === f) {
          alreadyTracked = true;
          break;
        }
      }
      if (alreadyTracked) continue;
      // Auto-adopt files that are currently in use OR recently modified
      try {
        const stat = fs.statSync(f);
        const recentMs = now - stat.mtimeMs;
        if (recentMs < EXTERNAL_AGENT_RECENT_THRESHOLD_MS) {
          console.log(
            `[Pixel Agents] Adopting ${path.basename(f)} (age=${Math.round(recentMs / 1000)}s)`,
          );
          adoptedCount++;
          createExternalAgent(
            f,
            dir,
            nextAgentIdRef,
            agents,
            fileWatchers,
            pollingTimers,
            waitingTimers,
            permissionTimers,
            webview,
            persistAgents,
          );
        }
      } catch {
        /* ignore stat errors */
      }
    }
  }
  console.log(`[Pixel Agents] Scan complete: ${totalFiles} files found, ${adoptedCount} adopted`);

  projectScanTimerRef.current = setInterval(() => {
    scanForNewJsonlFiles(
      projectDir,
      knownJsonlFiles,
      activeAgentIdRef,
      nextAgentIdRef,
      agents,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
      webview,
      persistAgents,
    );
  }, PROJECT_SCAN_INTERVAL_MS);
}

function scanForNewJsonlFiles(
  projectDir: string,
  knownJsonlFiles: Set<string>,
  activeAgentIdRef: { current: number | null },
  nextAgentIdRef: { current: number },
  agents: Map<number, AgentState>,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  webview: vscode.Webview | undefined,
  persistAgents: () => void,
): void {
  // Scan the base project dir + all worktree dirs
  const allDirs = [projectDir, ...getWorktreeDirs(projectDir)];
  const files: string[] = [];
  for (const dir of allDirs) {
    files.push(...collectJsonlFiles(dir));
  }

  for (const file of files) {
    if (!knownJsonlFiles.has(file)) {
      knownJsonlFiles.add(file);
      const fileDir = path.dirname(file);
      const isBaseDir = fileDir === projectDir;

      if (isBaseDir && activeAgentIdRef.current !== null) {
        // Active agent focused + file in base dir → /clear reassignment
        console.log(
          `[Pixel Agents] New JSONL detected: ${path.basename(file)}, reassigning to agent ${activeAgentIdRef.current}`,
        );
        reassignAgentToFile(
          activeAgentIdRef.current,
          file,
          agents,
          fileWatchers,
          pollingTimers,
          waitingTimers,
          permissionTimers,
          webview,
          persistAgents,
        );
      } else {
        // Try to adopt the focused terminal, else create external agent
        let adopted = false;
        if (isBaseDir) {
          const activeTerminal = vscode.window.activeTerminal;
          if (activeTerminal) {
            let owned = false;
            for (const agent of agents.values()) {
              if (agent.terminalRef === activeTerminal) {
                owned = true;
                break;
              }
            }
            if (!owned) {
              adoptTerminalForFile(
                activeTerminal,
                file,
                fileDir,
                nextAgentIdRef,
                agents,
                activeAgentIdRef,
                fileWatchers,
                pollingTimers,
                waitingTimers,
                permissionTimers,
                webview,
                persistAgents,
              );
              adopted = true;
            }
          }
        }
        if (!adopted) {
          // No suitable terminal or worktree file — create external agent
          createExternalAgent(
            file,
            fileDir,
            nextAgentIdRef,
            agents,
            fileWatchers,
            pollingTimers,
            waitingTimers,
            permissionTimers,
            webview,
            persistAgents,
          );
        }
      }
    }
  }
}

function adoptTerminalForFile(
  terminal: vscode.Terminal,
  jsonlFile: string,
  projectDir: string,
  nextAgentIdRef: { current: number },
  agents: Map<number, AgentState>,
  activeAgentIdRef: { current: number | null },
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  webview: vscode.Webview | undefined,
  persistAgents: () => void,
): void {
  const id = nextAgentIdRef.current++;
  const agent: AgentState = {
    id,
    terminalRef: terminal,
    projectDir,
    jsonlFile,
    fileOffset: 0,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    activeSubagentToolIds: new Map(),
    activeSubagentToolNames: new Map(),
    isWaiting: false,
    permissionSent: false,
    hadToolsInTurn: false,
  };

  agents.set(id, agent);
  activeAgentIdRef.current = id;
  persistAgents();

  console.log(
    `[Pixel Agents] Agent ${id}: adopted terminal "${terminal.name}" for ${path.basename(jsonlFile)}`,
  );
  webview?.postMessage({ type: 'agentCreated', id });

  startFileWatching(
    id,
    jsonlFile,
    agents,
    fileWatchers,
    pollingTimers,
    waitingTimers,
    permissionTimers,
    webview,
  );
  readNewLines(id, agents, waitingTimers, permissionTimers, webview);
}

// ── Session Summary Cache ──────────────────────────────────────
const SUMMARY_CACHE_FILE = path.join(os.homedir(), '.pixel-agents', 'session-summaries.json');
let _summaryCache: Record<string, string> | null = null;

function loadSummaryCache(): Record<string, string> {
  if (_summaryCache) return _summaryCache;
  try {
    if (fs.existsSync(SUMMARY_CACHE_FILE)) {
      _summaryCache = JSON.parse(fs.readFileSync(SUMMARY_CACHE_FILE, 'utf-8')) as Record<
        string,
        string
      >;
      return _summaryCache;
    }
  } catch {
    /* ignore */
  }
  _summaryCache = {};
  return _summaryCache;
}

function saveSummaryCache(): void {
  if (!_summaryCache) return;
  try {
    const dir = path.dirname(SUMMARY_CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SUMMARY_CACHE_FILE, JSON.stringify(_summaryCache, null, 2), 'utf-8');
  } catch {
    /* ignore */
  }
}

/** Extract first user prompt text from a JSONL file */
function extractFirstPrompt(jsonlFile: string): string | undefined {
  try {
    const content = fs.readFileSync(jsonlFile, 'utf-8');
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as Record<string, unknown>;
        if (record.type !== 'user' || !record.message) continue;
        const msg = record.message as Record<string, unknown>;
        const msgContent = msg.content;
        let text = '';
        if (typeof msgContent === 'string') {
          text = msgContent;
        } else if (Array.isArray(msgContent)) {
          for (const block of msgContent) {
            if (
              typeof block === 'object' &&
              block !== null &&
              (block as Record<string, unknown>).type === 'text'
            ) {
              text = String((block as Record<string, unknown>).text ?? '');
              break;
            }
          }
        }
        if (text) return text;
      } catch {
        /* skip malformed lines */
      }
    }
  } catch {
    /* file read error */
  }
  return undefined;
}

/**
 * Summarize a session using `claude -p` and update the webview when done.
 * Results are cached so each session is only summarized once.
 */
function summarizeSession(
  jsonlFile: string,
  agentId: number,
  webview: vscode.Webview | undefined,
): void {
  const cacheKey = path.basename(jsonlFile, '.jsonl');
  const cache = loadSummaryCache();
  if (cache[cacheKey]) return; // already summarized

  const firstPrompt = extractFirstPrompt(jsonlFile);
  if (!firstPrompt) return;

  const prompt = `Summarize this coding task in 6-8 words as a short title. Only output the title, nothing else. Task: ${firstPrompt.slice(0, 500)}`;

  execFile('claude', ['-p', prompt], { timeout: 30000 }, (err, stdout) => {
    if (err) {
      console.log(`[Pixel Agents] claude -p failed for agent ${agentId}: ${err.message}`);
      return;
    }
    const summary = stdout.trim();
    if (!summary) return;

    cache[cacheKey] = summary;
    saveSummaryCache();
    console.log(`[Pixel Agents] Agent ${agentId} summary: ${summary}`);

    // Update the webview with the new name
    webview?.postMessage({ type: 'agentSessionName', id: agentId, sessionName: summary });
  });
}

/** Extract a display name for an external session from its JSONL file */
function extractSessionName(jsonlFile: string, projectDir: string): string | undefined {
  // Check summary cache first
  const cacheKey = path.basename(jsonlFile, '.jsonl');
  const cache = loadSummaryCache();
  if (cache[cacheKey]) return cache[cacheKey];

  // For worktree sessions, use the worktree name
  const dirName = path.basename(projectDir);
  const worktreeMatch = /--claude-worktrees-(.+)$/.exec(dirName);
  if (worktreeMatch) {
    return worktreeMatch[1];
  }

  // Fallback: first 40 chars of the first user prompt
  const prompt = extractFirstPrompt(jsonlFile);
  if (prompt) {
    return prompt.slice(0, 40).trim() + (prompt.length > 40 ? '...' : '');
  }
  return undefined;
}

function createExternalAgent(
  jsonlFile: string,
  projectDir: string,
  nextAgentIdRef: { current: number },
  agents: Map<number, AgentState>,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  webview: vscode.Webview | undefined,
  persistAgents: () => void,
): void {
  const id = nextAgentIdRef.current++;
  const agent: AgentState = {
    id,
    terminalRef: null,
    projectDir,
    jsonlFile,
    fileOffset: 0,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    activeSubagentToolIds: new Map(),
    activeSubagentToolNames: new Map(),
    isWaiting: false,
    permissionSent: false,
    hadToolsInTurn: false,
    isExternal: true,
    lastActivityTime: Date.now(),
  };

  // Use file mtime as initial activity time so old sessions don't look immediately stale
  try {
    const stat = fs.statSync(jsonlFile);
    agent.lastActivityTime = stat.mtimeMs;
  } catch {
    /* use Date.now() fallback */
  }

  agents.set(id, agent);
  persistAgents();

  const sessionName = extractSessionName(jsonlFile, projectDir);
  console.log(
    `[Pixel Agents] Agent ${id}: created external agent for ${path.basename(jsonlFile)}${sessionName ? ` (${sessionName})` : ''}`,
  );
  webview?.postMessage({ type: 'agentCreated', id, isExternal: true, sessionName });

  // Kick off async summarization (updates webview when done)
  summarizeSession(jsonlFile, id, webview);

  startFileWatching(
    id,
    jsonlFile,
    agents,
    fileWatchers,
    pollingTimers,
    waitingTimers,
    permissionTimers,
    webview,
  );
  readNewLines(id, agents, waitingTimers, permissionTimers, webview);
}

/** Find worktree project dirs that match the base project dir */
function getWorktreeDirs(projectDir: string): string[] {
  const parentDir = path.dirname(projectDir);
  const baseName = path.basename(projectDir);
  const prefix = baseName + '--claude-worktrees-';
  try {
    return fs
      .readdirSync(parentDir)
      .filter((d) => d.startsWith(prefix))
      .map((d) => path.join(parentDir, d))
      .filter((d) => {
        try {
          return fs.statSync(d).isDirectory();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

/** Collect all .jsonl files from a directory */
function collectJsonlFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

export function reassignAgentToFile(
  agentId: number,
  newFilePath: string,
  agents: Map<number, AgentState>,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  webview: vscode.Webview | undefined,
  persistAgents: () => void,
): void {
  const agent = agents.get(agentId);
  if (!agent) return;

  // Stop old file watching
  fileWatchers.get(agentId)?.close();
  fileWatchers.delete(agentId);
  const pt = pollingTimers.get(agentId);
  if (pt) {
    clearInterval(pt);
  }
  pollingTimers.delete(agentId);
  try {
    fs.unwatchFile(agent.jsonlFile);
  } catch {
    /* ignore */
  }

  // Clear activity
  cancelWaitingTimer(agentId, waitingTimers);
  cancelPermissionTimer(agentId, permissionTimers);
  clearAgentActivity(agent, agentId, permissionTimers, webview);

  // Swap to new file
  agent.jsonlFile = newFilePath;
  agent.fileOffset = 0;
  agent.lineBuffer = '';
  persistAgents();

  // Start watching new file
  startFileWatching(
    agentId,
    newFilePath,
    agents,
    fileWatchers,
    pollingTimers,
    waitingTimers,
    permissionTimers,
    webview,
  );
  readNewLines(agentId, agents, waitingTimers, permissionTimers, webview);
}
