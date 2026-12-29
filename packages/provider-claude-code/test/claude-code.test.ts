import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProviderError } from "@ai-plugin-toolkit/core";
import { createClaudeCodeProvider, type ClaudeExec } from "../src/index.js";

/**
 * The adapter runs against a recorded CLI contract (fake exec) and a fake `claude`
 * executable. This verifies arguments, parsing and error mapping; it is NOT evidence
 * that the real CLI behaves the same — see the opt-in live test at the end.
 */
const signal = () => new AbortController().signal;
const success = (overrides: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  stop_reason: "end_turn",
  result: '{"items":[]}',
  structured_output: { items: [] },
  usage: { input_tokens: 2, output_tokens: 58, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
  modelUsage: { "claude-opus-5-5": {} },
  total_cost_usd: 0.01,
  ...overrides,
});

function fake(reply: (args: readonly string[], input: string) => { code?: number; stdout?: unknown; stderr?: string }) {
  const calls: Array<{ command: string; args: readonly string[]; input: string; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const exec: ClaudeExec = async (command, args, { input, cwd, env }) => {
    calls.push({ command, args, input, cwd, env });
    const out = reply(args, input);
    return { code: out.code ?? 0, stdout: typeof out.stdout === "string" ? out.stdout : JSON.stringify(out.stdout ?? {}), stderr: out.stderr ?? "" };
  };
  return { exec, calls };
}

async function category(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderError) return `${error.category}:${error.transient ? "transient" : "permanent"}`;
    throw error;
  }
  return "no error";
}

