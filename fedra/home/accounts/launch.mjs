// Owns only the CLI it starts and leaves native stdio attached to its terminal.
// Claude can route requests over a loopback gateway. Other eligible launches
// can exit and resume their exact saved chat after a confirmed quota error.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { binding, chooseAccount, claudeRecord, claudeQuotaRecord, codexRecord, quotaMessage, recovered, resumeArgs, UUID } from "./handoff.mjs";
import { codexGateway, codexLogin, codexOverrides } from "./codex-gateway.mjs";
import { claudeGateway, claudeOauth, freshClaudeToken } from "./claude-gateway.mjs";
import { overridesClaude, teamGateway, withGateway } from "./team-gateway.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const VAR = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };
const title = account => String(account.name || account.email || account.id).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 120);
const readJson = async file => { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; } };
const exists = async file => { try { await fs.access(file); return true; } catch { return false; } };
const overridesClaudeAuth = settings => settings?.apiKeyHelper || settings?.forceLoginMethod === "console" ||
  overridesClaude(settings?.env);
const agentTeamsEnabled = env => /^(?:1|true|yes|on)$/i.test(env?.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS);

export function invocation(tool, command, args, platform = process.platform) {
  if (platform !== "win32" || /\.exe$/i.test(command)) return { command, args };
  if (/\.(?:ps1|cmd)$/i.test(command)) {
    const root = path.dirname(command);
    // npm's known shims: invoke their actual entry points with an argv array. Passing a
    // prompt through cmd /c would interpret shell metacharacters and lose quoted arguments.
    return { npm: tool === "codex" ? path.join(root, "node_modules/@openai/codex/bin/codex.js")
      : path.join(root, "node_modules/@anthropic-ai/claude-code/bin/claude.exe"), fallback: command, args };
  }
  return { command, args };
}

async function executable(tool, command) {
  const plan = invocation(tool, command, []);
  if (!plan.npm) return { command, prefix: [] };
  if (await exists(plan.npm)) return /\.js$/i.test(plan.npm)
    ? { command: process.execPath, prefix: [plan.npm] } : { command: plan.npm, prefix: [] };
  if (/\.ps1$/i.test(command)) return { command: "powershell.exe", prefix: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", command] };
  throw new Error(`Use the ${tool} PowerShell launcher or executable instead of a cmd shim`);
}

/** Ends a CLI and what it started (Windows: the whole process tree; npm's codex.js runs the real
 * codex.exe as its child). */
export function stopTree(child, platform = process.platform) {
  if (!child?.pid || child.exitCode !== null) return;
  if (platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).once("error", () => child.kill());
    return;
  }
  child.kill("SIGTERM");
  setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 3000).unref();
}

function start(exe, args, env, cwd) {
  const child = spawn(exe.command, [...exe.prefix, ...args], { env, cwd, stdio: "inherit", windowsHide: true });
  const done = new Promise(resolve => {
    child.once("error", error => resolve({ code: 127, error }));
    child.once("exit", (code, signal) => resolve({ code: code ?? 1, signal }));
  });
  return { child, done };
}

async function capture(command, args, env = process.env) {
  return new Promise(resolve => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let text = "";
    const timer = setTimeout(() => { child.kill(); resolve({ code: 124, text: "" }); }, 8000);
    child.stdout.on("data", b => { if (text.length < 100_000) text += b; });
    child.stderr.on("data", () => {});
    child.once("error", () => { clearTimeout(timer); resolve({ code: 127, text: "" }); });
    child.once("exit", code => { clearTimeout(timer); resolve({ code, text }); });
  });
}

class Lines {
  constructor(file) { this.file = file; this.offset = 0; this.partial = ""; }
  async read() {
    let handle;
    try {
      handle = await fs.open(this.file, "r");
      const stat = await handle.stat();
      if (stat.size < this.offset) { this.offset = 0; this.partial = ""; }
      const size = Math.min(4 * 1024 * 1024, stat.size - this.offset);
      if (!size) return [];
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, this.offset);
      this.offset += bytesRead;
      const lines = (this.partial + buffer.toString("utf8", 0, bytesRead)).split("\n");
      this.partial = lines.pop().slice(-2 * 1024 * 1024);
      return lines;
    } catch { return []; }
    finally { await handle?.close(); }
  }
}

// Read only the metadata of the session ID reported by this launch. Never use --last or
// select a conversation by cwd/mtime: several agents may be working in the same repository.
export async function codexSession(home, id) {
  if (!UUID.test(id)) return null;
  const matches = [];
  let visited = 0;
  async function walk(dir, depth = 0) {
    if (depth > 3 || ++visited > 4000) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file, depth + 1);
      else if (entry.name.endsWith(`${id}.jsonl`)) matches.push(file);
    }
  }
  await walk(path.join(home, "sessions"));
  if (matches.length !== 1) return null;
  const reader = new Lines(matches[0]);
  for (const line of await reader.read()) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.type !== "session_meta") continue;
    const meta = row.payload;
    if ((meta?.id ?? meta?.session_id) !== id || meta.source !== "cli" || !path.isAbsolute(meta.cwd ?? "")) return null;
    return { id, cwd: meta.cwd, transcript: matches[0] };
  }
  return null;
}

