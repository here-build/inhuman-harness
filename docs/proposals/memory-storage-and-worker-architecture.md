# Universal Memory Storage, Vector Onboarding & Worker Architecture (`offload` / `tingle`)

Status: draft v2 — updated with universal SQLite/PostgreSQL storage & MTEB embedding catalog (`2026-12-02`)
Scope: `plugins/inhuman-plugin-offload-tingle`, `plugins/inhuman-plugin-fusion`, `packages/harness`, `packages/harness-provider-sdk`, `packages/harness-ui`, `surfaces/web`, `surfaces/tui`, `packages/inhuman`
Fixed constraints:
1. **Protocol preserved:** Foreground agents use `offload` (async handoff to `writer`) and `tingle` (sync recall via `scout`); `fusion` (`/plan`) uses fast 0-LLM index recall.
2. **Universal filesystem-free storage:** Canonical memory lives strictly behind a relational + FTS + vector storage abstraction implemented for **SQLite** (`"local"` contour, stored outside the repo under `~/.harness/memory/`, personal/non-team) and **PostgreSQL** (`"server"` contour, multi-tenant `(tenant_id, kernel_id, workspace_id)` partitioned, zero container disk state). **No `.md` files on disk.**
3. **Optional vector embeddings from day one** with first-run onboarding (`Off` | `Local HuggingFace download / local path` | `OpenAI-compatible Embeddings API` with single-model auto-select) and a **committed MTEB v2 regional + global model catalog** across 3 RAM tiers (`>=128 GB` $\to$ `<32B`, `>=48 GB` $\to$ `<8B`, `<48 GB` $\to$ `<2B`).

---

## 1. Key Findings Carried Over from Cohort Research

1. **Why pure DB storage needs an in-process / transport-agnostic private tool binding:**
   Currently `offload-tingle` spawns a `stdio` child process (`node ./dist/memory-mcp.js`), which works on `"local"` laptops but breaks stateless `"server"` pods backed by PostgreSQL (`SERVER_DISALLOWED_PLUGINS` / pooled `MultiKernelRegistry`). Binding `writer` and `scout` to an **in-process private memory toolset** backed by `MemoryStorePort` lets **both `"local"` (SQLite) and `"server"` (PostgreSQL)** run the exact same two-bot architecture with zero filesystem coupling.
2. **Two bugs in current code to fix during implementation:**
   - **Worktree identity (`claude-code#28037`):** On `"local"` contour, `workspace.ts` hashes `realpathSync(cwd)`, orphaning every `git worktree` / `workspace: "share"` session. Resolve `git rev-parse --git-common-dir` first (and use logical `projectId` / `workspaceId` directly on `"server"` contour).
   - **Oldest-first `SourceCut` + re-ingestion loop (`mem0#4573`):** `packages/harness/src/server/toolkit/source-cut.ts` walks `completion.spine()` oldest-to-newest (dropping the latest turn in sessions >32k chars), skips `ProgrammaticJob` (`scheme_repl`), and leaves prior `tingle`/`fusion` outputs inside `SourceCut` (causing 668× feedback-loop self-ingestion). Fix: walk tail-first, include `ProgrammaticJob`, and strip recall outputs.
3. **Human inspectability without `.md` files:**
   Cohort failures (`Windsurf .pb`, `Cursor #44917` unkillable memories) happened because binary stores had **no operator inspect/delete surface** — not because SQL itself is opaque. Exposing `inhuman memory list | show | delete | clear | search` (CLI + plugin actions for Web/TUI) gives 2-second transparency while keeping storage 100% inside SQLite/PostgreSQL.

---

## 2. Universal Storage Abstraction (`MemoryStorePort`: SQLite + PostgreSQL)

### 2.1 Logical Relational + FTS + Vector Schema

Four logical tables shared across SQLite (`~/.harness/memory/<prefix>/<workspace-id>/memory.db` via `@inhuman.tools/scope-plane-sqlite`) and PostgreSQL (`<schema>.harness_memory_*` via `@inhuman.tools/scope-plane-postgres`, partitioned by `tenant_id, kernel_id, workspace_id`):

1. **`memory_episodes` (Immutable Raw Ground Truth — CoALA Episodic Tier)**
   - `(tenant_id, kernel_id, workspace_id, id PRIMARY KEY)`
   - `request_id TEXT UNIQUE`, `caller_session_id TEXT`, `origin_turn_id TEXT`, `head_commit TEXT NULL`, `source_digest TEXT`, `slices_json JSONB/TEXT`, `created_at BIGINT`
   - *Never rewritten or summarized by an LLM* — prevents Karpathy Wiki's *summary-validates-summary* precision loss.

