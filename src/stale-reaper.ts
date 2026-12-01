/**
 * Stale Squire server reaper.
 *
 * Every client session launches its own stdio server. When a session ends
 * uncleanly (a killed terminal, a crashed client) its server can outlive it;
 * across a few upgrades that leaves several old versions running at once.
 * Those orphans hold browser connections and answer with stale tools.
 *
 * This module stops only servers it can *prove* are abandoned:
 *
 *   - strictly older than CURRENT_VERSION (`versionForScript`; a newer orphan
 *     is left alone — an old server running the reaper must not remove its
 *     replacement);
 *   - no ancestor process named `claude` — a live session owns it, so leave it;
 *   - the parent chain is readable and reaches init / systemd --user, i.e. it
 *     was reparented rather than still attached to a client;
 *   - not in our own process group (duplicate-guard owns that case);
 *   - not managed by a systemd unit — a unit will just restart it, so report
 *     the disable command instead of fighting it.
 *
 * A same-version orphan is deliberately left alone: transport-guard owns the
 * "client is gone" shutdown for those, and killing one could race that path.
 *
 * The startup reaper is version-gated on purpose. `squire doctor` also detects
 * a second, narrower class — an *orphan*: a reparented server whose
 * CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS names a Claude session that no longer
 * has a live process. There is no owning client to race, so `doctor --fix` is
 * allowed to stop it at any version; the automatic startup path still leaves
 * it to transport-guard.
 *
 * Linux-only (it reads /proc); elsewhere every entry point is a no-op. Never
 * throws: housekeeping must not be able to block a server from starting.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import log from './logger.js';
import {
  listSquireServers,
  readProcStat,
  type SquireProcess,
} from './duplicate-guard.js';
import { CURRENT_VERSION, serverScript, versionForScript } from './doctor.js';

/** The exact command that retires the legacy shared backend. */
export const SYSTEMD_DISABLE_COMMAND =
  'systemctl --user disable --now appium-mcp-backend.service appium-mcp.socket appium-mcp.service';

/** A cgroup path that names one of the legacy appium/squire units. */
const SYSTEMD_CGROUP = /(?:appium-mcp|squire)[^/]*\.service/;

/**
 * The environment Claude Code gives an MCP child: the session id(s) that
 * launched it. It survives the client and is therefore the fingerprint of the
 * session an orphan used to belong to.
 */
const LAUNCHED_BY_ENV = 'CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS';
/** Present on a live `claude` process; used as a second liveness signal. */
const SESSION_ID_ENV = 'CLAUDE_CODE_SESSION_ID';
/** `claude --resume <id>` names the session id on the command line. */
const SESSION_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OrphanServer {
  pid: number;
  version: string | null;
  /** Every session id that launched it; all must be gone to count as orphan. */
  sessionIds: string[];
}

export interface SystemdServer {
  pid: number;
  version: string | null;
  /** Unit name from the cgroup path (e.g. appium-mcp-backend.service). */
  unit: string;
}

export interface SkippedServer {
  pid: number;
  version: string | null;
  reason: string;
}

export interface ReapCandidate {
  pid: number;
  version: string;
  proc: SquireProcess;
}

export interface ReapPlan {
  /** Abandoned servers that may be signalled. */
  candidates: ReapCandidate[];
  /** Reparented servers whose launching Claude session is dead. */
  orphans: OrphanServer[];
  /** Systemd-owned servers that must never be signalled by us. */
  systemd: SystemdServer[];
  /** Everything else, with the reason it was left alone. */
  skipped: SkippedServer[];
}

export interface ReaperOptions {
  /** Fake /proc root for tests. */
  procRoot?: string;
  /**
   * Where Claude Code writes its `<pid>.json` session registry. Used to prove
   * a launching session is live; tests point it at a fake directory.
   */
  sessionsDir?: string;
  /** Override this process's pid (tests). */
  selfPid?: number;
  /** Override this process's group id (tests). */
  selfPgid?: number;
}

export interface ReapOptions extends ReaperOptions {
  env?: NodeJS.ProcessEnv;
  /** Signal sender; tests replace it so no real pid is ever signalled. */
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  timeoutMs?: number;
  /**
   * Also stop dead-session orphans, at any version. Only `doctor --fix`
   * opts in: the automatic startup path must not kill a server its transport
   * guard may still be racing.
   */
  includeOrphans?: boolean;
  /** Suppress the module's own logging (doctor prints its own report). */
  quiet?: boolean;
}

export interface ReapedServer {
  pid: number;
  version: string | null;
  signal: 'SIGTERM' | 'SIGKILL' | 'gone';
  /** Set when this was a dead-session orphan rather than an older version. */
  orphan?: boolean;
}

