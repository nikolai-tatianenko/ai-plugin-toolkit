import type { Evaluation } from "@ai-plugin-toolkit/acceptance";
import {
  LoomError,
  contentHash,
  isLoomError,
  requireTaskCapability,
  stableId,
  supportsTaskCapability,
  type ExternalTask,
  type TaskAdapter,
} from "@ai-plugin-toolkit/core";
import type { LocalTask, LoomStore, SyncMappingRecord } from "@ai-plugin-toolkit/storage-sqlite";

/**
 * Task change sets and one-way publishing. Loom owns task titles and
 * descriptions it generated; the external system owns status. Remote edits are never
 * overwritten: they are reported. Nothing here closes a task.
 */

export interface PlannedTask {
  id: string;
  origin: string;
  title: string;
  description: string;
  criterionIds: string[];
  dependsOn: string[];
}

export const taskIdFor = (projectId: string, criterionId: string) => stableId("task", projectId, "criterion", criterionId);
export const idempotencyKeyFor = (projectId: string, taskId: string) => `loom:${projectId}:${taskId}`;

/** Derive tasks from criteria that are applicable, not passed and not waived. Pure: no writes. */
export function derivePlannedTasks(projectId: string, evaluations: readonly Evaluation[]): PlannedTask[] {
  const planned: PlannedTask[] = [];
  for (const evaluation of evaluations) {
    const open = evaluation.criteria.filter((c) => c.applicability === "applicable" && c.verification !== "passed" && c.disposition !== "waived");
    const byKey = new Map(open.map((c) => [c.key, c]));
    for (const c of open) {
      const id = taskIdFor(projectId, c.id);
      planned.push({
        id,
        origin: `criterion:${evaluation.pack.id}:${c.key}`,
        title: c.taskTitle,
        description: [
          c.taskDescription,
          "",
          `Acceptance criterion: ${c.key} (${c.severity}) — ${c.expected}`,
          `Verify with: ${c.verificationMethod} Accepted evidence: ${c.acceptedEnvironments.join(", ")}.`,
          `Managed by Context Loom (${id}). Closing this task does not mark the criterion as passed; record evidence with \`loom evidence add\`.`,
        ].join("\n"),
        criterionIds: [c.id],
        dependsOn: c.dependsOn.filter((k) => byKey.has(k)).map((k) => taskIdFor(projectId, byKey.get(k)!.id)),
      });
    }
  }
  return planned;
}

export type ChangeKind = "create" | "adopt" | "update" | "link" | "unchanged" | "conflict" | "remote-edited" | "missing-remote" | "retire";

export interface Change {
  kind: ChangeKind;
  taskId: string;
  title: string;
  externalId?: string;
  dependsOnTaskId?: string;
  dependsOnExternalId?: string;
  reason: string;
}

export interface ChangeSet {
  adapter: { name: string; version: string; upstream: string };
  changes: Change[];
  counts: Partial<Record<ChangeKind, number>>;
  pendingIntents: number;
}

function plannedHash(t: PlannedTask): string {
  return contentHash(JSON.stringify([t.title, t.description, t.criterionIds, t.dependsOn]));
}

interface Comparison {
  planned: PlannedTask;
  local: LocalTask | undefined;
  /** Revision the local task has, or will have once the plan is persisted. */
  revision: number;
}

function compareWithLocal(store: LoomStore, projectId: string, planned: readonly PlannedTask[]): Comparison[] {
  return planned.map((p) => {
    const local = store.tasks.get(projectId, p.id);
    const revision = local === undefined ? 1 : local.contentHash === plannedHash(p) ? local.revision : local.revision + 1;
    return { planned: p, local, revision };
  });
}

/** Project-state keys (no schema change): content Loom last published, and the remote revision a recorded edit was read at. */
const publishedKey = (adapter: string, taskId: string) => `sync.${adapter}.published.${taskId}`;
const remoteEditKey = (adapter: string, taskId: string) => `sync.${adapter}.remoteEditRevision.${taskId}`;
const textHash = (title: string, description: string | undefined) => contentHash(JSON.stringify([title, description ?? ""]));

function markPublished(store: LoomStore, projectId: string, adapter: string, task: Pick<LocalTask, "id" | "title" | "description">): void {
  store.state.set(projectId, publishedKey(adapter, task.id), textHash(task.title, task.description));
}

