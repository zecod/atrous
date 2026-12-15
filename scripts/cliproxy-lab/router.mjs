// Test-only, two synthetic accounts. Credentials, prompts and HTTP headers never
// cross the selector pipe. Atrous still owns retry eligibility and the body.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { binding, chooseAccount, FRESH_MS } from "../../fedra/home/accounts/handoff.mjs";

export function startSelector(binary) {
  if (!binary) throw Error("Build the pinned helper and set ATROUS_TEST_SELECTOR. See scripts/cliproxy-lab/README.md.");
  const child = spawn(binary, [], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
  const done = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  // Match replies to picks, but never block another pick on a provider stream.
  let tail = Promise.resolve();
  return {
    pick(input) {
      const request = tail.then(async () => {
        child.stdin.write(JSON.stringify(input) + "\n");
        const line = await lines.next();
        if (line.done) throw Error("selector stopped");
        const id = JSON.parse(line.value);
        if (!input.candidates.includes(id) || id === input.rejected || input.manual && input.manual !== id) {
          throw Error("no eligible selection");
        }
        return id;
      });
      tail = request.catch(() => {});
      return request;
    },
    async close() {
      child.stdin.end();
      await done;
    },
  };
}

export function conversation(selector, tool, session, initial = "a") {
  const accounts = ["a", "b"].map(id => ({ tool, id }));
  const state = { accounts, active: { [tool]: initial }, auto: { enabled: true, resume: true, threshold: 95 } };
  const usage = Object.fromEntries(accounts.map(({ id }) =>
    [tool + ":" + id, { login: "in", at: Date.now(), rows: [{ kind: "week", pct: 10 }] }]));
  const verified = () => Object.fromEntries(Object.entries(usage).filter(([, u]) =>
    u.rows?.length && u.at && Date.now() - u.at <= FRESH_MS && !u.stale && !u.error));
  // Two-account experiment. Hold a confirmed account-wide rejection for the
  // rest of the run. A real broker needs reset + newer usage across terminals.
  const failed = new Map();
  let current = initial;
  let generation = 0;
  let lastPick;
  return {
    state, usage,
    async route({ model, agent, signal }, send) {
      signal?.throwIfAborted();
      const pick = state.picked?.[tool];
      const manual = pick?.by === "user" && pick.at !== lastPick && pick.id === state.active[tool] ? pick.id : null;
      // Releasing just the parent leaves previously bound subagents behind.
      // Change the internal routing key for the whole family, never the CLI session.
      if (manual) {
        generation++;
        lastPick = pick.at;
        current = manual;
        failed.delete(current);
      }
      const snapshot = verified();
      const entry = snapshot[tool + ":" + current];
      const limit = binding(tool, entry, model);
      const keep = pick?.by === "user" && pick.id === current && pick.at >= (entry?.overSince ?? entry?.at);
      const next = chooseAccount(state, snapshot, tool, current, failed, model);
      if (!manual && next && (limit.blocked || !keep && limit.pct >= state.auto.threshold)) {
        current = next.id;
        generation++;
      }
      const at = generation;
      const key = { tool, session: session + "-" + at, model, agent };
      const candidates = accounts.map(a => a.id).filter(id => !failed.has(id));
      const first = await selector.pick({ ...key, candidates, preferred: current, manual });
      signal?.throwIfAborted();
      const response = await send(first);
      if (response.status !== 429) return response;
      const error = tool === "codex" ? (await response.clone().json().catch(() => null))?.error : null;
      const quota = tool === "claude"
        ? response.headers.get("anthropic-ratelimit-unified-status") === "rejected"
        : error?.type === "usage_limit_reached" || error?.code === "usage_limit_reached";
      if (!quota || signal?.aborted || at !== generation) return response;
      const retry = chooseAccount(state, verified(), tool, first, failed, model);
      if (!retry) return response;
      const second = await selector.pick({ ...key, candidates, rejected: first });
      if (second !== retry.id) throw Error("selector disagrees with Atrous");
      if (signal?.aborted || at !== generation || !state.auto.enabled || !state.auto.resume) return response;
      failed.set(first, {});
      current = second;
      generation++;
      await response.body?.cancel();
      signal?.throwIfAborted();
      return send(second);
    },
  };
}
