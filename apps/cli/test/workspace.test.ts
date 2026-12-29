import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile, mkdir, chmod, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run } from "../src/run.js";
const bin = fileURLToPath(new URL("../dist/main.js", import.meta.url));
let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "loom-full-workspace-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
async function loom(args: string[], root = dir) {
  let stdout = "", stderr = "";
  const code = await run([...args, "--json"], { cwd: root, env: { LOOM_ACTOR: "nick", LOOM_USER_HOME: path.join(dir, "private") }, stdout: s => stdout += s, stderr: s => stderr += s });
  return { code, stdout, stderr, data: JSON.parse(stdout).data, error: JSON.parse(stdout).error };
}
async function jsonFile(name: string, value: unknown) { await writeFile(path.join(dir, name), JSON.stringify(value)); }
function native(input: unknown, client = "claude", action = "run") {
  return JSON.parse(execFileSync(process.execPath, [bin, "--dir", dir, "hook", action, "--client", client], { encoding: "utf8", input: JSON.stringify(input), env: { ...process.env, LOOM_USER_HOME: path.join(dir, "private") } }));
}

it("sets up and manages a custom checklist, attaches real-format evidence and previews a defined existing MR", async () => {
  expect((await loom(["init", "--project-id", "demo"])).code).toBe(0);
  expect((await loom(["checklists", "template", "init", "delivery", "--out", "delivery.json"])).code).toBe(0);
  expect((await loom(["checklists", "template", "save", "--file", "delivery.json"])).code).toBe(0);
  expect((await loom(["checklists", "create", "mr-five", "--template", "delivery"])).code).toBe(0);
  expect((await loom(["revision", "set", "commit-123"])).code).toBe(0);
  expect((await loom(["report", "--pack", "mr-five"])).data.evaluations[0].readiness.status).toBe("not-ready");
  expect((await loom(["evidence", "add", "tests", "--pack", "mr-five", "--result", "passed", "--env", "ci", "--revision", "commit-123", "--ref", "https://github.com/o/r/actions/runs/1"])).code).toBe(0);
  expect((await loom(["checklists", "report", "mr-five"])).data.value.evaluation.readiness.status).toBe("ready");
  await jsonFile("target.json", { provider: "github", repository: "o/r", base: "main", head: "feature", title: "Deliver checklists", number: 5, tokenEnv: "HOST_TOKEN", allowWrites: false });
  expect((await loom(["reviews", "define", "existing", "--file", "target.json"])).code).toBe(0);
  const preview = await loom(["reviews", "preview", "existing", "--checklists", "mr-five"]);
  expect(preview.data.value.number).toBe(5); expect(preview.data.value.body).toContain("- [x] Tests pass");
  expect((await loom(["checklists", "export", "mr-five", "--out", "exported-checklist.json"])).code).toBe(0);
  expect(JSON.parse(await readFile(path.join(dir, "exported-checklist.json"), "utf8")).format).toBe("loom-pack/1");
  expect((await loom(["checklists", "archive", "mr-five", "--expected-revision", "1"])).code).toBe(0);
  expect((await loom(["reviews", "preview", "existing", "--checklists", "mr-five"])).error.code).toBe("VALIDATION_FAILED");
});