export interface ReapReport {
  reaped: ReapedServer[];
  systemd: SystemdServer[];
  skipped: SkippedServer[];
}

function truthy(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  return !['0', 'false', 'no'].includes(value.toLowerCase());
}

function readCmdline(pid: number, procRoot: string): string[] | null {
  try {
    return readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8')
      .split('\0')
      .filter(Boolean);
  } catch {
    return null;
  }
}

function commandName(argv: string[]): string {
  return basename(argv[0] ?? '');
}

function readCgroup(pid: number, procRoot: string): string | null {
  try {
    return readFileSync(join(procRoot, String(pid), 'cgroup'), 'utf8');
  } catch {
    return null;
  }
}

function systemdUnit(cgroup: string): string | null {
  for (const line of cgroup.split('\n')) {
    const match = line.match(SYSTEMD_CGROUP);
    if (match) {
      return match[0];
    }
  }
  return null;
}

function defaultSessionsDir(): string {
  return join(homedir(), '.claude', 'sessions');
}

function readEnviron(
  pid: number,
  procRoot: string
): Record<string, string> | null {
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'environ'), 'utf8');
    const env: Record<string, string> = {};
    for (const field of raw.split('\0')) {
      const eq = field.indexOf('=');
      if (eq > 0) {
        env[field.slice(0, eq)] = field.slice(eq + 1);
      }
    }
    return env;
  } catch {
    // Another user's environ (or a process that just exited) is unreadable;
    // an absent value proves nothing.
    return null;
  }
}

/** Split the Claude Code session-id list (`a,b` or `a b`) into unique ids. */
export function parseSessionIds(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return [...new Set(raw.split(/[,\s]+/).filter(Boolean))];
}

/**
 * True when the server has been reparented: pid 1, or a systemd process
 * (`systemd --user` reaps orphans of a login session). An unreadable parent
 * proves nothing, so it is not treated as reparented.
 */
function isReparented(proc: SquireProcess, procRoot: string): boolean {
  if (proc.ppid <= 1) {
    return true;
  }
  const argv = readCmdline(proc.ppid, procRoot);
  if (!argv) {
    return false;
  }
  const name = commandName(argv);
  return name === 'systemd' || name === 'init' || name === '(sd-pam)';
}

interface SessionRecord {
  pid: number;
  sessionId: string;
  /** `/proc/<pid>/stat` start time, so a recycled pid cannot count as live. */
  procStart: number | undefined;
}

/**
 * Claude Code's own `<pid>.json` registry, which maps a live session process
 * to its session id. Reading it is best-effort: a different Claude version (or
 * another user's home) simply yields no records.
 */
function readSessionRegistry(dir: string): SessionRecord[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const records: SessionRecord[] = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) {
      continue;
    }
    try {
      const data = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      const pid = Number(data.pid);
      const sessionId =
        typeof data.sessionId === 'string' ? data.sessionId : null;
      const procStart = Number(data.procStart);
      if (!Number.isInteger(pid) || !sessionId) {
        continue;
      }
      records.push({
        pid,
        sessionId,
        procStart: Number.isFinite(procStart) ? procStart : undefined,
      });
    } catch {
      // A half-written or unrelated file must not make us misclassify.
    }
  }
  return records;
}

/**
 * Every session id that still has an owning process. A session is live when
 * its registry entry's pid is alive with the recorded start time, or when a
 * `claude` process carries the id in its environment (`CLAUDE_CODE_SESSION_ID`
 * or the launched-by list) or names it on the command line (`--resume <id>`).
 */
export function liveSessionIds(
  procRoot: string,
  sessionsDir: string
): Set<string> {
  const live = new Set<string>();

  for (const record of readSessionRegistry(sessionsDir)) {
    const stat = readProcStat(record.pid, procRoot);
    if (!stat) {
      continue;
    }
    if (record.procStart !== undefined && stat.startTime !== record.procStart) {
      continue;
    }
    live.add(record.sessionId);
  }

  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return live;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    const pid = Number(name);
    const argv = readCmdline(pid, procRoot);
    if (!argv || commandName(argv) !== 'claude') {
      continue;
    }
    const env = readEnviron(pid, procRoot);
    if (env) {
      for (const id of parseSessionIds(env[SESSION_ID_ENV])) {
        live.add(id);
      }
      for (const id of parseSessionIds(env[LAUNCHED_BY_ENV])) {
        live.add(id);
      }
    }
    for (const arg of argv) {
      if (SESSION_UUID.test(arg)) {
        live.add(arg);
      }
    }
  }
  return live;
}

function installedVersion(proc: SquireProcess): string | null {
  const script = serverScript(proc.argv);
  return script ? versionForScript(script) : null;
}

/**
 * True when `version` is a valid `x.y.z` strictly older than CURRENT_VERSION.
 * A newer orphan is never reaped: an older server can be the one running this
 * reaper, and it must not remove the newer server that replaced it.
 */
