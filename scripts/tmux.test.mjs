// Atrous's `tmux` for Claude Code agent teams (fedra/home/accounts/tmux.mjs): the calls Claude
// Code 2.1.318–2.1.330's tmux backend makes outside tmux, against a fake Atrous; and when the launcher
// turns it on.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { shellWords, teammateCommand, teammateEnv, programOf, respawnLine, tmuxArgs, tmux, replaceFile, leadOf, alive } from "../fedra/home/accounts/tmux.mjs";
import { teammatePanes, withPath, claudeTurn, ownTurn, seedTeam } from "../fedra/home/accounts/launch.mjs";
import { claudeGateway } from "../fedra/home/accounts/claude-gateway.mjs";
import { joinTeam, teamGateway } from "../fedra/home/accounts/team-gateway.mjs";

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "atrous-tmux-"));

test("shell words: quotes, escapes and operators as sh reads them", () => {
  assert.deepEqual(shellWords(`cd 'A:\\Dev\\x y' && env A=1 B='' C="q \\"x\\" \\$HOME" D='it'\\''s' 'C:\\a b\\claude.exe' --x %PATH% ^&`),
    ["cd", "A:\\Dev\\x y", { op: "&&" }, "env", "A=1", "B=", 'C=q "x" $HOME', "D=it's", "C:\\a b\\claude.exe", "--x", "%PATH%", "^&"]);
  // shell-quote's way for words without spaces: each special character escaped.
  assert.deepEqual(shellWords(String.raw`C:\\Users\\me\\claude.exe --name a\&b`), ["C:\\Users\\me\\claude.exe", "--name", "a&b"]);
  assert.throws(() => shellWords("echo 'open"));
});

