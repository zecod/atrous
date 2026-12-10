// The sidebar's Claude Code subagent rows (fedra/home/mods/my-spaces/subagents.js): subagents and
// in-process teammates run inside their Claude Code process, so after a /resume in a new process
// the ones the old process left behind aren't running. And speed.js's link from an agent's terminal
// to its Claude Code session, which finds the folder they're in, and what wakes the sidebar's git.
import { test, expect, mock, setSystemTime, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A home with ~/.claude/sessions (speed.js reads it at load).
const HOME = mkdtempSync(join(tmpdir(), "atrous-home-")).replace(/\\/g, "/");
mkdirSync(`${HOME}/.claude/sessions`, { recursive: true });
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
let transcripts: any[] = [];
let procs: number[][] = []; // [pid, ppid] of every process, for the process listing
let listings = 0;
let slow: Promise<void> | null = null; // a listing that takes a while (a busy Windows: seconds)
let helped: any = null; // what speed.js's node helper answers (else the transcripts)
mock.module("atrous", () => ({
  appHome: () => "",
  home: () => HOME,
  core: async () => ({ code: 1, stdout: "" }),
  exec: async (cmd: string) => {
    if (cmd !== "powershell.exe" && cmd !== "ps") return { code: 0, stdout: JSON.stringify(helped ?? { files: transcripts }) };
    listings++;
    if (slow) await slow;
    // Windows: pid ppid created-ms name; elsewhere: pid ppid elapsed-s name. 4xx: Codex.
    const created = (pid: number) => (cmd === "ps" ? 600 - pid : Date.now() - 600_000 + pid);
    const name = (pid: number) => (pid === 100 ? "node" : pid >= 400 && pid < 500 ? "codex" : "claude");
    return { code: 0, stdout: procs.map(([pid, ppid]) => `${pid} ${ppid} ${created(pid)} ${name(pid)}`).join("\n") };
  },
}));
const SA = await import("../fedra/home/mods/my-spaces/subagents.js");
const { claudeSession, lastTurnSpeed } = await import("../fedra/home/mods/my-spaces/speed.js");

test("subagents of an earlier Claude Code process aren't running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atrous-subagents-")).replace(/\\/g, "/");
  mkdirSync(`${dir}/subagents`);
  const now = Date.now();
  const started = now - 60_000; // the process now in the session (a /resume) started a minute ago
  const meta = { description: "Say hello", taskKind: "in_process_teammate", teamName: "t", name: "hello", color: "purple" };
  writeFileSync(`${dir}/subagents/agent-old.meta.json`, JSON.stringify(meta));
  writeFileSync(`${dir}/subagents/agent-new.meta.json`, JSON.stringify({ ...meta, name: "idle" }));
  const { fresh } = await SA.list(dir);
  expect(fresh.length).toBe(2);
  transcripts = [
    { path: `${dir}/subagents/agent-old.jsonl`, size: 1, birthMs: now - 300_000, lastAt: now - 240_000, state: "running" },
    { path: `${dir}/subagents/agent-new.jsonl`, size: 1, birthMs: now - 30_000, lastAt: now - 20_000, state: "running" },
  ];
  await SA.refresh(dir, fresh);
  expect(SA.shown(dir, now).map((s: any) => s.id).sort()).toEqual(["new", "old"]);
  expect(SA.shown(dir, now, started).map((s: any) => s.id)).toEqual(["new"]);
  expect(SA.runningCount(dir, now, started)).toBe(1);
  const mate = SA.shown(dir, now, started)[0];
  expect([mate.teammate, mate.name, SA.teamColor(mate.color)]).toEqual([true, "idle", "#a371f7"]);
  rmSync(dir, { recursive: true, force: true });
});

test("a Claude Code without a session file costs one process listing, not one per look", async () => {
  // An agent team's teammate in its own pane: its holder (100) runs a claude (101) that never
  // writes a session file. Another Claude Code (555) has one.
  procs = [[100, 1], [101, 100], [555, 1]];
  writeFileSync(`${HOME}/.claude/sessions/555.json`, JSON.stringify({ pid: 555, sessionId: "other", cwd: "/elsewhere" }));
  const agent = { address: "t9", app: "claude" };
  const term = { address: "t9", pid: 100, cwd: "/work", report: { app: "claude" } };
  let now = Date.now();
  const later = () => setSystemTime(new Date((now += 31_000))); // the sidebar looks again every 30 s
  try {
    expect(await claudeSession(agent, term)).toBe(null);
    expect(listings).toBe(1);
    later();
    expect(await claudeSession(agent, term)).toBe(null);
    later();
    expect(await claudeSession(agent, term)).toBe(null);
    expect(listings).toBe(1);
    // A new session file (a Claude Code started there, or anywhere): it looks again.
    procs.push([102, 100]);
    writeFileSync(`${HOME}/.claude/sessions/102.json`, JSON.stringify({ pid: 102, sessionId: "s1", cwd: "/work", startedAt: 5 }));
    later();
    expect(await claudeSession(agent, term)).toEqual({ dir: `${HOME}/.claude/projects/-work/s1`, startedAt: 5 });
    expect(listings).toBe(2);
  } finally {
    setSystemTime();
  }
});

