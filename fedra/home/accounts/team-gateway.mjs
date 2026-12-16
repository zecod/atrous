// A pane starts under the core, outside the lead's process tree. Each holder
// mints its own local key. Only its digest lives in the launcher's private run
// directory. No provider credential or reusable gateway key goes into tmux state.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const digest = key => createHash("sha256").update(key).digest("hex");
const local = /^http:\/\/127\.0\.0\.1:\d+$/;

export const CLAUDE_OVERRIDES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_MANTLE"];

/** Whether an environment (the process's, or a settings file's "env") points Claude Code away from
 * its own login. Claude Code reads CLAUDE_CODE_USE_* as on only for 1/true/yes/on: one set to 0 or
 * "" (a settings file switching Bedrock off) uses the login, and its account still switches. */
export const overridesClaude = env => CLAUDE_OVERRIDES.some(key => key.startsWith("CLAUDE_CODE_USE_")
  ? /^(?:1|true|yes|on)$/i.test(String(env?.[key] ?? "").trim()) : Boolean(env?.[key]));

// Neither the forwarded command nor the pane holder's own environment should
// supply credentials or a competing provider for a routed teammate.
export function paneEnv(env) {
  const clean = { ...env };
  for (const key of CLAUDE_OVERRIDES) delete clean[key];
  return clean;
}

export function withGateway(env, gateway) {
  const bypass = env.no_proxy || env.NO_PROXY;
  const noProxy = bypass === "*" ? "*" : [bypass, "127.0.0.1"].filter(Boolean).join(",");
  return { ...env, ...gateway, NO_PROXY: noProxy, no_proxy: noProxy };
}

export async function teamGateway(dir, lead) {
  const members = path.join(dir, "panes");
  await fs.mkdir(members, { mode: 0o700 });
  const labeled = new Map();
  return {
    async publish(url) {
      await fs.writeFile(path.join(dir, "gateway.json"), JSON.stringify({ lead, url }), { mode: 0o600 });
      return path.basename(dir);
    },
    async accepts(key) {
      if (!/^pane-[a-f0-9]{64}$/.test(key)) return false;
      try { await fs.access(path.join(members, digest(key))); return true; } catch { return false; }
    },
    async syncLabels(account, label) {
      const active = new Set(await fs.readdir(members));
      for (const id of labeled.keys()) if (!active.has(id)) labeled.delete(id);
      for (const id of active) {
        if (labeled.get(id) === account || !/^[a-f0-9]{64}$/.test(id)) continue;
        const terminal = await fs.readFile(path.join(members, id), "utf8").catch(() => null);
        if (!terminal) continue;
        await label(terminal, account);
        labeled.set(id, account);
      }
    },
  };
}

export async function joinTeam(home, job, env) {
  if (!/^run-[\w-]+$/.test(job.run) || !env.ATC_TERMINAL_ID) throw Error("Invalid team launch");
  const dir = path.join(home, "data", "account-runs", job.run);
  const { lead, url } = JSON.parse(await fs.readFile(path.join(dir, "gateway.json"), "utf8"));
  if (!lead || lead !== job.lead || !local.test(url)) throw Error("Unknown team gateway");
  const key = "pane-" + randomBytes(32).toString("hex");
  const file = path.join(dir, "panes", digest(key));
  await fs.writeFile(file, env.ATC_TERMINAL_ID, { flag: "wx", mode: 0o600 });
  return {
    env: withGateway(paneEnv(env), { ANTHROPIC_BASE_URL: url, ANTHROPIC_CUSTOM_HEADERS: "x-atrous-gateway: " + key }),
    leave: () => fs.rm(file, { force: true }).catch(() => {}),
  };
}