test("a teammate's command: its folder, environment and program", () => {
  const line = `cd '/work/my repo' && env CLAUDECODE=1 CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1 CLAUDE_CONFIG_DIR='/home/me/.claude' ANTHROPIC_BASE_URL='' '/opt/claude' --agent-id ux@team --agent-name ux --team-name team --agent-color blue --parent-session-id 1234`;
  assert.deepEqual(teammateCommand(line), {
    cwd: "/work/my repo",
    env: { CLAUDECODE: "1", CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1", CLAUDE_CONFIG_DIR: "/home/me/.claude", ANTHROPIC_BASE_URL: "" },
    argv: ["/opt/claude", "--agent-id", "ux@team", "--agent-name", "ux", "--team-name", "team", "--agent-color", "blue", "--parent-session-id", "1234"],
  });
  // Linux: the cgroup move first.
  const cg = `sh -c '{ echo $PPID > "$1"/cgroup.procs; } 2>/dev/null' sh '/sys/fs/cgroup/x'; ${line}`;
  assert.equal(teammateCommand(cg).argv[0], "/opt/claude");
  assert.throws(() => teammateCommand("a || b"));
  assert.throws(() => teammateCommand("cd /x"));
  assert.throws(() => teammateCommand("a; b"));
});

test("Claude Code 2.1.330's teammate command: `exec env`, inside a shell's -c on Windows", () => {
  const line = `cd 'A:\\Dev\\x y' && exec env CLAUDECODE=1 ANTHROPIC_CONFIG_DIR='' 'C:\\npm\\claude.exe' --agent-name ux`;
  assert.deepEqual(teammateCommand(line), {
    cwd: "A:\\Dev\\x y",
    env: { CLAUDECODE: "1", ANTHROPIC_CONFIG_DIR: "" },
    argv: ["C:\\npm\\claude.exe", "--agent-name", "ux"],
  });
  assert.equal(respawnLine(["/bin/sh", "-c", line]), line, "the shell's line, its quotes kept");
  assert.equal(respawnLine(["/usr/bin/zsh", "-c", line]), line);
  assert.equal(respawnLine([line]), line, "before 2.1.330: the line alone");
});

test("a teammate still starts after a Claude Code update took the lead's program away", () => {
  // Windows: npm renamed the running claude.exe (claude.exe.old.<n>) and the update went to another
  // npm folder (nvm's), earlier on the PATH.
  const gone = "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
  const nvm = "C:\\nvm4w\\nodejs\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
  const win = (files) => ({ platform: "win32", exists: (f) => files.includes(f) });
  const Path = "C:\\Windows;C:\\nvm4w\\nodejs;C:\\Users\\me\\AppData\\Roaming\\npm";
  assert.equal(programOf(gone, { Path }, win([nvm])), nvm, "the npm package in a PATH folder");
  assert.equal(programOf(gone, { Path }, win([gone, nvm])), gone, "a program that is there runs as it is");
  // The native installer's claude.exe on the PATH, by name.
  assert.equal(programOf(gone, { PATH: "C:\\Users\\me\\.local\\bin" }, win(["C:\\Users\\me\\.local\\bin\\claude.exe"])), "C:\\Users\\me\\.local\\bin\\claude.exe");
  assert.equal(programOf(gone, { Path }, win([])), gone, "nothing found: the program as named (spawn says ENOENT)");
  assert.equal(programOf("claude", { Path }, win([nvm])), "claude", "a bare name is left to the PATH");
  // Elsewhere: npm's lib/node_modules beside the PATH's bin folder.
  const posix = (files) => ({ platform: "linux", exists: (f) => files.includes(f) });
  const lib = "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js";
  assert.equal(programOf("/home/me/.npm-global/lib/node_modules/@anthropic-ai/claude-code/cli.js", { PATH: "/usr/local/bin:/usr/bin" }, posix([lib])), lib);
});

test("the state file is replaced even while Windows says another process has it open", () => {
  const dir = scratch(), from = path.join(dir, "a.tmp"), to = path.join(dir, "a.json");
  fs.writeFileSync(from, "new");
  let refusals = 2;
  const busy = (a, b) => { if (refusals-- > 0) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" }); fs.renameSync(a, b); };
  replaceFile(from, to, busy);
  assert.equal(fs.readFileSync(to, "utf8"), "new");
  fs.writeFileSync(from, "x");
  assert.throws(() => replaceFile(from, to, () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); }), /nope/, "other errors at once");
  assert.ok(!fs.existsSync(from), "no temporary file left");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a teammate knows its lead's process, and whether it still runs", () => {
  const dir = scratch();
  assert.equal(leadOf(dir, "t5"), null, "no state yet");
  fs.writeFileSync(path.join(dir, "claude-swarm-4242.json"), JSON.stringify({ lead: "t1", panes: { "%t5": { terminal: "t5" } } }));
  fs.writeFileSync(path.join(dir, "claude-swarm-7.json"), "{broken");
  fs.writeFileSync(path.join(dir, "run-t5.json"), "{}");
  assert.equal(leadOf(dir, "t5"), 4242);
  assert.equal(leadOf(dir, "t6"), null);
  assert.equal(alive(process.pid), true);
  assert.equal(alive(2 ** 22 + 12345), false, "no such process");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("tmux's command line: server, command, options and the command after --", () => {
  const a = tmuxArgs(["-L", "claude-swarm-42", "new-session", "-d", "-s", "claude-swarm", "-n", "swarm-view", "-P", "-F", "#{pane_id}", "--", "cat"]);
  assert.equal(a.server, "claude-swarm-42");
  assert.equal(a.command, "new-session");
  assert.deepEqual([...a.flags].sort(), ["-P", "-d"]);
  assert.equal(a.opts.get("-s"), "claude-swarm");
  assert.equal(a.opts.get("-F"), "#{pane_id}");
  assert.deepEqual(a.rest, ["cat"]);
  assert.equal(tmuxArgs(["-V"]).command, "-V");
});

// A tab with the lead (t1 in pane p1); pane.split adds terminals; labels and layouts are kept.
function fakeAtrous() {
  const tab = { id: "c1", terminals: [{ terminal: "t1", pane: "p1" }, { terminal: "t9", pane: null }] };
  const calls = [], labels = {};
  let n = 1;
  return {
    calls, labels, tab,
    ls: () => ({ spaces: [{ tabs: [tab] }] }),
    status: () => ({ tab: "c1", focused_pane: "p1" }), // the person types to the lead
    do(name, args) {
      calls.push([name, args]);
      if (name === "pane.split") {
        n++;
        tab.terminals.push({ terminal: `t${n}`, pane: `p${n}` });
        return { pane: `p${n}`, terminal: `t${n}` };
      }
      if (name === "pane.close") tab.terminals = tab.terminals.filter((x) => x.pane !== args.pane);
      return {};
    },
    label(address, l) { labels[address] = { ...labels[address], ...l }; },
  };
}

test("Claude Code's teammates open as panes beside their lead, named and colored", () => {
  const stateDir = scratch();
  const atrous = fakeAtrous();
  const lead = { ATC_TERMINAL_ID: "t1" };
  const run = (argv, env = lead) => tmux(["-L", "claude-swarm-42", ...argv], { atrous, env, stateDir, now: 1 });
  assert.deepEqual(tmux(["-V"], { atrous, stateDir }), { code: 0, out: "tmux 3.4 (Atrous)\n" });
  assert.equal(run(["has-session", "-t", "claude-swarm"]).code, 1);
  // new-session runs with a narrowed environment: the lead comes from has-session.
  const first = run(["new-session", "-d", "-s", "claude-swarm", "-n", "swarm-view", "-P", "-F", "#{pane_id}", "--", "cat"], {});
  assert.deepEqual(first, { code: 0, out: "%t2\n" });
  assert.equal(run(["has-session", "-t", "claude-swarm"]).code, 0);
  assert.equal(run(["list-windows", "-t", "claude-swarm", "-F", "#{window_name}"]).out, "swarm-view\n");
  assert.equal(run(["list-panes", "-t", "claude-swarm:swarm-view", "-F", "#{pane_id}"]).out, "%t2\n");
  const split = atrous.calls.find(([n]) => n === "pane.split")[1];
  assert.equal(split.direction, "right");
  assert.equal(split.pane, "p1", "the first teammate goes right of the lead");
  assert.equal(split.argv[2], "__hold", "its pane waits for Claude's command");
  assert.deepEqual(atrous.labels.t2, { "atrous.lead": "t1", "atrous.agent": "claude" });

  assert.equal(run(["select-pane", "-t", "%t2", "-T", "ux"]).code, 0);
  assert.equal(run(["set-option", "-p", "-t", "%t2", "pane-border-style", "fg=magenta"]).code, 0);
  assert.equal(atrous.labels.t2["atrous.teammate"], "ux");
  assert.equal(atrous.labels.t2["atrous.color"], "purple", "Claude Code's own name for the color");
  assert.equal(run(["set-option", "-p", "-t", "%t2", "remain-on-exit", "failed"]).code, 0);
  const line = `cd '/w' && env CLAUDECODE=1 '/opt/claude' --agent-name ux`;
  assert.equal(run(["respawn-pane", "-k", "-t", "%t2", "--", line]).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, "run-t2.json"), "utf8")).line, line, "for t2's holder");
  assert.equal(run(["respawn-pane", "-k", "-t", "%t2", "--", "a || b"]).code, 1, "nothing else runs");
  // 2.1.330 asks for the pane's shell, then sends the line through /bin/sh -c.
  assert.equal(run(["show-options", "-Av", "-t", "%t2", "default-shell"]).code, 1, "no shell: Claude picks /bin/sh");
  const wrapped = `cd 'A:\\w' && exec env CLAUDECODE=1 'C:\\claude.exe' --agent-name ux`;
  assert.equal(run(["respawn-pane", "-k", "-t", "%t2", "--", "/bin/sh", "-c", wrapped]).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, "run-t2.json"), "utf8")).line, wrapped, "the line, not the shell");

  // The next ones stack under the last, and the tab becomes lead | teammates.
  assert.deepEqual(run(["split-window", "-t", "%t2", "-v", "-P", "-F", "#{pane_id}", "--", "cat"]), { code: 0, out: "%t3\n" });
  assert.deepEqual(run(["split-window", "-t", "%t3", "-h", "-P", "-F", "#{pane_id}", "--", "cat"]), { code: 0, out: "%t4\n" });
  const splits = atrous.calls.filter(([n]) => n === "pane.split").map(([, a]) => [a.direction, a.pane]);
  assert.deepEqual(splits, [["right", "p1"], ["down", "p2"], ["down", "p3"]]);
  const layouts = atrous.calls.filter(([n]) => n === "tab.arrange").map(([, a]) => [a.layout, a.cells.join(" ")]);
  assert.deepEqual(layouts.at(-1), ["left-and-stack", "p1 p2 p3 p4"]);
  const focus = atrous.calls.filter(([n]) => n === "pane.focus").map(([, a]) => a.pane);
  assert.deepEqual(focus, ["p1", "p1", "p1"], "the keyboard stays with the lead after each split");
  assert.equal(run(["select-layout", "-t", "claude-swarm:swarm-view", "tiled"]).code, 0);
  assert.equal(run(["list-panes", "-t", "claude-swarm:swarm-view", "-F", "#{pane_id}"]).out, "%t2\n%t3\n%t4\n");

  // A finished teammate's pane closes; the rest close with the session.
  assert.equal(run(["kill-pane", "-t", "%t3"]).code, 0);
  assert.deepEqual(atrous.calls.filter(([n]) => n === "pane.close").map(([, a]) => a.pane), ["p3"]);
  assert.equal(run(["list-panes", "-t", "claude-swarm:swarm-view", "-F", "#{pane_id}"]).out, "%t2\n%t4\n");
  // One that ended by itself (its pane went with it) is gone by the next split.
  atrous.tab.terminals = atrous.tab.terminals.filter((x) => x.terminal !== "t4");
  assert.deepEqual(run(["split-window", "-t", "%t2", "-P", "-F", "#{pane_id}"]), { code: 0, out: "%t5\n" });
  assert.equal(run(["list-panes", "-t", "claude-swarm:swarm-view", "-F", "#{pane_id}"]).out, "%t2\n%t5\n");
  assert.equal(run(["kill-session", "-t", "claude-swarm"]).code, 0);
  assert.equal(run(["has-session", "-t", "claude-swarm"]).code, 1);
  assert.equal(run(["bogus-command"]).code, 1);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("a teammate runs on its lead's account and says so (atrous-account), like its lead", () => {
  const stateDir = scratch();
  const atrous = fakeAtrous();
  // The launcher starts the lead with its account's folder and name.
  const lead = { ATC_TERMINAL_ID: "t1", ATROUS_ACCOUNT: "claude:work", CLAUDE_CONFIG_DIR: "/home/me/.config/atrous/accounts/claude/work" };
  const run = (argv, env = lead) => tmux(["-L", "claude-swarm-42", ...argv], { atrous, env, stateDir, now: 1 });
  assert.equal(run(["has-session", "-t", "cs"]).code, 1);
  assert.equal(run(["new-session", "-d", "-s", "cs", "-n", "w", "-P", "-F", "#{pane_id}"], {}).out, "%t2\n", "a narrowed environment");
  assert.equal(atrous.labels.t2["atrous-account"], "claude:work");
  assert.equal(run(["split-window", "-t", "%t2", "-P", "-F", "#{pane_id}"], {}).out, "%t3\n");
  assert.equal(atrous.labels.t3["atrous-account"], "claude:work");
  // Its holder starts it in the lead's account folder, unless Claude names one itself.
  assert.equal(run(["respawn-pane", "-k", "-t", "%t2", "--", `cd '/w' && env CLAUDECODE=1 '/opt/claude' --agent-name ux`]).code, 0);
  const job = JSON.parse(fs.readFileSync(path.join(stateDir, "run-t2.json"), "utf8"));
  const base = { PATH: "/bin", CLAUDE_CONFIG_DIR: "/somewhere/else" };
  assert.equal(teammateEnv(job, teammateCommand(job.line), base).CLAUDE_CONFIG_DIR, lead.CLAUDE_CONFIG_DIR);
  assert.equal(teammateEnv(job, teammateCommand(`cd /w && env CLAUDE_CONFIG_DIR=/own /opt/claude`), base).CLAUDE_CONFIG_DIR, "/own");
  assert.equal(teammateEnv({ line: "x" }, teammateCommand("/opt/claude"), base).CLAUDE_CONFIG_DIR, "/somewhere/else", "an older job: as before");
  // A lead the launcher didn't name an account for: no label (as before).
  const other = fakeAtrous();
  tmux(["-L", "plain", "new-session", "-d", "-s", "cs", "-n", "w"], { atrous: other, env: { ATC_TERMINAL_ID: "t1" }, stateDir });
  assert.equal(other.labels.t2["atrous-account"], undefined);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("an existing Claude pane follows its lead across models and can move the whole team", async t => {
  const home = scratch(), stateDir = path.join(home, "data/tmux"), dir = path.join(home, "data/account-runs/run-test");
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const panes = await teamGateway(dir, "t1");
  const accounts = ["first", "second"].map(id => ({ tool: "claude", id }));
  const st = { accounts, active: { claude: "first" }, auto: { enabled: true, resume: true, threshold: 95 } };
  const entry = pct => ({ login: "in", at: Date.now(), rows: [{ pct }] });
  const usage = { "claude:first": entry(90), "claude:second": entry(5) };
  const changes = [];
  let quota = false;
  const gateway = await claudeGateway({
    initial: accounts[0], state: async () => st, usage: async () => usage, acceptsPane: panes.accepts,
    token: async a => a.id, switched: (_, to) => changes.push(to.id),
    fetchUpstream: async (_, { headers }) => {
      assert.equal(headers.has("x-atrous-gateway"), false);
      if (quota && headers.get("authorization") === "Bearer second") {
        return new Response("quota", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected" } });
      }
      return new Response(headers.get("authorization"));
    },
  });
  t.after(() => gateway.close());
  const atrous = fakeAtrous();
  const lead = { ...gateway.env, ATC_TERMINAL_ID: "t1", ATROUS_ACCOUNT: "claude:first",
    ATROUS_TEAM_RUN: await panes.publish(gateway.env.ANTHROPIC_BASE_URL) };
  const run = (args, env = {}) => tmux(["-L", "claude-swarm-42", ...args], { atrous, env, stateDir });
  run(["has-session", "-t", "cs"], lead);
  run(["new-session", "-d", "-s", "cs", "-n", "w"]);
  const line = `env ANTHROPIC_CUSTOM_HEADERS='${lead.ANTHROPIC_CUSTOM_HEADERS}' ANTHROPIC_BASE_URL='' CLAUDE_CODE_OAUTH_TOKEN=forwarded-token claude --agent-name worker`;
  assert.equal(run(["respawn-pane", "-k", "-t", "%t2", "--", line]).code, 0);
  const raw = fs.readFileSync(path.join(stateDir, "run-t2.json"), "utf8");
  assert.ok(!raw.includes(lead.ANTHROPIC_CUSTOM_HEADERS));
  assert.ok(!raw.includes("forwarded-token"));
  const job = JSON.parse(raw);
  const base = { ATC_TERMINAL_ID: "t2", HTTPS_PROXY: "http://example.org", ANTHROPIC_API_KEY: "holder-key" };
  await assert.rejects(joinTeam(home, { ...job, lead: "another" }, base));
  const worker = await joinTeam(home, job, teammateEnv(job, job.cmd, base));
  assert.notEqual(worker.env.ANTHROPIC_CUSTOM_HEADERS, lead.ANTHROPIC_CUSTOM_HEADERS);
  assert.equal(worker.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(worker.env.NO_PROXY, "127.0.0.1");
  const request = async (env, model) => {
    const [name, value] = env.ANTHROPIC_CUSTOM_HEADERS.split(": ");
    const headers = { [name]: value };
    if (env === worker.env) headers.authorization = "Bearer unrelated-worker-login";
    return fetch(env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers, body: JSON.stringify({ model }) });
  };
  const send = async env => (await request(env, env === lead ? "claude-opus" : "claude-sonnet")).text();
  assert.equal(await send(worker.env), "Bearer first");
  usage["claude:first"] = entry(96);
  assert.equal(await send(lead), "Bearer second");
  assert.equal(await send(worker.env), "Bearer second");
  const label = (terminal, id) => atrous.label(terminal, { "atrous-account": "claude:" + id });
  await panes.syncLabels(changes.at(-1), label);
  assert.equal(atrous.labels.t2["atrous-account"], "claude:second");
  usage["claude:first"] = entry(5);
  quota = true;
  assert.equal(await send(worker.env), "Bearer first");
  assert.equal(await send(lead), "Bearer first");
  assert.deepEqual(changes, ["second", "first"]);
  await panes.syncLabels(changes.at(-1), label);
  assert.equal(atrous.labels.t2["atrous-account"], "claude:first");
  quota = false;
  st.auto.enabled = false;
  st.active.claude = "second";
  st.picked = { claude: { by: "user", id: "second", at: Date.now() } };
  assert.equal(await send(worker.env), "Bearer second");
  assert.equal(await send(lead), "Bearer second");
  await worker.leave();
  assert.equal((await request(worker.env, "claude-sonnet")).status, 401);
  assert.equal(await send(lead), "Bearer second");
});

test("commands Claude runs at once keep each other's changes", async () => {
  const stateDir = scratch();
  const atrous = fakeAtrous();
  const run = (argv) => tmux(["-L", "s", ...argv], { atrous, env: { ATC_TERMINAL_ID: "t1" }, stateDir });
  run(["new-session", "-d", "-s", "cs", "-n", "w"]);
  for (let i = 0; i < 5; i++) run(["split-window", "-t", "%t2"]);
  // Six processes name six panes at the same moment.
  const module = new URL("../fedra/home/accounts/tmux.mjs", import.meta.url).href;
  const child = (n) => new Promise((resolve) => {
    const code = `import { tmux } from ${JSON.stringify(module)};
      const fake = { ls: () => ({}), status: () => ({}), do: () => ({}), label() {} };
      const r = tmux(["-L", "s", "select-pane", "-t", "%t${n}", "-T", "mate${n}"], { atrous: fake, env: {}, stateDir: ${JSON.stringify(stateDir)} });
      process.exitCode = r.code;`;
    spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "inherit" }).on("exit", resolve);
  });
  assert.deepEqual(await Promise.all([2, 3, 4, 5, 6, 7].map(child)), [0, 0, 0, 0, 0, 0]);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "s.json"), "utf8"));
  assert.deepEqual(Object.values(state.panes).map((p) => p.name).sort(), ["mate2", "mate3", "mate4", "mate5", "mate6", "mate7"]);
  assert.ok(!fs.existsSync(path.join(stateDir, "s.lock")), "the lock goes with the last command");
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("a lead whose tmux calls come without its environment is found by its process", () => {
  // Claude Code 2.1.346 narrows the environment of every tmux call: no ATC_TERMINAL_ID anywhere.
  // Its pid is in the server's name; the core shows its launcher (its parent) as t1's program.
  const stateDir = scratch();
  const atrous = fakeAtrous();
  atrous.get = (t) => (t === "t1" ? { pid: 10, foreground: { pid: 4321, name: "node.exe" }, labels: { "atrous-account": "claude:abc" } } : { pid: 11, foreground: { pid: 99 } });
  const findOptions = { parentOf: (pid) => (pid === 1234 ? 4321 : null), home: "/home/me/.config/atrous" };
  const run = (server, argv) => tmux(["-L", server, ...argv], { atrous, env: {}, stateDir, findOptions });
  assert.equal(run("claude-swarm-1234", ["has-session", "-t", "claude-swarm"]).code, 1);
  const made = run("claude-swarm-1234", ["new-session", "-d", "-s", "claude-swarm", "-n", "swarm-view", "-P", "-F", "#{pane_id}"]);
  assert.deepEqual(made, { code: 0, out: "%t2\n" });
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "claude-swarm-1234.json"), "utf8"));
  assert.equal(state.lead, "t1");
  assert.equal(state.account, "claude:abc");
  assert.equal(state.config, path.join("/home/me/.config/atrous", "accounts", "claude", "abc"), "the account's folder: teammates run there");
  assert.equal(atrous.labels.t2["atrous.lead"], "t1");
  assert.equal(atrous.labels.t2["atrous-account"], "claude:abc");
  // A Claude Code that no terminal shows: no pane, as before.
  const lost = run("claude-swarm-777", ["new-session", "-d", "-s", "claude-swarm", "-n", "swarm-view"]);
  assert.equal(lost.code, 1);
  assert.match(lost.err, /ATC_TERMINAL_ID/);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("the launcher tells its lead's team server who the lead is before Claude calls tmux", async () => {
  const stateDir = scratch();
  const atrous = fakeAtrous();
  atrous.get = () => { throw new Error("no lookup needed"); };
  await seedTeam(stateDir, 4242, { lead: "t1", atcSession: null, account: "claude:abc", config: "C:\\acc\\abc", run: null });
  const made = tmux(["-L", "claude-swarm-4242", "new-session", "-d", "-s", "claude-swarm", "-n", "swarm-view", "-P", "-F", "#{pane_id}"],
    { atrous, env: {}, stateDir, findOptions: { parentOf: () => { throw new Error("no lookup needed"); } } });
  assert.deepEqual(made, { code: 0, out: "%t2\n" });
  assert.equal(atrous.labels.t2["atrous-account"], "claude:abc");
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("a tab with other panes keeps its layout; no lead, no panes", () => {
  const stateDir = scratch();
  const atrous = fakeAtrous();
  atrous.tab.terminals.push({ terminal: "t50", pane: "p50" }); // the person's own shell
  const run = (argv, env = { ATC_TERMINAL_ID: "t1" }) => tmux(["-L", "s", ...argv], { atrous, env, stateDir });
  assert.equal(run(["new-session", "-d", "-s", "cs", "-n", "w", "-P", "-F", "#{pane_id}"]).code, 0);
  assert.equal(atrous.calls.filter(([n]) => n === "tab.arrange").length, 0);
  const lone = tmux(["-L", "other", "new-session", "-d", "-s", "cs", "-n", "w"], { atrous, env: {}, stateDir });
  assert.equal(lone.code, 1);
  assert.match(lone.err, /ATC_TERMINAL_ID/);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("the launcher turns teammate panes on only in Atrous, with tmux there, and no choice made", async () => {
  const home = scratch(), config = path.join(home, "config"), cwd = path.join(home, "repo");
  fs.mkdirSync(config); fs.mkdirSync(cwd);
  const env = { ATC_TERMINAL_ID: "t1", Path: "C:\\Windows", CLAUDE_CONFIG_DIR: config };
  const ask = (over = {}) => teammatePanes({ args: ["--model", "opus"], env, config, cwd, home, platform: "win32", ...over });
  assert.equal(await ask(), null, "no tmux in <home>/bin yet");
  fs.mkdirSync(path.join(home, "bin"));
  fs.writeFileSync(path.join(home, "bin", "tmux.exe"), "");
  const on = await ask();
  assert.deepEqual(on.args, ["--teammate-mode", "tmux", "--model", "opus"]);
  assert.equal(on.env.Path, `${path.join(home, "bin")};C:\\Windows`, "Windows' Path, whatever its case");
  assert.equal(on.env.PATH, undefined);
  assert.equal(on.env.ATROUS_NODE, process.execPath);
  assert.equal(await ask({ env: { ...env, ATC_TERMINAL_ID: undefined } }), null, "outside Atrous");
  assert.equal(await ask({ args: ["--teammate-mode", "in-process"] }), null);
  assert.equal(await ask({ args: ["-p", "hi"] }), null);
  fs.writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ teammateMode: "in-process" }));
  assert.equal(await ask(), null, "the person's /config choice");
  fs.rmSync(path.join(config, ".claude.json"));
  fs.mkdirSync(path.join(cwd, ".claude"));
  fs.writeFileSync(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ teammateMode: "auto" }));
  assert.equal(await ask(), null, "the project's choice");
  assert.deepEqual(withPath({ PATH: "/usr/bin" }, "/h/bin", "linux"), { PATH: "/h/bin:/usr/bin" });
  assert.deepEqual(withPath({}, "/h/bin", "linux"), { PATH: "/h/bin" });
  fs.rmSync(home, { recursive: true, force: true });
});

