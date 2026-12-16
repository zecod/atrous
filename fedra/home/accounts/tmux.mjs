// Atrous's `tmux`, for Claude Code's agent teams: teammates open as Atrous panes beside the lead.
//
// Claude Code shows each teammate in its own pane when tmux is there (teammateMode "tmux"). The
// launcher (launch.mjs) gives the Claude Code it starts that setting and puts <home>/bin first on
// its PATH, where Atrous keeps `tmux` (a link to atrous, which hands its arguments to this file).
// Nothing else sees it: TMUX isn't set, so Claude uses its "outside tmux" mode (its own
// `claude-swarm` session on a `-L claude-swarm-<pid>` server) and changes nothing else.
//
// What Claude asks, and what it becomes here (pane ids are "%<Atrous terminal>", e.g. %t31):
//   -V                                      a version
//   has-session / list-windows / list-panes  from the state below
//   new-session / new-window / split-window  a pane split off the lead's (its first) or the last
//       teammate's, running `node tmux.mjs __hold`: it waits for its command (respawn-pane).
//       Labeled atrous.lead, atrous.agent=claude and the lead's atrous-account; the teammate
//       runs in the lead's account folder (CLAUDE_CONFIG_DIR) unless Claude's command names one
//   respawn-pane -k -t %X -- <command>      the command, handed to %X's holder, which runs it
//       (also `-- /bin/sh -c <command>`: Claude Code 2.1.330+ when it holds \ $ ! or non-ASCII)
//   select-pane -T <name>, set-option ... fg=<color>   labels atrous.teammate and atrous.color
//   kill-pane -t %X                         pane.close
//   select-layout, resize-pane, other set-option   the lead on the left, teammates stacked right
//       (tab.arrange left-and-stack), when the tab holds only them
// Anything else fails with a message, as a tmux without that command would.
//
// State: <home>/data/tmux/<server>.json (a server is a -L name). The holder's command waits in
// <home>/data/tmux/run-<terminal>.json.

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { joinTeam, paneEnv } from "./team-gateway.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.dirname(HERE);
const DIR = path.join(HOME, "data", "tmux");

// Claude Code's tmux color names back to its own (what Atrous shows).
const COLORS = { red: "red", blue: "blue", green: "green", yellow: "yellow", magenta: "purple", colour208: "orange", colour205: "pink", cyan: "cyan" };

// ---- POSIX shell words: the command line Claude sends to respawn-pane ----

/** Words and `&&`, `||`, `;` of a POSIX shell line: '…' literal, "…" with \ escapes, \x outside. */
export function shellWords(line) {
  const out = [];
  let word = null, i = 0;
  const push = () => { if (word !== null) { out.push(word); word = null; } };
  while (i < line.length) {
    const c = line[i];
    if (c === " " || c === "\t" || c === "\n") { push(); i++; continue; }
    if (c === "&" && line[i + 1] === "&") { push(); out.push({ op: "&&" }); i += 2; continue; }
    if (c === "|" && line[i + 1] === "|") { push(); out.push({ op: "||" }); i += 2; continue; }
    if (c === ";") { push(); out.push({ op: ";" }); i++; continue; }
    word ??= "";
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new Error("unclosed ' in the command");
      word += line.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i++;
      for (;;) {
        if (i >= line.length) throw new Error('unclosed " in the command');
        const d = line[i];
        if (d === '"') { i++; break; }
        if (d === "\\" && i + 1 < line.length && '$`"\\\n'.includes(line[i + 1])) { if (line[i + 1] !== "\n") word += line[i + 1]; i += 2; continue; }
        word += d;
        i++;
      }
    } else if (c === "\\" && i + 1 < line.length) {
      if (line[i + 1] !== "\n") word += line[i + 1];
      i += 2;
    } else {
      word += c;
      i++;
    }
  }
  push();
  return out;
}

