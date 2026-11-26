DROP INDEX IF EXISTS "idx_projects_workspace";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_projects_kernel_workspace" ON "projects" USING btree ("kernel_id","workspace_path");
--> statement-breakpoint
CREATE OR REPLACE VIEW active_sessions_view AS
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
  CAST(COALESCE(pa.pending_ask_count, 0) AS INTEGER) AS pending_ask_count
FROM sessions AS s
LEFT JOIN (
  SELECT session_id, COUNT(*) AS pending_ask_count
  FROM pending_asks
  GROUP BY session_id
) AS pa ON pa.session_id = s.session_id
WHERE s.archived_at_ms IS NULL
  AND (s.running = TRUE OR COALESCE(pa.pending_ask_count, 0) > 0);
--> statement-breakpoint
CREATE OR REPLACE VIEW project_summary_view AS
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
    SUM(CASE WHEN s.archived_at_ms IS NULL AND (s.running = TRUE OR COALESCE(pa.pending_ask_count, 0) > 0) THEN 1 ELSE 0 END) AS active_session_count,
    MAX(s.last_active_at_ms) AS last_active_at_ms
  FROM sessions AS s
  LEFT JOIN (
    SELECT session_id, COUNT(*) AS pending_ask_count
    FROM pending_asks
    GROUP BY session_id
  ) AS pa ON pa.session_id = s.session_id
  WHERE s.project_id <> ''
  GROUP BY s.kernel_id, s.project_id
) AS sc ON sc.kernel_id = p.kernel_id AND sc.project_id = p.project_id;