it("persists private identity/goals, shared notes and native checkpoints, and preserves project state across export/import", async () => {
  await loom(["init", "--project-id", "demo"]);
  await jsonFile("profile.json", { id: "nick", name: "Nick", goals: ["Ship useful modular tools"] });
  expect((await loom(["profile", "set", "--file", "profile.json"])).code).toBe(0);
  await jsonFile("note.json", { id: "architecture", text: "Use plugins", status: "confirmed", provenance: "User explicitly requested modular plugins" });
  expect((await loom(["notes", "put", "--layer", "shared", "--file", "note.json"])).code).toBe(0);
  expect((await loom(["notes", "put", "--layer", "user", "--file", "note.json"])).code).toBe(0);
  expect((await loom(["notes", "put", "--layer", "shared", "--file", "note.json"])).error.code).toBe("CONFLICT");
  const started = native({ session_id: "session-1", hook_event_name: "SessionStart" });
  expect(started.hookSpecificOutput.additionalContext).toContain("Ship useful modular tools");
  expect(native({ session_id: "session-1", hook_event_name: "Stop", last_assistant_message: "Implemented plugin" })).toHaveProperty("decision", "block");
  expect(native({ session_id: "session-1", hook_event_name: "Stop", stop_hook_active: true })).toEqual({});
  expect((await loom(["checkpoints", "list"])).data.value).toHaveLength(1);
  await loom(["checklists", "template", "init", "delivery", "--out", "delivery.json"]);
  await loom(["checklists", "template", "save", "--file", "delivery.json"]);
  await loom(["checklists", "create", "release", "--template", "delivery"]);
  expect((await loom(["export", "--out", "project.json"])).code).toBe(0);
  const exported = JSON.parse(await readFile(path.join(dir, "project.json"), "utf8"));
  expect(exported.workspace.map((d: any) => d.namespace)).toContain("memory.shared");
  expect(JSON.stringify(exported)).not.toContain("Ship useful modular tools");
  expect(JSON.stringify(exported)).not.toContain("Implemented plugin");
  const destination = path.join(dir, "destination"); await mkdir(destination);
  await loom(["init", "--project-id", "demo"], destination);
  expect((await loom(["import", "../project.json"], destination)).code).toBe(0);
  expect((await loom(["checklists", "show", "release"], destination)).data.value.value.pack.id).toBe("release");
  expect((await loom(["notes", "list", "--layer", "shared"], destination)).data.value[0].value.text).toBe("Use plugins");
});

it("installs an executable Claude hook configuration without replacing unrelated settings", async () => {
  await loom(["init", "--project-id", "demo"]);
  const output = execFileSync(process.execPath, [bin, "--dir", dir, "hooks", "install", "--client", "claude", "--json"], { encoding: "utf8" });
  expect(JSON.parse(output).ok).toBe(true);
  const settings = JSON.parse(await readFile(path.join(dir, ".claude/settings.json"), "utf8"));
  const command = settings.hooks.Stop[0].hooks[0].command;
  const response = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", input: JSON.stringify({ session_id: "installed", hook_event_name: "Stop", last_assistant_message: "Done" }), env: { ...process.env, LOOM_USER_HOME: path.join(dir, "private") } });
  expect(JSON.parse(response).decision).toBe("block");
  expect(settings.statusLine.command).toContain("usage");
});

it("proxies app-server protocol and automatically checkpoints measured Codex usage", async () => {
  await loom(["init", "--project-id", "demo"]);
  const fake = path.join(dir, "fake-codex");
  const usage = { method: "thread/tokenUsage/updated", params: { threadId: "proxy-session", tokenUsage: { modelContextWindow: 1000, last: { totalTokens: 700 }, total: { totalTokens: 100000 } } } };
  await writeFile(fake, `#!${process.execPath}\nlet input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({id:1,result:{echo:JSON.parse(input).method}})+'\\n');process.stdout.write(${JSON.stringify(JSON.stringify(usage))}+'\\n');});\n`);
  await chmod(fake, 0o755);
  const wire = execFileSync(process.execPath, [bin, "--dir", dir, "hook", "proxy", "--client", "codex"], { encoding: "utf8", input: '{"id":1,"method":"initialize"}', env: { ...process.env, LOOM_CODEX_BIN: fake, LOOM_USER_HOME: path.join(dir, "private") } });
  const lines = wire.trim().split("\n").map(s => JSON.parse(s));
  expect(lines[0]).toEqual({ id: 1, result: { echo: "initialize" } });
  expect(lines[1]).toEqual(usage);
  expect(JSON.stringify(native({ session_id: "proxy-session", hook_event_name: "PostToolUse" }, "codex"))).toContain("70.0%");
});

async function setConfig(root: string, patch: (config: any) => void) {
  const file = path.join(root, "loom.config.json");
  const config = JSON.parse(await readFile(file, "utf8")); patch(config);
  await writeFile(file, JSON.stringify(config));
}
async function loomWithEnv(args: string[], env: Record<string, string | undefined>) {
  let stdout = "";
  const code = await run([...args, "--json"], { cwd: dir, env: { LOOM_ACTOR: "nick", ...env }, stdout: s => stdout += s, stderr: () => {} });
  return { code, error: JSON.parse(stdout).error };
}