/** The shell line respawn-pane got after `--`: one word, or (Claude Code 2.1.330 and later, for a
 * line with \ $ ! or non-ASCII in it, so always on Windows) a shell's `-c` with it. */
export function respawnLine(rest) {
  if (rest.length >= 3 && /(?:^|\/)(?:ba|z|da)?sh$/.test(rest[0]) && rest[1] === "-c") return rest[2];
  return rest.join(" ");
}

/** Claude's teammate command `cd DIR && [exec] env A=B … EXE ARGS…` as { cwd, env, argv }. (On
 * Linux it may start with `sh -c '…cgroup.procs…' sh DIR;`, which moves it into a cgroup: not done
 * here.) */
export function teammateCommand(line) {
  const words = shellWords(line);
  if (words.some((w) => typeof w !== "string" && w.op === "||")) throw new Error("only `cd … && …` commands are run here");
  const parts = [[]];
  for (const w of words) typeof w === "string" ? parts.at(-1).push(w) : parts.push([]);
  let cwd = null;
  const env = {};
  let argv = null;
  for (const part of parts) {
    if (!part.length) continue;
    if (part[0] === "sh" && part[1] === "-c" && /cgroup\.procs/.test(part[2] ?? "")) continue;
    if (argv) throw new Error("only one program is run here");
    if (part[0] === "cd") { cwd = part[1] ?? null; continue; }
    let k = part[0] === "exec" ? 1 : 0;
    if (part[k] === "env") k++;
    for (; k < part.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(part[k]); k++) {
      const at = part[k].indexOf("=");
      env[part[k].slice(0, at)] = part[k].slice(at + 1);
    }
    argv = part.slice(k);
  }
  if (!argv?.length) throw new Error("the command names no program");
  return { cwd, env, argv };
}

// ---- tmux's command line ----

const VALUED = new Set(["-t", "-s", "-n", "-F", "-l", "-c", "-x", "-y", "-T", "-e", "-L", "-S", "-f"]);

/** { server, command, flags: Set, opts: Map, rest: [] } of `tmux [-L name] [-S path] command …`. */
export function tmuxArgs(argv) {
  let server = "default", i = 0;
  while (i < argv.length && argv[i].startsWith("-") && argv[i] !== "-V") {
    if (argv[i] === "-L" || argv[i] === "-S") server = path.basename(argv[i + 1] ?? "default");
    i += VALUED.has(argv[i]) ? 2 : 1;
  }
  const command = argv[i] ?? null;
  const flags = new Set(), opts = new Map(), rest = [];
  for (i++; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { rest.push(...argv.slice(i + 1)); break; }
    if (/^-[A-Za-z]$/.test(a) && VALUED.has(a)) { opts.set(a, argv[++i] ?? ""); continue; }
    if (/^-[A-Za-z]+$/.test(a)) { for (const f of a.slice(1)) flags.add(`-${f}`); continue; }
    rest.push(a);
  }
  return { server: server.replace(/[^\w.-]/g, "_"), command, flags, opts, rest };
}

// ---- the state of one server ----

