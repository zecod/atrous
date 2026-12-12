// One loopback gateway per Claude Code process. Upstream credentials stay in memory.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { binding, chooseAccount, FRESH_MS } from "./handoff.mjs";

const exec = promisify(execFile);
const OAUTH_BETA = "oauth-2025-04-20";
const LOCAL_HEADER = "x-atrous-gateway";
const MAX_BODY = 64 * 1024 * 1024;
const HOP_HEADERS = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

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

function cleanHeaders(source, extra) {
  const headers = new Headers(source);
  const connection = headers.get("connection")?.split(",").map(value => value.trim()).filter(Boolean) ?? [];
  for (const name of [...HOP_HEADERS, ...connection, ...extra]) headers.delete(name);
  return headers;
}

function sendError(res, status, message) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type: "api_error", message } }));
}

export async function claudeGateway({ initial, state, usage, token, switched, fetchUpstream = fetch }) {
  const secret = randomBytes(32).toString("hex");
  let current = initial;
  let lastPick = null;
  let selecting = Promise.resolve();
  const rejected = new Map();

  // Only selection is serialized. A streaming request keeps the account it started with.
  function select(model, originalAuth, { canSwitch, failedAccount } = {}) {
    const operation = selecting.then(async () => {
      const [st, snapshot] = await Promise.all([state(), usage()]);
      for (const [id, failed] of rejected) {
        const checked = snapshot?.[`claude:${id}`];
        if (failed.resets && Date.now() >= failed.resets && checked?.at > failed.resets && !checked.stale && !checked.error) rejected.delete(id);
      }
      const accounts = (st?.accounts ?? []).filter(a => a.tool === "claude" && !a.pending);
      if (st && !accounts.some(a => a.id === "default")) accounts.unshift({ tool: "claude", id: "default" });
      const linked = accounts.find(a => a.id === current.id && a.dir === current.dir);
      const auto = st && st.auto?.enabled !== false && st.auto?.resume !== false;
      if (failedAccount) {
        rejected.set(failedAccount.id, { resets: binding("claude", snapshot?.[`claude:${failedAccount.id}`], model).resets });
        // A pick made during this request belongs to the next request if retries are off.
        if (!auto) return { account: current, authorization: null };
      }
      const usable = async account => {
        if (!account) return null;
        if (account.id === initial.id && account.dir === initial.dir && originalAuth) return originalAuth;
        const access = await token(account);
        return access ? `Bearer ${access}` : null;
      };
      let authorization = await usable(linked);
      const quota = snapshot?.[`claude:${current.id}`];
      const limit = binding("claude", quota, model);
      if (!canSwitch) return { account: current, authorization };
      const fresh = quota?.login === "in" && !quota.error && !quota.stale && quota.at && Date.now() - quota.at <= FRESH_MS;
      const picked = st?.picked?.claude;
      const manual = picked?.by === "user" && picked.id === st.active?.claude;
      const requested = manual && picked.at !== lastPick ? accounts.find(a => a.id === picked.id) : null;
      let next = requested && requested.id !== current.id ? requested : null;
      let nextAuth = await usable(next);
      if (requested && (!next || nextAuth)) lastPick = picked.at;
      // Match the sidebar across refreshes. A deliberate pick after a warning lasts until
      // a new crossing, a hard limit or a confirmed rejection.
      const keepPick = manual && picked.id === current.id && picked.at >= (quota?.overSince ?? quota?.at);
      const over = fresh && (limit.blocked || !keepPick && limit.pct >= (st.auto?.threshold ?? 95));
      if (auto && !nextAuth && (!authorization || rejected.has(current.id) || over)) {
        // Try each quota-eligible account until one also has a usable login.
        const checkedAt = Date.now();
        const verified = Object.fromEntries(Object.entries(snapshot ?? {}).filter(([, entry]) =>
          entry?.rows?.length && entry.at && checkedAt - entry.at <= FRESH_MS && !entry.stale && !entry.error));
        const excluded = new Map(rejected);
        while ((next = chooseAccount({ ...st, accounts }, verified, "claude", current.id, excluded, model, checkedAt))) {
          nextAuth = await usable(next);
          if (nextAuth) break;
          excluded.set(next.id, {});
        }
      }
      if (next && nextAuth && next.id !== failedAccount?.id) {
        const previous = current;
        current = next;
        authorization = nextAuth;
        await switched(previous, next, picked?.at ?? null);
      }
      if (!failedAccount || current.id !== failedAccount.id) return { account: current, authorization };
      return { account: current, authorization: null };
    });
    selecting = operation.catch(() => {});
    return operation;
  }

  const server = http.createServer(async (req, res) => {
    if (req.headers[LOCAL_HEADER] !== secret) { sendError(res, 401, "Unknown gateway client"); return; }
    const route = /^\/(?:v1\/messages(?:\/count_tokens)?|v1\/models)(?:\?[^#]*)?$/.test(req.url ?? "") ? req.url : null;
    const models = route?.split("?")[0] === "/v1/models";
    if (!route || req.method !== (models ? "GET" : "POST")) { sendError(res, 404, "Unknown gateway endpoint"); return; }

    const abort = new AbortController();
    res.once("close", () => abort.abort());
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) { sendError(res, 413, "Request too large"); return; }
        chunks.push(chunk);
      }
      const body = models ? undefined : Buffer.concat(chunks, size);
      let model;
      if (body) { try { model = JSON.parse(body)?.model; } catch {} }
      const originalAuth = typeof req.headers.authorization === "string" && /^Bearer .+/i.test(req.headers.authorization) && !req.headers["x-api-key"] ? req.headers.authorization : null;
      const headers = cleanHeaders(req.headers, [LOCAL_HEADER, "host", "authorization", "x-api-key", "cookie", "accept-encoding", "content-length"]);
      const betas = headers.get("anthropic-beta");
      if (!betas?.split(",").some(beta => beta.trim() === OAUTH_BETA)) headers.set("anthropic-beta", betas ? `${betas},${OAUTH_BETA}` : OAUTH_BETA);
      const upstream = async authorization => {
        headers.set("authorization", authorization);
        return fetchUpstream(`https://api.anthropic.com${route}`, { method: req.method, headers, body, redirect: "manual", signal: abort.signal });
      };

      const canSwitch = !models;
      const selected = await select(model, originalAuth, { canSwitch });
      if (!selected.authorization) { sendError(res, 401, "Reconnect a Claude account in Atrous"); return; }
      let response = await upstream(selected.authorization);
      // A confirmed plan-quota rejection precedes generation. Temporary throttling and
      // any failure after streaming starts go back to Claude Code as received.
      if (canSwitch && response.status === 429 && response.headers.get("anthropic-ratelimit-unified-status") === "rejected") {
        const next = await select(model, originalAuth, { canSwitch, failedAccount: selected.account });
        if (next.authorization) {
          await response.body?.cancel();
          response = await upstream(next.authorization);
          if (response.status === 429 && response.headers.get("anthropic-ratelimit-unified-status") === "rejected") {
            const snapshot = await usage();
            rejected.set(next.account.id, { resets: binding("claude", snapshot?.[`claude:${next.account.id}`], model).resets });
          }
        }
      }

      // fetch handles decompression, so compressed size and encoding no longer apply.
      const outgoing = cleanHeaders(response.headers, ["content-encoding", "content-length", "set-cookie", "location"]);
      res.writeHead(response.status, Object.fromEntries(outgoing));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch {
      if (!abort.signal.aborted) sendError(res, 502, "Could not reach Anthropic");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_CUSTOM_HEADERS: `${LOCAL_HEADER}: ${secret}` },
    close() { server.close(); server.closeAllConnections(); },
  };
}