function settingsArgs(args, file) {
  const result = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--settings") { i++; continue; }
    if (args[i].startsWith("--settings=")) continue;
    result.push(args[i]);
  }
  return [...result, "--settings", file];
}

async function suppliedClaudeSettings(args) {
  let settings = {};
  for (let i = 0; i < args.length; i++) {
    const value = args[i] === "--settings" ? args[++i] : args[i].startsWith("--settings=") ? args[i].slice(11) : null;
    if (value === null) continue;
    settings = value.trim().startsWith("{") ? JSON.parse(value) : JSON.parse(await fs.readFile(value, "utf8"));
  }
  return settings;
}

async function claudeSettings(args, dir, settings) {
  settings.hooks = { ...settings.hooks };
  for (const event of ["SessionStart", "UserPromptSubmit", "StopFailure"]) {
    settings.hooks[event] = [...(settings.hooks[event] ?? []), { ...(event === "StopFailure" ? { matcher: "rate_limit" } : {}), hooks: [{ type: "command", command: process.execPath, args: [SELF, "hook"], timeout: 5 }] }];
  }
  const file = path.join(dir, "claude-settings.json");
  await fs.writeFile(file, JSON.stringify(settings), { mode: 0o600 });
  return settingsArgs(args, file);
}

/** The state tmux.mjs keeps for a lead's team server (claude-swarm-<pid>), started with who the
 * lead is. A file left by an earlier process with the same pid is replaced. */
export async function seedTeam(dir, pid, lead) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `claude-swarm-${pid}.json`);
  await fs.writeFile(`${file}.${process.pid}.tmp`, JSON.stringify({ sessions: {}, panes: {}, ...lead }));
  await fs.rename(`${file}.${process.pid}.tmp`, file);
}

/** `env` with `dir` first on its PATH (Windows names it Path, any case). */
export function withPath(env, dir, platform = process.platform) {
  const key = Object.keys(env).find(k => platform === "win32" ? k.toUpperCase() === "PATH" : k === "PATH") ?? "PATH";
  return { ...env, [key]: env[key] ? `${dir}${platform === "win32" ? ";" : ":"}${env[key]}` : dir };
}

/**
 * Agent teams: Claude Code's teammates as Atrous panes beside this one (tmux.mjs), through the
 * `tmux` the app keeps in <home>/bin. { args, env } for that, or null: not a Claude Code in an
 * Atrous terminal, no `tmux` there, or the person chose a teammate mode (flag, settings, /config).
 */
export async function teammatePanes({ args, env, config, cwd, home, platform = process.platform }) {
  if (!env.ATC_TERMINAL_ID || args.some(a => /^(?:--teammate-mode(?:=|$)|--print(?:=|$)|-p$)/.test(a))) return null;
  const bin = path.join(home, "bin");
  if (!await exists(path.join(bin, platform === "win32" ? "tmux.exe" : "tmux"))) return null;
  // /config writes the global config: <config>/.claude.json, or ~/.claude.json beside ~/.claude.
  const own = [path.join(config, "settings.json"), path.join(config, ".claude.json"), path.join(cwd, ".claude", "settings.json"), path.join(cwd, ".claude", "settings.local.json")];
  if (path.resolve(config) === path.resolve(os.homedir(), ".claude")) own.push(path.join(os.homedir(), ".claude.json"));
  for (const file of own) if ((await readJson(file))?.teammateMode) return null;
  return { args: ["--teammate-mode", "tmux", ...args], env: { ...withPath(env, bin, platform), ATROUS_NODE: process.execPath } };
}

