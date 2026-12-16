import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { binding, chooseAccount, quotaMessage, codexRecord, claudeRecord, claudeQuotaRecord, resumeArgs, CONTINUE, FRESH_MS } from "../fedra/home/accounts/handoff.mjs";
import { supervise, codexSession, invocation, exactResume, claudeModel, pruneRuns } from "../fedra/home/accounts/launch.mjs";
import { codexGateway, codexLogin, codexOverrides } from "../fedra/home/accounts/codex-gateway.mjs";
import { claudeGateway } from "../fedra/home/accounts/claude-gateway.mjs";
import { overridesClaude } from "../fedra/home/accounts/team-gateway.mjs";
const id = "019a0000-0000-7000-8000-000000000001";
const now = Date.now();
const state = () => ({ active: { codex: "paid" }, auto: { enabled: true, resume: true, threshold: 95 }, accounts: ["paid", "free", "third"].map(id => ({ tool: "codex", id })) });
const entry = pct => ({ login: "in", at: now, rows: [{ pct, resets: now + 3600_000 }] });

test("available account requires a logged-in account with room and enabled resume", () => {
  const s = state(), usage = { "codex:free": entry(20), "codex:third": entry(30) };
  assert.equal(chooseAccount(s, usage, "codex", "paid", new Map(), "", now).id, "free");
  s.active.codex = "third";
  assert.equal(chooseAccount(s, usage, "codex", "paid", new Map(), "", now).id, "third");
  for (const bad of [{ error: true }, { login: "out" }, { login: "expired" }, { rows: [{ pct: null }] }, { rows: [{ pct: 100 }] }, { blocked: true }, { stale: true, rows: [{ pct: 100, resets: now + 3600_000 }] }]) {
    assert.equal(chooseAccount(state(), { "codex:free": { ...entry(20), ...bad } }, "codex", "paid", new Map(), "", now), null);
  }
  for (const key of ["enabled", "resume"]) { const off = state(); off.auto[key] = false; assert.equal(chooseAccount(off, usage, "codex", "paid"), null); }
  const pending = state(); pending.accounts[1].pending = true;
  assert.equal(chooseAccount(pending, { "codex:free": entry(0) }, "codex", "paid"), null);
});

// The usage card switches new agents to an account whose numbers are old (nobody ran on it since
// its token expired, so it can't be asked) or not read yet; a running agent at its quota must be
// able to go there too, or it stays on the exhausted account while the card says "switched".
test("a handoff goes where the usage card would switch: fresh numbers first, then older ones, then unmeasured", () => {
  const old = { ...entry(20), at: now - 3 * 3600_000, stale: true };
  const unmeasured = { login: "in", rows: [], at: null };
  const pick = usage => chooseAccount(state(), usage, "codex", "paid", new Map(), "", now)?.id ?? null;
  assert.equal(pick({ "codex:free": old, "codex:third": entry(30) }), "third");
  assert.equal(pick({ "codex:free": old }), "free");
  assert.equal(pick({ "codex:free": unmeasured, "codex:third": old }), "third");
  assert.equal(pick({ "codex:free": unmeasured }), "free");
  // A window that reset since those numbers were read is empty again.
  assert.equal(pick({ "codex:free": { login: "in", at: now - 6 * 3600_000, stale: true, rows: [{ pct: 100, resets: now - 1000 }] } }), "free");
  // An account that failed this run comes back only after a verified reset, measured or not.
  const failed = new Map([["free", { resets: null }]]);
  assert.equal(chooseAccount(state(), { "codex:free": old }, "codex", "paid", failed, "", now), null);
  assert.equal(chooseAccount(state(), { "codex:free": unmeasured }, "codex", "paid", failed, "", now), null);
});

test("monthly limits bind; failed accounts cannot ping-pong before verified reset", () => {
  assert.equal(binding("codex", { rows: [{ pct: 10 }, { pct: 100, kind: "monthly" }] }, "", now).blocked, true);
  assert.equal(binding("claude", { rows: [{ pct: 100, kind: "model", label: "Opus" }, { pct: 15 }] }, "sonnet", now).pct, 15);
  assert.equal(binding("claude", { rows: [{ pct: 100, kind: "model", label: "Opus" }] }, "claude-opus-4-5", now).blocked, true);
  assert.equal(binding("claude", { rows: [{ pct: 96, kind: "model", label: "Claude Sonnet 4.5" }] }, "claude-sonnet-4-5", now).pct, 96);
  assert.equal(binding("claude", { rows: [{ pct: 96, kind: "model", label: "Claude Sonnet 4.5" }] }, "claude-opus-4-5", now).pct, 0);
  const failed = new Map([["free", { resets: now - 1000 }]]);
  assert.equal(chooseAccount(state(), { "codex:free": entry(5) }, "codex", "paid", failed, "", now).id, "free");
  failed.set("free", { resets: null });
  assert.equal(chooseAccount(state(), { "codex:free": entry(5) }, "codex", "paid", failed), null);
});

// A weekly limit of one model (Fable) binds only a session that runs that model. The launcher
// applied it to a session whose model it didn't know, so a Fable limit kept an Opus agent from
// moving to an account with room; the usage card (accounts-core.js) never did.
test("a model's own limit binds only that model; an unknown model has the shared limits", () => {
  const fableFull = { login: "in", at: now, rows: [{ kind: "week", label: "Week", pct: 20, resets: now + 3600_000 }, { kind: "model", label: "Fable", pct: 100, resets: now + 3600_000 }] };
  assert.equal(binding("claude", fableFull, "", now).blocked, false, "unknown: the week (20%)");
  assert.equal(binding("claude", fableFull, "", now).pct, 20);
  assert.equal(binding("claude", fableFull, "claude-fable-5-1", now).blocked, true);
  assert.equal(binding("claude", fableFull, "claude-opus-4-5", now).pct, 20);
  const s = { active: { claude: "paid" }, auto: { enabled: true, resume: true, threshold: 95 }, accounts: [{ tool: "claude", id: "paid" }, { tool: "claude", id: "free" }] };
  assert.equal(chooseAccount(s, { "claude:free": fableFull }, "claude", "paid", new Map(), "", now)?.id, "free");
  assert.equal(chooseAccount(s, { "claude:free": fableFull }, "claude", "paid", new Map(), "claude-opus-4-5", now)?.id, "free");
  assert.equal(chooseAccount(s, { "claude:free": fableFull }, "claude", "paid", new Map(), "claude-fable-5-1", now), null);
  // The card reads the same rule.
  return accountsCore().then(core => {
    assert.equal(core.binding("claude", fableFull, "").reached, false);
    assert.equal(core.binding("claude", fableFull, "claude-fable-5-1").reached, true);
  });
});