// Claude Code 2.1.322 counts a teammate in a pane of its own as never idle, so a lead with one
// reports `working` until its team ends: its own turn comes from its transcript instead.
const row = {
  ask: { type: "user", message: { role: "user", content: "spawn two agents" } },
  call: { type: "api-request", querySource: "repl_main_thread" },
  tool: { type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use" }] } },
  result: { type: "user", message: { role: "user", content: [{ type: "tool_result" }] } },
  reply: { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } },
  end: { type: "system", subtype: "stop_hook_summary" },
  hook: { type: "attachment", attachment: { type: "hook_success" } },
  peer: { type: "user", isMeta: true, origin: { kind: "peer" }, message: { role: "user", content: "Another Claude session sent a message" } },
  stopped: { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } },
};

test("a Claude Code transcript says whether its own turn runs", () => {
  const { ask, call, tool, result, reply, end, hook, peer, stopped } = row;
  assert.equal(claudeTurn([]), null);
  assert.equal(claudeTurn([ask, call]), "working", "a model call in flight");
  assert.equal(claudeTurn([ask, call, tool, hook]), "working", "a tool running");
  assert.equal(claudeTurn([ask, call, tool, result, call, reply, hook]), "idle", "the reply ended the turn");
  assert.equal(claudeTurn([ask, call, reply, hook, end, { type: "last-prompt" }, { type: "ai-title" }]), "idle");
  // A message from another session (or a teammate) starts a turn of its own.
  assert.equal(claudeTurn([ask, call, reply, end, { type: "queue-operation" }, call, peer]), "working");
  assert.equal(claudeTurn([ask, call, tool, stopped]), "idle", "interrupted");
  assert.equal(claudeTurn([ask, call, { ...reply, isApiErrorMessage: true, message: { ...reply.message, stop_reason: "stop_sequence" } }]), "idle");
  // Its subagents' records and other model calls (a title) aren't its own turn.
  assert.equal(claudeTurn([reply, { ...call, isSidechain: true }, { ...tool, agentId: "a1" }, { ...call, querySource: "generate_session_title" }]), "idle");
  assert.equal(claudeTurn([JSON.stringify(ask), "{broken", JSON.stringify(call)]), "working", "JSON lines, a cut one skipped");
  // A prompt sent after the turn ended starts the next one (its hooks run before the model call).
  assert.equal(claudeTurn([ask, call, reply, end, ask]), "working", "a new prompt");
  assert.equal(claudeTurn([ask, call, tool, result]), "working", "a tool's result goes back to the model");
});

