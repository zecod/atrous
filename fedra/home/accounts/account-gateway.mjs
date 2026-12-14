// Each interactive CLI gets a private loopback endpoint for its lifetime.
import { randomBytes } from "node:crypto";
import http from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { binding, chooseAccount, FRESH_MS } from "./handoff.mjs";

const LOCAL_HEADER = "x-atrous-gateway";
const MAX_BODY = 64 * 1024 * 1024;
const HOP_HEADERS = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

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

export async function accountGateway(provider, { initial, state, usage, token, switched, acceptsPane, fetchUpstream = fetch }) {
  const { tool } = provider;
  const secret = randomBytes(32).toString("hex");
  let current = initial;
  let lastPick = null;
  let selecting = Promise.resolve();
  const rejected = new Map();

  // Only selection is serialized. A streaming request keeps the account it started with.
  function select(model, originalAuth, { canSwitch, failed } = {}) {
    const operation = selecting.then(async () => {
      const [st, snapshot] = await Promise.all([state(), usage()]);
      const failedAccount = failed?.account;
      const picked = st?.picked?.[tool];
      // Another worker can switch the whole conversation while this request
      // is pending. A late rejection must never undo a newer manual choice.
      if (failed && (failed.pick !== lastPick || picked?.by === "user" && picked.at !== lastPick)) {
        return { account: current, authorization: null };
      }
      for (const [id, blocked] of rejected) {
        const checked = snapshot?.[`${tool}:${id}`];
        if (blocked.resets && Date.now() >= blocked.resets && checked?.at > blocked.resets && !checked.stale && !checked.error) rejected.delete(id);
      }
      const accounts = (st?.accounts ?? []).filter(a => a.tool === tool && !a.pending);
      if (st && !accounts.some(a => a.id === "default")) accounts.unshift({ tool, id: "default" });
      const linked = accounts.find(a => a.id === current.id && a.dir === current.dir);
      const auto = st && st.auto?.enabled !== false && st.auto?.resume !== false;
      if (failedAccount) {
        rejected.set(failedAccount.id, { resets: binding(tool, snapshot?.[`${tool}:${failedAccount.id}`], model).resets });
        // Remember a rejected retry without starting another one.
        if (!auto || !canSwitch) return { account: current, authorization: null };
      }
      const usable = async account => {
        if (!account) return null;
        if (account.id === initial.id && account.dir === initial.dir && originalAuth) return originalAuth;
        const access = await token(account);
        return access ? provider.credential(access) : null;
      };
      let authorization = await usable(linked);
      const quota = snapshot?.[`${tool}:${current.id}`];
      const limit = binding(tool, quota, model);
      if (!canSwitch) return { account: current, authorization };
      const fresh = quota?.login === "in" && !quota.error && !quota.stale && quota.at && Date.now() - quota.at <= FRESH_MS;
      const manual = picked?.by === "user" && picked.id === st.active?.[tool];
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
        while ((next = chooseAccount({ ...st, accounts }, verified, tool, current.id, excluded, model, checkedAt))) {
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
      if (!failedAccount || current.id !== failedAccount.id) return { account: current, authorization, pick: lastPick };
      return { account: current, authorization: null };
    });
    selecting = operation.catch(() => {});
    return operation;
  }

  const server = http.createServer(async (req, res) => {
    const key = req.headers[LOCAL_HEADER];
    const lead = key === secret;
    if (!lead && !(acceptsPane && await acceptsPane(key))) { sendError(res, 401, "Unknown gateway client"); return; }
    const route = provider.route(req.url, req.method);
    if (!route) { sendError(res, 404, "Unknown gateway endpoint"); return; }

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
      const body = req.method === "GET" ? undefined : Buffer.concat(chunks, size);
      let model;
      if (body) { try { model = JSON.parse(body)?.model; } catch {} }
      const originalAuth = lead && tool === "claude" && typeof req.headers.authorization === "string" && /^Bearer .+/i.test(req.headers.authorization) && !req.headers["x-api-key"] ? req.headers.authorization : null;
      const headers = cleanHeaders(req.headers, [LOCAL_HEADER, "host", "authorization", "x-api-key", "cookie", "accept-encoding", "content-length"]);
      const upstream = async authorization => {
        const outgoing = new Headers(headers);
        provider.authorize(outgoing, authorization);
        return fetchUpstream(provider.origin + req.url, { method: req.method, headers: outgoing, body, redirect: "manual", signal: abort.signal });
      };

      const canSwitch = route.canSwitch;
      const selected = await select(model, originalAuth, { canSwitch });
      if (!selected.authorization) { sendError(res, 401, `Reconnect a ${provider.name} account in Atrous`); return; }
      let response = await upstream(selected.authorization);
      // A confirmed plan-quota rejection precedes generation. Temporary throttling and
      // any failure after streaming starts go back to the CLI as received.
      if (canSwitch && response.status === 429 && await provider.quotaRejected(response)) {
        const next = await select(model, originalAuth, { canSwitch, failed: selected });
        if (next.authorization) {
          await response.body?.cancel();
          response = await upstream(next.authorization);
          if (response.status === 429 && await provider.quotaRejected(response)) {
            await select(model, originalAuth, { canSwitch: false, failed: next });
          }
        }
      }

      // fetch handles decompression, so compressed size and encoding no longer apply.
      const outgoing = cleanHeaders(response.headers, ["content-encoding", "content-length", "set-cookie", "location"]);
      res.writeHead(response.status, Object.fromEntries(outgoing));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch {
      if (!abort.signal.aborted) sendError(res, 502, `Could not reach ${provider.name}`);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    ...provider.launch(`http://127.0.0.1:${server.address().port}`, LOCAL_HEADER, secret),
    close() { server.close(); server.closeAllConnections(); },
  };
}