2. **`memory_notes` (Typed Bi-Temporal Semantic/Procedural Units)**
   - `(tenant_id, kernel_id, workspace_id, id PRIMARY KEY)`
   - `slug TEXT`, `kind TEXT` (`'correction' | 'dead_end' | 'decision' | 'fact' | 'hypothesis'`)
   - `priority TEXT` (`'high' | 'medium' | 'low'`)
   - `summary TEXT` (1-line index summary, $\le 240$ chars — used to render the bounded deterministic `toc`)
   - `body TEXT` (focused technical detail, exact flags/ports/errors)
   - `anchors_json JSONB/TEXT` (`Array<{ path: string; symbol?: string; commit?: string; blobSha?: string }>`)
   - `citations_json JSONB/TEXT` (`SourceRef[]` pointing into `memory_episodes`)
   - `tags_json JSONB/TEXT`
   - `revision INT NOT NULL DEFAULT 1` (optimistic CAS lock for `writer` updates)
   - `confidence REAL NOT NULL` (`< 0.8` enforced for `hypothesis` — anti-sycophancy quarantine)
   - `valid_at BIGINT NOT NULL`, `invalid_at BIGINT NULL`, `supersedes_id TEXT NULL`, `recorded_at BIGINT NOT NULL`

3. **`memory_note_links` (Lightweight Associative Graph — HippoRAG 2 / Hindsight)**
   - `(tenant_id, kernel_id, workspace_id, from_note_id, to_note_id, relation TEXT)`
   - Traversed 1–2 hops via standard SQL `WITH RECURSIVE` CTEs in both SQLite and PostgreSQL.

4. **`memory_note_embeddings` (Optional Vector Index Table — Decoupled from `memory_notes`)**
   - `(tenant_id, kernel_id, workspace_id, note_id PRIMARY KEY, model_id TEXT NOT NULL, dims INT NOT NULL, embedding BLOB / vector, updated_at BIGINT)`
   - **Why decoupled from `memory_notes`:** Switching embedding models (or toggling vectors off/on, or changing dimensions) **never corrupts or invalidates `memory_notes`**. Background re-indexing simply backfills rows where `model_id != currentModelId`!

### 2.2 Dialect-Specific Search & Hybrid RRF Engine

| Capability | Local Contour (`SqliteMemoryStore`) | Server Contour (`PostgresMemoryStore`) |
| :--- | :--- | :--- |
| **Exact Code/Symbol FTS** | `FTS5` (`unicode61 tokenchars '_.:/-'`) on `slug`, `identifiers_raw`, `summary` (weight `10.0`) | `tsvector` GIN (`'simple'` config) on `slug`, `identifiers_raw`, `summary` (`setweight(..., 'A')`) |
| **Natural-Language + Split Subword FTS** | `FTS5` (`porter unicode61` / unicode) on `camelCase`/`path`-split tokens + `summary` + `body` | `tsvector` GIN (`'simple'` + pre-split subtokens) on `summary` (`'B'`) + `body` (`'C'`) |
| **Vector KNN (Optional)** | `sqlite-vec` (`vec0`) when present, with zero-addon JS Float32 SIMD/typed-array cosine scan fallback (`<5ms` for $\le 20\text{k}$ notes — works even on pure `node:sqlite`!) | `pgvector` (`vector` column + HNSW cosine index `vector_cosine_ops`) when extension is enabled, graceful SQL fallback otherwise |
| **Graph Expansion** | SQL `WITH RECURSIVE` over `memory_note_links` + shared `anchors.path` | SQL `WITH RECURSIVE` over `memory_note_links` + shared `anchors.path` |
| **Ranking Fusion** | Reciprocal Rank Fusion: $\sum_m \frac{w_m}{60 + \text{rank}_m}$ across Exact-FTS, Prose-FTS, Vector-KNN (if enabled), and Anchor/Graph boost | Identical RRF formula in SQL / adapter layer |

---

## 3. Two-Bot Division of Labor (`writer` & `scout`)

### 3.1 `writer` (`offload` — Async Single-Writer Curator)
- **Tools:** Private in-process memory tools (`toc`, `find`, `read_note`, `read_episode`, `commit`) + optional read-only workspace inspection (`WorkspaceEnvPort` / `read_file` when available).
- **Workflow:**
  1. Receives tail-first, recall-scrubbed `SourceCut` (+ `headCommit` & touched paths when workspace is Git-backed).
  2. **Durability gate:** Rejects trivial code-derivable turns via `commit(emptyReason: "derivable_from_code")`.
  3. **Search-then-CAS:** Queries `find` by touched paths/symbols + topic; writes typed `Note` (`correction`, `dead_end`, `decision`, `fact`, `hypothesis`) with `expectedRevision` CAS or non-destructive `supersedesId` (`invalid_at` stamped on superseded note).
  4. **Async Embedding Hook:** After transactional SQL `commit`, if an embedding provider is configured, `MemoryStore` embeds `summary + "\n" + body` asynchronously (never blocking SQL commit or failing retention if an embedding endpoint hiccups).

