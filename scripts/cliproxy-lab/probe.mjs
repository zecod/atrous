// Run explicitly with the pinned selector binary. No external model requests.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { claudeGateway } from "../../fedra/home/accounts/claude-gateway.mjs";
import { conversation, startSelector } from "./router.mjs";

function setup(t, tool) {
  const selector = startSelector(process.env.ATROUS_TEST_SELECTOR);
  t.after(() => selector.close());
  return conversation(selector, tool, "11111111-2222-4333-8444-555555555555");
}

const rejected = tool => Response.json({ error: { type: "usage_limit_reached" } }, {
  status: 429, headers: tool === "claude" ? { "anthropic-ratelimit-unified-status": "rejected" } : {},
});

test("native selector binds by model and leaves a previously bound child on the old account", async t => {
  const selector = startSelector(process.env.ATROUS_TEST_SELECTOR);
  t.after(() => selector.close());
  const key = { tool: "claude", session: "family", candidates: ["a", "b"], model: "sonnet" };
  const pick = extra => selector.pick({ ...key, ...extra });
  assert.equal(await pick(), "a");
  assert.equal(await pick({ agent: "worker" }), "a");
  assert.equal(await pick({ rejected: "a" }), "b");
  assert.equal(await pick(), "b", "the parent stays on B after both become available");
  assert.equal(await pick({ agent: "worker" }), "a");
  assert.equal(await pick({ model: "opus" }), "a");
});

for (const tool of ["claude", "codex"]) {
  const model = tool === "claude" ? "claude-sonnet-4-6" : "gpt-5.4";
  test(tool + " binds on quota, preserves manual picks and isolates other conversations", async t => {
    const selector = startSelector(process.env.ATROUS_TEST_SELECTOR);
    t.after(() => selector.close());
    const main = conversation(selector, tool, "main");
    const other = conversation(selector, tool, "other", "b");
    const calls = [];
    const send = id => { calls.push(id); return new Response(id); };
    const turn = async (c, agent) => (await c.route({ model, agent }, send)).text();
    assert.equal(await turn(main), "a");
    if (tool === "claude") assert.equal(await turn(main, "worker"), "a");
    calls.length = 0;
    const reply = await main.route({ model }, id => { calls.push(id); return id === "a" ? rejected(tool) : new Response(id); });
    assert.equal(await reply.text(), "b");
    assert.deepEqual(calls, ["a", "b"]);
    assert.equal(await turn(main), "b");
    assert.equal(await turn(other), "b");
    assert.equal(await (await main.route({ model: "alternate" }, send)).text(), "b");
    if (tool === "claude") assert.equal(await turn(main, "worker"), "b");
    main.state.picked = { [tool]: { by: "user", id: "a", at: 1 } };
    assert.equal(await turn(main), "a");
    assert.equal(await turn(other), "b");
    if (tool === "claude") assert.equal(await turn(main, "worker"), "a");
    main.state.auto.enabled = false;
    main.state.active[tool] = "b";
    main.state.picked[tool] = { by: "user", id: "b", at: 2 };
    assert.equal(await turn(main), "b");
    assert.equal(await turn(main), "b");
    assert.equal(await turn(other), "b");
  });

  test(tool + " does not replay a late quota rejection across a manual switch", async t => {
    const c = setup(t, tool);
    const calls = [];
    const pending = c.route({ model }, async id => {
      calls.push(id);
      c.state.active[tool] = "b";
      c.state.picked = { [tool]: { by: "user", id: "b", at: 1 } };
      const current = await c.route({ model }, next => new Response(next));
      assert.equal(await current.text(), "b");
      return rejected(tool);
    });
    assert.equal((await pending).status, 429);
    assert.deepEqual(calls, ["a"]);
  });

  test(tool + " follows Atrous's threshold and caps a double rejection at one replay", async t => {
    const c = setup(t, tool);
    c.usage[tool + ":a"].rows[0].pct = 95;
    const turn = () => c.route({ model }, id => new Response(id));
    assert.equal(await (await turn()).text(), "b");
    c.usage[tool + ":a"].rows[0].pct = 5;
    const calls = [];
    const reply = await c.route({ model }, id => { calls.push(id); return rejected(tool); });
    assert.equal(reply.status, 429);
    assert.deepEqual(calls, ["b", "a"]);
  });

  test(tool + " keeps ordinary throttles, outages and unavailable alternatives out of failover", async t => {
    const c = setup(t, tool);
    const calls = [];
    const send = reply => c.route({ model }, id => { calls.push(id); return reply; });
    for (const status of [429, 503, 401]) assert.equal((await send(new Response("", { status }))).status, status);
    c.usage[tool + ":b"].stale = true;
    assert.equal((await send(rejected(tool))).status, 429);
    c.usage[tool + ":b"].stale = false;
    c.state.auto.resume = false;
    assert.equal((await send(rejected(tool))).status, 429);
    assert.deepEqual(calls, Array(5).fill("a"));
  });
}

test("Claude loopback forwards the same turn on quota and cancels an open tool stream", { timeout: 10000 }, async t => {
  const lab = setup(t, "claude");
  const calls = [];
  let upstream;
  // Use the real Atrous HTTP transport with one dummy identity so there is only one scheduler.
  const initial = { tool: "claude", id: "transport" };
  const gateway = await claudeGateway({
    initial, state: async () => ({ accounts: [initial], auto: { enabled: false } }), usage: async () => ({}),
    token: async () => "fixture", switched: () => assert.fail("double routing"),
    fetchUpstream: async (_url, { body, signal }) => lab.route({ model: JSON.parse(body).model, signal }, id => {
      calls.push([id, body.toString()]);
      if (id === "a") return rejected("claude");
      upstream = signal;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tool_1","name":"read","input":{}}}\n\n'));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }),
  });
  t.after(() => gateway.close());
  const [name, value] = gateway.env.ANTHROPIC_CUSTOM_HEADERS.split(": ");
  const body = JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "fixture" }] });
  const reply = await fetch(gateway.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { [name]: value }, body });
  assert.equal(reply.status, 200);
  const reader = reply.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /"type":"tool_use"/);
  const stopped = once(upstream, "abort");
  await reader.cancel();
  await stopped;
  assert.deepEqual(calls, [["a", body], ["b", body]]);
});
