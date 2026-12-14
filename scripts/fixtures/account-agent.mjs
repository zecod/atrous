// Offline CLI fixture: real child processes and hooks, no credentials or model requests.
import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("--no-daemon"); process.exit(0); }
if (args.includes("--version")) { console.log("2.1.318 (Claude Code)"); process.exit(0); }
const env = process.env, tool = env.FIXTURE_TOOL, root = env.FIXTURE_ROOT;
const home = env[tool === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"];
const sessionCwd = env.FIXTURE_CWD || process.cwd();
const resumed = args.includes(tool === "codex" ? "resume" : "--resume");
const id = "019a0000-0000-7000-8000-000000000001", other = "019a0000-0000-7000-8000-000000000002";
const record = row => fs.appendFile(path.join(root, "runs.jsonl"), JSON.stringify(row) + "\n");
await record({ type: "start", home, args, resumed, cwd: process.cwd(), account: env.ATROUS_ACCOUNT });
if (env.FIXTURE_MODE === "inspect") {
  await record({ type: "inspect", gateway: Boolean(env.ANTHROPIC_BASE_URL && env.ANTHROPIC_CUSTOM_HEADERS), teamGateway: Boolean(env.ATROUS_TEAM_RUN) });
  process.exit(0);
}
if (env.FIXTURE_MODE === "gateway") {
  const request = async () => {
    const codex = tool === "codex";
    const [name, value] = codex ? ["x-atrous-gateway", env.ATROUS_GATEWAY_TOKEN] : env.ANTHROPIC_CUSTOM_HEADERS.split(": ");
    const base = codex ? JSON.parse(args.find(arg => arg.startsWith("model_providers.atrous.base_url=")).split("=")[1]) : env.ANTHROPIC_BASE_URL;
    const response = await fetch(base + (codex ? "/responses" : "/v1/messages?beta=true"), {
      method: "POST",
      headers: { [name]: value, authorization: "Bearer paid-fixture", "chatgpt-account-id": "paid-id", "anthropic-beta": "test-beta", "content-type": "application/json" },
      body: JSON.stringify({ model: codex ? "gpt-5.4" : "claude-sonnet", stream: true }),
    });
    await record({ type: "reply", status: response.status, text: await response.text() });
  };
  await request();
  const file = path.join(root, "accounts", "usage.json");
  const usage = JSON.parse(await fs.readFile(file, "utf8"));
  usage[`${tool}:paid`].rows[0].pct = 96;
  await fs.writeFile(file, JSON.stringify(usage));
  await request();
  await record({ type: "exit", home });
  process.exit(0);
}
if (tool === "claude") {
  // Claude Code's live registry: <config>/sessions/<pid>.json, with its messaging name.
  await fs.mkdir(path.join(home, "sessions"), { recursive: true });
  await fs.writeFile(path.join(home, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, name: resumed ? "fixture-peer-2" : "fixture-peer", nameSource: "derived" }));
}
const hard = env.FIXTURE_MODE !== "transient";
const quiet = ["manual", "relabel"].includes(env.FIXTURE_MODE); // no quota error
const message = hard ? "You've hit your usage limit. Try again later." : "Rate limit reached, retry shortly";
if (tool === "codex") {
  const dir = path.join(home, "sessions", "2026", "11", "06");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `rollout-fixture-${id}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id, source: "cli", cwd: sessionCwd } }) + "\n");
  const log = args.find(a => a.startsWith("log_dir="));
  if (log) {
    const line = (session, text) => `2026-11-06T12:00:00Z INFO session_loop{thread_id=${session}}: codex_core::session${text === "new" ? "" : "::turn"}: ${text}\n`;
    await fs.writeFile(path.join(JSON.parse(log.slice(8)), "codex-tui.log"), line(other, "new") + line(other, "Turn error: You've hit your usage limit.") + line(id, "new") + (resumed || quiet ? "" : line(id, `Turn error: ${message}`)));
  }
} else {
  const transcript = path.join(home, "projects", "fixture", `${id}.jsonl`);
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  // FIXTURE_MODEL: a reply from that model first (its messages name the model they came from).
  const reply = env.FIXTURE_MODEL ? JSON.stringify({ type: "assistant", sessionId: id, message: { model: env.FIXTURE_MODEL, stop_reason: "tool_use", content: [] } }) + "\n" : "";
  await fs.writeFile(transcript, reply + JSON.stringify({ type: "assistant", sessionId: id, error: "rate_limit", isApiErrorMessage: true, message: { model: "<synthetic>", content: [{ type: "text", text: message }] } }) + "\n");
  const file = args[args.indexOf("--settings") + 1];
  if (file) {
    const settings = JSON.parse(await fs.readFile(file, "utf8"));
    await record({ type: "settings", preserved: settings.fixture, hooks: settings.hooks.SessionStart.length });
    for (const event of ["SessionStart", ...(resumed || quiet ? [] : ["StopFailure"])]) {
      const hook = settings.hooks[event].at(-1).hooks[0];
      const result = spawnSync(hook.command, hook.args, { env, input: JSON.stringify({ hook_event_name: event, session_id: id, cwd: sessionCwd, transcript_path: transcript, error: "rate_limit", error_details: message }), encoding: "utf8", windowsHide: true });
      if (result.status !== 0) throw new Error(result.stderr);
    }
  }
}
if (!resumed && !["manual", "relabel", "transient", "unavailable", "disabled"].includes(env.FIXTURE_MODE)) {
  // stubborn: a CLI that doesn't take the exit keys; recovered: one nobody stops, ending by itself.
  for (let i = 0; i < (["recovered", "fable"].includes(env.FIXTURE_MODE) ? 40 : 150); i++) {
    if (env.FIXTURE_MODE !== "stubborn") try { await fs.access(path.join(root, "stop")); break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
} else await new Promise(r => setTimeout(r, 1700));
await record({ type: "exit", home });