### 3.2 `scout` (`tingle` — Sync Context-Firewall & Drift Verifier)
- **Tools:** Private memory tools (`toc`, `find`, `read_note`, `read_episode`) + read-only workspace tools (`read_file`, `grep`, `glob` when workspace allows).
- **3-Tier Progressive Disclosure:**
  1. `toc` + hybrid `find` $\to$ returns compact ~60-token cards (`id`, `kind`, `priority`, `summary`, `score`, `freshness: "verified" | "drifted" | "missing_anchor" | "unverified"`).
  2. `read_note` / `read_episode` $\to$ pulls full note body and raw cited `SourceCut` slice only for top candidates.
  3. **Live Drift Verification:** If `freshness === "drifted"` and read tools exist, `scout` checks the live file before answering; if nothing relevant survives, returns `{ kind: "miss", reason: "..." }` so zero noise enters the foreground prompt cache.
- **`fusion` (`/plan`) Fast Path:** Queries `MemoryStore.find()` directly (`<15ms` hybrid FTS + optional query embedding, 0 LLM calls) so every `/plan` round gets persisted project memory across daemon restarts without 15-second worker stalls.

---

## 4. Three Auxiliary Model Roles & Native `safetensors` Runtime (`Metal` / `CUDA` + `4 GiB` Disk Floor)

### 4.1 Explicit Auxiliary Model Roles (No Implicit Guessing)
Harness creation (`Splash` / CLI) and `"server"` configuration define three distinct auxiliary model roles (replacing legacy implicit `judgeConnection` fallbacks):

1. **Decision Model (`decision` — Required at Setup & Server Config):**
   - Calibrated structured probability scorer (`choice`, `noul` yes/no, ordinal `score`, and `ranking` with explicit `confidence`, preserving FP32 `head` + `SpecialRows.delta` calibration).
   - Powers `auto`-mode remainder policy evaluation (`allow` vs `deny`, `risk`, `authorization`), ReACT `intent` / `awaiting_user` triage, and optional `scout` candidate reranking.
   - **Local HuggingFace defaults (`safetensors`):**
     - `>= 128 GB RAM`: **`ai-forever/FRIDA-Decisions-V2-28B-A2.5B`** (~56 GB BF16, 28B total / 2.5B active MoE + vision, Apache-2.0)
     - `< 128 GB RAM`: **`ai-forever/FRIDA-Decisions-V2-1.8B`** (~3.6 GB BF16 dense + vision, Apache-2.0)
   - **Remote API / Server path:** Connects to `vLLM` (with FRIDA-Decisions V2 plugin) or an explicit cheap auxiliary model endpoint (`GET /models` **auto-selecting when `models.length === 1`**).
2. **Embedding Model (`embedding` — Optional at Setup):**
   - Powers dense vectors in `memory_note_embeddings` for hybrid RRF search (`off` | `local-hf` / `local-path` | `api` with 1-model auto-select).
3. **Summary Model (`summary` — Reserved Config Slot for Future Phase):**
   - Dedicated config slot (`summaryConnectionId`, `summaryModel`) reserved for small generative models running `compact.scm` summarization and free-text script prompts without overloading the calibrated `decision` model.

### 4.2 Why Native `safetensors` (Managed `uv` Metal/CUDA Locally, `vLLM`/HTTP Remotely) Beats GGUF
- **Zero conversion & zero calibration loss:** Loads official HuggingFace `safetensors` directly via `transformers >= 5.24.1` (`pipeline("decision", ...)` & `SentenceTransformer` / `AutoModel` on Apple Silicon Metal `mps` and NVIDIA `cuda`), preserving `_keep_in_fp32_modules = ["head", "delta"]`, multimodal image inputs, and `score_shared_state` KV reuse.
- **Local contour (`~/.harness/runtimes/ml/`):** Bootstrapped automatically via `uv` isolated environment + `~/.harness/models/<org>--<repo>/`, speaking a unified local UDS/HTTP `/v1/embeddings` + `/v1/decisions` contract.
- **Server contour:** Stateless pods run zero local weights or Python workers and route the exact same `"embedding"` and `"decision"` driver interfaces over HTTP to `vLLM` / external inference endpoints.

