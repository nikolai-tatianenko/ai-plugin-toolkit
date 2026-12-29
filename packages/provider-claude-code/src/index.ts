import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ProviderError,
  defineProvider,
  type CompletionRequest,
  type CompletionResult,
  type ProviderAdapter,
  type ProviderFailureCategory,
} from "@ai-plugin-toolkit/core";

/**
 * Claude through the local Claude Code CLI (`claude -p`). The CLI authenticates with its
 * own login, so a Claude subscription works without an API key. Each call runs in an
 * empty temporary directory with no tools, no MCP servers and no settings sources, so
 * project files, hooks and plugins never reach the prompt and evidence cannot act.
 * API-key and cloud-provider variables are withheld from the CLI so it uses its login; use
 * the `anthropic` provider for API billing. Requests leave the machine, so the provider is
 * `remote`. Cost is `null` (unknown): a subscription has no per-token price.
 */
export const CLAUDE_CODE_PROVIDER_VERSION = "0.1.0";
const MAX_OUTPUT_CHARS = 32 * 1024 * 1024;
const MAX_STDERR_CHARS = 4096;
/** With any of these set, the CLI bills the API or a cloud account instead of using its login. */
const WITHHELD_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Output exceeded the limit and the process was stopped. */
  overflow?: boolean;
}

/** Runs the CLI with `input` on stdin. Test seam; the default spawns without a shell. */
export type ClaudeExec = (
  command: string,
  args: readonly string[],
  options: { input: string; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
) => Promise<ExecResult>;

export interface ClaudeCodeProviderOptions {
  /** Executable name or absolute path (default `claude`). Never run through a shell. */
  command?: string;
  /** Model used when the request does not override it; the CLI's default otherwise. */
  model?: string;
  exec?: ClaudeExec;
}

const spawnExec: ClaudeExec = (command, args, { input, cwd, env, signal }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, signal, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let overflow = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (overflow) return;
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT_CHARS) {
        overflow = true;
        child.kill();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr = (stderr + chunk).slice(0, MAX_STDERR_CHARS);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, ...(overflow ? { overflow } : {}) }));
    child.stdin.on("error", () => {}); // the CLI may exit before reading all input
    child.stdin.end(input);
  });

interface CliResult {
  is_error?: boolean;
  subtype?: string;
  api_error?: string | null;
  result?: string;
  structured_output?: unknown;
  stop_reason?: string | null;
  api_error_status?: number | null;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
}

function categoryFor(status: number | null | undefined, message: string): ProviderFailureCategory {
  if (status === 401 || status === 403 || /not logged in|\/login|authenticat/i.test(message)) return "auth";
  if (status === 429 || /usage limit|rate limit/i.test(message)) return "rate-limited";
  if (status === 529) return "overloaded";
  if (status !== null && status !== undefined && status >= 500) return "server-error";
  if (status !== null && status !== undefined) return "bad-request";
  return "unknown";
}

function failureOf(data: CliResult, code: number | null): ProviderFailureCategory | undefined {
  if (data.stop_reason === "refusal") return "refusal";
  if (data.stop_reason === "max_tokens" || data.api_error === "max_output_tokens") return "truncated";
  if (data.subtype === "error_max_structured_output_retries") return "invalid-output";
  if (data.is_error || code !== 0) return categoryFor(data.api_error_status, data.result ?? "");
  return undefined;
}

/** Claude Code takes one prompt; earlier turns are rendered as labelled blocks. */
function renderPrompt(request: CompletionRequest): { system: string; prompt: string } {
  const system = [request.system, ...request.messages.filter((m) => m.role === "system").map((m) => m.content)]
    .filter((part): part is string => part !== undefined && part !== "")
    .join("\n\n");
  const turns = request.messages.filter((m) => m.role !== "system");
  const prompt = turns.length === 1 ? turns[0]!.content : turns.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
  return { system, prompt };
}

export function createClaudeCodeProvider(options: ClaudeCodeProviderOptions = {}): ProviderAdapter {
  const command = options.command ?? "claude";
  const exec = options.exec ?? spawnExec;

  return defineProvider({
    manifest: { kind: "provider", name: "claude-code", version: CLAUDE_CODE_PROVIDER_VERSION, location: "remote", capabilities: ["complete", "json-output"] },
    async complete(request: CompletionRequest, { signal }: { signal: AbortSignal }): Promise<CompletionResult> {
      const model = request.model || options.model;
      const { system, prompt } = renderPrompt(request);
      // `--bare` is avoided on purpose: it ignores the CLI login and requires an API key.
      const args = ["-p", "--output-format", "json", "--tools", "", "--disable-slash-commands", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""];
      if (model) args.push("--model", model);
      if (system !== "") args.push("--system-prompt", system);
      if (request.responseFormat === "json" && request.jsonSchema !== undefined) args.push("--json-schema", JSON.stringify(request.jsonSchema));

      const env = { ...process.env };
      for (const name of WITHHELD_ENV) delete env[name];
      const cwd = await mkdtemp(path.join(tmpdir(), "loom-claude-"));
      let out: ExecResult;
      try {
        out = await exec(command, args, { input: prompt, cwd, env, signal });
      } catch (cause) {
        if (signal.aborted) throw new ProviderError("cancelled", "Claude Code request aborted", { cause });
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
          throw new ProviderError("bad-request", `Claude Code CLI "${command}" was not found; install it and run \`claude\` once to log in.`, { cause });
        }
        throw new ProviderError("unknown", `Claude Code CLI failed to start: ${(cause as Error).message}`, { cause });
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }

      if (out.overflow) throw new ProviderError("invalid-output", `Claude Code output exceeded ${MAX_OUTPUT_CHARS} characters`);
      let data: CliResult;
      try {
        data = JSON.parse(out.stdout) as CliResult;
      } catch (cause) {
        // Without JSON there is no result to trust; stderr may explain (e.g. not logged in).
        const message = out.stderr.trim().split("\n")[0] ?? "";
        const category = message ? categoryFor(undefined, message) : "invalid-output";
        throw new ProviderError(category, `Claude Code exited ${out.code ?? "on a signal"} without a JSON result (${category})`, { cause });
      }
      const raw = data.usage ?? {};
      const usage = {
        inputTokens: raw.input_tokens ?? 0,
        outputTokens: raw.output_tokens ?? 0,
        ...(raw.cache_read_input_tokens ? { cacheReadInputTokens: raw.cache_read_input_tokens } : {}),
        ...(raw.cache_creation_input_tokens ? { cacheWriteInputTokens: raw.cache_creation_input_tokens } : {}),
        costUsd: null,
      };
      const failure = failureOf(data, out.code);
      if (failure !== undefined) {
        // Never quote the result or stderr: error messages are stored in traces, which `forget` does not scrub.
        const status = data.api_error_status;
        const hint = failure === "auth" ? "; run `claude` once to log in" : "";
        // Usage (when reported) rides along so the router counts billed failures.
        throw new ProviderError(failure, `Claude Code request failed (${failure}${typeof status === "number" ? `, status ${status}` : ""})${hint}`, {
          details: { ...(typeof status === "number" ? { status } : {}), ...(data.usage === undefined ? {} : { usage }) },
        });
      }

      const text = data.structured_output !== undefined ? JSON.stringify(data.structured_output) : data.result;
      if (typeof text !== "string") throw new ProviderError("invalid-output", "Claude Code result has no text");
      return { text, model: Object.keys(data.modelUsage ?? {})[0] ?? model ?? "claude-code", stopReason: data.stop_reason ?? "unknown", usage };
    },
  });
}
