import fs from "node:fs/promises";
import path from "node:path";
import { accountGateway } from "./account-gateway.mjs";

export async function codexLogin(home) {
  try {
    const auth = JSON.parse(await fs.readFile(path.join(home, "auth.json"), "utf8"));
    if (auth.OPENAI_API_KEY || auth.auth_mode && auth.auth_mode !== "chatgpt") return null;
    const { access_token, account_id } = auth.tokens ?? {};
    if (typeof access_token !== "string" || !access_token || typeof account_id !== "string" || !account_id) return null;
    const payload = access_token.split(".")[1];
    if (payload) {
      const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
      if (exp && exp * 1000 <= Date.now() + 60_000) return null;
    }
    return { access_token, account_id };
  } catch { return null; }
}

// Leave explicit endpoints, profiles and non-ChatGPT providers in control of their own auth.
export async function codexOverrides(home, cwd, args, env) {
  if (env.OPENAI_BASE_URL || env.CODEX_CHATGPT_BASE_URL || env.OPENAI_ORG_ID || env.OPENAI_PROJECT_ID) return true;
  if (args.some(arg => /^(?:--oss|--local-provider|--profile|-p)(?:=|$)/.test(arg))) return true;
  const custom = /^\s*(?:model_provider(?!\s*=\s*["']openai["'])|openai_base_url|chatgpt_base_url|profile|forced_chatgpt_workspace_id|model_providers\.(?:openai|atrous))\s*(?:=|\.)/m;
  if (args.some(arg => custom.test(arg.replace(/^(?:--config=|-c=?)/, "")))) return true;
  const files = [path.join(home, "config.toml")];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    files.push(path.join(dir, ".codex/config.toml"));
    if (dir === path.dirname(dir)) break;
  }
  for (const file of files) {
    try {
      const text = await fs.readFile(file, "utf8");
      if (custom.test(text) || /^\s*\[model_providers\.(?:openai|atrous)\s*\]/m.test(text)) return true;
    } catch (error) { if (error.code !== "ENOENT") return true; }
  }
  return false;
}

const codex = {
  tool: "codex",
  name: "Codex",
  origin: "https://chatgpt.com/backend-api/codex",
  route(url, method) {
    if (method === "GET" && /^\/models(?:\?[^#]*)?$/.test(url)) return { canSwitch: false };
    if (method === "POST" && /^\/responses(?:\/compact)?(?:\?[^#]*)?$/.test(url)) return { canSwitch: true };
  },
  credential: login => login,
  authorize(headers, login) {
    headers.set("authorization", `Bearer ${login.access_token}`);
    headers.set("chatgpt-account-id", login.account_id);
    headers.delete("openai-organization");
    headers.delete("openai-project");
  },
  async quotaRejected(response) {
    // Preserve the original body for the CLI on ordinary throttling or when no account has room.
    const data = await response.clone().json().catch(() => null);
    return data?.error?.type === "usage_limit_reached" || data?.error?.code === "usage_limit_reached";
  },
  launch(url, header, secret) {
    // HTTP streaming gives every turn a new account decision. Only the name of
    // the local secret is passed on the command line.
    const config = [
      'model_provider="atrous"',
      'model_providers.atrous.name="Atrous"',
      `model_providers.atrous.base_url=${JSON.stringify(url)}`,
      'model_providers.atrous.wire_api="responses"',
      'model_providers.atrous.requires_openai_auth=true',
      'model_providers.atrous.supports_websockets=false',
      `model_providers.atrous.env_http_headers.${header}="ATROUS_GATEWAY_TOKEN"`,
    ];
    return { env: { ATROUS_GATEWAY_TOKEN: secret }, args: config.flatMap(value => ["-c", value]) };
  },
};

export const codexGateway = options => accountGateway(codex, options);
