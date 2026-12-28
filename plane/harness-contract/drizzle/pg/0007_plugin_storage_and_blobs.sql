CREATE TABLE IF NOT EXISTS "harness_blobs" (
  "tenant_id" text DEFAULT 'local' NOT NULL,
  "sha256" text NOT NULL,
  "mime" text NOT NULL,
  "byte_size" integer NOT NULL,
  "bytes" bytea NOT NULL,
  "created_at_ms" bigint NOT NULL,
  CONSTRAINT "harness_blobs_tenant_id_sha256_pk" PRIMARY KEY("tenant_id", "sha256")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "plugin_kv_entries" (
  "tenant_id" text DEFAULT 'local' NOT NULL,
  "kernel_id" text DEFAULT 'local' NOT NULL,
  "plugin_id" text DEFAULT 'default' NOT NULL,
  "scope" text NOT NULL,
  "scope_id" text NOT NULL,
  "key" text NOT NULL,
  "value_json" jsonb NOT NULL,
  "revision" integer DEFAULT 1 NOT NULL,
  "updated_at_ms" bigint NOT NULL,
  CONSTRAINT "plugin_kv_entries_pk" PRIMARY KEY("tenant_id", "kernel_id", "plugin_id", "scope", "scope_id", "key")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "memory_episodes" (
  "tenant_id" text NOT NULL,
  "kernel_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "id" text NOT NULL,
  "request_id" text NOT NULL,
  "caller_session_id" text,
  "origin_turn_id" text,
  "head_commit" text,
  "source_digest" text NOT NULL,
  "slices_json" jsonb NOT NULL,
  "created_at" bigint NOT NULL,
  CONSTRAINT "memory_episodes_pk" PRIMARY KEY("tenant_id", "kernel_id", "workspace_id", "id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_memory_episodes_req" ON "memory_episodes" ("tenant_id", "kernel_id", "workspace_id", "request_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "memory_notes" (
  "tenant_id" text NOT NULL,
  "kernel_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "id" text NOT NULL,
  "slug" text NOT NULL,
  "episode_id" text,
  "kind" text NOT NULL,
  "priority" text NOT NULL,
  "summary" text NOT NULL,
  "body" text NOT NULL,
  "identifiers_raw" text NOT NULL,
  "subwords_text" text NOT NULL,
  "anchors_json" jsonb NOT NULL,
  "citations_json" jsonb NOT NULL,
  "tags_json" jsonb NOT NULL,
  "revision" integer DEFAULT 1 NOT NULL,
  "confidence" double precision NOT NULL,
  "valid_at" bigint NOT NULL,
  "invalid_at" bigint,
  "supersedes_id" text,
  "recorded_at" bigint NOT NULL,
  CONSTRAINT "memory_notes_pk" PRIMARY KEY("tenant_id", "kernel_id", "workspace_id", "id"),
  CONSTRAINT "memory_notes_hypothesis_confidence_chk" CHECK ("kind" <> 'hypothesis' OR "confidence" < 0.8)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_memory_notes_active_slug" ON "memory_notes" ("tenant_id", "kernel_id", "workspace_id", "invalid_at", "slug");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_memory_notes_exact_fts" ON "memory_notes" USING GIN (
  (
    setweight(to_tsvector('simple', coalesce("slug", '')), 'A') ||
    setweight(to_tsvector('simple', coalesce("identifiers_raw", '')), 'A') ||
    setweight(to_tsvector('simple', coalesce("summary", '')), 'B') ||
    setweight(to_tsvector('simple', coalesce("body", '')), 'C')
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_memory_notes_prose_fts" ON "memory_notes" USING GIN (
  (
    setweight(to_tsvector('simple', coalesce("subwords_text", '')), 'A') ||
    setweight(to_tsvector('simple', coalesce("summary", '')), 'B') ||
    setweight(to_tsvector('simple', coalesce("body", '')), 'C')
  )
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "memory_note_links" (
  "tenant_id" text NOT NULL,
  "kernel_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "from_note_id" text NOT NULL,
  "to_note_id" text NOT NULL,
  "relation" text NOT NULL,
  CONSTRAINT "memory_note_links_pk" PRIMARY KEY("tenant_id", "kernel_id", "workspace_id", "from_note_id", "to_note_id", "relation")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_memory_note_links_to" ON "memory_note_links" ("tenant_id", "kernel_id", "workspace_id", "to_note_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "memory_note_embeddings" (
  "tenant_id" text NOT NULL,
  "kernel_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "note_id" text NOT NULL,
  "model_id" text NOT NULL,
  "dims" integer NOT NULL,
  "embedding" bytea NOT NULL,
  "updated_at" bigint NOT NULL,
  CONSTRAINT "memory_note_embeddings_pk" PRIMARY KEY("tenant_id", "kernel_id", "workspace_id", "note_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_memory_note_embeddings_model" ON "memory_note_embeddings" ("tenant_id", "kernel_id", "workspace_id", "model_id");
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
    ALTER TABLE "memory_note_embeddings" ADD COLUMN IF NOT EXISTS "embedding_vec" public.vector;
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "memory_commits" (
  "tenant_id" text NOT NULL,
  "kernel_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "request_id" text NOT NULL,
  "input_digest" text NOT NULL,
  "contribution_revision" text NOT NULL,
  "kind" text NOT NULL,
  "episode_ids_json" jsonb NOT NULL,
  "fact_ids_json" jsonb NOT NULL,
  "core_revision" integer,
  "reason" text,
  "committed_at" bigint NOT NULL,
  CONSTRAINT "memory_commits_pk" PRIMARY KEY("tenant_id", "kernel_id", "workspace_id", "request_id")
);