describe("Claude Code provider (recorded CLI contract)", () => {
  it("runs claude -p isolated, with the system prompt and JSON schema; returns structured output", async () => {
    const { exec, calls } = fake(() => ({ stdout: success() }));
    const provider = createClaudeCodeProvider({ exec, model: "claude-opus-5-5" });
    expect(provider.manifest).toMatchObject({ name: "claude-code", location: "remote", capabilities: ["complete", "json-output"] });
    const result = await provider.complete!(
      { model: "", system: "operator instructions", messages: [{ role: "user", content: "evidence" }], responseFormat: "json", jsonSchema: { type: "object" } },
      { signal: signal() },
    );
    expect(result).toEqual({
      text: '{"items":[]}',
      model: "claude-opus-5-5",
      stopReason: "end_turn",
      usage: { inputTokens: 2, outputTokens: 58, cacheReadInputTokens: 900, costUsd: null },
    });
    const call = calls[0]!;
    expect(call.command).toBe("claude");
    expect(call.input).toBe("evidence");
    expect(call.args).toEqual([
      "-p", "--output-format", "json", "--tools", "", "--disable-slash-commands", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "",
      "--model", "claude-opus-5-5", "--system-prompt", "operator instructions", "--json-schema", '{"type":"object"}',
    ]);
    expect(call.args).not.toContain("--bare"); // --bare would ignore the subscription login
    expect(path.basename(call.cwd)).toMatch(/^loom-claude-/);
  });

  it("withholds API-key variables so the CLI uses its own login", async () => {
    const saved = { key: process.env.ANTHROPIC_API_KEY, token: process.env.ANTHROPIC_AUTH_TOKEN };
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-pass";
    process.env.ANTHROPIC_AUTH_TOKEN = "token-should-not-pass";
    try {
      const { exec, calls } = fake(() => ({ stdout: success() }));
      await createClaudeCodeProvider({ exec }).complete!({ model: "", messages: [{ role: "user", content: "x" }] }, { signal: signal() });
      expect(calls[0]!.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(calls[0]!.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(calls[0]!.env.PATH).toBe(process.env.PATH);
    } finally {
      for (const [name, value] of [["ANTHROPIC_API_KEY", saved.key], ["ANTHROPIC_AUTH_TOKEN", saved.token]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("labels turns when there is more than one and leaves the model to the CLI by default", async () => {
    const { exec, calls } = fake(() => ({ stdout: success({ structured_output: undefined, result: "plain" }) }));
    const result = await createClaudeCodeProvider({ exec }).complete!(
      { model: "", messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }] },
      { signal: signal() },
    );
    expect(result.text).toBe("plain");
    expect(calls[0]!.input).toBe("[user]\na\n\n[assistant]\nb\n\n[user]\nc");
    expect(calls[0]!.args).not.toContain("--model");
    expect(calls[0]!.args).not.toContain("--system-prompt");
  });

  it.each([
    [{ is_error: true, api_error_status: 429, result: "rate limited" }, "rate-limited:transient"],
    [{ is_error: true, api_error_status: 529, result: "overloaded" }, "overloaded:transient"],
    [{ is_error: true, api_error_status: 500, result: "boom" }, "server-error:transient"],
    [{ is_error: true, api_error_status: 404, result: "There's an issue with the selected model" }, "bad-request:permanent"],
    [{ is_error: true, api_error_status: null, result: "Not logged in · Please run /login" }, "auth:permanent"],
    [{ is_error: true, api_error_status: null, result: "You've hit your usage limit" }, "rate-limited:transient"],
    [{ stop_reason: "refusal" }, "refusal:permanent"],
    [{ is_error: true, stop_reason: "refusal" }, "refusal:permanent"],
    [{ is_error: true, api_error: "max_output_tokens" }, "truncated:transient"],
    [{ is_error: true, subtype: "error_max_structured_output_retries", result: undefined }, "invalid-output:transient"],
    [{ stop_reason: "max_tokens" }, "truncated:transient"],
  ])("maps %o to %s", async (overrides, expected) => {
    const { exec } = fake(() => ({ code: overrides.is_error ? 1 : 0, stdout: success(overrides) }));
    expect(await category(createClaudeCodeProvider({ exec }).complete!({ model: "", messages: [{ role: "user", content: "x" }] }, { signal: signal() }))).toBe(expected);
  });

  it("attaches reported usage to a truncated failure (cost unknown)", async () => {
    const { exec } = fake(() => ({ code: 0, stdout: success({ stop_reason: "max_tokens", usage: { input_tokens: 7, output_tokens: 9 } }) }));
    const error = await createClaudeCodeProvider({ exec }).complete!({ model: "", messages: [{ role: "user", content: "x" }] }, { signal: signal() }).catch((e: unknown) => e);
    expect((error as ProviderError).details?.usage).toEqual({ inputTokens: 7, outputTokens: 9, costUsd: null });
  });

  it("treats a non-zero exit with a JSON result as a failure", async () => {
    const { exec } = fake(() => ({ code: 1, stdout: success() }));
    expect(await category(createClaudeCodeProvider({ exec }).complete!({ model: "", messages: [{ role: "user", content: "x" }] }, { signal: signal() }))).toBe("unknown:permanent");
  });

  it("never copies model output or stderr into the error", async () => {
    for (const reply of [{ code: 1, stdout: success({ result: "private evidence" }) }, { code: 1, stdout: "", stderr: "private evidence" }]) {
      const { exec } = fake(() => reply);
      const error = await createClaudeCodeProvider({ exec }).complete!({ model: "", messages: [{ role: "user", content: "x" }] }, { signal: signal() }).catch((e: Error) => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as Error).message).not.toContain("private evidence");
    }
  });

  it("withholds switches to cloud billing", async () => {
    const names = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
    const saved = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = "1";
    try {
      const { exec, calls } = fake(() => ({ stdout: success() }));
      await createClaudeCodeProvider({ exec }).complete!({ model: "", messages: [{ role: "user", content: "x" }] }, { signal: signal() });
      for (const name of names) expect(calls[0]!.env[name]).toBeUndefined();
    } finally {
      names.forEach((name, i) => {
        if (saved[i] === undefined) delete process.env[name];
        else process.env[name] = saved[i];
      });
    }
  });

  it("reports output over the limit as invalid output", async () => {
    const provider = createClaudeCodeProvider({ exec: async () => ({ code: null, stdout: "{", stderr: "", overflow: true }) });
    await expect(provider.complete!({ model: "", messages: [{ role: "user", content: "x" }] }, { signal: signal() })).rejects.toMatchObject({ category: "invalid-output", message: expect.stringMatching(/exceeded/) });
  });

  it("treats a missing JSON result as invalid output, or by the stderr reason", async () => {
    let reply: { code: number; stdout: string; stderr: string } = { code: 1, stdout: "", stderr: "" };
    const provider = createClaudeCodeProvider({ exec: async () => reply });
    const ask = () => provider.complete!({ model: "", messages: [{ role: "user", content: "x" }] }, { signal: signal() });
    expect(await category(ask())).toBe("invalid-output:transient");
    reply = { code: 1, stdout: "", stderr: "Invalid API key · Please run /login\n" };
    expect(await category(ask())).toBe("auth:permanent");
  });
});

describe("Claude Code provider (fake executable)", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "loom-fake-claude-"));
    // Echoes stdin and the argument count back, or sleeps when asked to.
    await writeFile(
      path.join(dir, "claude"),
      `#!/usr/bin/env node
let input = "";
process.stdin.on("data", (c) => (input += c)).on("end", () => {
  if (input === "sleep") return setTimeout(() => {}, 60_000);
  process.stdout.write(JSON.stringify({ is_error: false, stop_reason: "end_turn", result: input + ":" + process.argv.length, usage: {} }));
});
`,
    );
    await chmod(path.join(dir, "claude"), 0o755);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("passes the prompt on stdin and reads the JSON result", async () => {
    const provider = createClaudeCodeProvider({ command: path.join(dir, "claude") });
    const result = await provider.complete!({ model: "", messages: [{ role: "user", content: "héllo ✓" }] }, { signal: signal() });
    expect(result).toMatchObject({ text: "héllo ✓:12", model: "claude-code", usage: { inputTokens: 0, outputTokens: 0, costUsd: null } });
  });

  it("maps an aborted request to cancelled and a missing CLI to bad-request", async () => {
    const controller = new AbortController();
    const pending = createClaudeCodeProvider({ command: path.join(dir, "claude") }).complete!({ model: "", messages: [{ role: "user", content: "sleep" }] }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect(await category(pending)).toBe("cancelled:permanent");
    expect(await category(createClaudeCodeProvider({ command: path.join(dir, "missing") }).complete!({ model: "", messages: [{ role: "user", content: "x" }] }, { signal: signal() }))).toBe(
      "bad-request:permanent",
    );
  });
});

const live = process.env.LOOM_LIVE_TESTS === "1" && Boolean(process.env.LOOM_CLAUDE_CODE_MODEL);
describe.skipIf(!live)("Claude Code provider (live CLI, opt-in: LOOM_LIVE_TESTS=1 and LOOM_CLAUDE_CODE_MODEL)", () => {
  it("completes a tiny JSON request through the CLI login", async () => {
    const result = await createClaudeCodeProvider({ model: process.env.LOOM_CLAUDE_CODE_MODEL! }).complete!(
      {
        model: "",
        messages: [{ role: "user", content: 'Return {"ok": true}.' }],
        responseFormat: "json",
        jsonSchema: { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } },
      },
      { signal: AbortSignal.timeout(120_000) },
    );
    expect(JSON.parse(result.text)).toEqual({ ok: true });
  }, 150_000);
});
