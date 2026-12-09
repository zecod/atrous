// The sidebar's Claude Code subagent rows (fedra/home/mods/my-spaces/subagents.js): subagents and
// in-process teammates run inside their Claude Code process, so after a /resume in a new process
// the ones the old process left behind aren't running.
import { test, expect, mock } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let transcripts: any[] = [];
mock.module("atrous", () => ({
  appHome: () => "",
  home: () => "",
  core: async () => ({ code: 1, stdout: "" }),
  exec: async () => ({ code: 0, stdout: JSON.stringify({ files: transcripts }) }),
}));
const SA = await import("../fedra/home/mods/my-spaces/subagents.js");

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