const sameDir = (a, b, platform) => {
  const n = p => path.resolve(String(p).replace(/^\\\\\?\\/, ""));
  return platform === "win32" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

/** Shipped skills no agent gets any more: still in <home>/skills so their install.mjs can take
 * old links away (my-chrome). atrous-browser: agents test pages with Playwright instead. */
export const RETIRED_SKILLS = new Set(["atrous-browser"]);

/**
 * `atrous.resume` (docs/labels.md: the argv the core runs when this terminal comes back after its
 * core was lost) made exact: the app writes the agent's "newest conversation in this folder" form
 * (Claude Code `--continue`, Codex `resume --last`), which brings every agent of a folder back on
 * the same conversation. This one's session ID instead, in the same wrapper (the words of a
 * PowerShell `& '…' '…'` line, or argv words), or null when it has neither form.
 */
export function exactResume(argv, tool, session) {
  if (!UUID.test(session ?? "") || !Array.isArray(argv)) return null;
  const [from, to] = tool === "codex" ? [["resume", "--last"], ["resume", session]] : [["--continue"], ["--resume", session]];
  const out = [...argv];
  for (let i = 0; i < out.length; i++) {
    if (from.every((w, k) => out[i + k] === w)) { out.splice(i, from.length, ...to); return out; }
  }
  const quoted = words => words.map(w => `'${w}'`).join(" ");
  for (let i = 0; i < out.length; i++) {
    if (typeof out[i] === "string" && out[i].startsWith("& ") && out[i].endsWith(` ${quoted(from)}`)) {
      out[i] = `${out[i].slice(0, -quoted(from).length)}${quoted(to)}`;
      return out;
    }
  }
  return null;
}

/**
 * Fedra's agent skills (<home>/skills: atrous-agents) for a Claude Code started
 * inside Atrous, as a plugin for that session only (--plugin-dir): a Claude Code in any other
 * terminal (Ghostty, iTerm, VS Code) never sees them, and nothing goes in ~/.claude/skills.
 * <home>/data/claude-plugin is that plugin: its manifest, and a link (junction on Windows) per
 * skill the person hasn't switched off (shared.json "<name>.link": false). Its folder, or null.
 */
export async function claudePlugin({ home, env, platform = process.platform }) {
  if (!env.ATC_TERMINAL_ID) return null;
  const shipped = path.join(home, "skills");
  let names;
  try { names = (await fs.readdir(shipped, { withFileTypes: true })).filter(d => d.isDirectory() && !d.name.startsWith(".")).map(d => d.name); }
  catch { return null; }
  const shared = await readJson(path.join(home, "shared.json")) ?? {};
  const want = [];
  for (const name of names) if (!RETIRED_SKILLS.has(name) && shared[`${name}.link`] !== false && await exists(path.join(shipped, name, "SKILL.md"))) want.push(name);
  if (!want.length) return null;
  const root = path.join(home, "data", "claude-plugin"), skills = path.join(root, "skills");
  await fs.mkdir(path.join(root, ".claude-plugin"), { recursive: true });
  await fs.mkdir(skills, { recursive: true });
  const manifest = JSON.stringify({ name: "atrous", description: "Atrous's skills for the agents it runs: reaching other agents by their Atrous ID.", author: { name: "Atrous" } }, null, 2);
  const file = path.join(root, ".claude-plugin", "plugin.json");
  if (await fs.readFile(file, "utf8").catch(() => null) !== manifest) await fs.writeFile(file, manifest);
  for (const name of new Set([...want, ...await fs.readdir(skills).catch(() => [])])) {
    const at = path.join(skills, name), to = path.join(shipped, name);
    let st = null;
    try { st = await fs.lstat(at); } catch {}
    if (st && !st.isSymbolicLink()) continue; // not a link of ours: left alone
    const target = st ? await fs.readlink(at).catch(() => null) : null;
    if (want.includes(name) && target && sameDir(target, to, platform)) continue;
    // Several launches at once: a link another one just made is as good.
    if (st) await (platform === "win32" ? fs.rmdir(at) : fs.unlink(at)).catch(() => {});
    if (want.includes(name)) await fs.symlink(to, at, platform === "win32" ? "junction" : "dir").catch(e => { if (e.code !== "EEXIST") throw e; });
  }
  return root;
}

const TURN_OVER = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);
const rowText = row => {
  const c = row.message?.content;
  return typeof c === "string" ? c : Array.isArray(c) ? c.filter(b => b?.type === "text").map(b => b.text).join("") : "";
};

/**
 * Whether a Claude Code session's own turn (its main thread, not its subagents or teammates) is
 * running, from its transcript's lines (file order, JSON text or parsed): "working", "idle", or
 * null when none of them says. The last of these decides: a model call (`api-request`, main
 * thread), a reply that goes on (tool use) or anything the session was sent (a prompt, a tool's
 * result, a message: its hooks may run before the model is called) is working; a reply that
 * ends the turn, the turn's end (`stop_hook_summary`, `turn_duration`) or an interruption is idle.
 */
export function claudeTurn(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let row = lines[i];
    if (typeof row === "string") { try { row = JSON.parse(row); } catch { continue; } }
    if (!row || typeof row !== "object" || row.isSidechain || row.agentId) continue;
    if (row.type === "system" && (row.subtype === "stop_hook_summary" || row.subtype === "turn_duration")) return "idle";
    if (row.type === "api-request") {
      if (String(row.querySource ?? "repl_main_thread").startsWith("repl_main_thread")) return "working";
    } else if (row.type === "assistant") {
      return row.isApiErrorMessage || TURN_OVER.has(row.message?.stop_reason) ? "idle" : "working";
    } else if (row.type === "user") return /^\[Request interrupted by user/.test(rowText(row)) ? "idle" : "working";
  }
  return null;
}

async function transcriptTurn(file) {
  let handle;
  try {
    handle = await fs.open(file, "r");
    const { size } = await handle.stat();
    // Model call records can be large: the last 64 KB usually decide, else the last MB.
    for (const want of [64_000, 1_000_000]) {
      const n = Math.min(want, size), buffer = Buffer.alloc(n);
      await handle.read(buffer, 0, n, size - n);
      const turn = claudeTurn(buffer.toString("utf8").split("\n"));
      if (turn || n === size) return turn;
    }
    return null;
  } catch { return null; } finally { await handle?.close(); }
}