test("the launcher learns a Claude Code session's model from its replies, then how it was started", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-model-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = path.join(root, "config"), cwd = path.join(root, "repo"), transcript = path.join(root, "t.jsonl");
  await fs.mkdir(path.join(cwd, ".claude"), { recursive: true }); await fs.mkdir(config);
  const reply = (model, extra = {}) => JSON.stringify({ type: "assistant", sessionId: id, message: { model, content: [] }, ...extra });
  // Its last reply's model, not a subagent's, nor the quota error's "<synthetic>" one.
  await fs.writeFile(transcript, [reply("claude-opus-4-5"), reply("claude-fable-5-1"), reply("claude-haiku-4-5", { isSidechain: true }), reply("<synthetic>", { isApiErrorMessage: true })].join("\n") + "\n");
  const base = { transcript, args: [], env: {}, config, cwd };
  assert.equal(await claudeModel(base), "claude-fable-5-1");
  // No reply yet: --model, then ANTHROPIC_MODEL, then settings (local, project, the account's).
  await fs.writeFile(transcript, reply("<synthetic>", { isApiErrorMessage: true }) + "\n");
  await fs.writeFile(path.join(config, "settings.json"), JSON.stringify({ model: "sonnet" }));
  assert.equal(await claudeModel(base), "sonnet");
  await fs.writeFile(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ model: "opus" }));
  assert.equal(await claudeModel(base), "opus");
  await fs.writeFile(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ model: "fable" }));
  assert.equal(await claudeModel(base), "fable");
  assert.equal(await claudeModel({ ...base, env: { ANTHROPIC_MODEL: "claude-opus-4-5" } }), "claude-opus-4-5");
  assert.equal(await claudeModel({ ...base, args: ["--model", "haiku"], env: { ANTHROPIC_MODEL: "x" } }), "haiku");
  assert.equal(await claudeModel({ ...base, args: ["--model=haiku"] }), "haiku");
  assert.equal(await claudeModel({ transcript: path.join(root, "none.jsonl"), args: [], env: {}, config: path.join(root, "none"), cwd: path.join(root, "none") }), "", "unknown");
});

test("only confirmed quota errors trigger; warning thresholds and generic 429 do not", () => {
  assert.equal(quotaMessage("You've hit your usage limit."), true);
  assert.equal(quotaMessage("You’ve hit your usage limit."), true);
  for (const text of ["95% used", "429 Too Many Requests", "Rate limit reached, retry shortly", "Unauthorized"]) assert.equal(quotaMessage(text), false);
  const line = text => `2026-11-06T12:00:00Z INFO session_loop{thread_id=${id}}: codex_core::session::turn: Turn error: ${text}`;
  assert.equal(codexRecord(line("You've hit your usage limit."), id).type, "quota");
  assert.equal(codexRecord(line("429 Too Many Requests"), id), null);
  assert.equal(codexRecord("tool output: " + line("You've hit your usage limit."), id), null);
  assert.equal(codexRecord(line("You've hit your usage limit."), "019a0000-0000-7000-8000-000000000002"), null);
  const failure = { hook_event_name: "StopFailure", session_id: id, error: "rate_limit", quota: true };
  assert.equal(claudeRecord(failure, id).type, "quota");
  assert.equal(claudeRecord({ ...failure, agent_id: "helper" }, id), null);
  assert.equal(claudeRecord({ ...failure, quota: false }, id), null);
  const row = { type: "assistant", sessionId: id, error: "rate_limit", isApiErrorMessage: true, message: { content: [{ type: "text", text: "You've hit your usage limit." }] } };
  assert.equal(claudeQuotaRecord(row, id), true);
  for (const bad of [{ isSidechain: true }, { agentId: "helper" }, { isApiErrorMessage: false }, { sessionId: "other" }]) assert.equal(claudeQuotaRecord({ ...row, ...bad }, id), false);
});

test("exact resume preserves permission/model argv without replaying original prompt", () => {
  const prompt = "fix security; $(do-not-run) & <secret>";
  const codex = resumeArgs("codex", ["--sandbox", "workspace-write", "--model", "fixture", prompt], id, process.cwd());
  assert.deepEqual(codex, ["--sandbox", "workspace-write", "--model", "fixture", "--cd", process.cwd(), "resume", id, CONTINUE]);
  const claude = resumeArgs("claude", ["--permission-mode", "acceptEdits", "--model", "sonnet", "--resume", id, prompt], id);
  assert.deepEqual(claude, ["--permission-mode", "acceptEdits", "--model", "sonnet", "--resume", id, CONTINUE]);
  assert.equal(resumeArgs("codex", ["exec", prompt], id), null);
  assert.equal(resumeArgs("claude", ["--print", prompt], id), null);
  assert.equal(resumeArgs("codex", ["--future-unknown-flag"], id), null);
  assert.equal(resumeArgs("codex", [], "bad-session"), null);
  assert.deepEqual(invocation("codex", "/npm/codex.ps1", [prompt], "win32").args, [prompt]);
});

test("a lost agent comes back on its own conversation, not the folder's newest", () => {
  // atrous.resume as the app writes it (src/window.rs agent_argv): Windows, macOS/Linux, another machine.
  const ps = ["powershell.exe", "-NoExit", "-Command", "& 'C:\\Users\\me\\.config\\atrous\\accounts\\claude.ps1' '--dangerously-skip-permissions' '--continue'"];
  assert.deepEqual(exactResume(ps, "claude", id), [...ps.slice(0, 3), `& 'C:\\Users\\me\\.config\\atrous\\accounts\\claude.ps1' '--dangerously-skip-permissions' '--resume' '${id}'`]);
  const sh = ["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li", "/bin/zsh", "/home/me/.config/atrous/accounts/claude.sh", "--continue"];
  assert.deepEqual(exactResume(sh, "claude", id), [...sh.slice(0, 5), "--resume", id]);
  const codex = ["powershell.exe", "-NoExit", "-Command", "& 'C:\\a\\codex.ps1' 'resume' '--last'"];
  assert.deepEqual(exactResume(codex, "codex", id), [...codex.slice(0, 3), `& 'C:\\a\\codex.ps1' 'resume' '${id}'`]);
  assert.deepEqual(exactResume(["sh", "-ic", "x", "sh", "codex.sh", "resume", "--last"], "codex", id), ["sh", "-ic", "x", "sh", "codex.sh", "resume", id]);
  // Nothing it knows how to change, or no session: left as it is.
  assert.equal(exactResume(["claude.sh"], "claude", id), null);
  assert.equal(exactResume(ps, "claude", "not-a-session"), null);
});

test("shared account normalization copies remain identical", async () => {
  const files = await Promise.all(["accounts", "usage-card", "my-settings"].map(mod => fs.readFile(new URL(`../fedra/home/mods/${mod}/accounts-core.js`, import.meta.url), "utf8")));
  assert.equal(files[0], files[1]); assert.equal(files[0], files[2]);
});

