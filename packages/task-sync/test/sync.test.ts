import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activatePack, answerQuestion, evaluatePack, loadBuiltinPack, parsePack, type TopicPack } from "@ai-plugin-toolkit/acceptance";
import { LoomStore } from "@ai-plugin-toolkit/storage-sqlite";
import { applySync, previewSync, pullRemote, remoteConflicts, resolveRemoteEdit } from "../src/index.js";

import { LoomError, defineTaskAdapter, type ExternalTask, type TaskAdapter, type TaskDraft } from "@ai-plugin-toolkit/core";
import { syncScenarios, type AdapterHarness } from "./scenarios.js";

/**
 * In-memory reference adapter. It checks sync-core behaviour (previews, mappings,
 * retries, conflicts). It is NOT a real task system and proves nothing about upstream
 * compatibility — the same scenarios run against real Beads in adapter-beads.
 */
class MemoryTasks implements TaskAdapter {
  readonly manifest = {
    kind: "task-adapter" as const,
    name: "memory",
    version: "1.0.0",
    upstream: { name: "in-memory reference", versionRange: "n/a" },
    capabilities: ["readTasks", "createTask", "updateTask", "linkDependency"] as Array<"readTasks" | "createTask" | "updateTask" | "linkDependency">,
  };
  tasks = new Map<string, ExternalTask>();
  writes = 0;
  private seq = 0;
  private rev = 0;

  async readTasks(): Promise<ExternalTask[]> {
    return [...this.tasks.values()].map((t) => structuredClone(t));
  }
  async createTask(draft: TaskDraft): Promise<ExternalTask> {
    this.writes++;
    const task: ExternalTask = {
      externalId: `mem-${++this.seq}`,
      title: draft.title,
      ...(draft.description === undefined ? {} : { description: draft.description }),
      status: "open",
      revision: `r${++this.rev}`,
      idempotencyKey: draft.idempotencyKey,
    };
    this.tasks.set(task.externalId, task);
    return structuredClone(task);
  }
  async updateTask(id: string, patch: Partial<Pick<ExternalTask, "title" | "description">>, expected: string): Promise<ExternalTask> {
    const task = this.tasks.get(id);
    if (task === undefined) throw new LoomError("NOT_FOUND", id);
    if (task.revision !== expected) throw new LoomError("CONFLICT", `${id} changed`);
    this.writes++;
    Object.assign(task, patch, { revision: `r${++this.rev}` });
    return structuredClone(task);
  }
  async linkDependency(id: string, dependsOn: string): Promise<void> {
    const task = this.tasks.get(id)!;
    this.writes++;
    task.dependsOn = [...new Set([...(task.dependsOn ?? []), dependsOn])];
    task.revision = `r${++this.rev}`;
  }
  /** Status changes bump the revision, as Beads' updated_at does. */
  setStatus(id: string, status: ExternalTask["status"]): void {
    const task = this.tasks.get(id)!;
    task.status = status;
    task.revision = `r${++this.rev}`;
  }
  edit(id: string, title: string): void {
    const task = this.tasks.get(id)!;
    task.title = title;
    task.revision = `r${++this.rev}`;
  }
}

describe("task sync core (in-memory reference adapter)", () => {
  syncScenarios(async (): Promise<AdapterHarness> => {
    const memory = defineTaskAdapter(new MemoryTasks());
    return {
      adapter: memory,
      editRemote: async (id, title) => memory.edit(id, title),
      setStatus: async (id, status) => memory.setStatus(id, status),
      writes: () => memory.writes,
      cleanup: async () => {},
    };
  });
});