function load(dir, server) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, `${server}.json`), "utf8")); }
  catch { return { sessions: {}, panes: {} }; }
}
function save(dir, server, state) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${server}.json`);
  fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(state));
  replaceFile(`${file}.${process.pid}.tmp`, file);
}

/** fs.renameSync over an existing file, again for a few seconds while Windows refuses it (EPERM,
 * EACCES, EBUSY: another process has the file open, a reader or a virus scanner). Without this a
 * teammate failed to start with "EPERM: operation not permitted, rename". `rename`: for tests. */
export function replaceFile(from, to, rename = fs.renameSync) {
  for (let i = 0; ; i++) {
    try { return rename(from, to); } catch (e) {
      if (i >= 40 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) {
        try { fs.rmSync(from, { force: true }); } catch {}
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + i * 5);
    }
  }
}

// Claude runs some commands at once (one teammate's name and color while the next one's pane
// opens): one at a time per server, so none loses another's change. A lock older than a minute
// was left by a command that died.
function locked(dir, server, fn) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, `${server}.lock`);
  const until = Date.now() + 30_000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 60_000) { fs.rmSync(lock, { recursive: true, force: true }); continue; } } catch {}
      if (Date.now() > until) throw new Error("another tmux command is still running");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch {} }
}

const addressOf = (id) => String(id ?? "").replace(/^%/, "");
const format = (f, v) => String(f ?? "#{pane_id}")
  .replace(/#\{pane_id\}/g, v.pane ?? "").replace(/#\{window_name\}/g, v.window ?? "")
  .replace(/#\{window_id\}/g, v.window ? `@${v.window}` : "").replace(/#\{session_name\}/g, v.session ?? "");

// ---- Atrous ----

/** The atrous and atc programs (the app writes bin/tmux.json beside `tmux`), else theirs on the PATH. */
function programs() {
  let j = {};
  try { j = JSON.parse(fs.readFileSync(path.join(HOME, "bin", "tmux.json"), "utf8")); } catch {}
  const at = (p, name) => (typeof p === "string" && fs.existsSync(p) ? p : name);
  return { atrous: at(j.atrous, "atrous"), atc: at(j.atc, "atc") };
}

// The Atrous this file belongs to (its home: never another window's), and its core's session.
export function realAtrous({ atcSession = null } = {}) {
  const { atrous: bin, atc } = programs();
  const env = { ...process.env, ATROUS_HOME: HOME, ...(atcSession ? { ATC_SESSION: atcSession } : {}) };
  const run = (exe, args) => {
    const r = spawnSync(exe, args, { encoding: "utf8", windowsHide: true, timeout: 15000, env });
    if (r.error) throw new Error(`${path.basename(exe)}: ${r.error.message}`);
    return { code: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  return {
    do(name, args) {
      const r = run(bin, ["do", name, JSON.stringify(args)]);
      let reply = null;
      try { reply = JSON.parse(r.out); } catch {}
      if (r.code !== 0 || reply?.error) throw new Error(reply?.error ?? (r.err.trim() || `atrous do ${name} failed`));
      return reply;
    },
    ls() { return JSON.parse(run(bin, ["ls"]).out); },
    get(address) { return JSON.parse(run(atc, ["get", address]).out); },
    status() { return JSON.parse(run(bin, ["status"]).out); },
    label(address, labels) {
      const pairs = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
      if (pairs.length) run(atc, ["label", address, ...pairs]);
    },
  };
}

// The tab a terminal is in, and the panes of that tab, from `atrous ls`.
function tabOf(list, address) {
  for (const s of list?.spaces ?? []) for (const t of s.tabs ?? []) {
    const here = (t.terminals ?? []).find((x) => x.terminal === address);
    if (here) return { tab: t.id, pane: here.pane, terminals: (t.terminals ?? []).filter((x) => x.pane) };
  }
  return null;
}

/** The process that started process `pid` (null when unknown). */
export function parentPid(pid, platform = process.platform) {
  const r = platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").ParentProcessId`], { encoding: "utf8", windowsHide: true, timeout: 10000 })
    : spawnSync("ps", ["-o", "ppid=", "-p", String(Number(pid))], { encoding: "utf8", timeout: 5000 });
  const n = Number(String(r.stdout ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** A lead whose tmux calls came without its terminal's environment (Claude Code 2.1.346 runs
 * every one with a narrowed one, so none said ATC_TERMINAL_ID, no pane opened, and Claude ran
 * the teammates inside the lead instead): the terminal running that Claude Code, the pid in the
 * server's name (claude-swarm-<pid>), or its launcher (its parent), as the core's foreground
 * program; with the account that terminal says it runs on. null when no terminal does.
 * `parentOf`: for tests. */
export function findLead(server, atrous, { parentOf = parentPid, home = HOME } = {}) {
  const m = /^claude-swarm-(\d+)$/.exec(server ?? "");
  if (!m) return null;
  const pids = new Set([Number(m[1])]);
  try { const parent = parentOf(Number(m[1])); if (parent) pids.add(parent); } catch {}
  const list = atrous.ls();
  for (const s of list?.spaces ?? []) for (const t of s.tabs ?? []) for (const x of t.terminals ?? []) {
    let info = null;
    try { info = atrous.get(x.terminal); } catch { continue; }
    if (!pids.has(Number(info?.foreground?.pid)) && !pids.has(Number(info?.pid))) continue;
    const account = info?.labels?.["atrous-account"] ?? null;
    const id = /^claude:(.+)$/.exec(account ?? "")?.[1];
    return { lead: x.terminal, account, config: id && id !== "default" ? path.join(home, "accounts", "claude", id) : null };
  }
  return null;
}

// ---- the commands ----

/** Runs one tmux command line. Returns { code, out, err }. `atrous`, `stateDir`: for tests. */
export function tmux(argv, options = {}) {
  const { server, command } = tmuxArgs(argv);
  if (command === "-V") return { code: 0, out: "tmux 3.4 (Atrous)\n" };
  return locked(options.stateDir ?? DIR, server, () => commandLine(argv, options));
}

function commandLine(argv, { atrous = null, env = process.env, now = Date.now(), stateDir = DIR, findOptions = {} } = {}) {
  const { server, command, flags, opts, rest } = tmuxArgs(argv);
  const state = load(stateDir, server);
  // Claude starts its swarm session with a narrowed environment: the lead (this Claude Code's
  // terminal), the core session, and the lead's account (the launcher's ATROUS_ACCOUNT, and its
  // config folder) are kept from the calls that have them (has-session comes first).
  const lead0 = { lead: env.ATC_TERMINAL_ID, atcSession: env.ATC_SESSION ?? null, account: env.ATROUS_ACCOUNT ?? null,
    config: env.CLAUDE_CONFIG_DIR ?? null, run: env.ATROUS_TEAM_RUN ?? null };
  if (env.ATC_TERMINAL_ID && Object.entries(lead0).some(([k, v]) => (state[k] ?? null) !== v)) {
    Object.assign(state, lead0);
    save(stateDir, server, state);
  }
  atrous ??= realAtrous({ atcSession: state.atcSession });
  if (!state.lead && ["new-session", "new-window", "split-window"].includes(command)) {
    let found = null;
    try { found = findLead(server, atrous, findOptions); } catch {}
    if (found) { Object.assign(state, found); save(stateDir, server, state); }
  }
  const lead = state.lead ?? null;
  const ok = (out = "") => ({ code: 0, out });
  const fail = (err) => ({ code: 1, err: `tmux (Atrous): ${err}\n` });
  const target = opts.get("-t") ?? "";
  const [targetSession, targetWindow] = target.split(":");
  const panesOf = (session, window) => Object.entries(state.panes)
    .filter(([, p]) => (!session || p.session === session) && (!window || p.window === window)).map(([id]) => id);

  // A pane for a teammate: off the lead's (the first), else off the last one. Runs the holder.
  const newPane = (session, window) => {
    if (!lead) throw new Error("no Atrous terminal runs this Claude Code (no ATC_TERMINAL_ID, and none shows its process)");
    const list = atrous.ls();
    const home = tabOf(list, lead);
    if (!home) throw new Error(`no pane shows ${lead}`);
    // A teammate that ended by itself (its pane closed with it) is no longer listed.
    const live = new Set((list?.spaces ?? []).flatMap((s) => (s.tabs ?? []).flatMap((t) => (t.terminals ?? []).map((x) => x.terminal))));
    for (const [k, p] of Object.entries(state.panes)) if (!live.has(p.terminal)) delete state.panes[k];
    const mine = panesOf(session, window).map(addressOf);
    const after = [...mine].reverse().map((a) => home.terminals.find((x) => x.terminal === a)).find(Boolean);
    // A split focuses the new pane: someone typing in this tab keeps the keyboard.
    let shown = null;
    try { shown = atrous.status(); } catch {}
    const reply = atrous.do("pane.split", {
      direction: after ? "down" : "right", pane: (after ?? home).pane,
      argv: [process.execPath, fileURLToPath(import.meta.url), "__hold"],
    });
    const id = `%${reply.terminal}`;
    state.panes[id] = { session, window, pane: reply.pane, terminal: reply.terminal, at: now };
    // A Claude Code (atrous.agent) of this lead's team, on the lead's account (atrous-account:
    // Settings counts it there); select-pane and set-option add its name and color.
    atrous.label(reply.terminal, { "atrous.lead": lead, "atrous.agent": "claude", ...(state.account ? { "atrous-account": state.account } : {}) });
    arrange(atrous, state, lead);
    if (shown?.tab === home.tab && shown.focused_pane) {
      try { atrous.do("pane.focus", { pane: shown.focused_pane }); } catch {}
    }
    return id;
  };

  switch (command) {
    case "has-session": {
      return state.sessions[targetSession] ? ok() : { code: 1, err: `can't find session: ${targetSession}\n` };
    }
    case "new-session": {
      prune(stateDir, server, now);
      const session = opts.get("-s") ?? "0", window = opts.get("-n") ?? "0";
      if (state.sessions[session]) return fail(`duplicate session: ${session}`);
      state.sessions[session] = { windows: [window] };
      let id;
      try { id = newPane(session, window); } catch (e) { return fail(e.message); }
      save(stateDir, server, state);
      return ok(flags.has("-P") ? `${format(opts.get("-F"), { pane: id, window, session })}\n` : "");
    }
    case "new-window": {
      const session = targetSession || Object.keys(state.sessions)[0], window = opts.get("-n") ?? String(Date.now());
      if (!state.sessions[session]) return fail(`can't find session: ${session}`);
      state.sessions[session].windows.push(window);
      let id;
      try { id = newPane(session, window); } catch (e) { return fail(e.message); }
      save(stateDir, server, state);
      return ok(flags.has("-P") ? `${format(opts.get("-F"), { pane: id, window, session })}\n` : "");
    }
    case "list-windows": {
      const s = state.sessions[targetSession];
      return s ? ok(s.windows.map((w) => `${format(opts.get("-F") ?? "#{window_name}", { window: w, session: targetSession })}\n`).join("")) : fail(`can't find session: ${targetSession}`);
    }
    case "list-panes": {
      const ids = target.startsWith("%") ? [target] : panesOf(targetSession, targetWindow);
      return ok(ids.map((id) => `${format(opts.get("-F"), { pane: id, window: state.panes[id]?.window, session: state.panes[id]?.session })}\n`).join(""));
    }
    case "split-window": {
      const from = state.panes[target];
      if (!from) return fail(`can't find pane: ${target}`);
      let id;
      try { id = newPane(from.session, from.window); } catch (e) { return fail(e.message); }
      save(stateDir, server, state);
      return ok(flags.has("-P") ? `${format(opts.get("-F"), { pane: id, window: from.window, session: from.session })}\n` : "");
    }
    case "respawn-pane": {
      const p = state.panes[target];
      if (!p) return fail(`can't find pane: ${target}`);
      const line = respawnLine(rest);
      let cmd;
      try { cmd = teammateCommand(line); } catch (e) { return fail(e.message); }
      const job = { at: now, config: state.config ?? null };
      if (state.run) {
        // Claude may copy the lead's headers into the command, or forward an
        // empty base URL. The holder registers a separate key on the same gateway.
        cmd.env = paneEnv(cmd.env);
        Object.assign(job, { cmd, run: state.run, lead });
      } else job.line = line;
      // Outside the gateway Claude may forward provider keys. Keep the job
      // private and remove it as soon as the holder reads it.
      fs.mkdirSync(stateDir, { recursive: true });
      const file = path.join(stateDir, `run-${p.terminal}.json`);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(job), { mode: 0o600 });
      replaceFile(`${file}.tmp`, file);
      return ok();
    }
    case "select-pane": {
      const p = state.panes[target];
      if (p && opts.has("-T")) {
        p.name = opts.get("-T");
        atrous.label(p.terminal, { "atrous.teammate": p.name });
        save(stateDir, server, state);
      }
      return ok();
    }
    case "set-option": {
      const p = state.panes[target];
      const [option, value] = rest;
      const color = /(?:^|,)fg=([\w]+)/.exec(value ?? "")?.[1];
      if (p && option === "pane-border-style" && color) {
        p.color = COLORS[color] ?? color;
        atrous.label(p.terminal, { "atrous.color": p.color });
        save(stateDir, server, state);
      }
      return ok();
    }
    case "kill-pane": {
      const p = state.panes[target];
      if (!p) return fail(`can't find pane: ${target}`);
      try { atrous.do("pane.close", { pane: p.pane }); } catch {}
      delete state.panes[target];
      for (const [name, s] of Object.entries(state.sessions)) if (!panesOf(name).length) delete state.sessions[name];
      arrange(atrous, state, lead);
      save(stateDir, server, state);
      return ok();
    }
    case "kill-session": {
      for (const id of panesOf(targetSession)) {
        try { atrous.do("pane.close", { pane: state.panes[id].pane }); } catch {}
        delete state.panes[id];
      }
      delete state.sessions[targetSession];
      save(stateDir, server, state);
      return ok();
    }
    case "select-layout": case "resize-pane": case "display-message": case "refresh-client":
      return ok();
    default:
      return fail(`unsupported command: ${command ?? "(none)"}`);
  }
}