// mods/*/accounts-core.js with the app's file API as src/mod_files.rs has it: writeTextFile(path,
// text, expected) replaces only the text it is given (null or nothing: creates a new file).
const HOME = "/home/me/.config/atrous";
async function accountsCore(files = new Map()) {
  const src = await fs.readFile(new URL("../fedra/home/mods/usage-card/accounts-core.js", import.meta.url), "utf8");
  const body = src.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
  const names = [...body.matchAll(/^(?:async )?(?:function|const|let) (\w+)/gm)].map(m => m[1]);
  const shared = new Map();
  const host = {
    readTextFile: async file => files.get(file) ?? null,
    writeTextFile: async (file, text, expected) => {
      if ((files.get(file) ?? null) !== (expected ?? null)) throw new Error("The file changed outside Atrous.");
      files.set(file, text); return null;
    },
    appHome: () => HOME, home: () => "/home/me", shared: k => shared.get(k), setShared: (k, v) => shared.set(k, v),
    run: () => {}, exec: async () => ({ code: 0, stdout: "", stderr: "" }), window: () => ({ platform: "linux" }),
  };
  const make = new Function(...Object.keys(host), `${body}\nreturn { ${names.join(", ")} };`);
  return make(...Object.values(host));
}

test("the usage snapshot the launchers read follows every pass, not only the first", async () => {
  // It was written as a new file each time: once it existed, every later write was refused, so
  // launchers saw numbers from the first pass forever and never found an account to resume on.
  const files = new Map(), core = await accountsCore(files), file = `${HOME}/accounts/usage.json`;
  const pass = pct => ({ "claude:default": { login: "in", who: "me@example.com", plan: "Max", rows: [{ kind: "week", label: "Week", pct }], at: now + pct, next: 1, fetching: false } });
  assert.equal(await core.saveUsageSnapshot(pass(10)), true);
  assert.equal(await core.saveUsageSnapshot(pass(97)), true);
  const saved = JSON.parse(files.get(file))["claude:default"];
  assert.equal(saved.rows[0].pct, 97); assert.equal(saved.at, now + 97);
  // Only what launchers need: no schedule, no plan; never a credential.
  assert.deepEqual(Object.keys(saved).sort(), ["at", "blocked", "error", "login", "rows", "stale"]);
  const card = await fs.readFile(new URL("../fedra/home/mods/usage-card/main.js", import.meta.url), "utf8");
  assert.doesNotMatch(card, /writeTextFile\([^\n]*usage\.json/);
  assert.match(card, /saveUsageSnapshot\(/);
});

test("the sidebar publishes the same warning time across five-minute checks until usage recovers", async () => {
  const files = new Map(), core = await accountsCore(files);
  const source = await fs.readFile(new URL("../fedra/home/mods/usage-card/main.js", import.meta.url), "utf8");
  const body = source.replace(/^import .*;\r?\n/gm, "").replace("export default class", "class");
  const account = { tool: "claude", id: "default" };
  const st = { accounts: [account], active: { claude: "default" }, auto: { enabled: true, threshold: 95 } };
  let time = now, pct = 95, checks = 0, sharedUsage, task, selected;
  const host = {
    View: class {}, Date: class extends Date { static now() { return time; } },
    TOOL_KEYS: ["claude"], accountsOf: core.accountsOf, activeOf: core.activeOf, homeOf: core.homeOf,
    keyOf: core.keyOf, beforeFetch: core.beforeFetch, saveUsageSnapshot: core.saveUsageSnapshot, binding: core.binding,
    readState: async () => ({ st }), currentState: () => st, publish() {}, readTextFile: async () => "{}",
    setActive: async (_, id) => { selected = id; }, displayName: core.displayName, limitName: core.limitName,
    shared: () => sharedUsage, setShared: (_, value) => { sharedUsage = value; },
    readLogin: async () => ({ state: "in", fresh: true, creds: { accessToken: "fixture" } }), readEmail: async () => null,
    fetch: async () => { checks++; return Response.json({ five_hour: { utilization: pct } }); },
  };
  const Card = new Function(...Object.keys(host), `${body}\nreturn UsageCard;`)(...Object.values(host));
  const card = new Card();
  Object.assign(card, { seen: {}, models: {}, lead: async () => true, fit() {}, redraw() {} });
  const pass = async () => {
    card.pass({ spawn(fn) { task = fn(); } }, {});
    await task;
    return JSON.parse(files.get(`${HOME}/accounts/usage.json`))["claude:default"];
  };
  assert.equal((await pass()).overSince, now);
  time += 299_999;
  await pass();
  assert.equal(checks, 1);
  time++; pct = 97;
  const updated = await pass();
  assert.equal(checks, 2);
  assert.equal(updated.at, time);
  assert.equal(updated.overSince, now);
  time += 300_000; pct = 10;
  assert.equal((await pass()).overSince, undefined);
  time += 300_000; pct = 96;
  assert.equal((await pass()).overSince, time);
  st.accounts.push({ tool: "claude", id: "other" });
  st.picked = { claude: { id: "default", by: "user", at: time + 1 } };
  const usage = { ...sharedUsage, "claude:other": { ...entry(5), at: time } };
  await card.autoSwitch(st, usage, card.seen);
  assert.equal(selected, undefined);
  usage["claude:default"] = { ...entry(100), at: time };
  await card.autoSwitch(st, usage, card.seen);
  assert.equal(selected, "other");
});

test("a reconnected account's numbers are asked at once, and only a new login ends a sign-in", async () => {
  const core = await accountsCore(), t = Date.now();
  // The service refused the login (401): no numbers, asked again in 5 minutes. Settings offers
  // Reconnect for it, the main account included.
  const refused = { login: "in", who: "me@example.com", stamp: 111, rows: [], at: null, error: "Login expired", denied: true, http: t, next: t + 300_000 };
  assert.equal(core.needsLogin("in", refused), true);
  assert.equal(core.needsLogin("expired", {}), true);
  assert.equal(core.needsLogin("in", { rows: [{ pct: 1 }] }), false);
  // Same login still on disk: wait for its turn (the endpoint rate-limits).
  assert.equal(core.beforeFetch(refused, { state: "in", stamp: 111, fresh: true }, "me@example.com", { tool: "claude", now: t }).due, false);
  // Logged in again (a new token): asked now, and no longer refused.
  const again = core.beforeFetch(refused, { state: "in", stamp: 222, fresh: true }, "me@example.com", { tool: "claude", now: t });
  assert.equal(again.due, true); assert.equal(again.entry.denied, false);
  // An idle account's numbers (its token expired) are asked as soon as something renews it.
  const idle = { login: "in", who: "me@example.com", stamp: 1, rows: [{ pct: 40 }], at: t - 6 * 3600_000, stale: "not updated", next: t + 60_000 };
  assert.equal(core.beforeFetch(idle, { state: "in", stamp: 2, fresh: true }, "me@example.com", { tool: "claude", now: t }).due, true);
  // Another identity in that folder: the old numbers go.
  const other = core.beforeFetch(idle, { state: "in", stamp: 1 }, "other@example.com", { tool: "claude", now: t });
  assert.equal(other.entry.rows, undefined); assert.equal(other.entry.at, undefined); assert.equal(other.due, true);
  // "Log in again" while the old login still looks valid: not signed in until a new one lands.
  assert.equal(core.newLogin({ state: "in", stamp: 111 }, 111, false), false);
  assert.equal(core.newLogin({ state: "in", stamp: 222 }, 111, false), true);
  assert.equal(core.newLogin({ state: "in", stamp: 111 }, null, true), true, "a new account: its first login");
  // A window that reset since its numbers were read shows empty; old numbers show their age.
  assert.equal(core.nowPct({ pct: 100, resets: t - 1 }), 0);
  assert.equal(core.nowPct({ pct: 80, resets: t + 60_000 }), 80);
  assert.equal(core.staleness({ at: t - 3 * 3600_000, stale: "not updated" }), "3h ago");
  assert.equal(core.staleness({ at: t - 60_000 }), null);
  // The sign-in dialog and Settings use it (they took any login on disk as the new one).
  for (const mod of ["accounts/main.js", "my-settings/accounts.js"]) {
    assert.match(await fs.readFile(new URL(`../fedra/home/mods/${mod}`, import.meta.url), "utf8"), /newLogin\(/, mod);
  }
});

test("Reconnect on the main account leaves its config folder; an added account's login lands in its folder", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-login-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin"), out = path.join(root, "seen.txt"), dir = path.join(root, "account with space");
  await fs.mkdir(bin); await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, ".atrous-account.json"), "{}");
  // A `claude` that says which config folder it was given.
  const win = process.platform === "win32";
  if (win) await fs.writeFile(path.join(bin, "claude.cmd"), `@echo [%CLAUDE_CONFIG_DIR%] %*>> "${out}"\r\n@exit /b 0\r\n`);
  else await fs.writeFile(path.join(bin, "claude"), `#!/bin/sh\necho "[$CLAUDE_CONFIG_DIR] $*" >> '${out}'\n`, { mode: 0o755 });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === "path" || key === "CLAUDE_CONFIG_DIR") delete env[key];
  env.PATH = bin + path.delimiter + process.env.PATH;
  const script = file => fileURLToPath(new URL(`../fedra/home/accounts/${file}`, import.meta.url));
  const login = folder => win
    ? spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script("login.ps1"), "claude", folder], { env, encoding: "utf8", windowsHide: true })
    : spawnSync("sh", [script("login.sh"), "claude", folder], { env, encoding: "utf8" });
  const main = login("default");
  assert.equal(main.status, 0, main.stdout + main.stderr); assert.match(main.stdout, /atrous-login: ok/);
  const added = login(dir);
  assert.equal(added.status, 0, added.stdout + added.stderr);
  assert.equal(login(path.join(root, "nowhere")).status, 1);
  const seen = (await fs.readFile(out, "utf8")).trim().split(/\r?\n/);
  assert.deepEqual(seen, ["[] auth login", "[] auth status --json", `[${dir}] auth login`, `[${dir}] auth status --json`]);
});