describe("two-way reconciliation (reference adapter)", () => {
  let dir: string;
  let store: LoomStore;
  let pack: TopicPack;
  let memory: MemoryTasks;
  const P = "habit";
  const evals = () => [evaluatePack(store, P, pack)];
  const sync = () => applySync(store, P, memory, evals(), { allowWrites: true, actor: "t" });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "loom-twoway-"));
    store = await LoomStore.open({ storageDir: dir });
    store.ensureProject(P, "Habit");
    pack = await loadBuiltinPack("mobile-release");
    activatePack(store, P, pack, "t");
    for (const [q, v] of [["platforms", "android"], ["accounts", "no"], ["purchases", "no"], ["ads", "no"], ["children", "no"], ["personal-data", "no"], ["remote-data", "no"], ["offline", "no"], ["notifications", "no"]] as const) {
      answerQuestion(store, P, pack, { question: q, value: v, actor: "pat" });
    }
    memory = defineTaskAdapter(new MemoryTasks());
    await sync();
  });
  afterEach(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("pulls status directly and records content edits for resolution without overwriting either side", async () => {
    const [a, b] = store.tasks.mappings(P, "memory");
    memory.tasks.get(a!.externalId)!.status = "closed";
    memory.tasks.get(a!.externalId)!.revision = "manual-1";
    memory.edit(b!.externalId, "Edited in the tracker");
    const pulled = await pullRemote(store, P, memory, "t");
    expect(pulled.statusChanged).toEqual([{ taskId: a!.taskId, from: "open", to: "closed" }]);
    expect(pulled.edited.map((e) => e.taskId)).toEqual([b!.taskId]);
    expect(store.tasks.get(P, b!.taskId)!.title).not.toBe("Edited in the tracker");
    expect(remoteConflicts(store, P).map((t) => t.id)).toEqual([b!.taskId]);
    expect((await pullRemote(store, P, memory, "t")).edited).toHaveLength(1);
  });

  it("keep-remote stops updates; a later plan change becomes a conflict, not an overwrite", async () => {
    const [m] = store.tasks.mappings(P, "memory");
    memory.edit(m!.externalId, "Tracker wording");
    await pullRemote(store, P, memory, "t");
    await resolveRemoteEdit(store, P, memory, { taskId: m!.taskId, keep: "remote", actor: "lead", allowWrites: false });
    expect(remoteConflicts(store, P)).toEqual([]);
    expect((await previewSync(store, P, memory, evals())).changes.find((c) => c.taskId === m!.taskId)!.kind).toBe("unchanged");

    pack = parsePack({ ...pack, version: "9.0.0", criteria: pack.criteria.map((c) => ({ ...c, task: { ...c.task, title: `${c.task.title}!` } })) });
    const result = await sync();
    expect(result.changes.find((c) => c.taskId === m!.taskId)!.kind).toBe("conflict");
    expect(memory.tasks.get(m!.externalId)!.title).toBe("Tracker wording");
  });

  it("keep-local publishes the plan over the edit only with write permission", async () => {
    const [m] = store.tasks.mappings(P, "memory");
    memory.edit(m!.externalId, "Tracker wording");
    await pullRemote(store, P, memory, "t");
    await expect(resolveRemoteEdit(store, P, memory, { taskId: m!.taskId, keep: "local", actor: "lead", allowWrites: false })).rejects.toMatchObject({ code: "POLICY_VIOLATION" });
    await resolveRemoteEdit(store, P, memory, { taskId: m!.taskId, keep: "local", actor: "lead", allowWrites: true });
    expect(memory.tasks.get(m!.externalId)!.title).toBe(store.tasks.get(P, m!.taskId)!.title);
    expect((await previewSync(store, P, memory, evals())).changes.find((c) => c.taskId === m!.taskId)!.kind).toBe("unchanged");
  });

  it("refuses a concurrent sync while another holds the lock", async () => {
    expect(store.tasks.acquireLock(P, "sync.memory", "other-process", 60_000)).toBe(true);
    await expect(sync()).rejects.toMatchObject({ code: "CONFLICT" });
    store.tasks.releaseLock(P, "sync.memory", "other-process");
    await expect(sync()).resolves.toMatchObject({ status: "ok" });
  });
});

