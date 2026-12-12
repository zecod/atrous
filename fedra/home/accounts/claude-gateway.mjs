// One loopback gateway per Claude Code process. Upstream credentials stay in memory.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import { accountGateway } from "./account-gateway.mjs";

const exec = promisify(execFile);
const OAUTH_BETA = "oauth-2025-04-20";

export async function claudeOauth(account, home) {
  let oauth;
  try { oauth = JSON.parse(await fs.readFile(path.join(home, ".credentials.json"), "utf8")).claudeAiOauth; } catch {}
  if (!oauth && process.platform === "darwin") {
    const suffix = account.id === "default" ? "" : `-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`;
    try {
      const { stdout } = await exec("security", ["find-generic-password", "-s", `Claude Code-credentials${suffix}`, "-w"], { timeout: 5000 });
      oauth = JSON.parse(stdout).claudeAiOauth;
    } catch {}
  }
  return oauth ?? null;
}

export function freshClaudeToken(oauth) {
  if (typeof oauth?.accessToken === "string" && oauth.accessToken && (!oauth.expiresAt || oauth.expiresAt > Date.now() + 60_000)) return oauth.accessToken;
  return null;
}

const claude = {
  tool: "claude",
  name: "Claude",
  origin: "https://api.anthropic.com",
  route(url, method) {
    if (method === "GET" && /^\/v1\/models(?:\?[^#]*)?$/.test(url)) return { canSwitch: false };
    if (method === "POST" && /^\/v1\/messages(?:\/count_tokens)?(?:\?[^#]*)?$/.test(url)) return { canSwitch: true };
  },
  credential: token => `Bearer ${token}`,
  authorize(headers, authorization) {
    headers.set("authorization", authorization);
    const betas = headers.get("anthropic-beta");
    if (!betas?.split(",").some(beta => beta.trim() === OAUTH_BETA)) headers.set("anthropic-beta", betas ? `${betas},${OAUTH_BETA}` : OAUTH_BETA);
  },
  quotaRejected: response => response.headers.get("anthropic-ratelimit-unified-status") === "rejected",
  launch(url, header, secret) {
    return { env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_CUSTOM_HEADERS: `${header}: ${secret}` } };
  },
};

export const claudeGateway = options => accountGateway(claude, options);