/**
 * Whether a Claude Code's own turn is over while it still reports itself working. Claude Code
 * counts work it handed off as its own: subagents and workflows in the background, and teammates
 * in panes, which it never counts as idle (2.1.322-2.1.330). So it reports `working` (OSC 7501)
 * while they run, even waiting at its prompt. Each call reads the transcript of the Claude Code
 * with process id `pid` (config folder `config`, its session in <config>/sessions/<pid>.json) and
 * says "idle" once its own turn has been over for `settle` ms (a prompt's hooks run before the
 * prompt shows there), else "". The app shows a `working` agent with atrous.own-turn=idle as
 * idle; any other report of its own is shown as it is.
 */
export function ownTurn({ config, pid, settle = 2000, now = Date.now }) {
  let seen = null, last = null, since = 0;
  return async () => {
    const info = await readJson(path.join(config, "sessions", `${pid}.json`));
    if (!UUID.test(info?.sessionId ?? "") || typeof info.cwd !== "string") return "";
    // Its registry says what it reports: idle needs no transcript read.
    if (info.status === "idle") return "";
    const file = path.join(config, "projects", info.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${info.sessionId}.jsonl`);
    const stat = await fs.stat(file).catch(() => null);
    if (!stat) return "";
    const key = `${file}\0${stat.size}\0${stat.mtimeMs}`;
    if (key !== seen) { seen = key; since = now(); last = await transcriptTurn(file); }
    return last === "idle" && now() - since >= settle ? "idle" : "";
  };
}

async function emitHook() {
  // No prompt, transcript contents, token or raw API error is persisted in the handoff event.
  const file = process.env.ATROUS_ACCOUNT_EVENTS;
  if (!file) return;
  let input = "";
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 128_000) return; }
  let p; try { p = JSON.parse(input); } catch { return; }
  if (!UUID.test(p.session_id ?? "") || p.agent_id) return;
  const record = { hook_event_name: p.hook_event_name, session_id: p.session_id, cwd: p.cwd, transcript_path: p.transcript_path, model: p.model,
    error: p.error, quota: quotaMessage(p.last_assistant_message) || quotaMessage(p.error_details) };
  // A launch folder pruned under a launcher that was killed: nothing listens, and no hook error.
  await fs.appendFile(file, JSON.stringify(record) + "\n", { mode: 0o600 }).catch(() => {});
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/**
 * data/account-runs/run-*: each monitored launch's private folder (hook events, Claude Code's
 * settings, Codex's log), removed when its launcher ends. A launcher killed with its terminal (the
 * app closed, a reboot) leaves its folder behind. At each launch, a folder goes when its launcher
 * is gone (owner.json: its process id), or, from launchers older than that file, once nothing in
 * it changed for 3 days; `keep` and folders in use stay. How many went.
 */
export async function pruneRuns(root, { keep = null, now = Date.now(), isAlive = alive } = {}) {
  let names;
  try { names = await fs.readdir(root, { withFileTypes: true }); } catch { return 0; }
  let removed = 0;
  for (const entry of names) {
    if (!entry.isDirectory() || !entry.name.startsWith("run-")) continue;
    const dir = path.join(root, entry.name);
    if (keep && sameDir(dir, keep, process.platform)) continue;
    const owner = await readJson(path.join(dir, "owner.json"));
    let finished;
    if (Number.isInteger(owner?.pid)) finished = owner.pid !== process.pid && !isAlive(owner.pid);
    else {
      let newest = 0;
      for (const f of [dir, ...(await fs.readdir(dir).catch(() => [])).map(n => path.join(dir, n))]) {
        newest = Math.max(newest, (await fs.stat(f).catch(() => null))?.mtimeMs ?? 0);
      }
      finished = now - newest > 3 * 86_400_000;
    }
    // A file still held open (Windows: a CLI's log) keeps its folder.
    if (finished && await fs.rm(dir, { recursive: true }).then(() => true, () => false)) removed++;
  }
  return removed;
}

async function claudeQuota(session, home) {
  if (!session?.transcript) return false;
  let handle;
  try {
    const root = await fs.realpath(path.join(home, "projects"));
    const file = await fs.realpath(session.transcript);
    const relative = path.relative(root, file);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
    handle = await fs.open(file, "r");
    const stat = await handle.stat(), size = Math.min(256_000, stat.size);
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, stat.size - size);
    const lines = buffer.toString("utf8").trim().split("\n").reverse();
    for (const line of lines) {
      let row; try { row = JSON.parse(line); } catch { continue; }
      if (row.type === "user" && !row.isMeta) return false;
      if (row.type === "assistant" && !row.isSidechain && !row.agentId) return claudeQuotaRecord(row, session.id);
    }
  } catch {}
  finally { await handle?.close(); }
  return false;
}

/**
 * The model a Claude Code session runs, for the limits that bind it (a model's own weekly limit
 * binds only that model): its last reply's model in the transcript (what /model picked too), else
 * how it was started: --model, ANTHROPIC_MODEL, then settings (the project's local and shared, the
 * account's). "" when nothing says: then only the limits all models share apply.
 */
export async function claudeModel({ transcript, args = [], env = {}, config, cwd }) {
  let handle;
  try {
    handle = await fs.open(transcript, "r");
    const { size } = await handle.stat(), n = Math.min(256_000, size), buffer = Buffer.alloc(n);
    await handle.read(buffer, 0, n, size - n);
    for (const line of buffer.toString("utf8").split("\n").reverse()) {
      let row; try { row = JSON.parse(line); } catch { continue; }
      const model = row?.message?.model;
      if (row?.type === "assistant" && !row.isSidechain && !row.agentId && typeof model === "string" && model && !model.startsWith("<")) return model;
    }
  } catch {} finally { await handle?.close(); }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--model" && args[i + 1]) return args[i + 1];
    if (args[i].startsWith("--model=")) return args[i].slice(8);
  }
  if (env.ANTHROPIC_MODEL) return env.ANTHROPIC_MODEL;
  for (const file of [path.join(cwd ?? "", ".claude", "settings.local.json"), path.join(cwd ?? "", ".claude", "settings.json"), path.join(config ?? "", "settings.json")]) {
    const model = (await readJson(file))?.model;
    if (typeof model === "string" && model) return model;
  }
  return "";
}

export async function supervise({ tool, command, args, accounts = HERE, env = process.env, interactive = Boolean(process.stdin.isTTY), executor, control, grace = 8000, fetchUpstream }) {
  if (!VAR[tool]) throw new Error("Unknown account tool");
  const exe = executor ?? await executable(tool, command);
  const atc = env.ATC_BIN || "atc";
  const terminal = env.ATC_TERMINAL_ID;
  const core = control ?? (args => capture(atc, args, env));
  const state = () => readJson(path.join(accounts, "state.json"));
  const usage = () => readJson(path.join(accounts, "usage.json"));
  const main = env[VAR[tool]] || path.join(os.homedir(), tool === "codex" ? ".codex" : ".claude");
  const homeFor = account => account.id === "default" ? main : account.dir;
  const valid = async account => account?.id === "default" || account?.dir && await exists(path.join(account.dir, ".atrous-account.json"));
  const label = async (name, value) => {
    if (terminal) await core(["label", terminal, `${name}=${value}`]);
  };
  // How the core brings this terminal back after a reboot (atrous.resume): made exact once the
  // session is known, for a conversation in the terminal's own folder (it comes back there).
  const startCwd = process.cwd();
  let resumeLabel = null, resumeFor = null;
  if (terminal) {
    const got = await core(["get", terminal, "--json"]).catch(() => null);
    try { resumeLabel = JSON.parse(JSON.parse(got?.text ?? "")?.labels?.["atrous.resume"] ?? "null"); } catch {}
  }
  let st = await state();
  let account = st?.accounts?.find(a => a.tool === tool && a.id === st.active?.[tool]);
  if (account?.pending || !await valid(account)) account = { tool, id: "default" };
  const failed = new Map(), runId = randomUUID();
  let launchCwd;
  try { launchCwd = process.cwd(); } catch (error) {
    // macOS privacy: the core (and so this terminal) may not read the folder (Documents, Desktop, ...).
    if (error.code === "EPERM" && process.platform === "darwin") {
      throw new Error(`macOS won't let Atrous read ${process.env.PWD || "this folder"}. In System Settings > Privacy & Security > Full Disk Access, turn on "Atrous Core", then open a new terminal.`);
    }
    throw error;
  }
  let launchArgs = args, session = null, generation = 0, stopped = false, pendingNotice = null;
  // ownLabel null: unknown. A launcher that was killed (its terminal came back after the core or
  // the computer restarted) can leave atrous.own-turn=idle behind, so the first poll writes it.
  let lastRun, gateway, peer = null, ownLabel = null;
  let gatewayLabels = Promise.resolve();
  const onSignal = signal => { stopped = true; if (lastRun?.child.exitCode === null) lastRun.child.kill(signal); };
  const onInterrupt = () => onSignal("SIGINT"), onTerminate = () => onSignal("SIGTERM");
  process.on("SIGINT", onInterrupt); process.on("SIGTERM", onTerminate);
  try {
    for (;;) {
      const home = homeFor(account);
      if (account.id !== "default") {
        // Its copies of the main settings: a refresh that fails (a file held open) leaves the
        // ones it has, never the agent unstarted.
        const synced = await capture(process.execPath, [path.join(accounts, "profile.mjs"), "sync", tool, home], env);
        if (synced.code !== 0) console.log(`Atrous: couldn't refresh the settings of account ${title(account)}; it starts with the ones it has.`);
        console.log(`Atrous account: ${title(account)}`);
      }
      await label("atrous-account", `${tool}:${account.id}`);
      // The main account runs exactly as without Atrous: its variable stays as the person left it
      // (normally unset). Setting CLAUDE_CONFIG_DIR, even to ~/.claude, makes Claude Code on macOS
      // look for its login under another Keychain entry, so it asks to log in again.
      // ATROUS_ACCOUNT: its agent team's panes (tmux.mjs) take the lead's account label.
      const childEnv = { ...env, ATROUS_ACCOUNT: `${tool}:${account.id}` };
      delete childEnv.ATROUS_TEAM_RUN;
      if (account.id !== "default") childEnv[VAR[tool]] = home;
      const pinnedAuth = tool === "codex"
        ? env.OPENAI_API_KEY || env.CODEX_API_KEY || env.CODEX_ACCESS_TOKEN
        : overridesClaude(env);
      // Interactive local account launches only; commands, API-key/provider runs, remote TUIs,
      // non-persistent sessions and custom options we cannot preserve are never restarted.
      let canMonitor = interactive && terminal && !pinnedAuth &&
        !args.some(a => /^(?:--remote|--cloud|--bg|--background|--tmux|--no-session-persistence|--safe-mode|--bare)/.test(a) || tool === "claude" && /^(?:--print(?:=|$)|-p$)/.test(a)) &&
        resumeArgs(tool, args, randomUUID()) !== null;
      if (canMonitor && tool === "claude") {
        const version = await capture(exe.command, [...exe.prefix, "--version"], childEnv);
        const match = /\b(\d+)\.(\d+)\.(\d+)/.exec(version.text);
        // Use the verified exec-form hook schema, including on Windows without Git Bash.
        // Older clients launch unchanged rather than guessing at shell quoting/schema support.
        canMonitor = Boolean(match && (Number(match[1]) > 2 || Number(match[1]) === 2 && (Number(match[2]) > 1 || Number(match[2]) === 1 && Number(match[3]) >= 318)));
      }
      let settings, teammateMode, agentTeams = agentTeamsEnabled(childEnv);
      if (canMonitor && tool === "claude") {
        settings = await suppliedClaudeSettings(launchArgs);
        const files = [path.join(home, "settings.json"), path.join(home, "settings.local.json")];
        // Project settings may be read from a parent of the terminal's working directory.
        for (let dir = launchCwd; ; dir = path.dirname(dir)) {
          files.push(path.join(dir, ".claude/settings.json"), path.join(dir, ".claude/settings.local.json"));
          if (dir === path.dirname(dir)) break;
        }
        const sources = [settings, ...await Promise.all(files.map(readJson))];
        canMonitor = !sources.some(overridesClaudeAuth);
        agentTeams ||= sources.some(s => agentTeamsEnabled(s?.env));
        if (agentTeams) {
          const index = launchArgs.findIndex(a => /^--teammate-mode(?:=|$)/.test(a));
          const flag = index < 0 ? null : launchArgs[index].split("=")[1] ?? launchArgs[index + 1];
          const global = path.resolve(home) === path.resolve(os.homedir(), ".claude") ? os.homedir() : home;
          teammateMode = flag || sources.find(s => s?.teammateMode)?.teammateMode || (await readJson(path.join(global, ".claude.json")))?.teammateMode;
        }
      }
      if (canMonitor && tool === "codex" && await codexOverrides(home, launchCwd, args, env)) canMonitor = false;
      let privateDir, inputArgs = launchArgs, reader, panes;
      let routed = account.id;
      if (canMonitor) {
        const root = path.join(path.dirname(accounts), "data/account-runs");
        if (generation === 0) await pruneRuns(root).catch(() => {});
        await fs.mkdir(root, { recursive: true });
        privateDir = await fs.mkdtemp(path.join(root, "run-"));
        await fs.chmod(privateDir, 0o700).catch(() => {});
        await fs.writeFile(path.join(privateDir, "owner.json"), JSON.stringify({ pid: process.pid })).catch(() => {});
        childEnv.ATROUS_ACCOUNT_EVENTS = path.join(privateDir, "events.jsonl");
        if (tool === "codex") {
          inputArgs = [...launchArgs, "-c", `log_dir=${JSON.stringify(privateDir)}`];
          const help = await capture(exe.command, [...exe.prefix, "--help"], childEnv);
          if (help.text.includes("--no-daemon") && !inputArgs.includes("--no-daemon")) inputArgs.unshift("--no-daemon");
          reader = new Lines(path.join(privateDir, "codex-tui.log"));
        } else {
          inputArgs = await claudeSettings(launchArgs, privateDir, settings);
          reader = new Lines(childEnv.ATROUS_ACCOUNT_EVENTS);
        }
      }
      // Not in launchArgs: a handoff resumes with the person's own options, and adds these again.
      const team = tool === "claude" && interactive && !teammateMode
        ? await teammatePanes({ args: inputArgs, env: childEnv, config: home, cwd: launchCwd, home: path.dirname(accounts) }) : null;
      let runtime = team?.env ?? childEnv;
      const multiple = st?.accounts?.some(a => a.tool === tool && !a.pending && a.id !== account.id);
      if (canMonitor && multiple) {
        const switched = (from, to, previousPickAt) => {
          routed = to.id;
          gatewayLabels = gatewayLabels.then(async () => {
            await label("atrous-account", `${tool}:${to.id}`);
            await label("atrous.account.handoff", JSON.stringify({ id: randomUUID(), phase: "routed", tool, from: from.id, to: to.id, name: title(to), previousPickAt }));
          }).catch(() => {});
        };
        const options = { initial: account, state, usage, switched, fetchUpstream };
        if (tool === "codex") {
          const token = async a => await valid(a) ? codexLogin(homeFor(a)) : null;
          if (await token(account)) {
            gateway = await codexGateway({ ...options, token });
            inputArgs = [...gateway.args, ...inputArgs];
          }
        } else if (!agentTeams || team || teammateMode === "in-process") {
          const oauth = async a => await valid(a) ? claudeOauth(a, homeFor(a)) : null;
          const login = await oauth(account);
          if (login?.refreshToken || freshClaudeToken(login)) {
            if (agentTeams && team) panes = await teamGateway(privateDir, terminal);
            gateway = await claudeGateway({ ...options, acceptsPane: panes?.accepts, token: async a => freshClaudeToken(await oauth(a)) });
          }
        }
        if (gateway) {
          runtime = withGateway(runtime, gateway.env);
          if (panes) runtime.ATROUS_TEAM_RUN = await panes.publish(gateway.env.ANTHROPIC_BASE_URL);
        }
      }
      // Atrous's skills, for this Claude Code only (never ~/.claude/skills).
      const plugin = tool === "claude" ? await claudePlugin({ home: path.dirname(accounts), env: childEnv }).catch(() => null) : null;
      const runArgs = plugin ? ["--plugin-dir", plugin, ...(team?.args ?? inputArgs)] : team?.args ?? inputArgs;
      const running = start(exe, runArgs, runtime, launchCwd);
      lastRun = running;
      // Its team's tmux server (claude-swarm-<its pid>) knows its lead from the start: Claude Code
      // 2.1.346 calls tmux without this terminal's environment, which said who the lead was.
      if (team && running.child.pid) await seedTeam(path.join(path.dirname(accounts), "data", "tmux"), running.child.pid, {
        lead: terminal, atcSession: env.ATC_SESSION ?? null, account: runtime.ATROUS_ACCOUNT ?? null,
        config: runtime.CLAUDE_CONFIG_DIR ?? null, run: runtime.ATROUS_TEAM_RUN ?? null,
      }).catch(() => {});
      // Claude Code's own name for this session in its cross-session messaging (ListAgents,
      // SendMessage), from its live registry <config>/sessions/<pid>.json: the terminal's
      // atrous.peer label, so Atrous and other agents can reach it by that name. Followed
      // while it runs (/rename changes it); a launcher that isn't the CLI itself has no file.
      const peerFile = tool === "claude" && running.child.pid ? path.join(home, "sessions", `${running.child.pid}.json`) : null;
      // Whether its own turn is over (atrous.own-turn), which Claude Code's report can't say while
      // work it handed off runs: teammates in panes, subagents in the background.
      const own = tool === "claude" && interactive && terminal && running.child.pid ? ownTurn({ config: home, pid: running.child.pid }) : null;
      let exited = false, result;
      running.done.then(value => { exited = true; result = value; });
      const currentGeneration = ++generation;
      session = null;
      const candidates = new Map(), quotas = new Map();
      const candidate = id => {
        if (id === session?.id || candidates.has(id)) return;
        candidates.set(id, { at: Date.now(), next: 0, delay: 500 });
        while (candidates.size > 16) candidates.delete(candidates.keys().next().value);
      };
      let quota = null, handoff = null, announced = false;
      while (!exited && !stopped) {
        if (panes) await panes.syncLabels(routed, (pane, id) => core(["label", pane, `atrous-account=claude:${id}`])).catch(() => {});
        if (peerFile) {
          const name = (await readJson(peerFile))?.name;
          if (typeof name === "string" && name && name !== peer && !exited) { peer = name; await label("atrous.peer", name); }
        }
        if (own) {
          const now = await own().catch(() => ownLabel ?? "");
          if (now !== ownLabel && !exited) { ownLabel = now; await label("atrous.own-turn", now); }
        } else if (ownLabel === null && !exited) { ownLabel = ""; await label("atrous.own-turn", ""); }
        if (reader) {
          const snapshot = await usage();
          const blocked = binding(tool, snapshot?.[`${tool}:${account.id}`], session?.model).blocked;
          for (const raw of await reader.read()) {
            let record;
            if (tool === "codex") record = codexRecord(raw.replace(/\x1b\[[0-9;]*m/g, ""), null);
            else { try { record = claudeRecord(JSON.parse(raw), session?.id, blocked); } catch {} }
            if (record?.type === "session") {
              if (tool === "codex") { candidate(record.id); continue; }
              const exact = record;
              if (exact && path.isAbsolute(exact.cwd ?? "")) { session = exact; quota = null; }
            } else if (record?.type === "input") {
              quotas.delete(record.id);
              if (record.id === session?.id) { quota = null; announced = false; }
            } else if (record?.type === "quota") {
              const value = { ...record, at: Date.now() };
              quotas.set(record.id, value);
              while (quotas.size > 32) quotas.delete(quotas.keys().next().value);
              if (tool === "codex") candidate(record.id);
              if (record.id === session?.id) quota = value;
            }
          }
          for (const [id, retry] of candidates) {
            if (Date.now() - retry.at > 30_000) { candidates.delete(id); continue; }
            if (Date.now() < retry.next) continue;
            retry.delay = Math.min(8000, retry.delay * 2);
            retry.next = Date.now() + retry.delay;
            const exact = await codexSession(home, id);
            if (exact) { session = exact; quota = quotas.get(id) ?? null; candidates.delete(id); }
          }
          if (session && pendingNotice?.session === session.id) {
            await label("atrous.account.handoff", JSON.stringify({ ...pendingNotice, phase: "resumed" }));
            pendingNotice = null;
          }
          if (session && session.id !== resumeFor && resumeLabel && sameDir(session.cwd, startCwd, process.platform)) {
            resumeFor = session.id;
            const exact = exactResume(resumeLabel, tool, session.id);
            if (exact && !exited) await label("atrous.resume", JSON.stringify(exact));
          }
        }
        if (!gateway && quota && session && (tool === "codex" || await claudeQuota(session, home))) {
          st = await state(); const snapshot = await usage();
          const model = quota.model || session.model;
          // The limits that bind this session: a model's own limit only when it runs that model.
          quota.limitModel ??= model || (tool === "claude" ? await claudeModel({ transcript: session.transcript, args: launchArgs, env, config: home, cwd: session.cwd }) : "");
          const limitModel = quota.limitModel;
          // Its own account has room again (a check since the error says so): it stays, and
          // another account freeing up (a login, a reset) never moves it.
          if (recovered(tool, snapshot?.[`${tool}:${account.id}`], quota.at, limitModel, st?.auto?.threshold)) {
            quota = null;
            if (announced) { announced = false; await label("atrous.account.handoff", ""); }
            await sleep(500);
            continue;
          }
          const next = chooseAccount(st, snapshot, tool, account.id, failed, limitModel);
          if (next && await valid(next)) {
            const resumed = resumeArgs(tool, args, session.id, session.cwd, model);
            if (resumed && !exited && !stopped) {
              // A second state read makes disabling automatic resume take effect before input.
              const latest = await state();
              const stillLinked = latest?.accounts?.some(a => a.tool === tool && a.id === next.id && a.dir === next.dir && !a.pending);
              if (!stillLinked || latest.auto?.enabled === false || latest.auto?.resume === false) { await sleep(500); continue; }
              if (exited || stopped) break;
              failed.set(account.id, { at: Date.now(), resets: binding(tool, snapshot?.[`${tool}:${account.id}`], limitModel).resets });
              await label("atrous.account.handoff", JSON.stringify({ id: `${runId}-${currentGeneration}`, phase: "switching", tool, from: account.id, to: next.id, name: title(next) }));
              if (exited || stopped) break;
              // Use the TUI's exit shortcut. Ctrl+C can reach the parent Node/npm shim when
              // Windows restores console mode during shutdown and cancel the handoff itself.
              await core(["keys", terminal, "ctrl+d"]);
              await Promise.race([running.done, sleep(350)]);
              if (!exited) await core(["keys", terminal, "ctrl+d"]);
              await Promise.race([running.done, sleep(grace)]);
              // A CLI that doesn't take the keys (a dialog open, text left in its input) would
              // stay on the exhausted account: its turn ended on the quota error and its
              // conversation is saved, so it is ended. Never a second writer: the resume waits
              // for it to be gone.
              if (!exited && !stopped) { stopTree(running.child); await Promise.race([running.done, sleep(5000)]); }
              if (exited && !stopped) handoff = { next, resumed };
              else await label("atrous.account.handoff", "");
              break;
            }
          } else if (!announced && st && st.auto?.enabled !== false && st.auto?.resume !== false) {
            announced = true;
            await label("atrous.account.handoff", JSON.stringify({ id: `${runId}-${currentGeneration}`, phase: "waiting", tool, from: account.id }));
          }
        }
        await sleep(500);
      }
      if (!exited) result = await running.done;
      if (ownLabel) { ownLabel = ""; await label("atrous.own-turn", ""); }
      if (privateDir) await fs.rm(privateDir, { recursive: true, force: true }).catch(() => {});
      if (!handoff || stopped) {
        if (result?.error) throw result.error;
        return result?.code ?? 1;
      }
      console.log(`Atrous: resuming ${tool === "codex" ? "Codex" : "Claude Code"} conversation ${session.id} on ${title(handoff.next)}.`);
      const previous = account;
      account = handoff.next; launchArgs = handoff.resumed; launchCwd = session.cwd;
      pendingNotice = { id: `${runId}-${currentGeneration}`, tool, from: previous.id, to: account.id, name: title(account), session: session.id };
    }
  } finally {
    gateway?.close();
    await gatewayLabels;
    process.removeListener("SIGINT", onInterrupt); process.removeListener("SIGTERM", onTerminate);
    await label("atrous-account", "");
    await label("atrous.account.handoff", "");
    if (peer) await label("atrous.peer", "");
    if (ownLabel) await label("atrous.own-turn", "");
    // A manual stop never authorizes another launch. Let the CLI's normal signal handling
    // finish; these listeners never affect a different terminal or an existing CLI process.
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv[2] === "hook") await emitHook();
    else process.exitCode = await supervise({ tool: process.argv[2], command: process.argv[4], args: process.argv.slice(6) });
  } catch (error) { console.error(`Atrous accounts: ${error.message}`); process.exitCode = 1; }
}
