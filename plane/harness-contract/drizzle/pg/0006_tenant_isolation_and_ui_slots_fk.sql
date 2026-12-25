ALTER TABLE "kernel_state" DROP CONSTRAINT IF EXISTS "kernel_state_pkey";
--> statement-breakpoint
ALTER TABLE "kernel_state" ADD CONSTRAINT "kernel_state_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT IF EXISTS "projects_pkey";
--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_kernel_id_project_id_pk" PRIMARY KEY ("kernel_id", "project_id");
--> statement-breakpoint
ALTER TABLE "connections" DROP CONSTRAINT IF EXISTS "connections_pkey";
--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
ALTER TABLE "scope_nodes" DROP CONSTRAINT IF EXISTS "scope_nodes_pkey";
--> statement-breakpoint
ALTER TABLE "scope_nodes" ADD CONSTRAINT "scope_nodes_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
ALTER TABLE "sessions" DROP CONSTRAINT IF EXISTS "sessions_pkey" CASCADE;
--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_kernel_id_session_id_pk" PRIMARY KEY ("kernel_id", "session_id");
--> statement-breakpoint
ALTER TABLE "pending_approvals" DROP CONSTRAINT IF EXISTS "pending_approvals_pkey";
--> statement-breakpoint
ALTER TABLE "pending_approvals" ADD CONSTRAINT "pending_approvals_kernel_id_approval_id_pk" PRIMARY KEY ("kernel_id", "approval_id");
--> statement-breakpoint
ALTER TABLE "pending_approvals" ADD CONSTRAINT "pending_approvals_kernel_id_session_id_sessions_fk" FOREIGN KEY ("kernel_id", "session_id") REFERENCES "sessions"("kernel_id", "session_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "grants" DROP CONSTRAINT IF EXISTS "grants_pkey";
--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_kernel_id_session_id_sessions_fk" FOREIGN KEY ("kernel_id", "session_id") REFERENCES "sessions"("kernel_id", "session_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "session_turns" DROP CONSTRAINT IF EXISTS "session_turns_pkey";
--> statement-breakpoint
ALTER TABLE "session_turns" ADD CONSTRAINT "session_turns_kernel_id_turn_id_pk" PRIMARY KEY ("kernel_id", "turn_id");
--> statement-breakpoint
ALTER TABLE "session_turns" ADD CONSTRAINT "session_turns_kernel_id_session_id_sessions_fk" FOREIGN KEY ("kernel_id", "session_id") REFERENCES "sessions"("kernel_id", "session_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "session_nodes" DROP CONSTRAINT IF EXISTS "session_nodes_pkey";
--> statement-breakpoint
ALTER TABLE "session_nodes" ADD CONSTRAINT "session_nodes_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
ALTER TABLE "session_nodes" ADD CONSTRAINT "session_nodes_kernel_id_session_id_sessions_fk" FOREIGN KEY ("kernel_id", "session_id") REFERENCES "sessions"("kernel_id", "session_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "session_effects" DROP CONSTRAINT IF EXISTS "session_effects_pkey";
--> statement-breakpoint
ALTER TABLE "session_effects" ADD CONSTRAINT "session_effects_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
ALTER TABLE "session_effects" ADD CONSTRAINT "session_effects_kernel_id_session_id_sessions_fk" FOREIGN KEY ("kernel_id", "session_id") REFERENCES "sessions"("kernel_id", "session_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "session_blobs" DROP CONSTRAINT IF EXISTS "session_blobs_pkey";
--> statement-breakpoint
ALTER TABLE "session_blobs" ADD CONSTRAINT "session_blobs_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
ALTER TABLE "session_blobs" ADD CONSTRAINT "session_blobs_kernel_id_session_id_sessions_fk" FOREIGN KEY ("kernel_id", "session_id") REFERENCES "sessions"("kernel_id", "session_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "scm_resources" DROP CONSTRAINT IF EXISTS "scm_resources_pkey";
--> statement-breakpoint
ALTER TABLE "scm_resources" ADD CONSTRAINT "scm_resources_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
ALTER TABLE "plugin_state_logs" DROP CONSTRAINT IF EXISTS "plugin_state_logs_pkey";
--> statement-breakpoint
ALTER TABLE "plugin_state_logs" ADD CONSTRAINT "plugin_state_logs_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
DELETE FROM "ui_slots" AS u
WHERE NOT EXISTS (
  SELECT 1 FROM "sessions" AS s
  WHERE s."kernel_id" = u."kernel_id" AND s."session_id" = u."session_id"
);
--> statement-breakpoint
ALTER TABLE "ui_slots" DROP CONSTRAINT IF EXISTS "ui_slots_pkey";
--> statement-breakpoint
ALTER TABLE "ui_slots" ADD CONSTRAINT "ui_slots_kernel_id_id_pk" PRIMARY KEY ("kernel_id", "id");
--> statement-breakpoint
ALTER TABLE "ui_slots" ADD CONSTRAINT "ui_slots_kernel_id_session_id_sessions_fk" FOREIGN KEY ("kernel_id", "session_id") REFERENCES "sessions"("kernel_id", "session_id") ON DELETE cascade ON UPDATE no action;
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
  SELECT kernel_id, session_id, COUNT(*) AS pending_approval_count
  FROM pending_approvals
  GROUP BY kernel_id, session_id
) AS pa ON pa.kernel_id = s.kernel_id AND pa.session_id = s.session_id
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
    SELECT kernel_id, session_id, COUNT(*) AS pending_approval_count
    FROM pending_approvals
    GROUP BY kernel_id, session_id
  ) AS pa ON pa.kernel_id = s.kernel_id AND pa.session_id = s.session_id
  WHERE s.project_id <> ''
  GROUP BY s.kernel_id, s.project_id
) AS sc ON sc.kernel_id = p.kernel_id AND sc.project_id = p.project_id;