describe("sync regressions (reference adapter, hand-built plans)", () => {
  let dir: string;
  let store: LoomStore;
  let memory: MemoryTasks;
  const P = "p";
  const crit = (key: string, title: string, dependsOn: string[] = []) => ({
    id: `crit_${key}`, key, applicability: "applicable", verification: "missing", disposition: "open", taskTitle: title, taskDescription: "do it",
    severity: "major", expected: "x", verificationMethod: "m", acceptedEnvironments: ["ci"], dependsOn,
  });
  const plan = (...criteria: ReturnType<typeof crit>[]) => [{ pack: { id: "pk" }, criteria }] as unknown as Parameters<typeof applySync>[3];
  const sync = (evaluations: Parameters<typeof applySync>[3], extra: Partial<Parameters<typeof applySync>[4]> = {}) =>
    applySync(store, P, memory, evaluations, { allowWrites: true, actor: "t", ...extra });
  const byTask = (changes: Array<{ taskId: string; kind: string }>, taskId: string) => changes.filter((c) => c.taskId === taskId).map((c) => c.kind);

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "loom-sync-reg-"));
    store = await LoomStore.open({ storageDir: dir });
    store.ensureProject(P, "P");
    memory = defineTaskAdapter(new MemoryTasks());
  });
  afterEach(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("linking a dependency does not swallow a remote edit made before the run", async () => {
    const first = await sync(plan(crit("a", "A")));
    const ext = first.applied[0]!.externalId!;
    memory.edit(ext, "Human edit");
    await sync(plan(crit("a", "A", ["b"]), crit("b", "B")));
    const third = await sync(plan(crit("a", "A", ["b"]), crit("b", "B")));
    expect(third.changes.find((c) => c.externalId === ext)!.kind).toBe("conflict");
    expect(memory.tasks.get(ext)!.title).toBe("Human edit");
  });

  it("an adopted task whose content differs stays reported after the run", async () => {
    await sync(plan(crit("a", "A v1")), { afterRemoteCreate: () => { throw new Error("crash"); } });
    const retry = await sync(plan(crit("a", "A v2")));
    expect(retry.changes.map((c) => c.kind).sort()).toEqual(["adopt", "conflict"]);
    expect((await sync(plan(crit("a", "A v2")))).changes.map((c) => c.kind)).toEqual(["unchanged"]);
    expect(remoteConflicts(store, P).map((t) => [t.title, t.remoteTitle])).toEqual([["A v2", "A v1"]]);
    expect([...memory.tasks.values()].map((t) => t.title)).toEqual(["A v1"]);
  });

  it("a status-only remote change is not an edit: pull ignores it and a later plan change still updates", async () => {
    const ext = (await sync(plan(crit("a", "A")))).applied[0]!.externalId!;
    memory.setStatus(ext, "closed");
    expect((await previewSync(store, P, memory, plan(crit("a", "A")))).changes.map((c) => c.kind)).toEqual(["unchanged"]);
    memory.setStatus(ext, "in-progress");
    const updated = await sync(plan(crit("a", "A2")));
    expect(updated.changes.map((c) => c.kind)).toEqual(["update"]);
    expect(memory.tasks.get(ext)!.title).toBe("A2");
    memory.setStatus(ext, "closed");
    const pulled = await pullRemote(store, P, memory, "t");
    expect(pulled.edited).toEqual([]);
    expect(remoteConflicts(store, P)).toEqual([]);
  });

  it("an update refused as CONFLICT is reported once, not as update and conflict", async () => {
    const ext = (await sync(plan(crit("a", "A")))).applied[0]!.externalId!;
    const update = memory.updateTask.bind(memory);
    memory.updateTask = async (id, patch, expected) => {
      memory.edit(id, "Edited during sync");
      return update(id, patch, expected);
    };
    const result = await sync(plan(crit("a", "A2")));
    expect(byTask(result.changes, result.changes[0]!.taskId)).toEqual(["conflict"]);
    expect(result.counts).toEqual({ conflict: 1 });
    expect(memory.tasks.get(ext)!.title).toBe("Edited during sync");
  });

  it("stops before the next remote write once the lock was lost", async () => {
    const create = memory.createTask.bind(memory);
    memory.createTask = async (draft) => {
      const task = await create(draft);
      // Another run takes over a lock it considers stale.
      expect(store.tasks.acquireLock(P, "sync.memory", "other-run", 0)).toBe(true);
      return task;
    };
    await expect(sync(plan(crit("a", "A"), crit("b", "B")))).rejects.toMatchObject({ code: "CONFLICT", details: { lockLost: true } });
    expect(memory.tasks.size).toBe(1);
    expect(store.tasks.mappings(P, "memory")).toEqual([]);
    expect(store.tasks.runs(P).map((r) => r.status)).toContain("error");
    store.tasks.releaseLock(P, "sync.memory", "other-run");
    memory.createTask = create;
    const retry = await sync(plan(crit("a", "A"), crit("b", "B")));
    expect(retry.changes.map((c) => c.kind).sort()).toEqual(["adopt", "create"]);
    expect(memory.tasks.size).toBe(2);
  });

  it("keep-local refuses to overwrite a remote edit newer than the recorded one", async () => {
    const ext = (await sync(plan(crit("a", "A")))).applied[0]!.externalId!;
    memory.edit(ext, "Seen edit");
    await pullRemote(store, P, memory, "t");
    memory.edit(ext, "Newer unseen edit");
    const taskId = store.tasks.mappings(P, "memory")[0]!.taskId;
    await expect(resolveRemoteEdit(store, P, memory, { taskId, keep: "local", actor: "lead", allowWrites: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(memory.tasks.get(ext)!.title).toBe("Newer unseen edit");
    await pullRemote(store, P, memory, "t");
    await resolveRemoteEdit(store, P, memory, { taskId, keep: "local", actor: "lead", allowWrites: true });
    expect(memory.tasks.get(ext)!.title).toBe("A");
  });

  it("pull skips retired tasks", async () => {
    const ext = (await sync(plan(crit("a", "A")))).applied[0]!.externalId!;
    await sync(plan(crit("b", "B")));
    memory.edit(ext, "Edited after retirement");
    const pulled = await pullRemote(store, P, memory, "t");
    expect(pulled.edited).toEqual([]);
    expect(remoteConflicts(store, P)).toEqual([]);
  });
});