/** Keep a remote edit next to the plan for a person to resolve, with the revision it was read at. */
function recordRemoteEdit(store: LoomStore, projectId: string, adapter: string, taskId: string, remote: ExternalTask): void {
  store.tasks.recordRemoteEdit(projectId, taskId, remote.title, remote.description);
  store.state.set(projectId, remoteEditKey(adapter, taskId), remote.revision);
}

/**
 * Whether the remote task's content was edited outside Loom since the last sync. A new
 * remote revision alone is not enough: task systems also bump it for status and link
 * changes, which are not content edits.
 */
function remoteContentEdited(store: LoomStore, projectId: string, mapping: SyncMappingRecord, current: ExternalTask, local: LocalTask | undefined): boolean {
  if (mapping.lastRemoteRevision === undefined || current.revision === mapping.lastRemoteRevision) return false;
  if (local?.resolution === "keep-remote" && local.remoteTitle === current.title && (local.remoteDescription ?? "") === (current.description ?? "")) return false;
  const now = textHash(current.title, current.description);
  const published = store.state.get(projectId, publishedKey(mapping.adapter, mapping.taskId));
  if (published !== undefined) return now !== published;
  // Mappings saved before published content was recorded: compare with the local plan.
  return local === undefined || now !== textHash(local.title, local.description);
}

async function readRemote(adapter: TaskAdapter): Promise<Map<string, ExternalTask> | undefined> {
  if (!supportsTaskCapability(adapter, "readTasks")) return undefined;
  const tasks = await requireTaskCapability(adapter, "readTasks")();
  return new Map(tasks.map((t) => [t.externalId, t]));
}

function buildChanges(
  store: LoomStore,
  projectId: string,
  adapter: TaskAdapter,
  comparisons: readonly Comparison[],
  remote: Map<string, ExternalTask> | undefined,
): Change[] {
  const name = adapter.manifest.name;
  const changes: Change[] = [];
  const byKey = new Map([...(remote?.values() ?? [])].filter((t) => t.idempotencyKey !== undefined).map((t) => [t.idempotencyKey!, t]));
  const externalOf = new Map<string, string | undefined>();

  for (const { planned, revision } of comparisons) {
    const mapping = store.tasks.mapping(projectId, name, planned.id);
    const base = { taskId: planned.id, title: planned.title };
    if (mapping === undefined) {
      const adopted = byKey.get(idempotencyKeyFor(projectId, planned.id));
      if (adopted !== undefined) {
        externalOf.set(planned.id, adopted.externalId);
        changes.push({ ...base, kind: "adopt", externalId: adopted.externalId, reason: "remote task with this idempotency key exists but was not recorded (interrupted run); adopting it instead of creating a duplicate" });
      } else {
        externalOf.set(planned.id, undefined);
        changes.push({ ...base, kind: "create", reason: "no remote task yet" });
      }
      continue;
    }
    externalOf.set(planned.id, mapping.externalId);
    const current = remote?.get(mapping.externalId);
    if (remote !== undefined && current === undefined) {
      changes.push({ ...base, kind: "missing-remote", externalId: mapping.externalId, reason: "mapped remote task no longer exists; not recreated automatically" });
      continue;
    }
    const local = store.tasks.get(projectId, planned.id);
    const remoteChanged = current !== undefined && remoteContentEdited(store, projectId, mapping, current, local);
    const localChanged = revision > mapping.lastLocalRevision;
    if (localChanged && local?.resolution === "keep-remote") {
      changes.push({ ...base, kind: "conflict", externalId: mapping.externalId, reason: "a person chose to keep the remote version; resolve again (`loom tasks resolve`) to publish the changed plan" });
    } else if (localChanged && remoteChanged) {
      changes.push({ ...base, kind: "conflict", externalId: mapping.externalId, reason: "both the local plan and the remote task changed since the last sync; remote edits are kept" });
    } else if (localChanged) {
      changes.push({ ...base, kind: "update", externalId: mapping.externalId, reason: `local revision ${mapping.lastLocalRevision} → ${revision}` });
    } else if (remoteChanged) {
      changes.push({ ...base, kind: "remote-edited", externalId: mapping.externalId, reason: "remote task was edited outside Loom; edits are kept and not overwritten" });
    } else {
      changes.push({ ...base, kind: "unchanged", externalId: mapping.externalId, reason: "in sync" });
    }
  }

  for (const { planned } of comparisons) {
    const mapping = store.tasks.mapping(projectId, name, planned.id);
    const externalId = externalOf.get(planned.id);
    const remoteDeps = new Set(externalId === undefined ? [] : (remote?.get(externalId)?.dependsOn ?? []));
    for (const dep of planned.dependsOn) {
      const depExternal = externalOf.get(dep);
      if (depExternal !== undefined && (mapping?.linkedDeps.includes(depExternal) || remoteDeps.has(depExternal))) continue;
      changes.push({
        kind: "link",
        taskId: planned.id,
        title: planned.title,
        ...(externalId === undefined ? {} : { externalId }),
        dependsOnTaskId: dep,
        ...(depExternal === undefined ? {} : { dependsOnExternalId: depExternal }),
        reason: "dependency not yet linked remotely",
      });
    }
  }

  const plannedIds = new Set(comparisons.map((c) => c.planned.id));
  for (const task of store.tasks.list(projectId)) {
    if (!plannedIds.has(task.id)) changes.push({ kind: "retire", taskId: task.id, title: task.title, reason: "criterion passed, waived or no longer applicable; remote task is left as is" });
  }
  return changes;
}