it("refuses a shared-config private user store inside the project, but allows one outside and the env override", async () => {
  await loom(["init", "--project-id", "demo"]);
  await jsonFile("profile.json", { id: "nick", name: "Nick", goals: ["x"] });
  for (const userStoreDir of ["team-notes", ".", ".loom/../team-notes"]) {
    await setConfig(dir, c => { c.memory = { userStoreDir }; });
    const refused = await loomWithEnv(["profile", "set", "--file", "profile.json"], {});
    expect(refused.code).toBe(1);
    expect(refused.error.code).toBe("CONFIG_INVALID");
  }
  await expect(readFile(path.join(dir, "team-notes", "loom.db"))).rejects.toMatchObject({ code: "ENOENT" });
  const outside = await mkdtemp(path.join(tmpdir(), "loom-user-store-"));
  try {
    await setConfig(dir, c => { c.memory = { userStoreDir: outside }; });
    expect((await loomWithEnv(["profile", "set", "--file", "profile.json"], {})).code).toBe(0);
    await setConfig(dir, c => { c.memory = { userStoreDir: "team-notes" }; });
    expect((await loom(["profile", "set", "--file", "profile.json"])).code).toBe(0);
  } finally { await rm(outside, { recursive: true, force: true }); }
});

it("refuses artifact and storage directories that escape the project through a symlink", async () => {
  await loom(["init", "--project-id", "demo"]);
  const outside = await mkdtemp(path.join(tmpdir(), "loom-outside-"));
  try {
    await symlink(outside, path.join(dir, "loom-docs"));
    const generated = await loom(["generate"]);
    expect(generated.code).toBe(1);
    expect(generated.error.code).toBe("INVALID_PATH");
    await symlink(path.join(outside, "missing"), path.join(dir, "dangling"));
    await setConfig(dir, c => { c.artifacts = { dir: "dangling/docs" }; });
    expect((await loom(["generate"])).error.code).toBe("INVALID_PATH");
    await setConfig(dir, c => { c.artifacts = { dir: "loom-docs" }; c.storage = { dir: "loom-docs/store" }; });
    expect((await loom(["search", "anything"])).error.code).toBe("INVALID_PATH");
    expect(await readdir(outside)).toEqual([]);
  } finally { await rm(outside, { recursive: true, force: true }); }
});

it("reports unreadable or malformed JSON input files as user errors, not internal ones", async () => {
  await loom(["init", "--project-id", "demo"]);
  await writeFile(path.join(dir, "bad.json"), "{bad");
  const bad = await loom(["import", "bad.json"]);
  expect([bad.code, bad.error.code]).toEqual([1, "VALIDATION_FAILED"]);
  const missing = await loom(["import", "missing.json"]);
  expect([missing.code, missing.error.code]).toEqual([1, "NOT_FOUND"]);
  const note = await loom(["notes", "put", "--layer", "shared", "--file", "bad.json"]);
  expect([note.code, note.error.code]).toEqual([1, "VALIDATION_FAILED"]);
  const noteMissing = await loom(["notes", "put", "--layer", "shared", "--file", "missing.json"]);
  expect([noteMissing.code, noteMissing.error.code]).toEqual([1, "NOT_FOUND"]);
  await mkdir(path.join(dir, ".claude"));
  await writeFile(path.join(dir, ".claude/settings.json"), "{bad");
  const hooks = await loom(["hooks", "install", "--client", "claude"]);
  expect([hooks.code, hooks.error.code]).toEqual([1, "CONFIG_INVALID"]);
});

it("redacts secrets from native hook context written to stdout", async () => {
  const secret = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWX"; // secret-scan: synthetic
  await loom(["init", "--project-id", "demo"]);
  await jsonFile("profile.json", { id: "nick", name: "Nick", goals: [`Rotate ${secret} weekly`] });
  expect((await loom(["profile", "set", "--file", "profile.json"])).code).toBe(0);
  const started = native({ session_id: "s", hook_event_name: "SessionStart" });
  expect(started.hookSpecificOutput.additionalContext).toContain("Rotate");
  expect(JSON.stringify(started)).not.toContain(secret);
});
