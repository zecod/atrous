// Opt-in Linux smoke test. Use a real Claude CLI with a temporary home and
// simulated Messages API. The only network listener is Atrous's loopback gateway.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { claudeGateway } from "../../fedra/home/accounts/claude-gateway.mjs";
import { conversation, startSelector } from "./router.mjs";

const [binary, cli] = process.argv.slice(2);
assert.ok(process.platform === "linux" && isAbsolute(binary) && isAbsolute(cli));

function stream(model, id) {
  const events = [
    { type: "message_start", message: { id: "msg_lab", type: "message", role: "assistant", content: [], model,
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lab-ok-" + id } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}

const home = await mkdtemp(join(tmpdir(), "atrous-selector-"));
const selector = startSelector(binary);
const session = conversation(selector, "claude", "live-fixture");
const initial = { tool: "claude", id: "transport" };
const calls = [];
let gateway;
try {
  gateway = await claudeGateway({
    initial, state: async () => ({ accounts: [initial], auto: { enabled: false } }), usage: async () => ({}),
    token: async () => "fixture", switched: () => assert.fail("double routing"),
    fetchUpstream: async (url, { body, signal }) => {
      if (url.includes("/v1/models")) return Response.json({ data: [], has_more: false });
      if (url.includes("/count_tokens")) return Response.json({ input_tokens: 10 });
      const { messages, model } = JSON.parse(body);
      if (!JSON.stringify(messages).includes("atrous-fixture-turn")) return stream(model, "background");
      return session.route({ model, signal }, id => {
        calls.push(id);
        if (id === "a") return new Response("quota", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected" } });
        return stream(model, id);
      });
    },
  });
  const result = promisify(execFile)(cli, ["--print", "--model", "sonnet", "atrous-fixture-turn"], {
    cwd: home, timeout: 30000,
    env: { HOME: home, PATH: process.env.PATH, ...gateway.env, ANTHROPIC_AUTH_TOKEN: "fixture",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", NO_PROXY: "127.0.0.1",
      HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1" },
  });
  result.child.stdin.end();
  const { stdout } = await result;
  assert.equal(stdout.trim(), "lab-ok-b");
  assert.deepEqual(calls.slice(0, 2), ["a", "b"]);
  console.log("Claude Code consumed the streamed reply from B after A rejected the turn.");
} finally {
  gateway?.close();
  await selector.close();
  await rm(home, { recursive: true, force: true });
}