function summarize(adapter: TaskAdapter, changes: Change[], pendingIntents: number): ChangeSet {
  const counts: ChangeSet["counts"] = {};
  for (const c of changes) counts[c.kind] = (counts[c.kind] ?? 0) + 1;
  const m = adapter.manifest;
  return { adapter: { name: m.name, version: m.version, upstream: `${m.upstream.name} ${m.upstream.versionRange}` }, changes, counts, pendingIntents };
}

/** Compute the change set. Reads local state and the remote; writes nothing anywhere. */
export async function previewSync(store: LoomStore, projectId: string, adapter: TaskAdapter, evaluations: readonly Evaluation[]): Promise<ChangeSet> {
  const comparisons = compareWithLocal(store, projectId, derivePlannedTasks(projectId, evaluations));
  const remote = await readRemote(adapter);
  return summarize(adapter, buildChanges(store, projectId, adapter, comparisons, remote), store.tasks.pendingIntents(projectId, adapter.manifest.name).length);
}

export interface SyncResult extends ChangeSet {
  runId: string;
  status: "ok" | "partial" | "error";
  applied: Change[];
  failures: Array<{ change: Change; code: string; message: string }>;
}

export interface SyncOptions {
  allowWrites: boolean;
  actor: string;
  /** Test seam: called after each successful remote create, before its mapping is saved. */
  afterRemoteCreate?: (task: ExternalTask) => void;
}

/**
 * Publish the change set (one-way). Requires explicit project policy for writes.
 * Every remote create is preceded by a durable intent and followed by its mapping, so
 * an interrupted run is reconciled by idempotency key instead of creating duplicates.
 */
const LOCK_TTL_MS = 10 * 60_000;
const isLockLost = (error: unknown) => isLoomError(error) && error.details?.lockLost === true;

export async function applySync(
  store: LoomStore,
  projectId: string,
  adapter: TaskAdapter,
  evaluations: readonly Evaluation[],
  options: SyncOptions,
): Promise<SyncResult> {
  if (!options.allowWrites) {
    throw new LoomError("POLICY_VIOLATION", "Publishing tasks is disabled for this project. Set tasks.allowWrites to true in loom.config.json, or use `loom tasks preview`.");
  }
  const name = adapter.manifest.name;
  const owner = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  if (!store.tasks.acquireLock(projectId, `sync.${name}`, owner, LOCK_TTL_MS)) {
    throw new LoomError("CONFLICT", `Another sync with ${name} is in progress for this project. Retry when it finishes (locks expire after 10 minutes).`);
  }
  // Renew the lock while the run is alive (a single remote call can be slow) and before every
  // remote write; a run that lost its lock stops instead of writing next to another run.
  let lost = false;
  const renew = () => {
    if (!lost && !store.tasks.renewLock(projectId, `sync.${name}`, owner)) lost = true;
  };
  const heartbeat = setInterval(renew, LOCK_TTL_MS / 4);
  heartbeat.unref();
  const guard = () => {
    renew();
    if (lost) throw new LoomError("CONFLICT", `The sync lock for ${name} expired and was taken by another run; this run stopped before its next remote write. Run \`loom tasks preview\` and retry.`, { details: { lockLost: true } });
  };
  try {
    return await applySyncLocked(store, projectId, adapter, evaluations, options, guard);
  } finally {
    clearInterval(heartbeat);
    store.tasks.releaseLock(projectId, `sync.${name}`, owner);
  }
}

