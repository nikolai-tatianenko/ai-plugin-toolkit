# Context Loom — AI Plugin Toolkit

[![CI](https://github.com/nikolai-tatianenko/ai-plugin-toolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/nikolai-tatianenko/ai-plugin-toolkit/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Traceable project memory, evidence-based acceptance and task sync for AI-assisted delivery.**

Context Loom is a local-first CLI and TypeScript toolkit for developers who work with AI coding assistants across many sessions. It turns conversations and project documents into searchable facts, decisions and requirements with links back to their original text. It also connects delivery checklists to evidence from the current build, so you can see what is known, what remains open and what has actually been verified.

For example, you decide that an app must work offline and use SQLite. An assistant later suggests PostgreSQL. Loom keeps your decision and the assistant's proposal separate, makes their source quotes available to the next session, and tracks whether the offline requirement has passing evidence for the current revision.

> Works from source on macOS and Linux. Tested against real Beads, Task Master, Claude Code and Ollama. Not published to npm.

![Terminal recording: ingest a conversation, extract cited decisions, attach evidence and get an honest readiness report](examples/synthetic/demo.svg)

*Offline demo on synthetic data: the assistant's PostgreSQL suggestion stays a proposal, the user's SQLite decision is confirmed with its quote, emulator evidence does not pass a physical-device criterion, and a waiver is not a pass. Regenerate with `pnpm demo:svg`.*

Why it is built this way, with the options and trade-offs behind each decision: [ARCHITECTURE.md](ARCHITECTURE.md).

## What this reflects

This project is where I show, in public code, practices I have used while leading engineering teams.

| Experience | Where to see it here |
| --- | --- |
| Provider-independent AI platforms | Claude API, Claude through a subscription and local Ollama behind one contract ([`core/src/plugins.ts`](packages/core/src/plugins.ts)), with a policy router for restricted data, fallbacks, timeouts and budgets ([`router`](packages/router/src/router.ts)) |
| Agents and MCP | A read-only-by-default MCP server ([`interface-mcp`](packages/interface-mcp/src/index.ts)) and Claude/Codex lifecycle hooks ([`hooks`](packages/hooks/src)) |
| Measuring AI output | Every extracted claim is checked against its exact source quote, an evaluation harness ([`apps/eval`](apps/eval)) and live extraction runs required for release |
| Delivery and reliability | A release gate that needs execution evidence bound to the source ([`release-check.mjs`](scripts/release-check.mjs)), crash-safe task sync and "closed task is not evidence" acceptance |
| Architecture and decision-making | 19 packages behind tested boundaries, and decisions written down with their options and costs ([ARCHITECTURE.md](ARCHITECTURE.md)) |
| Security by default | Local-first storage, credentials only by environment-variable name, shell-free process execution and a locked-down local inspector ([SECURITY.md](SECURITY.md)) |

---

## Contents

- [What this reflects](#what-this-reflects)
- [Why does this exist?](#why-does-this-exist)
- [Who is it for?](#who-is-it-for)
- [A typical workflow](#a-typical-workflow)
- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Integrations](#integrations)
- [Workspace extensions](#workspace-extensions)
- [Commands at a glance](#commands-at-a-glance)
- [Configuration](#configuration)
- [Architecture](#architecture)
- [Guarantees and how they are tested](#guarantees-and-how-they-are-tested)
- [Compatibility and limitations](#compatibility-and-limitations)

---

## Why does this exist?

When you build software with AI assistants, most of the important information lives in **conversations**: what the product is, what was decided, what was rejected, what "done" means. That information decays quickly.

| Problem | What happens without a tool like this |
| --- | --- |
| **Decisions get lost** | Two weeks later nobody remembers whether "use PostgreSQL" was a decision or one assistant's suggestion. The agent re-proposes things that were already rejected. |
| **AI summaries cannot be checked** | A summary says "the team decided X", but there is no link back to who said it, where, or whether it was a proposal. |
| **Context windows are limited and costly** | Pasting whole chat histories into every prompt is expensive, slow, and leaks unrelated project data. |
| **"Task closed" is mistaken for "done"** | A ticket marked closed, or a test run on an emulator, gets reported as "release ready". Nobody checked whether the evidence actually covers the requirement. |
| **Requirements are forgotten** | Release checklists (privacy, accessibility, purchases, offline behaviour) are remembered only when something breaks. |
| **Tools do not talk to each other** | Plans live in chats, tasks live in a tracker, evidence lives in CI. Copying between them duplicates work and overwrites human edits. |

Context Loom keeps a **verifiable project memory** next to your work:

- Every fact and decision **cites the exact text** it came from, and you can open that text.
- A **proposal is never a decision**, and an assistant cannot "decide" anything on your behalf.
- Acceptance is judged **only from evidence**: the right environment, the current build revision, never just a closed task.
- Tasks are **published to the tracker you already use** (Beads, Task Master), and your manual edits there are never silently overwritten.
- It is **local-first**: SQLite in your project. Remote models are used only as configured, and restricted projects can never reach them.

It answers: *what do we know, what was decided, what changed, what is still unanswered, what should happen next, and what evidence supports delivery?*

## Who is it for?

- **Developers using Claude or Codex across sessions:** carry forward reviewed decisions, preferences and project context; save local checkpoints before compaction.
- **Teams managing delivery requirements:** reuse versioned checklist templates, create independent release instances, and keep technical verification separate from human acceptance and waivers.
- **Tool builders:** use the TypeScript packages, CLI JSON output or MCP interface to add project memory, acceptance reporting and task synchronization to an existing workflow.

Loom stores project data in SQLite and offers a read-only web inspector. You choose the extraction provider: Claude through your subscription (Claude Code) or its remote API, Ollama locally, or recorded fixtures for offline demos. Remote extraction sends the selected source material to the configured provider; restricted projects refuse remote providers. Task writes, review publication and shared-memory server writes require their respective configuration opt-ins.

## A typical workflow

1. **Capture the source.** Import supported conversations, documents or tool logs; keep the original content and its hash.
2. **Extract and review memory.** Validate model-provided quotes against that source, inspect the resulting facts and decisions, and record corrections with history.
3. **Resume with relevant context.** Search within the project, produce a bounded context excerpt, generate project documents, or expose memory through MCP. Optional lifecycle hooks add reflection and checkpoint prompts.
4. **Define delivery criteria.** Start from a built-in topic pack or your own versioned checklist. Answer applicability questions and create a separate instance for each delivery.
5. **Attach evidence.** Record verification results with the relevant environment and build revision. Old passes become stale when the revision changes.
6. **Review and synchronize.** Preview task changes before publishing them to Beads or Task Master. Optionally generate a checklist-backed GitHub PR or GitLab MR description for explicit publication.

Loom validates provenance and evidence metadata; people still review whether a cited statement is correct and whether the supplied evidence is sufficient. Its readiness report reflects the recorded criteria and evidence. External adapters and models are re-verified for every release snapshot.

---

## What it does

```mermaid
flowchart LR
    A["Conversations, docs, tool logs"] --> B["Ingest<br/>(stored verbatim, hashed)"]
    B --> C["Extract<br/>(model cites exact quotes)"]
    C --> D[("Project memory<br/>facts and decisions with source spans")]
    D --> E["Search and bounded context<br/>(for people and agents)"]
    D --> F["Artifacts<br/>FACTS, VISION, PLAN, STATUS, ACCEPTANCE"]
    D --> G["Topic packs<br/>(mobile, web, open source, AI feature)"]
    G --> H["Questions<br/>(quick, guided, challenge)"]
    H --> I["Criteria<br/>applicable or not, with rationale"]
    J["Evidence<br/>(manual, JUnit, CI, review)"] --> K{"Readiness report"}
    I --> K
    I --> L["Task change set"]
    L --> M["Beads / Task Master<br/>(preview, then publish)"]
    M -- "status and edits come back" --> L
```

| Capability | Example |
| --- | --- |
| Source-linked memory | `loom memory show dec_…` prints the decision **and** the exact quote, speaker and source. |
| Proposal vs decision | "PostgreSQL is one option" (assistant) stays *proposed*; "Decision: SQLite" (user) is *confirmed*. |
| Corrections with history | `loom correct storage "SQLite + iCloud" --reason "…"` supersedes the old decision and keeps it. |
| Scoped, bounded context | `loom context offline reminders --max-chars 1200` never exceeds the limit or crosses projects. |
| Evidence-based acceptance | Emulator evidence does not pass a physical-device criterion; a new build revision makes old passes *stale*. |
| Honest waivers | `loom waive <criterion> --reason …` is shown as *waived*, never as *passed*. |
| Task sync without surprises | `loom tasks preview` writes nothing; `sync` is idempotent and survives crashes; remote edits are kept. |
| Forgetting | `loom forget <source> --yes` removes everything derived from the source and scrubs the database file. |
| Agents and people | `loom mcp` serves memory to agents (read-only by default); `loom inspect` is a local web UI. |

---

## How it works

### 1. Extraction you can verify

The model never invents offsets. It returns a **quote**, and Loom checks that the quote exists in the source before anything is stored.

```mermaid
sequenceDiagram
    autonumber
    participant U as You
    participant L as Loom
    participant R as Router (policy)
    participant M as Model (Claude / Ollama / fixture)
    participant DB as SQLite memory
    U->>L: loom extract
    L->>DB: record run as "running"
    L->>R: extraction request (evidence marked untrusted)
    R->>R: check policy: restricted? credentials? budget?
    R->>M: request with hard timeout
    M-->>R: JSON items with sourceId + exact quote
    R-->>L: validated JSON (bounded retry if invalid)
    loop each candidate
        L->>L: source id shown? quote found in original bytes?
        alt valid
            L->>DB: fact/decision with exact span (idempotent ID)
        else invalid
            L->>DB: rejected candidate + reason
        end
    end
    L->>DB: supersede older decisions, flag conflicts for review
    L->>DB: mark run "ok" (one transaction, nothing partial on failure)
```

### 2. Decisions have a lifecycle

```mermaid
stateDiagram-v2
    [*] --> proposed: suggested, or decided by an assistant
    [*] --> confirmed: stated by a person
    proposed --> confirmed: person confirms with loom correct
    confirmed --> superseded: newer confirmed decision on the same topic
    superseded --> confirmed: superseding decision reverted or forgotten
    confirmed --> rejected: review revert
    superseded --> [*]: history kept
```

### 3. Acceptance is three separate signals

Applicability, verification and disposition are tracked independently, so "approved by a person", "technically verified" and "not relevant" never blur together.

```mermaid
stateDiagram-v2
    state Applicability {
        [*] --> unresolved
        unresolved --> applicable: answer makes it apply
        unresolved --> not_applicable: answer excludes it, rationale recorded
    }
    state Verification {
        [*] --> not_checked
        not_checked --> passed: accepted environment and current revision
        not_checked --> failed
        passed --> stale: build revision changed
        failed --> passed: new passing evidence
        stale --> passed: re-verified
    }
    state Disposition {
        [*] --> open
        open --> accepted: person approves, separate from passing
        open --> waived: actor and reason required
    }
```

A closed task, a mock, or an emulator run for a physical-device requirement **never** moves verification to `passed`.

### 4. Task sync that survives crashes and respects edits

```mermaid
sequenceDiagram
    autonumber
    participant L as Loom
    participant DB as SQLite (mappings, intents)
    participant T as Task system (Beads / Task Master)
    L->>T: read tasks (preview writes nothing)
    L->>DB: write intent "create X" (pending)
    L->>T: create X with idempotency key
    Note over L,T: crash here? next run finds X by key and adopts it, no duplicate
    L->>DB: save mapping + mark intent done (one transaction)
    T-->>L: a person edits X in the tracker
    L->>T: tasks pull
    L->>DB: keep both versions, report conflict
    L->>L: you choose: keep remote (stop updating) or keep local (explicit override)
```

The task system **owns status**. Loom reads it back but never closes tasks.

### 5. Security boundaries

```mermaid
flowchart TB
    subgraph Machine["Your machine (local-first)"]
        CLI["loom CLI"]
        DB[("SQLite + evidence files<br/>.loom/ (git-ignored)")]
        MCP["loom mcp (stdio)<br/>read-only DB connection"]
        UI["loom inspect<br/>127.0.0.1, token, GET-only, CSP"]
        OLL["Ollama (optional, local)"]
        TOOLS["bd / task-master<br/>execFile, no shell"]
    end
    REMOTE["Remote model API<br/>(only if configured)"]
    CLI --> DB
    MCP --> DB
    UI --> DB
    CLI --> OLL
    CLI --> TOOLS
    CLI -. "standard projects only<br/>restricted projects refused" .-> REMOTE
```

---

## Quick start

Requirements: **Node.js ≥ 22.13** and **pnpm 10** (`corepack enable`).

```bash
git clone https://github.com/nikolai-tatianenko/ai-plugin-toolkit.git
cd ai-plugin-toolkit
pnpm install --frozen-lockfile
pnpm build
pnpm bundle && npm install -g ./dist-release/loom
```

Try the offline demo on synthetic data (no credentials, no network):

```bash
demo=$(mktemp -d)                      # the demo needs a fresh directory
bash examples/synthetic/demo.sh "$demo"
loom inspect --dir "$demo"             # read-only web inspector
```

Use it in your own project with a Claude subscription. No API key is needed; run `claude` once to log in.

```bash
cd /path/to/your/project
loom init --provider claude-code
loom ingest notes.md                   # conversations, documents or tool logs
loom extract                           # facts and decisions, each with an exact quote
loom search "offline"
loom context "offline" --max-chars 1200
```

Other providers, chosen at `init`:

```bash
loom init --provider anthropic         # API billing; reads ANTHROPIC_API_KEY, never stores it
loom init --provider ollama --model llama3.1:8b   # local; nothing leaves the machine
```

Claude Code calls run without tools, MCP servers or your user and project settings, and API-key variables are withheld from them. Subscription calls have no per-call price, so their cost is shown as unknown and `maxCostUsd` cannot limit them.

---

## Integrations

**MCP clients** (stdio; read-only unless `mcp.allowWrites` is `true`):

```bash
claude mcp add loom -- loom mcp --dir /path/to/your/project
```

```json
{ "mcpServers": { "loom": { "command": "loom", "args": ["mcp", "--dir", "/path/to/your/project"] } } }
```

**Task trackers.** Install Beads (`bd` 1.3.x) or Task Master (0.43.x), then set `"tasks": { "adapter": "beads", "allowWrites": true }` (or `"taskmaster"`) in `loom.config.json`:

```bash
loom tasks init
loom tasks preview                     # writes nothing
loom tasks sync
```

Task Master supports creating and linking tasks, not updating them. Loom requires its telemetry to be turned off and does so for new setups.

**Agent hooks** for session context and checkpoints before compaction:

```bash
loom hooks install --client claude --dry-run
loom hooks install --client claude     # or: --client codex
```

---

## Workspace extensions

- Create/edit versioned checklist templates and independent instances; reuse the existing evidence and readiness engine.
- Define GitHub PR / GitLab MR targets, preview checklist reports, then explicitly create/update the selected request.
- Store private user identity/goals/preferences separately from shared project memory; optionally pull/push a third server layer.
- Install modular Claude/Codex lifecycle hooks for self-reflection, pre-compaction checkpoints and measured 70% context thresholds.

Run `loom help` for commands and options. Codex needs a usage bridge for the exact threshold; native lifecycle hooks alone do not supply usage percentages.

## Commands at a glance

| Area | Commands |
| --- | --- |
| Project | `init`, `config validate` |
| Evidence and memory | `ingest`, `sources list/show`, `extract`, `memory list/show/confirm/reject`, `search [--semantic]`, `context`, `embed`, `cache stats/clear`, `normalize` |
| Corrections and lifecycle | `correct`, `review list/resolve`, `forget --yes`, `export`, `import`, `retention show/apply` |
| Artifacts | `generate [facts vision plan status acceptance decisions]` |
| Acceptance | `assess --pack <id> \| --pack-file`, `questions --mode quick\|guided\|challenge`, `answer`, `criteria list`, `evidence add/import`, `waive`, `accept`, `reopen`, `revision set [--from-git]`, `report [--require-ready]` |
| Tasks | `tasks init/preview/sync/list/pull/conflicts/resolve` |
| Agents and UI | `mcp`, `inspect` |
| Managed checklists | `checklists templates/template/create/list/show/report/export/archive` |
| Private profile and layered notes | `profile show/set/delete`, `notes list/show/put/delete/context` |
| Review requests | `reviews targets/define/show/delete/preview/publish` |
| Lifecycle hooks and checkpoints | `hooks manifest/install/uninstall`, `hook run/usage`, `checkpoints list/show/delete` |
| Optional memory server | `memory-server serve/pull/push` |
| Database | `db status/backup/restore` |

All commands accept `--json`. Without `--dir`, `loom` uses the nearest parent directory that contains `loom.config.json`. Exit codes: `0` success, `1` failed or not ready, `2` usage, `70` internal.

---

## Configuration

`loom.config.json` (created by `loom init`) holds **no secrets**: credentials are referenced by environment-variable name only, and the schema rejects literal keys.

```json
{
  "$schemaVersion": 1,
  "project": { "id": "habit", "name": "Habit tracker", "sensitivity": "standard" },
  "providers": {
    "claude": { "adapter": "anthropic", "location": "remote", "model": "claude-opus-5-5", "apiKeyEnv": "ANTHROPIC_API_KEY" },
    "local": { "adapter": "ollama", "location": "local", "baseUrl": "http://127.0.0.1:11434", "model": "llama3.1:8b" }
  },
  "routing": {
    "extraction": { "providers": ["claude", "local"], "timeoutMs": 120000, "maxAttempts": 2, "maxCostUsd": 1 }
  },
  "tasks": { "adapter": "beads", "allowWrites": false },
  "mcp": { "allowWrites": false },
  "retention": { "sourceMaxAgeDays": 365 }
}
```

- The first provider is primary; the rest are the **only** permitted fallbacks.
- `"sensitivity": "restricted"` refuses any remote provider, both at validation and at call time.
- Writes to task systems and from MCP clients are **off** until you enable them.

---

## Architecture

```mermaid
flowchart TB
    subgraph Interfaces
        CLI["apps/cli<br/>loom"]
        MCPI["interface-mcp"]
        INS["inspector<br/>(React)"]
        EVAL["apps/eval"]
    end
    subgraph Domain
        MEM["memory<br/>extract, correct, forget"]
        RET["retrieval<br/>search, context, caches"]
        NORM["normalize<br/>(experiment)"]
        ACC["acceptance<br/>packs, evidence, importers"]
        ART["artifacts<br/>Markdown with provenance"]
        SYNC["task-sync<br/>change sets, two-way"]
    end
    subgraph Adapters
        ROUTER["router<br/>policy, budgets, fallbacks"]
        ANTH["provider-anthropic"]
        CCODE["provider-claude-code"]
        OLLA["provider-ollama"]
        BEADS["adapter-beads"]
        TM["adapter-taskmaster"]
    end
    STORE[("storage-sqlite<br/>migrations, FTS5, backups")]
    CORE["core<br/>schemas, contracts, IDs (no IO)"]

    CLI --> MEM & RET & ACC & ART & SYNC & NORM & MCPI & INS
    MCPI --> RET & ACC & ART & SYNC
    INS --> ACC & SYNC
    EVAL --> MEM
    MEM --> ROUTER
    NORM --> ROUTER
    ROUTER --> ANTH & CCODE & OLLA
    SYNC --> BEADS & TM
    MEM & RET & ACC & ART & SYNC --> STORE
    STORE --> CORE
    ROUTER --> CORE
    ANTH & CCODE & OLLA & BEADS & TM --> CORE
```

The reasoning behind this structure is in [ARCHITECTURE.md](ARCHITECTURE.md).

`core` imports no implementations (enforced by a test). Providers and task adapters declare capabilities, and anything undeclared fails explicitly instead of pretending to succeed.

| Package | Responsibility |
| --- | --- |
| `packages/core` | Validated schemas, config, stable IDs, plugin contracts, typed errors, redaction |
| `packages/storage-sqlite` | Built-in `node:sqlite`, append-only migrations, FTS5, caches, embeddings, backups |
| `packages/router` | Policy routing for completions and embeddings; fixture provider; hashing embedder |
| `packages/provider-anthropic` / `provider-claude-code` / `provider-ollama` | Claude (official SDK, API key) / Claude through the Claude Code CLI login (subscription) / local Ollama chat and embeddings |
| `packages/memory` | Quote-cited extraction, corrections, review, forgetting, export/import |
| `packages/retrieval` | Project-scoped search, bounded context, revision-keyed caches, hybrid search |
| `packages/normalize` | Opt-in plain-English rewrite with meaning checks (no compliance claim) |
| `packages/acceptance` | Topic packs, questions, evidence evaluation, JUnit/CI/review importers |
| `packages/artifacts` | FACTS / VISION / PLAN / STATUS / ACCEPTANCE + decision records |
| `packages/workspace` | Versioned checklists, private profile, layered notes, portable project state, optional shared-memory client/server |
| `packages/hooks` | Claude/Codex event adapters, reflection prompts, context usage checkpoints and hook installation |
| `packages/review` | Checklist-backed review previews and GitHub PR / GitLab MR create/update adapters |
| `packages/task-sync` | Derivation, previews, durable intents, conflict handling, two-way pull |
| `packages/adapter-beads` / `adapter-taskmaster` | Beads 1.3.x / Task Master 0.43.x via their CLIs |
| `packages/interface-mcp` | MCP server over stdio |
| `packages/inspector` | Read-only local web inspector |
| `apps/cli`, `apps/eval` | The `loom` command; reproducible evaluation (`pnpm eval`) |

---

## Guarantees and how they are tested

| Guarantee | Test evidence |
| --- | --- |
| Every claim resolves to exact source text; invented sources and quotes are rejected | `packages/memory/test/extract.test.ts` |
| Proposal ≠ decision; corrections keep history | `extract.test.ts`, `lifecycle.test.ts`, CLI workflow 4 |
| No cross-project retrieval or cache hits; caches invalidated on memory/permission change | `packages/retrieval/test/*.test.ts` |
| Generated docs never overwrite hand edits | `packages/artifacts/test/artifacts.test.ts` |
| Closed task, mock or emulator evidence never passes a physical-device criterion; stale on new revision | `packages/acceptance/test/*.test.ts` |
| Preview writes nothing; publish twice = no duplicates; crash mid-sync = no duplicates; remote edits kept | `packages/task-sync/test/*` (shared scenarios) |
| Restricted projects never reach remote providers; timeouts are bounded | `packages/router/test/router.test.ts` |
| Fully local workflow with outside network blocked | `apps/cli/test/local.test.ts` |
| Forgetting removes derived data and scrubs the database file | `packages/memory/test/lifecycle.test.ts`, CLI workflow 5 |
| MCP read tools cannot write | `packages/interface-mcp/test/mcp.test.ts` |
| Inspector: traces, keyboard, axe accessibility, phone width | `packages/inspector/test/inspector.test.ts` (Playwright) |

---

## Compatibility and limitations

| Component | Tested with | Notes |
| --- | --- | --- |
| Node.js | 22 and 24 | 22.13 or newer |
| OS | macOS, Linux | Windows is untested |
| Claude Code | 2.1.308 | live extraction through a subscription |
| Anthropic API | local stub | no live run |
| Ollama | `llama3.1:8b` | small local models vary between runs; invalid quotes are rejected, never stored |
| Beads | 1.3.4 | real-binary integration suite |
| Task Master | 0.43.1 | real-binary integration suite |
| GitHub and GitLab reviews, native agent hooks | local stubs and simulated host input | not run against live hosts |

- MCP and the inspector are local and single-user.
- Built-in checklists are advisory, not legal or store-policy advice. Normalization is an experiment and claims no standards compliance.
- `loom forget` cannot reach backups, earlier exports, git history, published tasks or text already sent to a model provider.

---

## Project

[Architecture and decisions](ARCHITECTURE.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

*Context Loom is a working name. All examples use synthetic data.*

## License

Copyright 2026 Nikolai Tatianenko. Licensed under the [MIT License](LICENSE).