function isOlderVersion(version: string): boolean {
  const parse = (value: string): number[] | null => {
    const parts = value.split('.').map(Number);
    if (parts.length !== 3) {
      return null;
    }
    if (!parts.every((part) => Number.isInteger(part))) {
      return null;
    }
    return parts;
  };
  const candidate = parse(version);
  const current = parse(CURRENT_VERSION);
  if (!candidate || !current) {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    if (candidate[i] !== current[i]) {
      return candidate[i] < current[i];
    }
  }
  return false;
}

interface Abandonment {
  abandoned: boolean;
  reason: string;
}

/**
 * Walk the parent chain. A `claude` ancestor means a live session still owns
 * the server; an unreadable hop means we cannot prove anything, so we leave
 * it. Reaching init (pid <= 1) proves it was reparented.
 */
function abandonment(proc: SquireProcess, procRoot: string): Abandonment {
  let pid = proc.ppid;
  if (pid === proc.pid) {
    return { abandoned: false, reason: 'self-parent' };
  }
  while (pid > 1) {
    const argv = readCmdline(pid, procRoot);
    if (!argv) {
      return { abandoned: false, reason: 'ancestry unreadable' };
    }
    if (commandName(argv) === 'claude') {
      return { abandoned: false, reason: 'live claude ancestor' };
    }
    const stat = readProcStat(pid, procRoot);
    if (!stat) {
      return { abandoned: false, reason: 'ancestry unreadable' };
    }
    pid = stat.ppid;
  }
  return { abandoned: true, reason: 'orphaned' };
}

/**
 * Decide which servers may be reaped. Pure read of the process table: no
 * signals, no deletion. Exported for tests and for `squire doctor`.
 */
export function listReapableServers(options: ReaperOptions = {}): ReapPlan {
  const plan: ReapPlan = {
    candidates: [],
    orphans: [],
    systemd: [],
    skipped: [],
  };
  if (process.platform !== 'linux') {
    return plan;
  }

  const procRoot = options.procRoot ?? '/proc';
  const sessionsDir = options.sessionsDir ?? defaultSessionsDir();
  const selfPid = options.selfPid ?? process.pid;
  const selfPgid = options.selfPgid ?? readProcStat(selfPid, procRoot)?.pgid;
  // Lazily computed: only a reparented server with a launched-by list needs
  // the full /proc and session-registry scan.
  let live: Set<string> | undefined;

  let servers: SquireProcess[];
  try {
    servers = listSquireServers(procRoot);
  } catch {
    return plan;
  }

  for (const server of servers) {
    const version = installedVersion(server);

    // A systemd unit restarts whatever we stop, so it is reported, never
    // signalled. An unreadable cgroup is treated the same way.
    const cgroup = readCgroup(server.pid, procRoot);
    if (cgroup === null) {
      plan.skipped.push({
        pid: server.pid,
        version,
        reason: 'cgroup unreadable',
      });
      continue;
    }
    const unit = systemdUnit(cgroup);
    if (unit) {
      plan.systemd.push({ pid: server.pid, version, unit });
      continue;
    }

    if (server.pid === selfPid) {
      plan.skipped.push({ pid: server.pid, version, reason: 'self' });
      continue;
    }
    if (selfPgid !== undefined && server.pgid === selfPgid) {
      plan.skipped.push({
        pid: server.pid,
        version,
        reason: 'same client session',
      });
      continue;
    }

    // A reparented server whose launching Claude session(s) are ALL gone has
    // no client left to race, so it is an orphan at any version. This is the
    // class the version-gated startup reaper cannot reach: the dead session's
    // id survives in the server's environment long after its `claude` process
    // is gone. The automatic startup path still leaves it to transport-guard;
    // only `doctor --fix` passes includeOrphans.
    const launchedBy = parseSessionIds(
      readEnviron(server.pid, procRoot)?.[LAUNCHED_BY_ENV]
    );
    let orphan = false;
    if (launchedBy.length > 0 && isReparented(server, procRoot)) {
      live ??= liveSessionIds(procRoot, sessionsDir);
      const liveSet = live;
      if (launchedBy.every((id) => !liveSet.has(id))) {
        orphan = true;
        plan.orphans.push({ pid: server.pid, version, sessionIds: launchedBy });
      }
    }

    if (version === null) {
      if (!orphan) {
        plan.skipped.push({
          pid: server.pid,
          version,
          reason: 'version unknown',
        });
      }
      continue;
    }
    if (version === CURRENT_VERSION) {
      if (!orphan) {
        plan.skipped.push({
          pid: server.pid,
          version,
          reason: 'current version',
        });
      }
      continue;
    }
    if (!isOlderVersion(version)) {
      if (!orphan) {
        plan.skipped.push({
          pid: server.pid,
          version,
          reason: 'newer than current',
        });
      }
      continue;
    }

    // Strictly older: the version-gated startup reaper may stop it. An
    // older orphan is still reported in plan.orphans, but it also stays a
    // candidate so today's startup path keeps reaping old versions.
    const verdict = abandonment(server, procRoot);
    if (!verdict.abandoned) {
      plan.skipped.push({ pid: server.pid, version, reason: verdict.reason });
      continue;
    }
    plan.candidates.push({ pid: server.pid, version, proc: server });
  }

  return plan;
}