async function applySyncLocked(
  store: LoomStore,
  projectId: string,
  adapter: TaskAdapter,
  evaluations: readonly Evaluation[],
  options: SyncOptions,
  guard: () => void,
): Promise<SyncResult> {
  const name = adapter.manifest.name;
  const pending = store.tasks.pendingIntents(projectId, name);
  if (pending.some((i) => i.operation === "create") && !supportsTaskCapability(adapter, "readTasks")) {
    throw new LoomError("CONFLICT", `${pending.length} interrupted create(s) cannot be reconciled: adapter "${name}" cannot read remote tasks. Resolve manually before retrying.`);
  }

  // Persist the plan locally (internal state only), then compute the change set against it.
  const planned = derivePlannedTasks(projectId, evaluations);
  store.transaction(() => {
    for (const p of planned) store.tasks.upsert(projectId, p);
    const ids = new Set(planned.map((p) => p.id));
    for (const t of store.tasks.list(projectId)) if (!ids.has(t.id)) store.tasks.retire(projectId, t.id);
  });
  const remote = await readRemote(adapter);
  const runId = store.tasks.startRun(projectId, name);
  try {
    return await publishChanges(store, projectId, adapter, planned, remote, runId, options, guard);
  } catch (error) {
    store.tasks.finishRun(runId, "error", { aborted: isLoomError(error) ? error.code : "INTERNAL" });
    throw error;
  }
}

