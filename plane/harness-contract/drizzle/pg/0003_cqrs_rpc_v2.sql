ALTER TABLE "kernel_state" ADD COLUMN IF NOT EXISTS "remote_status_json" text DEFAULT '{}' NOT NULL;
--> statement-breakpoint
ALTER TABLE "kernel_state" ADD COLUMN IF NOT EXISTS "policy_warnings_json" text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "repo_authorization_json" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "policy_warnings_json" text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
DROP VIEW IF EXISTS "active_sessions_view";
--> statement-breakpoint
DROP VIEW IF EXISTS "project_summary_view";
--> statement-breakpoint
DROP TABLE IF EXISTS "pending_asks";
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "connections" (
  "id" text PRIMARY KEY,
  "kernel_id" text DEFAULT 'local' NOT NULL,
  "connection_id" text NOT NULL,
  "name" text NOT NULL,
  "driver" text NOT NULL,
  "ability_claim_json" text DEFAULT '[]' NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "status" text DEFAULT 'idle' NOT NULL,
  "tool_count" integer DEFAULT 0 NOT NULL,
  "error" text DEFAULT '' NOT NULL,
  "settings_json" text DEFAULT '{}' NOT NULL,
  "models_json" text DEFAULT '[]' NOT NULL,
  "model_capabilities_json" text DEFAULT '{}' NOT NULL,
  "models_error" text DEFAULT '' NOT NULL,
  "updated_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_connections_kernel" ON "connections" USING btree ("kernel_id","connection_id");
--> statement-breakpoint
ALTER TABLE "connections" REPLICA IDENTITY FULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pending_approvals" (
  "approval_id" text PRIMARY KEY,
  "kernel_id" text DEFAULT 'local' NOT NULL,
  "session_id" text NOT NULL REFERENCES "sessions"("session_id") ON DELETE cascade,
  "turn_id" text NOT NULL,
  "kind" text NOT NULL,
  "tool" text DEFAULT '' NOT NULL,
  "object" text NOT NULL,
  "summary" text NOT NULL,
  "detail" text DEFAULT '' NOT NULL,
  "verdict_json" text DEFAULT '{}' NOT NULL,
  "flags_json" text DEFAULT '[]' NOT NULL,
  "grant_options_json" text DEFAULT '[]' NOT NULL,
  "ack_options_json" text DEFAULT '[]' NOT NULL,
  "widen_path" text,
  "escalated_from_session_id" text,
  "created_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_pending_approvals_session" ON "pending_approvals" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_pending_approvals_kernel_session" ON "pending_approvals" USING btree ("kernel_id","session_id");
--> statement-breakpoint
ALTER TABLE "pending_approvals" REPLICA IDENTITY FULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "grants" (
  "id" text PRIMARY KEY,
  "kernel_id" text DEFAULT 'local' NOT NULL,
  "kind" text DEFAULT 'grant' NOT NULL,
  "scope" text NOT NULL,
  "scope_key" text DEFAULT '' NOT NULL,
  "session_id" text REFERENCES "sessions"("session_id") ON DELETE cascade,
  "subject_json" text NOT NULL,
  "label" text DEFAULT '' NOT NULL,
  "source" text DEFAULT 'prompt' NOT NULL,
  "created_at_ms" bigint NOT NULL,
  "expires_at_ms" bigint
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_grants_kernel_scope" ON "grants" USING btree ("kernel_id","scope","scope_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_grants_kernel_session" ON "grants" USING btree ("kernel_id","session_id");
--> statement-breakpoint
ALTER TABLE "grants" REPLICA IDENTITY FULL;
--> statement-breakpoint
CREATE OR REPLACE VIEW "active_sessions_view" AS
SELECT
  s.session_id,
  s.kernel_id,
  s.project_id,
  s.title,
  s.workspace_path,
  s.mode,
  s.permission_mode,
  s.running,
  s.head_turn_id,
  s.parent_session_id,
  s.parent_call_id,
  s.depth,
  s.revision,
  s.created_at_ms,
  s.last_active_at_ms,
  s.archived_at_ms,
  CAST(COALESCE(pa.pending_approval_count, 0) AS INTEGER) AS pending_approval_count
FROM sessions AS s
LEFT JOIN (
  SELECT session_id, COUNT(*) AS pending_approval_count
  FROM pending_approvals
  GROUP BY session_id
) AS pa ON pa.session_id = s.session_id
WHERE s.archived_at_ms IS NULL
  AND (s.running = TRUE OR COALESCE(pa.pending_approval_count, 0) > 0);
--> statement-breakpoint
CREATE OR REPLACE VIEW "project_summary_view" AS
SELECT
  p.project_id,
  p.kernel_id,
  p.title,
  p.kind,
  p.workspace_path,
  p.default_permission_mode,
  p.trusted,
  p.revision,
  p.updated_at_ms,
  CAST(COALESCE(sc.session_count, 0) AS INTEGER) AS session_count,
  CAST(COALESCE(sc.active_session_count, 0) AS INTEGER) AS active_session_count,
  sc.last_active_at_ms
FROM projects AS p
LEFT JOIN (
  SELECT
    s.kernel_id,
    s.project_id,
    COUNT(*) AS session_count,
    SUM(CASE WHEN s.archived_at_ms IS NULL AND (s.running = TRUE OR COALESCE(pa.pending_approval_count, 0) > 0) THEN 1 ELSE 0 END) AS active_session_count,
    MAX(s.last_active_at_ms) AS last_active_at_ms
  FROM sessions AS s
  LEFT JOIN (
    SELECT session_id, COUNT(*) AS pending_approval_count
    FROM pending_approvals
    GROUP BY session_id
  ) AS pa ON pa.session_id = s.session_id
  WHERE s.project_id <> ''
  GROUP BY s.kernel_id, s.project_id
) AS sc ON sc.kernel_id = p.kernel_id AND sc.project_id = p.project_id;