### 4.3 Mandatory `4 GiB` Post-Install Free Disk Guardrail (`MIN_FREE_DISK_BYTES = 4 * 1024 ** 3`)
Before installing the local ML runtime or downloading any HuggingFace `safetensors` weights (and re-checked before streaming shard writes):
1. Query target volume `statfs` (`bavail * bsize`) and compute net bytes to download (`runtimeNeededBytes + modelMissingShardBytes` across selected Decision + Embedding models).
2. Require **`availableBytes - requiredDownloadBytes >= 4 GiB` (`4,294,967,296` bytes)**.
3. If projected free space drops below `4 GiB`, **refuse installation** with a structured door (`disk/insufficient-headroom`) reporting available space, download size, and next-step choices (pick `<1.8B`/`<2B` model, point to weights on an external volume, connect via API, or keep vector embeddings off).

---

## 5. Committed MTEB v2 Hardware × Locale Catalog (`2026-12` Snapshot)

### 5.1 Selection Rule
1. **Detect system RAM (`os.totalmem()`):**
   - **`tier_32b`**: `RAM >= 128 GB` $\to$ top open-weights model strictly **`< 32B`** params
   - **`tier_8b`**: `48 GB <= RAM < 128 GB` $\to$ top open-weights model strictly **`< 8B`** params *(note: Qwen3-8B / F2LLM-v2-8B strip `lm_head` and have exact param count **`7.57B < 8.00B`**!)*
   - **`tier_2b`**: `RAM < 48 GB` $\to$ top open-weights model strictly **`< 2B`** params
2. **Detect user locale (`Intl.DateTimeFormat().resolvedOptions().locale` / `LANG`):**
   - Map primary BCP-47 language subtag (`ru`, `en`, `zh`, `fr`, `de`, `es`, `pl`, `nl`, `sv`/`da`/`no`, `ja`, `ko`, `ar`, `hi`/`bn`/`ta`, `fa`, `vi`) to its **MTEB regional/language leaderboard** if one exists; otherwise fall back to **Global (`MTEB(Multilingual, v2)`)**.