// Each Claude Code lead has a server of its own (claude-swarm-<pid>): those of leads gone a week go.
function prune(dir, keep, now) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    const file = path.join(dir, n);
    try { if (n !== `${keep}.json` && now - fs.statSync(file).mtimeMs > 7 * 86_400_000) fs.rmSync(file, { force: true }); } catch {}
  }
}

// The lead on the left and its teammates stacked on the right, when its tab holds just them.
function arrange(atrous, state, lead) {
  if (!lead) return;
  try {
    const home = tabOf(atrous.ls(), lead);
    if (!home) return;
    const team = new Set(Object.values(state.panes).map((p) => p.terminal));
    const others = home.terminals.filter((x) => x.terminal !== lead);
    if (!others.length || others.some((x) => !team.has(x.terminal))) return;
    const order = Object.values(state.panes).sort((a, b) => a.at - b.at).map((p) => others.find((x) => x.terminal === p.terminal)).filter(Boolean);
    const cells = [home.pane, ...order.map((x) => x.pane)];
    atrous.do("tab.arrange", { tab: home.tab, layout: cells.length === 2 ? "two-columns" : "left-and-stack", cells });
  } catch {}
}

// ---- the holder: what a teammate's pane runs until Claude says what goes there ----

/** The process id of the lead whose team has the pane of terminal `me`: its server is named
 * claude-swarm-<the lead Claude Code's pid>. null while no state says (the pane is new). */