/** One human-readable line per systemd-owned server. */
export function reportSystemdBackends(systemd: SystemdServer[]): string[] {
  return systemd.map((server) => {
    const version = server.version ? ` v${server.version}` : '';
    return [
      `pid ${server.pid}${version} is systemd-owned (${server.unit});`,
      `not signalling it. Retire it with: ${SYSTEMD_DISABLE_COMMAND}`,
    ].join(' ');
  });
}

function pidAlive(pid: number, procRoot: string): boolean {
  return existsSync(join(procRoot, String(pid)));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function defaultSignal(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal);
}

async function terminate(
  pid: number,
  options: ReapOptions
): Promise<'SIGTERM' | 'SIGKILL' | 'gone' | null> {
  const procRoot = options.procRoot ?? '/proc';
  if (!pidAlive(pid, procRoot)) {
    return 'gone';
  }

  const signal = options.signal ?? defaultSignal;
  try {
    signal(pid, 'SIGTERM');
  } catch {
    return pidAlive(pid, procRoot) ? null : 'gone';
  }

  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 50;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    if (!pidAlive(pid, procRoot)) {
      return 'SIGTERM';
    }
    await sleep(pollMs);
  }

  if (!pidAlive(pid, procRoot)) {
    return 'SIGTERM';
  }
  try {
    signal(pid, 'SIGKILL');
  } catch {
    // The report still names it; the permission problem is the operator's.
  }
  return 'SIGKILL';
}

/**
 * Stop every provably abandoned stale server. Never throws and never waits
 * more than `timeoutMs` per candidate. Returns what happened, including the
 * systemd-owned servers that were reported but left alone.
 */
export async function reapAbandonedServers(
  options: ReapOptions = {}
): Promise<ReapReport> {
  const empty: ReapReport = { reaped: [], systemd: [], skipped: [] };
  const env = options.env ?? process.env;
  // `SQUIRE_ALLOW_MULTIPLE_SERVERS` already means "I want more than one
  // server"; honour that as a full bypass.
  if (truthy(env.SQUIRE_NO_REAP) || truthy(env.SQUIRE_ALLOW_MULTIPLE_SERVERS)) {
    return empty;
  }

  try {
    const plan = listReapableServers(options);
    const report: ReapReport = {
      reaped: [],
      systemd: plan.systemd,
      skipped: plan.skipped,
    };

    if (!options.quiet) {
      for (const line of reportSystemdBackends(plan.systemd)) {
        log.warn(line);
      }
    }

    // Only doctor --fix opts in. A dead-session orphan has no owning client,
    // so stopping it at any version is safe; the startup path must not do it
    // because transport-guard may still be racing that same process.
    if (options.includeOrphans) {
      for (const orphan of plan.orphans) {
        const outcome = await terminate(orphan.pid, options);
        if (!outcome) {
          continue;
        }
        report.reaped.push({
          pid: orphan.pid,
          version: orphan.version,
          signal: outcome,
          orphan: true,
        });
        if (!options.quiet) {
          const version = orphan.version ? ` v${orphan.version}` : '';
          log.warn(
            `reaped orphan pid ${orphan.pid}${version} ` +
              `(owning Claude session is gone)`
          );
        }
      }
    }

    // An older orphan can be both an orphan and a version candidate; when
    // includeOrphans already stopped it, do not signal the same pid twice.
    const orphanPids = new Set(plan.orphans.map((orphan) => orphan.pid));
    for (const candidate of plan.candidates) {
      if (options.includeOrphans && orphanPids.has(candidate.pid)) {
        continue;
      }
      const outcome = await terminate(candidate.pid, options);
      if (!outcome) {
        continue;
      }
      report.reaped.push({
        pid: candidate.pid,
        version: candidate.version,
        signal: outcome,
      });
      if (!options.quiet) {
        log.warn(
          `reaped pid ${candidate.pid} v${candidate.version} (orphaned)`
        );
      }
    }

    return report;
  } catch (error) {
    if (!options.quiet) {
      try {
        log.warn('stale-server reaper failed (continuing):', error);
      } catch {
        // Logging itself must never break the server.
      }
    }
    return empty;
  }
}