test("an agent's own turn: idle once it has been over a moment, whatever it handed off", async () => {
  const home = scratch(), config = path.join(home, "config"), pid = 4242, cwd = "A:\\Dev\\x.y";
  const sessionId = "019a0000-0000-7000-8000-0000000000aa";
  const transcript = path.join(config, "projects", "A--Dev-x-y", `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.mkdirSync(path.join(config, "sessions"));
  fs.writeFileSync(path.join(config, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, cwd, status: "busy" }));
  const write = (...rows) => fs.writeFileSync(transcript, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  let clock = 1000;
  const own = ownTurn({ config, pid, settle: 2000, now: () => clock });
  write(row.ask, row.call, row.reply, row.end);
  assert.equal(await own(), "", "just over: not yet (a prompt's hooks may still be running)");
  clock += 2500;
  assert.equal(await own(), "idle", "over, and nothing new since");
  write(row.ask, row.call, row.reply, row.end, row.peer, row.call);
  assert.equal(await own(), "", "a teammate's message started a turn");
  clock += 5000;
  assert.equal(await own(), "", "still running");
  write(row.ask, row.call, row.reply, row.end, row.peer, row.call, row.reply, row.hook);
  clock += 1000;
  assert.equal(await own(), "", "the moment starts when the change is seen");
  clock += 2000;
  assert.equal(await own(), "idle");
  fs.writeFileSync(path.join(config, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, cwd, status: "idle" }));
  assert.equal(await own(), "", "it says idle itself: its own report stands");
  fs.rmSync(path.join(config, "sessions", `${pid}.json`));
  assert.equal(await own(), "", "no session: Claude Code's own report stands");
  fs.rmSync(home, { recursive: true, force: true });
});