export function leadOf(dir, me) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const name of names) {
    const m = /^claude-swarm-(\d+)\.json$/.exec(name);
    if (!m) continue;
    try {
      const panes = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")).panes ?? {};
      if (Object.values(panes).some((p) => p?.terminal === me)) return Number(m[1]);
    } catch {}
  }
  return null;
}

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

/** A teammate's environment: the holder's (`base`), in its lead's account folder (`job.config`,
 * CLAUDE_CONFIG_DIR: the holder's pane starts from the core's environment, not the lead's),
 * then what Claude's command sets itself. */
export function teammateEnv(job, cmd, base = process.env) {
  return { ...base, ...(job?.config ? { CLAUDE_CONFIG_DIR: job.config } : {}), ...cmd.env };
}

/** The program to run for a teammate. Claude names its own executable, which a Claude Code update
 * while the lead runs takes away: on Windows npm renames a running claude.exe to claude.exe.old.<n>,
 * and the update may land in another npm folder. Every teammate then failed with "spawn …claude.exe
 * ENOENT". A program that is gone: the same one on the teammate's PATH (`env`), by name or in an
 * npm global folder's node_modules (Windows: <dir>/node_modules, else <dir>/../lib/node_modules).
 * `platform`, `exists`: for tests. */
export function programOf(exe, env = process.env, { platform = process.platform, exists = fs.existsSync } = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  if (!exe || !p.isAbsolute(exe) || exists(exe)) return exe;
  const name = p.basename(exe);
  const norm = exe.replace(/\\/g, "/");
  const at = norm.lastIndexOf("/node_modules/");
  const pkg = at < 0 ? null : norm.slice(at + "/node_modules/".length);
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  for (const dir of String((key && env[key]) ?? "").split(p.delimiter)) {
    if (!dir || !p.isAbsolute(dir)) continue;
    const found = [
      ...(pkg ? [p.join(dir, "node_modules", pkg), p.join(dir, "..", "lib", "node_modules", pkg)] : []),
      p.join(dir, name),
    ].find((c) => c !== exe && exists(c));
    if (found) return found;
  }
  return exe;
}