async function publishChanges(
  store: LoomStore,
  projectId: string,
  adapter: TaskAdapter,
  planned: PlannedTask[],
  remote: Map<string, ExternalTask> | undefined,
  runId: string,
  options: SyncOptions,
  guard: () => void,
): Promise<SyncResult> {
  const name = adapter.manifest.name;
  const comparisons = compareWithLocal(store, projectId, planned);
  const changes = buildChanges(store, projectId, adapter, comparisons, remote);
  const local = new Map(store.tasks.list(projectId).map((t) => [t.id, t]));
  const applied: Change[] = [];
  const failures: SyncResult["failures"] = [];
  const touched = new Set<string>();
  const linked = new Set<string>();
  // Mapped tasks with no outside content edit pending at the start of this run: their new
  // remote revision may be accepted. Anything else keeps its old revision so the edit stays visible.
  const cleanAtStart = new Map<string, string>();
  for (const mapping of store.tasks.mappings(projectId, name)) {
    const current = remote?.get(mapping.externalId);
    if (current !== undefined && !remoteContentEdited(store, projectId, mapping, current, store.tasks.get(projectId, mapping.taskId))) cleanAtStart.set(mapping.taskId, current.revision);
  }
  const version = adapter.manifest.version;

  const fail = (change: Change, error: unknown) =>
    failures.push({ change, code: isLoomError(error) ? error.code : "INTERNAL", message: error instanceof Error ? error.message : String(error) });

  for (const change of changes.filter((c) => c.kind === "adopt" || c.kind === "create")) {
    const task = local.get(change.taskId)!;
    const key = idempotencyKeyFor(projectId, task.id);
    if (change.kind === "create") guard();
    try {
      if (change.kind === "adopt") {
        const existing = remote!.get(change.externalId!)!;
        store.transaction(() => {
          store.tasks.saveMapping(projectId, { taskId: task.id, adapter: name, adapterVersion: version, externalId: existing.externalId, idempotencyKey: key, lastLocalRevision: task.revision, lastRemoteRevision: existing.revision, linkedDeps: existing.dependsOn ?? [] });
          store.tasks.finishIntent(projectId, name, key, "create", "done");
        });
        // Content that differs may hold manual edits made after the interrupted run: record it for
        // resolution (it stays in remoteConflicts after this run), never overwrite.
        if (existing.title !== task.title || (existing.description ?? "") !== (task.description ?? "")) {
          recordRemoteEdit(store, projectId, name, task.id, existing);
          changes.push({ ...change, kind: "conflict", reason: "adopted remote task differs from the local plan; remote content kept for `loom tasks resolve`" });
        } else {
          markPublished(store, projectId, name, task);
        }
      } else {
        const create = requireTaskCapability(adapter, "createTask");
        if (store.tasks.mapping(projectId, name, task.id) !== undefined) {
          change.kind = "unchanged";
          change.reason = "another run published this task meanwhile";
          continue;
        }
        store.tasks.beginIntent(projectId, name, { idempotencyKey: key, operation: "create", taskId: task.id });
        const created = await create({ title: task.title, ...(task.description === undefined ? {} : { description: task.description }), idempotencyKey: key });
        options.afterRemoteCreate?.(created);
        // A slow create may outlive the lock: never save its mapping over another run's. A later run
        // adopts the task by idempotency key if no other run mapped one; otherwise it is a duplicate.
        try {
          guard();
        } catch (error) {
          store.tasks.finishIntent(projectId, name, key, "create", "failed");
          throw new LoomError("CONFLICT", `${(error as Error).message} Remote task ${created.externalId} was created after the lock expired and may duplicate one created by the other run; check it before closing either.`, {
            details: { lockLost: true, externalId: created.externalId },
          });
        }
        store.transaction(() => {
          store.tasks.saveMapping(projectId, { taskId: task.id, adapter: name, adapterVersion: version, externalId: created.externalId, idempotencyKey: key, lastLocalRevision: task.revision, lastRemoteRevision: created.revision, linkedDeps: [] });
          markPublished(store, projectId, name, task);
          store.tasks.finishIntent(projectId, name, key, "create", "done");
        });
        change.externalId = created.externalId;
      }
      touched.add(task.id);
      applied.push(change);
    } catch (error) {
      if (isLockLost(error)) throw error;
      fail(change, error);
    }
  }

  for (const change of changes.filter((c) => c.kind === "update")) {
    const task = local.get(change.taskId)!;
    const mapping = store.tasks.mapping(projectId, name, task.id)!;
    guard();
    try {
      const update = requireTaskCapability(adapter, "updateTask");
      const key = mapping.idempotencyKey;
      // "update" means the remote content is what Loom last published, so the revision read at the
      // start of this run is the one to guard against (it may differ from the mapping after a status change).
      const expected = cleanAtStart.get(task.id) ?? mapping.lastRemoteRevision ?? "";
      store.tasks.beginIntent(projectId, name, { idempotencyKey: key, operation: `update:${task.revision}`, taskId: task.id });
      const updated = await update(mapping.externalId, { title: task.title, ...(task.description === undefined ? {} : { description: task.description }) }, expected);
      store.transaction(() => {
        store.tasks.saveMapping(projectId, { ...mappingInput(mapping), lastLocalRevision: task.revision, lastRemoteRevision: updated.revision });
        markPublished(store, projectId, name, task);
        store.tasks.finishIntent(projectId, name, key, `update:${task.revision}`, "done");
      });
      touched.add(task.id);
      applied.push(change);
    } catch (error) {
      store.tasks.finishIntent(projectId, name, mapping.idempotencyKey, `update:${task.revision}`, "failed");
      if (isLoomError(error) && error.code === "CONFLICT") {
        // Replace the planned update: one entry per task, not an update and a conflict.
        change.kind = "conflict";
        change.reason = `remote changed during sync: ${error.message}`;
      } else {
        fail(change, error);
      }
    }
  }

  for (const change of changes.filter((c) => c.kind === "link")) {
    const from = store.tasks.mapping(projectId, name, change.taskId);
    const to = change.dependsOnTaskId === undefined ? undefined : store.tasks.mapping(projectId, name, change.dependsOnTaskId);
    if (from === undefined || to === undefined) {
      failures.push({ change, code: "CONFLICT", message: "dependency endpoint was not created; will retry next run" });
      continue;
    }
    guard();
    try {
      await requireTaskCapability(adapter, "linkDependency")(from.externalId, to.externalId);
      store.tasks.saveMapping(projectId, { ...mappingInput(from), linkedDeps: [...new Set([...from.linkedDeps, to.externalId])] });
      linked.add(change.taskId);
      applied.push({ ...change, externalId: from.externalId, dependsOnExternalId: to.externalId });
    } catch (error) {
      fail(change, error);
    }
  }

  // Refresh remote revisions of tasks we wrote (our own writes must not look like remote edits),
  // and pull status, which the external system owns.
  const after = await readRemote(adapter).catch(() => undefined);
  if (after !== undefined) {
    store.transaction(() => {
      for (const mapping of store.tasks.mappings(projectId, name)) {
        const current = after.get(mapping.externalId);
        if (current === undefined) continue;
        // Content written in this run: accept the new revision. Link-only writes: accept it only
        // if no outside edit was pending, or the link would swallow that edit. Status-only remote
        // changes seen at the start are accepted at the revision that was checked.
        const clean = cleanAtStart.get(mapping.taskId);
        const revision = touched.has(mapping.taskId) || (linked.has(mapping.taskId) && clean !== undefined) ? current.revision : clean;
        if (revision !== undefined && revision !== mapping.lastRemoteRevision) store.tasks.saveMapping(projectId, { ...mappingInput(mapping), lastRemoteRevision: revision });
        store.tasks.setStatusFromRemote(projectId, mapping.taskId, current.status);
      }
    });
  }

  const status = failures.length === 0 ? "ok" : applied.length > 0 ? "partial" : "error";
  const summary = summarize(adapter, changes, store.tasks.pendingIntents(projectId, name).length);
  store.tasks.finishRun(runId, status, { counts: summary.counts, applied: applied.length, failures: failures.map((f) => ({ taskId: f.change.taskId, kind: f.change.kind, code: f.code })) });
  store.audit(projectId, "tasks.sync", options.actor, applied.map((c) => c.taskId), status === "error" ? "EXTERNAL_TOOL_FAILED" : undefined);
  return { ...summary, runId, status, applied, failures };
}