test("Windows custom cmd launchers retain the original shell fallback", { skip: process.platform !== "win32" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-custom-launcher-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin"); await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "codex.cmd"), "@echo fixture-custom-launcher\r\n");
  for (const file of ["launch.ps1", "codex.ps1"]) await fs.copyFile(new URL(`../fedra/home/accounts/${file}`, import.meta.url), path.join(root, file));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
  env.PATH = bin + path.delimiter + process.env.PATH;
  delete env.ATC_TERMINAL_ID;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-File", path.join(root, "codex.ps1")], { env, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fixture-custom-launcher/);
});

test("refreshing an account's copies survives a file held open for a moment (antivirus, an editor)", { skip: process.platform !== "win32", timeout: 30_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-sync-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), accounts = path.join(root, "accounts");
  await fs.mkdir(path.join(home, ".claude", "projects"), { recursive: true });
  await fs.mkdir(path.join(home, ".claude", "sessions"), { recursive: true });
  await fs.mkdir(accounts);
  await fs.writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus" }));
  await fs.copyFile(new URL("../fedra/home/accounts/profile.mjs", import.meta.url), path.join(accounts, "profile.mjs"));
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  const profile = (...args) => spawnSync(process.execPath, [path.join(accounts, "profile.mjs"), ...args], { env, encoding: "utf8", windowsHide: true });
  assert.equal(profile("create", "claude", "acc").status, 0);
  const dir = path.join(accounts, "claude", "acc"), copy = path.join(dir, "settings.json");
  await fs.writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "sonnet" }));
  await fs.utimes(path.join(home, ".claude", "settings.json"), new Date(), new Date(Date.now() + 5000)); // newer than the copy
  // Held open without delete sharing for 1.5 s, as a scanner does right after a write.
  const holder = spawn("powershell.exe", ["-NoProfile", "-Command", `$f=[System.IO.File]::Open('${copy}','Open','Read','Read'); 'held'; Start-Sleep -Milliseconds 1500; $f.Close()`], { windowsHide: true });
  await new Promise(resolve => holder.stdout.once("data", resolve));
  const sync = profile("sync", "claude", dir);
  await new Promise(resolve => holder.once("exit", resolve));
  assert.equal(sync.status, 0, sync.stdout + sync.stderr);
  assert.equal(JSON.parse(await fs.readFile(copy, "utf8")).model, "sonnet");
  assert.deepEqual((await fs.readdir(dir)).filter(n => n.endsWith(".tmp")), []);
});

test("launch folders of finished runs go; those in use or recent stay", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-runs-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const gone = 2 ** 22 + 12345; // no such process
  const run = async (name, owner, ageDays = 0) => {
    const dir = path.join(root, name);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "events.jsonl"), "{}\n");
    if (owner !== undefined) await fs.writeFile(path.join(dir, "owner.json"), JSON.stringify({ pid: owner }));
    const then = new Date(Date.now() - ageDays * 86_400_000);
    for (const f of await fs.readdir(dir)) await fs.utimes(path.join(dir, f), then, then);
    await fs.utimes(dir, then, then);
    return dir;
  };
  await run("run-ended", gone);                   // its launcher is gone (killed with its terminal)
  await run("run-live", process.pid, 40);         // its launcher runs, however old
  await run("run-mine", gone);                    // the current run
  await run("run-oldkind", undefined, 4);         // an older launcher's, untouched 4 days
  await run("run-oldkind-recent", undefined, 1);  // an older launcher's, used yesterday
  await fs.mkdir(path.join(root, "notes"));       // not a run
  await pruneRuns(root, { keep: path.join(root, "run-mine") });
  assert.deepEqual((await fs.readdir(root)).sort(), ["notes", "run-live", "run-mine", "run-oldkind-recent"]);
  assert.deepEqual(await pruneRuns(path.join(root, "nowhere")), 0, "no folder: nothing to do");
});

