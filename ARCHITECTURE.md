# Architecture and key decisions

This document explains why Context Loom is built the way it is. The [README](README.md) covers what it does and how to use it; the package map is in its [Architecture](README.md#architecture) section.

Each decision follows the same shape: the context, the options considered, the choice, and what it costs.

## Principles

Four rules shape every decision below.

1. **Nothing unverifiable is stored.** Every fact or decision cites exact source text.
2. **Signals are not merged.** A proposal is not a decision, a closed task is not evidence, a waiver is not a pass, and an unknown cost stays unknown.
3. **External systems are never overwritten silently.** People's edits in a tracker win until someone decides otherwise.
4. **Local by default.** Data stays in the project; anything that leaves the machine is an explicit, configured choice.

---

## 1. Local-first storage on built-in SQLite

**Context.** Project memory contains conversations, decisions and sometimes sensitive requirements. It has to work offline, in CI and on a fresh laptop, with no service to run.

**Options.** A hosted database or vector store; an embedded database with a native driver (`better-sqlite3`); Node's built-in `node:sqlite`.

**Choice.** `node:sqlite` with FTS5 for search, append-only migrations and an automatic backup before each migration. Embeddings are optional and cached in the same file.

**Cost.** Node 22.13 or newer is required, and the API is still marked experimental. Single-user only: there is no locking model for concurrent writers beyond a sync lock. In return there are no native build steps, the database is one git-ignored file, and the whole workflow runs with the network blocked (a test enforces this).

## 2. Provenance by quote, not by offset

**Context.** Language models summarise well but cannot be trusted to report where a statement came from. Character offsets returned by a model are routinely wrong.

**Options.** Trust model summaries; ask the model for offsets; ask for an exact quote and locate it ourselves.

**Choice.** The model returns a source ID and a verbatim quote. Loom resolves the quote against the original bytes and stores the span it found. Candidates whose source or quote cannot be found are kept as rejected, with the reason, and never become memory.

**Cost.** Valid paraphrases are rejected, and small local models lose more candidates. A quote copied from injected text still validates, so extracted text is treated as data, never as instructions: it is wrapped in escaped evidence blocks and cannot change acceptance or task state.

## 3. Only people make decisions

**Context.** In a mixed conversation an assistant's "let's use PostgreSQL" looks exactly like a decision. If it is stored as one, the next session builds on it.

**Choice.** Whether a candidate is confirmed depends on who said the quoted text, not on what the model claims. Text from a user or a human-authored document can confirm a decision; text from an assistant or a tool is always a proposal. Corrections supersede earlier decisions on the same topic and keep the history.

**Cost.** A person has to confirm useful assistant proposals with `loom correct`. That extra step is the point.

## 4. Acceptance is three independent signals

**Context.** "Is it ready?" usually collapses several questions into one: does this requirement apply, has it been technically verified, and has someone accepted or waived it?

**Choice.** Applicability, verification and disposition are separate state machines. Evidence records the environment and the build revision. It passes a criterion only in an accepted environment and for the current revision; when the revision changes, earlier passes become stale. A waiver needs an actor and a reason and is reported as waived, never as passed.

**Cost.** Reports are more detailed than a single green tick, and evidence has to be re-attached after each build. Built-in checklists are advisory, not legal or store-policy advice.

## 5. Task sync with durable intents

**Context.** Plans become tasks in a tracker people already use (Beads, Task Master). Two failure modes matter: a crash creates duplicates, and a sync overwrites someone's manual edit.

**Options.** One-way export; full two-way merge; preview-first sync where the tracker owns status.

**Choice.** `preview` writes nothing. Each remote create is preceded by a durable intent and carries an idempotency key, so a run interrupted after the create adopts the existing task instead of duplicating it. `pull` reads edits back; a conflict keeps both versions until someone chooses `keep local` or `keep remote`. Loom never closes tasks.

**Cost.** Adapters must support idempotency keys or an equivalent lookup. Task Master supports creating and linking, not updating, and the adapter reports that as an explicit capability gap rather than emulating it.

## 6. A core with no I/O, and plugins that declare capabilities

**Context.** Model providers, trackers and storage will change faster than the domain logic.

**Choice.** `packages/core` holds schemas, configuration, IDs, contracts and errors, and depends only on `zod`. A test fails if it imports any implementation. Providers and adapters declare what they support; an undeclared operation fails explicitly instead of quietly doing less. A router sits between the domain and the providers and enforces policy on every call: restricted projects never reach a remote provider, fallbacks are limited to the configured list, timeouts are hard and the cost budget is checked before every attempt.

**Cost.** More packages and interfaces than a single module would need. Adding a provider means implementing a contract and its tests, not editing the domain.

## 7. Three ways to run Claude, plus a local model

**Context.** Users have different constraints: an API key with billing, a Claude subscription, or a requirement that nothing leaves the machine.

**Choice.** Three providers behind the same contract:

- `anthropic`: the official SDK, with prompt caching and cache-aware pricing;
- `claude-code`: the local Claude Code CLI login, so a subscription works without an API key;
- `ollama`: local models for chat and embeddings.

The Claude Code provider runs without a shell, in an empty directory, with tools, MCP servers and user settings disabled, and withholds API-key and cloud-billing variables so a subscription call can never fall back to paid API usage.

**Cost.** Subscription calls have no per-call price, so their cost is reported as unknown and a cost budget cannot limit them. Local models need explicit structure: the response schema marks the topic and choice fields as required, and the context window is sized from the request, because the server default allocated far more memory than the machine had.

## 8. Readiness is proved, not claimed

**Context.** "Tests pass" with mocks says nothing about the real Beads binary, a real model or a clean macOS install. A green CI badge is easy to over-read.

**Choice.** `pnpm release:check` runs every local check and then requires execution receipts for the real integrations: Beads, Task Master, live Claude extraction, local Ollama extraction and a clean macOS install. Each receipt records a SHA-256 of every non-ignored file in the repository, tracked or not. Any change to the source makes every receipt stale, and a skipped test cannot produce one. Ordinary CI reports these items as pending; only a strict run can print READY.

**Cost.** Every release needs a fresh round of live runs. Integrations that cannot be run live (GitHub and GitLab review publishing, native agent hooks) are listed as tested against stubs in the README rather than claimed as verified.

## 9. Security boundaries

- Configuration references credentials by environment-variable name; the schema rejects literal keys. Output, traces and audit records are redacted.
- External tools run through `execFile` without a shell, with literal `--flag=value` arguments and validated IDs.
- MCP runs over stdio. Read tools use a read-only database connection; write tools are off unless enabled.
- The inspector binds to loopback, requires a per-run token, rejects non-loopback `Host` headers, is GET-only and sends a strict CSP.
- `loom forget` removes everything derived from a source and scrubs the database file. It cannot reach backups, exports, git history, published tasks or text already sent to a provider, and the documentation says so.

The full policy is in [SECURITY.md](SECURITY.md).

---

## How the project was delivered

The work was cut into four milestones, each a usable increment with its own tests:

| Milestone | Scope |
| --- | --- |
| v0.1 | Vertical slice: ingest, quote-cited extraction, scoped retrieval, artifacts, one checklist pack, evidence-based acceptance, Beads sync, CLI and an evaluation harness |
| v0.2 | Corrections, conflict review, forgetting, export and import, retention, Task Master |
| v0.3 | Caches, embeddings and hybrid search, Ollama, MCP, more checklist packs and evidence importers |
| v0.4 | Two-way task sync, database recovery, the web inspector and the release gate |

Building a thin end-to-end slice first meant every later feature was added to something that already ran. The release gate was added before the last integrations, so their claims had to be proved rather than described.

## Known trade-offs

| Trade-off | Why it was accepted |
| --- | --- |
| Single-user, local only | Removes authentication, tenancy and hosting from the first version. Network hosting would need its own authorization review. |
| Exact-quote validation rejects good paraphrases | False negatives are visible and recoverable; false provenance is not. |
| No separate linter | TypeScript strict mode is the gate for now. |
| Windows untested | macOS and Linux are covered in CI; Windows path and process handling would need its own suite. |
| Not published to a package registry | Installation from source is documented and tested; publishing waits for a name check. |