function mappingInput(m: SyncMappingRecord): Omit<SyncMappingRecord, "id" | "syncedAt"> {
  return {
    taskId: m.taskId,
    adapter: m.adapter,
    adapterVersion: m.adapterVersion,
    externalId: m.externalId,
    idempotencyKey: m.idempotencyKey,
    lastLocalRevision: m.lastLocalRevision,
    lastRemoteRevision: m.lastRemoteRevision,
    linkedDeps: m.linkedDeps,
  };
}

// ---- Two-way reconciliation ----------------------------------------------------

export interface PullResult {
  edited: Array<{ taskId: string; externalId: string; remoteTitle: string }>;
  statusChanged: Array<{ taskId: string; from: string; to: string }>;
  missing: string[];
  unchanged: number;
}

/**
 * Read remote changes back. Status (owned by the task system) is applied directly.
 * Content edits are recorded next to the local plan for a person to resolve; nothing is
 * overwritten in either direction.
 */
export async function pullRemote(store: LoomStore, projectId: string, adapter: TaskAdapter, actor: string): Promise<PullResult> {
  const remote = await readRemote(adapter);
  if (remote === undefined) throw new LoomError("UNSUPPORTED_CAPABILITY", `Adapter "${adapter.manifest.name}" cannot read remote tasks.`);
  const result: PullResult = { edited: [], statusChanged: [], missing: [], unchanged: 0 };
  store.transaction(() => {
    for (const mapping of store.tasks.mappings(projectId, adapter.manifest.name)) {
      const task = store.tasks.get(projectId, mapping.taskId);
      const current = remote.get(mapping.externalId);
      if (task === undefined || task.retired) continue;
      if (current === undefined) {
        result.missing.push(task.id);
        continue;
      }
      if (current.status !== task.status) {
        result.statusChanged.push({ taskId: task.id, from: task.status, to: current.status });
        store.tasks.setStatusFromRemote(projectId, task.id, current.status);
      }
      if (current.revision === mapping.lastRemoteRevision) {
        result.unchanged++;
        continue;
      }
      if (remoteContentEdited(store, projectId, mapping, current, task)) {
        recordRemoteEdit(store, projectId, adapter.manifest.name, task.id, current);
        result.edited.push({ taskId: task.id, externalId: current.externalId, remoteTitle: current.title });
      } else {
        // Only status or untracked fields changed: accept the new remote revision.
        store.tasks.saveMapping(projectId, { ...mappingInput(mapping), lastRemoteRevision: current.revision });
        result.unchanged++;
      }
    }
    store.audit(projectId, "tasks.pull", actor, result.edited.map((e) => e.taskId));
  });
  return result;
}

