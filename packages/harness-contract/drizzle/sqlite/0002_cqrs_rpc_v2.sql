ALTER TABLE `kernel_state` ADD COLUMN `remote_status_json` text DEFAULT '{}' NOT NULL;
--> statement-breakpoint
ALTER TABLE `kernel_state` ADD COLUMN `policy_warnings_json` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `projects` ADD COLUMN `repo_authorization_json` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `projects` ADD COLUMN `policy_warnings_json` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
DROP VIEW IF EXISTS `active_sessions_view`;
--> statement-breakpoint
DROP VIEW IF EXISTS `project_summary_view`;
--> statement-breakpoint
DROP TABLE IF EXISTS `pending_asks`;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `connections` (
  `id` TEXT PRIMARY KEY,
  `kernel_id` TEXT NOT NULL DEFAULT 'local',
  `connection_id` TEXT NOT NULL,
  `name` TEXT NOT NULL,
  `driver` TEXT NOT NULL,
  `ability_claim_json` TEXT NOT NULL DEFAULT '[]',
  `enabled` INTEGER NOT NULL DEFAULT 1,
  `status` TEXT NOT NULL DEFAULT 'idle',
  `tool_count` INTEGER NOT NULL DEFAULT 0,
  `error` TEXT NOT NULL DEFAULT '',
  `settings_json` TEXT NOT NULL DEFAULT '{}',
  `models_json` TEXT NOT NULL DEFAULT '[]',
  `model_capabilities_json` TEXT NOT NULL DEFAULT '{}',
  `models_error` TEXT NOT NULL DEFAULT '',
  `updated_at_ms` INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_connections_kernel` ON `connections` (`kernel_id`, `connection_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pending_approvals` (
  `approval_id` TEXT PRIMARY KEY,
  `kernel_id` TEXT NOT NULL DEFAULT 'local',
  `session_id` TEXT NOT NULL REFERENCES `sessions`(`session_id`) ON DELETE CASCADE,
  `turn_id` TEXT NOT NULL,
  `kind` TEXT NOT NULL,
  `tool` TEXT NOT NULL DEFAULT '',
  `object` TEXT NOT NULL,
  `summary` TEXT NOT NULL,
  `detail` TEXT NOT NULL DEFAULT '',
  `verdict_json` TEXT NOT NULL DEFAULT '{}',
  `flags_json` TEXT NOT NULL DEFAULT '[]',
  `grant_options_json` TEXT NOT NULL DEFAULT '[]',
  `ack_options_json` TEXT NOT NULL DEFAULT '[]',
  `widen_path` TEXT,
  `escalated_from_session_id` TEXT,
  `created_at_ms` INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_pending_approvals_session` ON `pending_approvals` (`session_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_pending_approvals_kernel_session` ON `pending_approvals` (`kernel_id`, `session_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `grants` (
  `id` TEXT PRIMARY KEY,
  `kernel_id` TEXT NOT NULL DEFAULT 'local',
  `kind` TEXT NOT NULL DEFAULT 'grant',
  `scope` TEXT NOT NULL,
  `scope_key` TEXT NOT NULL DEFAULT '',
  `session_id` TEXT REFERENCES `sessions`(`session_id`) ON DELETE CASCADE,
  `subject_json` TEXT NOT NULL,
  `label` TEXT NOT NULL DEFAULT '',
  `source` TEXT NOT NULL DEFAULT 'prompt',
  `created_at_ms` INTEGER NOT NULL,
  `expires_at_ms` INTEGER
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_grants_kernel_scope` ON `grants` (`kernel_id`, `scope`, `scope_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_grants_kernel_session` ON `grants` (`kernel_id`, `session_id`);
--> statement-breakpoint
CREATE VIEW IF NOT EXISTS `active_sessions_view` AS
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
  AND (s.running = 1 OR COALESCE(pa.pending_approval_count, 0) > 0);
--> statement-breakpoint
CREATE VIEW IF NOT EXISTS `project_summary_view` AS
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
    SUM(CASE WHEN s.archived_at_ms IS NULL AND (s.running = 1 OR COALESCE(pa.pending_approval_count, 0) > 0) THEN 1 ELSE 0 END) AS active_session_count,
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