// A teammate and what it started (its MCP servers, its shells).
function endTree(child) {
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else child.kill("SIGTERM");
}

async function hold() {
  const me = process.env.ATC_TERMINAL_ID;
  const file = path.join(DIR, `run-${me}.json`);
  process.stdout.write("\x1b[2mStarting a Claude Code teammate…\x1b[0m\r\n");
  for (let waited = 0; ; waited += 100) {
    let job = null;
    try { job = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    if (job) {
      try { fs.rmSync(file, { force: true }); } catch {}
      let cmd, env, member;
      try {
        cmd = job.run ? job.cmd : teammateCommand(job.line);
        env = teammateEnv(job, cmd);
        if (job.run) member = await joinTeam(HOME, job, env);
      } catch (e) { console.error(`Couldn't start the teammate: ${e.message}`); return 1; }
      const exe = programOf(cmd.argv[0], member?.env ?? env);
      return await new Promise((resolve) => {
        const child = spawn(exe, cmd.argv.slice(1), { cwd: cmd.cwd ?? process.cwd(), env: member?.env ?? env, stdio: "inherit" });
        // A lead that ended without shutting its team down (it crashed, was killed, or its
        // terminal closed) leaves no one to talk to: the teammate ends too, and its pane closes.
        let lead = null;
        const watch = setInterval(() => {
          lead ??= leadOf(DIR, me);
          if (lead && !alive(lead)) { clearInterval(watch); endTree(child); }
        }, 2000);
        child.on("error", (e) => {
          clearInterval(watch);
          console.error(`Couldn't start the teammate: ${e.message}`);
          if (e.code === "ENOENT") console.error("Claude Code isn't there anymore (an update moved it?) and no claude was found on the PATH. Start the lead again.");
          resolve(1);
        });
        child.on("exit", (code) => { clearInterval(watch); resolve(code ?? 1); });
      }).finally(() => member?.leave());
    }
    if (waited > 120_000) { console.error("Claude Code didn't send this teammate's command."); return 1; }
    await new Promise((r) => setTimeout(r, 100));
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const argv = process.argv.slice(2);
  if (argv[0] === "__hold") process.exitCode = await hold();
  else {
    let r;
    try { r = tmux(argv); } catch (e) { r = { code: 1, err: `tmux (Atrous): ${e.message}\n` }; }
    if (r.out) process.stdout.write(r.out);
    if (r.err) process.stderr.write(r.err);
    process.exitCode = r.code;
  }
}