/** Tasks whose remote edits wait for a decision. */
export function remoteConflicts(store: LoomStore, projectId: string): LocalTask[] {
  return store.tasks.list(projectId).filter((t) => t.remoteTitle !== undefined && t.resolution === undefined);
}

/**
 * Resolve a remote edit. keep-remote: the remote text stays, and Loom stops proposing
 * updates for this task until the plan changes again (which is then a conflict).
 * keep-local: the local plan is published over the remote edit — an explicit, audited
 * override that requires write permission.
 */
export async function resolveRemoteEdit(
  store: LoomStore,
  projectId: string,
  adapter: TaskAdapter,
  input: { taskId: string; keep: "local" | "remote"; actor: string; allowWrites: boolean },
): Promise<{ taskId: string; externalId: string; kept: "local" | "remote" }> {
  const task = store.tasks.get(projectId, input.taskId);
  if (task === undefined) throw new LoomError("NOT_FOUND", `No task ${input.taskId}.`);
  const mapping = store.tasks.mapping(projectId, adapter.manifest.name, task.id);
  if (mapping === undefined) throw new LoomError("NOT_FOUND", `Task ${task.id} is not published to ${adapter.manifest.name}.`);
  const remote = (await readRemote(adapter))?.get(mapping.externalId);
  if (remote === undefined) throw new LoomError("NOT_FOUND", `Remote task ${mapping.externalId} no longer exists.`);
  if (input.keep === "remote") {
    store.transaction(() => {
      recordRemoteEdit(store, projectId, adapter.manifest.name, task.id, remote);
      store.tasks.resolveRemoteEdit(projectId, task.id, "keep-remote");
      store.tasks.saveMapping(projectId, { ...mappingInput(mapping), lastLocalRevision: task.revision, lastRemoteRevision: remote.revision });
      store.audit(projectId, "tasks.resolve.keep-remote", input.actor, [task.id]);
    });
    return { taskId: task.id, externalId: mapping.externalId, kept: "remote" };
  }
  if (!input.allowWrites) throw new LoomError("POLICY_VIOLATION", "Keeping the local version writes to the task system; set tasks.allowWrites to true.");
  // Overwrite only the remote version the person saw: the revision recorded with the edit (or,
  // with nothing recorded, the last synced content). A newer remote edit must be pulled first.
  let expected: string | undefined;
  if (task.remoteTitle !== undefined) {
    expected = store.state.get(projectId, remoteEditKey(adapter.manifest.name, task.id));
    // Edits recorded before revisions were kept: accept only if the remote text is still the recorded one.
    if (expected === undefined && remote.title === task.remoteTitle && (remote.description ?? "") === (task.remoteDescription ?? "")) expected = remote.revision;
  } else if (!remoteContentEdited(store, projectId, mapping, remote, task)) {
    expected = remote.revision;
  }
  if (expected !== remote.revision) {
    throw new LoomError("CONFLICT", `Remote task ${mapping.externalId} changed since its edit was recorded. Run \`loom tasks pull\` to see the current version, then resolve again.`);
  }
  const updated = await requireTaskCapability(adapter, "updateTask")(
    mapping.externalId,
    { title: task.title, ...(task.description === undefined ? {} : { description: task.description }) },
    expected,
  );
  store.transaction(() => {
    markPublished(store, projectId, adapter.manifest.name, task);
    store.tasks.resolveRemoteEdit(projectId, task.id, "keep-local");
    store.tasks.saveMapping(projectId, { ...mappingInput(mapping), lastLocalRevision: task.revision, lastRemoteRevision: updated.revision });
    store.audit(projectId, "tasks.resolve.keep-local", input.actor, [task.id]);
  });
  return { taskId: task.id, externalId: mapping.externalId, kept: "local" };
}