3. **UI Caption Invariant:**
   - Always keep **both** the **Regional recommendation** (for the user's locale) and the **Global (`MTEB(Multilingual, v2)`) recommendation** visible in the subtitle/caption so multilingual/English-codebase developers can switch between them in one click.

### 5.2 Russian Exception (`Giga-Embeddings-0826` Benchmark Lineup)
For `ru` locales (`MTEB(rus, v1)` / `ruMTEB` + `giga-embeddings-benchmark`), all three RAM tiers use Sber `ai-sage`'s MIT-licensed **`Giga-Embeddings-0826`** family (#1 across size classes on Russian + Code retrieval, unified instruction template `Instruct: ...\nQuery: ...`):
- **`>= 128 GB RAM` (`< 32B`):** `ai-sage/Giga-Embeddings-instruct-10B-A1.8B-0826` (`10.0B` total / `1.8B` active MoE, 1536d, MIT — `ruMTEB` **74.98**, Code **78.41**)
- **`48–127 GB RAM` (`< 8B`):** `ai-sage/Giga-Embeddings-instruct-3B-0826` (`3.0B` dense, 2048d, MIT — `ruMTEB` **74.56**, Code **76.93**, GGUF `ai-babai/giga-embeddings-0826-3b-gguf`)
- **`< 48 GB RAM` (`< 2B`):** `ai-sage/Giga-Embeddings-instruct-480M-0826` (`0.48B` dense, 1024d, MIT — `ruMTEB` **70.98**, Code **72.87**, GGUF `rad0main/Giga-Embeddings-instruct-480M-0826-GGUF`)

### 5.3 Hardcoded Snapshot Table (Permissive MIT / Apache-2.0 Open-Weights Models)

| Locale / MTEB Benchmark | `>= 128 GB RAM` (`< 32B`) | `48–127 GB RAM` (`< 8B` exact) | `< 48 GB RAM` (`< 2B` exact) |
| :--- | :--- | :--- | :--- |
| **`global`** — `MTEB(Multilingual, v2)` | **`microsoft/harrier-oss-v1-27b`** (`27.0B`, 5376d, MIT — **74.27** #1 Open) | **`Qwen/Qwen3-Embedding-8B`** (`7.57B`, 4096d MRL, Apache-2.0 — **70.58**) | **`microsoft/harrier-oss-v1-0.6b`** (`0.60B`, 1024d, MIT — **69.0**) |
| **`en`** — `MTEB(eng, v2)` | **`codefuse-ai/F2LLM-v2-14B`** (`14.2B`, 5120d MRL, Apache-2.0 — **73.08**) | **`Qwen/Qwen3-Embedding-8B`** (`7.57B`, 4096d MRL — **75.22** task mean) | **`codefuse-ai/F2LLM-v2-1.7B`** (`1.72B`, 2048d MRL, Apache-2.0 — **71.63**) |
| **`ru`** — `giga-embeddings-benchmark` / `ruMTEB` | **`ai-sage/Giga-Embeddings-instruct-10B-A1.8B-0826`** (`10.0B/A1.8B`, 1536d, MIT — **74.98**) | **`ai-sage/Giga-Embeddings-instruct-3B-0826`** (`3.0B`, 2048d, MIT — **74.56**) | **`ai-sage/Giga-Embeddings-instruct-480M-0826`** (`0.48B`, 1024d, MIT — **70.98**) |
| **`zh`** — `MTEB(cmn, v1)` (`CMTEB`) | **`codefuse-ai/F2LLM-v2-14B`** (`14.2B`, Apache-2.0) | **`Qwen/Qwen3-Embedding-8B`** (`7.57B`, Apache-2.0) | **`Qwen/Qwen3-Embedding-0.6B`** (`0.60B`, 1024d MRL, Apache-2.0) |
| **`fr` / `de` / `pl` / `nl` / `es`** — `MTEB(Europe / fra / deu / pol / nld)` | **`codefuse-ai/F2LLM-v2-14B`** (`14.2B`, #1 across `Europe`, `fra`, `deu`, `pol`, `nld`) | **`codefuse-ai/F2LLM-v2-8B`** (`7.57B`, 4096d MRL, Apache-2.0) | **`codefuse-ai/F2LLM-v2-1.7B`** (`1.72B`, 2048d MRL, Apache-2.0) |
| **`sv` / `da` / `no` / `nb` / `nn`** — `MTEB(Scandinavian, v1)` | **`codefuse-ai/F2LLM-v2-14B`** (`14.2B`, #1 `Scandinavian`) | **`codefuse-ai/F2LLM-v2-8B`** (`7.57B`, Apache-2.0) | **`codefuse-ai/F2LLM-v2-1.7B`** (`1.72B`, Apache-2.0) |
| **`ja`** — `MTEB(jpn, v1)` (`JMTEB`) | **`codefuse-ai/F2LLM-v2-14B`** (`14.2B`, #1 `MTEB(jpn)`) | **`codefuse-ai/F2LLM-v2-8B`** (`7.57B`, Apache-2.0) | **`codefuse-ai/F2LLM-v2-1.7B`** (`1.72B`) *(alt sub-1B: `cl-nagoya/ruri-v3-310m`)* |
| **`ko`** — `MTEB(kor, v2)` (`K-MTEB`) | **`codefuse-ai/F2LLM-v2-14B`** (`14.2B`, #1 `MTEB(kor)`) | **`codefuse-ai/F2LLM-v2-8B`** (`7.57B`, Apache-2.0) | **`codefuse-ai/F2LLM-v2-1.7B`** (`1.72B`) *(alt sub-1B: `nlpai-lab/KURE-v1`)* |
| **`ar`** — `ArabicMTEB` / `MTEB(ara)` | **`microsoft/harrier-oss-v1-27b`** (`27.0B`, MIT) | **`Qwen/Qwen3-Embedding-8B`** (`7.57B`, Apache-2.0) | **`microsoft/harrier-oss-v1-0.6b`** (`0.60B`, MIT) |
| **`hi` / `bn` / `ta` / `te` (`Indic`) & `fa` / `vi`** | **`codefuse-ai/F2LLM-v2-14B`** (`14.2B`, #1 `Indic`, `fas`, `vie`) | **`codefuse-ai/F2LLM-v2-8B`** (`7.57B`, Apache-2.0) | **`codefuse-ai/F2LLM-v2-1.7B`** (`1.72B`, Apache-2.0) |

### 5.4 Model-Family Instruction Formatting Registry
Because local GGUF inference does not auto-prepend task instructions, the hardcoded catalog carries each family's exact query/document template:
- **`qwen3` / `f2llm-v2` / `harrier-v1` / `giga-0826`:**
  - Query: `Instruct: Given a software engineering search query, retrieve relevant project memory notes that answer or constrain the query\nQuery: ${query}`
  - Document: `${summary}\n${body}` (raw, no prefix)
- **`frida-v1`:**
  - Query: `search_query: ${query}`
  - Document: `search_document: ${summary}\n${body}`
- **`frida-v2-embed`:**
  - Query: `${query}`
  - Document: `title: ${summary} | text: ${body}`