test("agents asked about while a slow process listing runs share it", async () => {
  procs = [[200, 1], [201, 200], [300, 1], [301, 300]]; // two teammates' panes, no session files
  let done = () => {};
  slow = new Promise((resolve) => { done = resolve; });
  let now = Date.now() + 120_000; // past the last test's listing
  setSystemTime(new Date(now));
  try {
    const before = listings;
    const a = claudeSession({ address: "t20", app: "claude" }, { address: "t20", pid: 200, cwd: "/work", report: { app: "claude" } });
    await Bun.sleep(5);
    setSystemTime(new Date((now += 8_000))); // still running 8 s later
    const b = claudeSession({ address: "t30", app: "claude" }, { address: "t30", pid: 300, cwd: "/work", report: { app: "claude" } });
    await Bun.sleep(5);
    done();
    expect([await a, await b]).toEqual([null, null]);
    expect(listings - before).toBe(1);
  } finally {
    slow = null;
    setSystemTime();
  }
});

test("a Codex agent's turns cost one process listing, and another when its Codex exits", async () => {
  procs = [[400, 1], [401, 400]]; // a terminal (400) running Codex (401)
  let now = Date.now() + 600_000; // past the earlier tests' listings
  const later = () => setSystemTime(new Date((now += 31_000)));
  const agent = (turn: number) => ({ address: "t40", app: "codex", status: turn % 2 ? "done" : "idle" });
  const term = (turn: number) => ({ address: "t40", pid: 400, cwd: "/work", report: { app: "codex" }, turn });
  try {
    later();
    const before = listings;
    for (let turn = 1; turn <= 4; turn++) {
      later();
      expect(await lastTurnSpeed(agent(turn), term(turn))).toBe(null); // (no rollout in this test)
    }
    expect(listings - before).toBe(1);
    helped = { gone: true }; // Codex exited: listed again (once, even if this one is gone too)
    later();
    expect(await lastTurnSpeed(agent(5), term(5))).toBe(null);
    expect(listings - before).toBe(2);
  } finally {
    helped = null;
    setSystemTime();
  }
}, 30_000); // (seconds when a build loads the machine)

test("the sidebar asks git again when refs move, not when the index or objects do", () => {
  // my-spaces/main.js imports the app's UI kit: only its refsMoved, from the source.
  const src = readFileSync(new URL("../fedra/home/mods/my-spaces/main.js", import.meta.url), "utf8");
  const code = src.slice(src.indexOf("const REFS"), src.indexOf("// The add-project dialog")).replace(/^export /gm, "");
  const refsMoved = new Function(`${code}; return refsMoved;`)();
  // Windows reports \\?\A:\Dev\app\.git\..., git names the folder A:/Dev/app/.git.
  const win = "A:/Dev/app/.git";
  const at = (rel: string) => `\\\\?\\A:\\Dev\\app\\.git${rel ? `\\${rel.replace(/\//g, "\\")}` : ""}`;
  for (const rel of ["index", "index.lock", "objects/ab/cdef", "logs/HEAD", "FETCH_HEAD", "ORIG_HEAD", "worktrees/topic/index", "worktrees/topic/logs/HEAD"]) {
    expect([rel, refsMoved(win, [at(rel)])]).toEqual([rel, false]);
  }
  for (const rel of ["HEAD", "refs/heads/main", "refs/remotes/origin/main", "packed-refs", "config", "worktrees/topic/HEAD", ""]) {
    expect([rel, refsMoved(win, [at("index"), at(rel)])]).toEqual([rel, true]);
  }
  expect(refsMoved("/home/a/app/.git", ["/home/a/app/.git/index", "/home/a/app/.git/objects/pack/x.pack"])).toBe(false);
  expect(refsMoved("/home/a/app/.git", ["/home/a/app/.git/refs/heads/topic"])).toBe(true);
  expect(refsMoved("/home/a/app/.git", ["/elsewhere/file"])).toBe(true); // can't tell: look
});

test("an agent's turn ending asks git again in a repo, and in a folder that isn't one only after a minute", () => {
  // my-spaces/main.js without its imports: the class, with machines() and window() stubbed.
  const src = readFileSync(new URL("../fedra/home/mods/my-spaces/main.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export default class", "class").replace(/^export /gm, "");
  const Spaces = new Function("View", "machines", "window", `${src}; return Spaces;`)(class {}, () => [], () => ({ active: false }));
  const sp = [{ id: "s1", folder: "/work", tabs: [{ id: "tab1" }] }];
  const ps = [{ pane: "p1", tab: "tab1", terminal: "t1", cwd: "/work", status: "idle", program: { agent: true } }];
  const key = JSON.stringify([null, "/work"]);
  const now = 1_000_000;
  const after = (git: any, checked: number) => {
    const v = Object.assign(Object.create(Spaces.prototype), {
      git: { [key]: git }, unsure: new Set(), checked: { [key]: checked }, busy: { p1: true }, at: {}, ready: {}, folded: new Set(),
    });
    return v.due(now, sp, ps).has(key); // p1 was working, now isn't: its turn ended
  };
  expect(after({ repo: "r", name: "work" }, now - 1000)).toBe(true);
  expect(after(null, now - 1000)).toBe(false); // git said "not a git repository" a second ago
  expect(after(null, now - 61_000)).toBe(true); // a `git init` there since is still seen
});