async function fixture(t, tool, mode = "handoff") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-handoff-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const accounts = path.join(root, "accounts"), paid = path.join(accounts, "paid"), free = path.join(accounts, "free");
  const worktree = path.join(root, "existing-worktree"); await fs.mkdir(worktree);
  for (const dir of [paid, free]) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, ".atrous-account.json"), "{}"); }
  // unsynced: refreshing the account's copies of the main settings fails (a file held open).
  await fs.writeFile(path.join(accounts, "profile.mjs"), mode === "unsynced" ? "process.exitCode = 1;" : "process.exitCode = 0;");
  await fs.writeFile(path.join(accounts, "state.json"), JSON.stringify({ active: { [tool]: "paid" }, auto: { enabled: true, resume: mode !== "disabled" }, accounts: [{ tool, id: "paid", dir: paid }, { tool, id: "free", dir: free }] }));
  // opus / fable: the session's replies come from that model; the free account has room except
  // on Fable's own weekly limit.
  const fableFull = { login: "in", at: now, rows: [{ kind: "week", label: "Week", pct: 0, resets: now + 3600_000 }, { kind: "model", label: "Fable", pct: 100, resets: now + 3600_000 }] };
  const freeUsage = ["opus", "fable"].includes(mode) ? fableFull : entry(0);
  await fs.writeFile(path.join(accounts, "usage.json"), JSON.stringify({ [`${tool}:paid`]: entry(100), ...(["unavailable", "recovered"].includes(mode) ? {} : { [`${tool}:free`]: freeUsage }) }));
  // Launch folders a killed launcher left behind: they go at the next launch.
  const runs = path.join(root, "data", "account-runs");
  await fs.mkdir(path.join(runs, "run-killed"), { recursive: true });
  await fs.writeFile(path.join(runs, "run-killed", "owner.json"), JSON.stringify({ pid: 2 ** 22 + 12345 }));
  // relabel: a conversation in the terminal's own folder (the others run in a worktree).
  const env = { ...process.env, ATC_TERMINAL_ID: "fixture:1", FIXTURE_TOOL: tool, FIXTURE_ROOT: root, FIXTURE_MODE: mode, FIXTURE_CWD: mode === "relabel" ? process.cwd() : worktree,
    FIXTURE_MODEL: { opus: "claude-opus-4-5", fable: "claude-fable-5-1" }[mode] ?? "" };
  const resume = ["powershell.exe", "-NoExit", "-Command", `& 'C:\\x\\${tool}.ps1' ${tool === "codex" ? "'resume' '--last'" : "'--continue'"}`];
  for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) delete env[key];
  // A key for a different provider must not disable this tool's OAuth-account handoff.
  env[tool === "codex" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"] = "unused-fixture-key";
  const labels = []; let keys = 0;
  const control = async args => {
    if (args[0] === "keys") { assert.equal(args[2], "ctrl+d"); keys++; await fs.writeFile(path.join(root, "stop"), ""); return { code: 0 }; }
    if (args[0] === "get") return { code: 0, text: JSON.stringify({ labels: { "atrous.resume": JSON.stringify(resume) } }) };
    labels.push(args[2]);
    // While it waits for room, its own account's window resets (a fresh check shows room), and
    // another account (reconnected, say) has room too: the agent stays where it is.
    if (mode === "recovered" && args[2]?.includes('"phase":"waiting"')) {
      await fs.writeFile(path.join(accounts, "usage.json"), JSON.stringify({ [`${tool}:paid`]: { ...entry(10), at: Date.now() }, [`${tool}:free`]: { ...entry(0), at: Date.now() } }));
    }
    return { code: 0 };
  };
  const args = tool === "codex" ? ["--sandbox", "workspace-write", "original task"] : ["--permission-mode", "acceptEdits", "--settings", JSON.stringify({ fixture: true, hooks: { SessionStart: [] } }), "original task"];
  const code = await supervise({ tool, args, accounts, env, interactive: true, executor: { command: process.execPath, prefix: [fileURLToPath(new URL("./fixtures/account-agent.mjs", import.meta.url))] }, control, grace: 1000 });
  const rows = (await fs.readFile(path.join(root, "runs.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(code, 0);
  if (tool === "claude") {
    // Claude Code's messaging name follows the running CLI and is taken off at the end.
    const peers = labels.filter(l => l?.startsWith("atrous.peer="));
    assert.equal(peers[0], "atrous.peer=fixture-peer");
    if (mode === "handoff") assert.equal(peers.includes("atrous.peer=fixture-peer-2"), true);
    assert.equal(peers.at(-1), "atrous.peer=");
  } else assert.equal(labels.some(l => l?.startsWith("atrous.peer=")), false);
  // A launcher killed with its terminal can leave a lead's atrous.own-turn=idle behind: the next
  // one in that terminal writes the label once, even without an agent team.
  assert.equal(labels.filter(l => l?.startsWith("atrous.own-turn=")).length, 1);
  assert.equal(labels.find(l => l?.startsWith("atrous.own-turn=")), "atrous.own-turn=");
  // A conversation in another folder than the terminal's keeps the app's own resume form.
  if (mode !== "relabel") assert.equal(labels.some(l => l?.startsWith("atrous.resume=")), false);
  // The CLI knows its account (its agent team's panes carry it), and no launch folder is left.
  for (const start of rows.filter(r => r.type === "start")) assert.equal(start.account, `${tool}:${start.home === free ? "free" : "paid"}`);
  assert.deepEqual(await fs.readdir(runs), []);
  if (mode === "opus") {
    // An Opus session isn't held to Fable's limit: it moves to the account with room.
    const starts = rows.filter(r => r.type === "start");
    assert.equal(starts.length, 2); assert.equal(starts[1].home, free);
  } else if (mode === "fable") {
    // A Fable session is: that account has no room for it, so it waits.
    assert.equal(rows.filter(r => r.type === "start").length, 1); assert.equal(keys, 0);
    assert.ok(labels.some(l => l?.includes('"phase":"waiting"')));
  } else if (mode === "stubborn") {
    // Its CLI ignores the exit keys (a dialog open, text in its input): ended, then resumed.
    const starts = rows.filter(r => r.type === "start");
    assert.equal(starts.length, 2); assert.equal(keys, 2);
    assert.equal(starts[0].home, paid); assert.equal(starts[1].home, free);
    assert.equal(starts[1].args.includes(id), true); assert.equal(starts[1].args.includes(CONTINUE), true);
    assert.equal(rows.filter(r => r.type === "exit").length, 1, "the first one was ended, not exited");
    assert.equal(labels.includes(`atrous-account=${tool}:free`), true);
    assert.equal(labels.some(l => l?.includes('"phase":"resumed"')), true);
  } else if (mode === "recovered") {
    assert.equal(rows.filter(r => r.type === "start").length, 1); assert.equal(keys, 0);
    // The "waiting" notice goes once its account has room again, before the agent ends.
    const waiting = labels.findIndex(l => l?.includes('"phase":"waiting"'));
    assert.ok(waiting >= 0);
    assert.ok(labels.indexOf("atrous.account.handoff=", waiting) < labels.lastIndexOf("atrous-account="));
  } else if (mode === "relabel") {
    // After a reboot the core brings it back on this conversation, not the folder's newest.
    assert.equal(rows.filter(r => r.type === "start").length, 1); assert.equal(keys, 0);
    assert.deepEqual(labels.filter(l => l?.startsWith("atrous.resume=")), [`atrous.resume=${JSON.stringify(exactResume(resume, tool, id))}`]);
  } else if (mode === "unsynced") {
    // It starts, and moves, with the copies the accounts already have.
    const starts = rows.filter(r => r.type === "start");
    assert.equal(starts.length, 2); assert.equal(starts[0].home, paid); assert.equal(starts[1].home, free);
  } else if (mode === "handoff") {
    const starts = rows.filter(r => r.type === "start");
    // One Ctrl+D, or the second the launcher sends when the CLI takes over 350 ms to exit.
    assert.equal(starts.length, 2); assert.ok(keys >= 1 && keys <= 2, `${keys} exit keys`);
    assert.equal(starts[0].home, paid); assert.equal(starts[1].home, free);
    assert.equal(starts[0].cwd, process.cwd()); assert.equal(await fs.realpath(starts[1].cwd), await fs.realpath(worktree));
    assert.equal(starts[1].args.includes(id), true); assert.equal(starts[1].args.includes("original task"), false);
    assert.equal(starts[1].args.includes(CONTINUE), true);
    assert.equal(rows.findIndex(r => r.type === "exit"), rows.findIndex(r => r.type === "start" && r.resumed) - 1);
    assert.equal(labels.some(l => l?.includes('"phase":"resumed"')), true);
    if (tool === "claude") for (const row of rows.filter(r => r.type === "settings")) assert.equal(row.preserved, true);
    if (tool === "codex") { assert.equal((await codexSession(paid, id)).id, id); assert.equal(await codexSession(paid, "bad"), null); }
  } else { assert.equal(rows.filter(r => r.type === "start").length, 1); assert.equal(keys, 0); }
}
for (const tool of ["codex", "claude"]) {
  test(`${tool}: quota resumes exact conversation after original process exits`, { timeout: 20_000 }, t => fixture(t, tool));
  for (const mode of ["manual", "transient", "unavailable", "disabled"]) test(`${tool}: ${mode} never restarts`, { timeout: 15_000 }, t => fixture(t, tool, mode));
  test(`${tool}: a CLI that ignores the exit keys is ended and resumed on the next account`, { timeout: 20_000 }, t => fixture(t, tool, "stubborn"));
  test(`${tool}: an agent whose own account has room again is not moved when another account frees up`, { timeout: 20_000 }, t => fixture(t, tool, "recovered"));
  if (tool === "claude") for (const mode of ["opus", "fable"]) {
    test(`claude: a ${mode} session meets only the limits of its own model when it moves`, { timeout: 20_000 }, t => fixture(t, tool, mode));
  }
  test(`${tool}: an account whose settings copies can't be refreshed still starts and resumes`, { timeout: 20_000 }, t => fixture(t, tool, "unsynced"));
  test(`${tool}: the terminal comes back after a reboot on its exact conversation`, { timeout: 15_000 }, t => fixture(t, tool, "relabel"));
}

for (const tool of ["claude", "codex"]) test(`${tool} switches on the next request while keeping one CLI and its profile`, { timeout: 15_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-gateway-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // The desktop installs this helper even when there are no agent teams.
  await fs.mkdir(path.join(root, "bin"));
  await fs.writeFile(path.join(root, "bin", process.platform === "win32" ? "tmux.exe" : "tmux"), "");
  const accounts = path.join(root, "accounts");
  const linked = ["paid", "free"].map(id => ({ tool, id, dir: path.join(accounts, id) }));
  for (const account of linked) {
    await fs.mkdir(account.dir, { recursive: true });
    await fs.writeFile(path.join(account.dir, ".atrous-account.json"), "{}");
    if (tool === "codex") {
      const tokens = { access_token: `${account.id}-fixture`, account_id: `${account.id}-id` };
      await fs.writeFile(path.join(account.dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens }));
    } else await fs.writeFile(path.join(account.dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `${account.id}-fixture` } }));
  }
  await fs.writeFile(path.join(accounts, "profile.mjs"), "");
  await fs.writeFile(path.join(accounts, "state.json"), JSON.stringify({ active: { [tool]: "paid" }, auto: { enabled: true, resume: true, threshold: 95 }, accounts: linked }));
  await fs.writeFile(path.join(accounts, "usage.json"), JSON.stringify({ [`${tool}:paid`]: entry(90), [`${tool}:free`]: entry(10) }));
  const routed = [];
  const labels = [];
  const code = await supervise({
    tool, args: tool === "claude" ? ["--dangerously-skip-permissions"] : [], accounts, interactive: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, FIXTURE_MODE: "gateway", FIXTURE_TOOL: tool, FIXTURE_ROOT: root, ATC_TERMINAL_ID: "fixture:1" },
    executor: { command: process.execPath, prefix: [fileURLToPath(new URL("./fixtures/account-agent.mjs", import.meta.url))] },
    control: async args => {
      if (args[0] !== "get") { assert.equal(args[0], "label"); labels.push(args[2]); }
      return { code: 0 };
    },
    fetchUpstream: async (url, options) => {
      if (tool === "codex") {
        assert.equal(url, "https://chatgpt.com/backend-api/codex/responses");
        assert.equal(options.headers.get("chatgpt-account-id"), routed.length ? "free-id" : "paid-id");
      } else {
        assert.equal(url, "https://api.anthropic.com/v1/messages?beta=true");
        assert.equal(options.headers.get("anthropic-beta"), "test-beta,oauth-2025-04-20");
      }
      assert.equal(options.headers.get("x-atrous-gateway"), null);
      assert.deepEqual(JSON.parse(options.body), { model: tool === "codex" ? "gpt-5.4" : "claude-sonnet", stream: true });
      routed.push(options.headers.get("authorization"));
      return new Response("data: streaming\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(routed, ["Bearer paid-fixture", "Bearer free-fixture"]);
  assert.ok(labels.includes(`atrous-account=${tool}:free`));
  assert.ok(labels.some(label => label?.includes('"phase":"routed"')));
  const rows = (await fs.readFile(path.join(root, "runs.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.map(row => row.type), ["start", "reply", "reply", "exit"]);
  if (tool === "claude") assert.deepEqual(rows[0].args.slice(0, 2), ["--teammate-mode", "tmux"]);
  assert.equal(rows[0].home, linked[0].dir);
  assert.equal(rows[3].home, linked[0].dir);
  for (const reply of rows.slice(1, 3)) {
    assert.equal(reply.status, 200);
    assert.equal(reply.text, "data: streaming\n\n");
  }
});

test("Claude routes managed panes and in-process teams while respecting external teams and providers", { timeout: 20_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-gateway-modes-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const accounts = path.join(root, "accounts"), home = path.join(root, "profile");
  await fs.mkdir(home);
  await fs.mkdir(accounts);
  await fs.writeFile(path.join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fixture" } }));
  const linked = ["default", "other"].map(id => ({ tool: "claude", id }));
  await fs.writeFile(path.join(accounts, "state.json"), JSON.stringify({ active: { claude: "default" }, accounts: linked }));
  const teams = { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" };
  for (const [env, settings, expected, args = [], shim = false] of [
    [teams, {}, false],
    [{}, { env: teams }, false],
    [{}, { env: { ANTHROPIC_BASE_URL: "https://example.org" } }, false],
    [{ CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "0" }, {}, true],
    [teams, { teammateMode: "in-process" }, true],
    [teams, {}, true, ["--teammate-mode", "in-process"]],
    [teams, {}, true, ["--teammate-mode=in-process"]],
    [teams, {}, true, [], true],
    [{}, { env: teams }, true, [], true],
    [teams, { teammateMode: "tmux" }, false, [], true],
    [teams, { env: { ANTHROPIC_API_KEY: "fixture" } }, false, [], true],
  ]) {
    if (shim) {
      await fs.mkdir(path.join(root, "bin"), { recursive: true });
      await fs.writeFile(path.join(root, "bin", process.platform === "win32" ? "tmux.exe" : "tmux"), "");
    }
    await fs.writeFile(path.join(home, "settings.json"), JSON.stringify(settings));
    const code = await supervise({
      tool: "claude", args, accounts, interactive: true, control: async () => ({ code: 0 }),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, FIXTURE_MODE: "inspect", FIXTURE_TOOL: "claude",
        FIXTURE_ROOT: root, ATC_TERMINAL_ID: "fixture:1", CLAUDE_CONFIG_DIR: home, ...env },
      executor: { command: process.execPath, prefix: [fileURLToPath(new URL("./fixtures/account-agent.mjs", import.meta.url))] },
    });
    assert.equal(code, 0);
    const rows = (await fs.readFile(path.join(root, "runs.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(rows.at(-1).gateway, expected);
    assert.equal(rows.at(-1).teamGateway, shim && expected);
  }
});

test("Claude gateway preserves an open stream and a manual pick above the warning threshold", { timeout: 10_000 }, async t => {
  const accounts = ["paid", "free"].map(id => ({ tool: "claude", id }));
  const st = { accounts, active: { claude: "paid" }, auto: { enabled: true, resume: true, threshold: 95 } };
  const usage = { "claude:paid": entry(90), "claude:free": entry(96) };
  const calls = [];
  let stream;
  const gateway = await claudeGateway({
    initial: accounts[0], state: async () => st, usage: async () => usage,
    token: async account => account.id, switched: async () => {},
    fetchUpstream: async (_url, { headers }) => {
      calls.push(headers.get("authorization"));
      if (calls.length > 1) return new Response("ok");
      return new Response(new ReadableStream({
        start(controller) { stream = controller; stream.enqueue(Buffer.from("data: first\n\n")); },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  t.after(() => gateway.close());
  const [name, value] = gateway.env.ANTHROPIC_CUSTOM_HEADERS.split(": ");
  const post = () => fetch(gateway.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { [name]: value }, body: "{}" });
  const reader = (await post()).body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: first\n\n");
  st.active.claude = "free";
  st.picked = { claude: { by: "user", id: "free", at: now + 1 } };
  assert.equal(await (await post()).text(), "ok");
  usage["claude:free"] = { ...entry(97), at: now + 2, overSince: now };
  assert.equal(await (await post()).text(), "ok");
  stream.enqueue(Buffer.from("data: last\n\n"));
  stream.close();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: last\n\n");
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(calls, ["Bearer paid", "Bearer free", "Bearer free"]);
  // A new crossing after the selection can switch again.
  usage["claude:free"] = { ...entry(95), at: now + 3 };
  assert.equal(await (await post()).text(), "ok");
  assert.equal(calls.at(-1), "Bearer paid");
});

test("Claude never replays a rejected request after live switching is disabled", async t => {
  const accounts = ["paid", "free"].map(id => ({ tool: "claude", id }));
  const st = { accounts, active: { claude: "paid" }, auto: { enabled: true, resume: true } };
  const calls = [];
  const gateway = await claudeGateway({
    initial: accounts[0], state: async () => st, usage: async () => ({ "claude:paid": entry(50), "claude:free": entry(10) }),
    token: async account => account.id, switched: async () => {},
    fetchUpstream: async (_url, { headers }) => {
      calls.push(headers.get("authorization"));
      if (calls.length > 1) return new Response("ok");
      st.auto.resume = false;
      st.active.claude = "free";
      st.picked = { claude: { by: "user", id: "free", at: now } };
      return new Response("quota", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected" } });
    },
  });
  t.after(() => gateway.close());
  const [name, value] = gateway.env.ANTHROPIC_CUSTOM_HEADERS.split(": ");
  const post = () => fetch(gateway.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { [name]: value }, body: "{}" });
  assert.equal((await post()).status, 429);
  assert.deepEqual(calls, ["Bearer paid"]);
  assert.equal(await (await post()).text(), "ok");
  assert.deepEqual(calls, ["Bearer paid", "Bearer free"]);
});

test("Claude gateway authenticates loopback and retries only a confirmed quota rejection", async t => {
  const linked = ["paid", "free"].map(id => ({ tool: "claude", id }));
  let confirmed = false;
  let discovery = false;
  const calls = [];
  const gateway = await claudeGateway({
    initial: linked[0],
    state: async () => ({ accounts: linked, active: { claude: "paid" }, auto: { enabled: true, resume: true, threshold: 95 } }),
    usage: async () => ({ "claude:paid": entry(discovery ? 96 : 90), "claude:free": entry(10) }),
    token: async account => `${account.id}-fixture`,
    switched: async () => {},
    fetchUpstream: async (url, { headers }) => {
      const auth = headers.get("authorization");
      calls.push(auth);
      if (new URL(url).pathname === "/v1/models") return Response.json({ data: [] });
      return auth === "Bearer paid-fixture"
        ? new Response("throttled", { status: 429, headers: confirmed ? { "anthropic-ratelimit-unified-status": "rejected" } : {} })
        : new Response("ok");
    },
  });
  t.after(() => gateway.close());
  const url = `${gateway.env.ANTHROPIC_BASE_URL}/v1/messages`;
  const post = headers => fetch(url, { method: "POST", headers, body: '{"model":"claude-sonnet"}' });
  assert.equal((await post({})).status, 401);
  assert.deepEqual(calls, []);
  const [name, value] = gateway.env.ANTHROPIC_CUSTOM_HEADERS.split(": ");
  const headers = { [name]: value };
  discovery = true;
  const models = await fetch(`${gateway.env.ANTHROPIC_BASE_URL}/v1/models?limit=1000`, { headers });
  assert.deepEqual(await models.json(), { data: [] });
  assert.deepEqual(calls.splice(0), ["Bearer paid-fixture"]);
  discovery = false;
  const throttle = await post(headers);
  assert.equal(throttle.status, 429);
  assert.equal(await throttle.text(), "throttled");
  assert.deepEqual(calls, ["Bearer paid-fixture"]);
  confirmed = true;
  const response = await post(headers);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
  assert.deepEqual(calls, ["Bearer paid-fixture", "Bearer paid-fixture", "Bearer free-fixture"]);
});

for (const attempt of [1, 2]) test(`a late Codex subagent quota error on attempt ${attempt} respects a manual pick`, { timeout: 10000 }, async t => {
  const accounts = ["a", "b", "c"].map(id => ({ tool: "codex", id }));
  const st = { accounts, active: { codex: "a" }, auto: { enabled: true, resume: true } };
  const calls = [];
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { started = resolve; });
  const gateway = await codexGateway({
    initial: accounts[0], state: async () => st, usage: async () => ({ "codex:a": entry(5), "codex:b": entry(10), "codex:c": entry(20) }),
    token: async a => ({ account_id: a.id, access_token: "fixture-" + a.id }), switched: async () => {},
    fetchUpstream: async (_, { headers }) => {
      const id = headers.get("chatgpt-account-id");
      assert.equal(headers.get("authorization"), "Bearer fixture-" + id);
      calls.push(id);
      if (calls.length <= attempt) {
        if (calls.length === attempt) {
          started();
          await pending;
        }
        return Response.json({ error: { type: "usage_limit_reached" } }, { status: 429 });
      }
      return new Response(id);
    },
  });
  t.after(() => gateway.close());
  const base = JSON.parse(gateway.args.find(value => value.startsWith("model_providers.atrous.base_url=")).split("=")[1]);
  const post = (worker = false) => fetch(base + "/responses", {
    method: "POST", headers: { "x-atrous-gateway": gateway.env.ATROUS_GATEWAY_TOKEN, ...(worker ? { "x-openai-subagent": "collab_spawn" } : {}) },
    body: JSON.stringify({ model: worker ? "gpt-5.4-mini" : "gpt-5.4" }),
  });
  const old = post(true);
  await waiting;
  st.active.codex = "b";
  st.picked = { codex: { by: "user", id: "b", at: Date.now() } };
  assert.equal(await (await post()).text(), "b");
  release();
  assert.equal((await old).status, 429);
  assert.equal(await (await post(true)).text(), "b");
  assert.deepEqual(calls, attempt === 1 ? ["a", "b", "b"] : ["a", "b", "b", "b"]);
});

test("Codex skips expired logins and respects custom providers", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-codex-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const payload = Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url");
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { account_id: "old", access_token: `test.${payload}.sample` } }));
  assert.equal(await codexLogin(home), null);
  assert.equal(await codexOverrides(home, home, ["-c", 'model_provider="custom"'], {}), true);
  assert.equal(await codexOverrides(home, home, [], { OPENAI_BASE_URL: "https://example.com" }), true);
  await fs.writeFile(path.join(home, "config.toml"), 'model_provider = "custom"');
  assert.equal(await codexOverrides(home, home, [], {}), true);
});

test("Codex retries only a rejected quota with fresh room and honors manual picks", async t => {
  const accounts = ["paid", "free"].map(id => ({ tool: "codex", id }));
  const st = { accounts, active: { codex: "paid" }, auto: { enabled: true, resume: true, threshold: 95 } };
  const usage = { "codex:paid": entry(90), "codex:free": { ...entry(5), stale: true } };
  const calls = [];
  let rejection = "rate_limit_exceeded";
  const gateway = await codexGateway({
    initial: accounts[0], state: async () => st, usage: async () => usage,
    token: async account => ({ access_token: account.id, account_id: account.id + "-id" }),
    switched: async () => {},
    fetchUpstream: async (_url, { headers }) => {
      const id = headers.get("chatgpt-account-id");
      calls.push(id);
      if (id === "paid-id" && rejection) return Response.json({ error: { type: rejection } }, { status: 429 });
      return new Response("ok");
    },
  });
  t.after(() => gateway.close());
  const base = JSON.parse(gateway.args.find(value => value.startsWith("model_providers.atrous.base_url=")).split("=")[1]);
  const post = () => fetch(base + "/responses", {
    method: "POST", headers: { "x-atrous-gateway": gateway.env.ATROUS_GATEWAY_TOKEN }, body: "{}",
  });
  assert.equal((await post()).status, 429);
  usage["codex:paid"] = entry(96);
  rejection = null;
  assert.equal(await (await post()).text(), "ok");
  assert.deepEqual(calls, ["paid-id", "paid-id"]);
  usage["codex:paid"] = entry(90);
  usage["codex:free"].stale = false;
  rejection = "usage_limit_reached";
  assert.equal(await (await post()).text(), "ok");
  assert.deepEqual(calls.slice(2), ["paid-id", "free-id"]);
  st.auto.enabled = false;
  st.picked = { codex: { by: "user", id: "paid", at: Date.now() } };
  rejection = null;
  assert.equal(await (await post()).text(), "ok");
  assert.equal(calls.at(-1), "paid-id");
});

// macOS: Claude Code keys its Keychain login by CLAUDE_CONFIG_DIR, so the main account must run with the
// variable as the person left it (unset), never pointed at ~/.claude, or it asks to log in again.
for (const tool of ["claude", "codex"]) test(`${tool}: the main account leaves its config variable unset`, { timeout: 15_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-main-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const accounts = path.join(root, "accounts"), out = path.join(root, "env.json"), name = tool === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  await fs.mkdir(accounts);
  await fs.writeFile(path.join(accounts, "state.json"), JSON.stringify({ active: { [tool]: "default" }, accounts: [] }));
  const env = { ...process.env };
  delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME; delete env.ATC_TERMINAL_ID;
  const script = `if (!process.argv.includes("--version") && !process.argv.includes("--help")) require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({ value: process.env[${JSON.stringify(name)}] ?? null }))`;
  const code = await supervise({ tool, args: [], accounts, env, interactive: false, executor: { command: process.execPath, prefix: ["-e", script, "--"] }, control: async () => ({ code: 0 }) });
  assert.equal(code, 0);
  assert.equal(JSON.parse(await fs.readFile(out, "utf8")).value, null);
});

test("claude: a provider switched off in settings keeps the login, so its account still switches", () => {
  // Claude Code reads CLAUDE_CODE_USE_* as on only for 1/true/yes/on (a settings.json with
  // "CLAUDE_CODE_USE_BEDROCK": "0" uses the login); any API key, token or base URL is a choice.
  for (const off of ["", "0", "false", "no", "off"]) assert.equal(overridesClaude({ CLAUDE_CODE_USE_BEDROCK: off }), false, off);
  for (const on of ["1", "true", "YES", " on "]) assert.equal(overridesClaude({ CLAUDE_CODE_USE_VERTEX: on }), true, on);
  assert.equal(overridesClaude({ ANTHROPIC_BASE_URL: "http://proxy" }), true);
  assert.equal(overridesClaude({ ANTHROPIC_API_KEY: "" }), false);
  assert.equal(overridesClaude(undefined), false);
});
