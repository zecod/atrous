// Fedra's agent skills (fedra/home/skills) reach only agents inside Atrous: a Claude Code the
// account launcher starts gets them as a plugin for that session; Codex through a link in
// ~/.codex/skills; nothing in ~/.claude/skills, where any Claude Code (Ghostty, iTerm) would see them.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { claudePlugin, RETIRED_SKILLS } from "../fedra/home/accounts/launch.mjs";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SKILLS = ["atrous-browser", "atrous-agents"];
// Shipped but given to no agent (atrous-browser: agents use Playwright).
const LINKED = SKILLS.filter((name) => !RETIRED_SKILLS.has(name));
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "atrous-skills-"));

// A home with the shipped skills (folders with a SKILL.md, like the app writes them).
function home() {
  const h = scratch();
  for (const name of SKILLS) {
    fs.mkdirSync(path.join(h, "skills", name), { recursive: true });
    fs.writeFileSync(path.join(h, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }
  return h;
}

test("a Claude Code in Atrous gets the skills as a plugin for its session, others don't", async () => {
  const h = home();
  assert.equal(await claudePlugin({ home: h, env: {} }), null, "outside Atrous: nothing");
  // An older launch linked the retired atrous-browser: the next one takes that link away.
  const old = path.join(h, "data", "claude-plugin", "skills");
  fs.mkdirSync(old, { recursive: true });
  fs.symlinkSync(path.join(h, "skills", "atrous-browser"), path.join(old, "atrous-browser"), process.platform === "win32" ? "junction" : "dir");
  const root = await claudePlugin({ home: h, env: { ATC_TERMINAL_ID: "t1" } });
  assert.equal(root, path.join(h, "data", "claude-plugin"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8")).name, "atrous");
  assert.deepEqual(fs.readdirSync(path.join(root, "skills")), LINKED, "the retired skill is gone");
  assert.ok(fs.existsSync(path.join(h, "skills", "atrous-browser", "SKILL.md")), "never what the link pointed to");
  for (const name of LINKED) {
    assert.ok(fs.lstatSync(path.join(root, "skills", name)).isSymbolicLink(), `${name}: a link`);
    assert.match(fs.readFileSync(path.join(root, "skills", name, "SKILL.md"), "utf8"), new RegExp(`name: ${name}`));
  }
  // Again (another launch): kept as it is. Switched off by the person: left out.
  assert.equal(await claudePlugin({ home: h, env: { ATC_TERMINAL_ID: "t2" } }), root);
  fs.writeFileSync(path.join(h, "shared.json"), JSON.stringify({ "atrous-browser.link": true }));
  await claudePlugin({ home: h, env: { ATC_TERMINAL_ID: "t3" } });
  assert.deepEqual(fs.readdirSync(path.join(root, "skills")), ["atrous-agents"], "retired even when switched on");
  fs.writeFileSync(path.join(h, "shared.json"), JSON.stringify({ "atrous-browser.link": false, "atrous-agents.link": false }));
  assert.equal(await claudePlugin({ home: h, env: { ATC_TERMINAL_ID: "t4" } }), null);
  // Several launches at once all end up with the links.
  fs.writeFileSync(path.join(h, "shared.json"), "{}");
  fs.rmSync(path.join(h, "data"), { recursive: true, force: true });
  await Promise.all([1, 2, 3, 4].map((n) => claudePlugin({ home: h, env: { ATC_TERMINAL_ID: `t${n}` } })));
  assert.deepEqual(fs.readdirSync(path.join(root, "skills")).sort(), [...LINKED].sort());
  fs.rmSync(h, { recursive: true, force: true });
});

test("the installers link Codex only, and take an older Atrous's Claude Code link away", () => {
  const h = scratch();
  const claude = path.join(h, ".claude"), codex = path.join(h, ".codex");
  fs.mkdirSync(path.join(claude, "skills"), { recursive: true });
  fs.mkdirSync(codex);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex };
  const kind = process.platform === "win32" ? "junction" : "dir";
  for (const name of SKILLS) {
    const skill = path.join(REPO, "fedra", "home", "skills", name);
    // What an older Atrous left: a link in ~/.claude/skills. A real folder beside it is the person's.
    fs.symlinkSync(skill, path.join(claude, "skills", name), kind);
    fs.mkdirSync(path.join(claude, "skills", `${name}-mine`));
    const run = (...args) => spawnSync(process.execPath, [path.join(skill, "install.mjs"), ...args], { env, encoding: "utf8" });
    assert.equal(run().status, 0);
    assert.ok(!fs.existsSync(path.join(claude, "skills", name)), `${name}: no Claude Code link`);
    assert.ok(fs.existsSync(path.join(claude, "skills", `${name}-mine`)), "another skill stays");
    assert.ok(fs.lstatSync(path.join(codex, "skills", name)).isSymbolicLink(), `${name}: Codex link`);
    assert.equal(run("--remove").status, 0);
    assert.ok(!fs.existsSync(path.join(codex, "skills", name)), `${name}: Codex link removed`);
    assert.ok(fs.existsSync(skill), "never what it pointed to");
  }
  fs.rmSync(h, { recursive: true, force: true });
});

test("each skill says it's for agents inside Atrous only", () => {
  for (const name of SKILLS) {
    const text = fs.readFileSync(path.join(REPO, "fedra", "home", "skills", name, "SKILL.md"), "utf8");
    const description = /^description: (.*)$/m.exec(text)[1];
    assert.match(description, /^Only for an agent running inside the Atrous app/);
    // A plain YAML value: a ": " or " #" in it makes Claude Code drop the whole skill.
    assert.doesNotMatch(description, /: | #/, `${name}: no ": " or " #" in the description`);
    assert.ok(description.length <= 1024, `${name}: Claude Code reads at most 1024 characters`);
    assert.match(text, /\*\*Inside Atrous only\.\*\* If `\$ATC_TERMINAL_ID`/);
  }
});
