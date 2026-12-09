#!/usr/bin/env node
// Makes the atrous-browser skill visible to Codex (~/.codex/skills) as a link to this folder, so
// updates here reach it at once. Codex has no way to take a skill for one launch, so the skill
// itself says it's for Codex running inside Atrous only.
// Claude Code gets no link: Atrous's account launcher (accounts/launch.mjs) gives each Claude
// Code it starts inside Atrous this skill as a plugin for that session (--plugin-dir), so a Claude
// Code in another terminal (Ghostty, iTerm, VS Code) never sees it. The link an older Atrous made
// in ~/.claude/skills is removed.
// A junction on Windows (no admin rights needed), a symlink elsewhere. Never replaces or removes
// a real folder of the same name; an existing link is pointed here again. Account profiles made by
// Atrous's Settings > Accounts share these skills folders, so they see it too.
// Only the atrous-browser entry is touched: herdr-app's herdr-browser link (herdr stays
// installed beside Atrous) and any other skill are left alone. Fedra's brand mod (my-chrome)
// runs this when Atrous starts and a link is missing (or the old Claude Code one is there).
//
//   node install.mjs [--remove]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NAME = "atrous-browser";
const remove = process.argv.includes("--remove");
const roots = [
  { tool: "Claude Code", root: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "skills"), link: false },
  { tool: "Codex", root: path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "skills"), link: !remove },
];

for (const { tool, root, link } of roots) {
  if (!fs.existsSync(path.dirname(root))) { console.log(`${tool}: not installed here (${path.dirname(root)} missing), skipped`); continue; }
  const at = path.join(root, NAME);
  let st = null;
  try { st = fs.lstatSync(at); } catch {}
  if (st && !st.isSymbolicLink()) {
    console.log(`${tool}: ${at} is a real folder, left alone`);
    continue;
  }
  // Remove the link itself, never what it points to.
  if (st) process.platform === "win32" ? fs.rmdirSync(at) : fs.unlinkSync(at);
  if (!link) { console.log(st ? `${tool}: removed ${at}` : `${tool}: no link (${tool === "Claude Code" ? "it gets the skill from Atrous's launcher" : "removed"})`); continue; }
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(HERE, at, process.platform === "win32" ? "junction" : "dir");
  console.log(`${tool}: ${at} -> ${HERE}`);
}
