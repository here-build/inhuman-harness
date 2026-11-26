CREATE TABLE `kernel_state` (
	`id` text PRIMARY KEY DEFAULT 'local' NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`default_model` text DEFAULT '' NOT NULL,
	`permission_mode` text DEFAULT 'manual' NOT NULL,
	`enabled_plugins_json` text DEFAULT '[]' NOT NULL,
	`kvs_json` text DEFAULT '{}' NOT NULL,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_kernel_state_kernel` ON `kernel_state` (`kernel_id`);--> statement-breakpoint
CREATE TABLE `pending_asks` (
	`job_id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`session_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`kind` text NOT NULL,
	`object` text NOT NULL,
	`summary` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_pending_asks_session` ON `pending_asks` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_pending_asks_kernel_session` ON `pending_asks` (`kernel_id`,`session_id`);--> statement-breakpoint
CREATE TABLE `plugin_state_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`plugin` text NOT NULL,
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`namespace` text DEFAULT 'default' NOT NULL,
	`log_json` text DEFAULT '[]' NOT NULL,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_plugin_state_logs_kernel_scope` ON `plugin_state_logs` (`kernel_id`,`plugin`,`scope`,`scope_id`);--> statement-breakpoint
CREATE TABLE `projects` (
	`project_id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`kind` text DEFAULT 'local' NOT NULL,
	`workspace_path` text,
	`default_permission_mode` text DEFAULT 'manual' NOT NULL,
	`authorization_json` text DEFAULT '{}' NOT NULL,
	`kvs_json` text DEFAULT '{}' NOT NULL,
	`last_used_model_json` text DEFAULT '{}' NOT NULL,
	`enabled_plugins_json` text DEFAULT '[]' NOT NULL,
	`plugin_configs_json` text DEFAULT '{}' NOT NULL,
	`bots_roster_json` text DEFAULT '{}' NOT NULL,
	`trusted` integer DEFAULT false NOT NULL,
	`content_hash` text,
	`revision` integer DEFAULT 0 NOT NULL,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_projects_kernel` ON `projects` (`kernel_id`,`updated_at_ms`);--> statement-breakpoint
CREATE INDEX `idx_projects_workspace` ON `projects` (`kernel_id`,`workspace_path`);--> statement-breakpoint
CREATE TABLE `scm_resources` (
	`id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`source` text NOT NULL,
	`sha256` text NOT NULL,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_scm_resources_kernel_scope` ON `scm_resources` (`kernel_id`,`scope`,`scope_id`,`kind`);--> statement-breakpoint
CREATE TABLE `scope_nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`scope_id` text NOT NULL,
	`node_id` text NOT NULL,
	`tag` text NOT NULL,
	`is_root` integer DEFAULT false NOT NULL,
	`revision` integer NOT NULL,
	`row_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_scope_nodes_scope` ON `scope_nodes` (`scope_id`);--> statement-breakpoint
CREATE INDEX `idx_scope_nodes_kernel_scope` ON `scope_nodes` (`kernel_id`,`scope_id`);--> statement-breakpoint
CREATE TABLE `session_blobs` (
	`id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`session_id` text NOT NULL,
	`blob_id` text NOT NULL,
	`turn_id` text,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_session_blobs_session` ON `session_blobs` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_session_blobs_kernel_session` ON `session_blobs` (`kernel_id`,`session_id`);--> statement-breakpoint
CREATE INDEX `idx_session_blobs_blob_id` ON `session_blobs` (`blob_id`);--> statement-breakpoint
CREATE TABLE `session_effects` (
	`id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`session_id` text NOT NULL,
	`effect_key` text NOT NULL,
	`kind` text NOT NULL,
	`phase` text DEFAULT 'committed' NOT NULL,
	`input_hash` text NOT NULL,
	`outcome_json` text NOT NULL,
	`revision` integer NOT NULL,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_session_effects_session` ON `session_effects` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_session_effects_kernel_session` ON `session_effects` (`kernel_id`,`session_id`);--> statement-breakpoint
CREATE TABLE `session_nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`session_id` text NOT NULL,
	`node_id` text NOT NULL,
	`tag` text NOT NULL,
	`is_root` integer DEFAULT false NOT NULL,
	`revision` integer NOT NULL,
	`row_json` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_session_nodes_session` ON `session_nodes` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_session_nodes_kernel_session` ON `session_nodes` (`kernel_id`,`session_id`);--> statement-breakpoint
CREATE TABLE `session_turns` (
	`turn_id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`session_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`prompt` text NOT NULL,
	`status` text NOT NULL,
	`cancel_requested` integer DEFAULT false NOT NULL,
	`reducer_exited` integer DEFAULT false NOT NULL,
	`started_at_ms` integer NOT NULL,
	`ended_at_ms` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_session_turns_order` ON `session_turns` (`session_id`,`ordinal`);--> statement-breakpoint
CREATE INDEX `idx_session_turns_kernel_order` ON `session_turns` (`kernel_id`,`session_id`,`ordinal`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`kernel_id` text DEFAULT 'local' NOT NULL,
	`project_id` text DEFAULT '' NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`workspace_path` text DEFAULT '' NOT NULL,
	`mode` text DEFAULT 'assistant' NOT NULL,
	`permission_mode` text DEFAULT 'manual' NOT NULL,
	`running` integer DEFAULT false NOT NULL,
	`head_turn_id` text,
	`parent_session_id` text,
	`parent_call_id` text,
	`depth` integer DEFAULT 0 NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at_ms` integer NOT NULL,
	`last_active_at_ms` integer NOT NULL,
	`archived_at_ms` integer
);
--> statement-breakpoint
CREATE INDEX `idx_sessions_active_recent` ON `sessions` (`archived_at_ms`,`running`,`last_active_at_ms`);--> statement-breakpoint
CREATE INDEX `idx_sessions_kernel_active_recent` ON `sessions` (`kernel_id`,`archived_at_ms`,`running`,`last_active_at_ms`);--> statement-breakpoint
CREATE INDEX `idx_sessions_parent` ON `sessions` (`parent_session_id`,`parent_call_id`);--> statement-breakpoint
CREATE INDEX `idx_sessions_workspace` ON `sessions` (`workspace_path`,`last_active_at_ms`);--> statement-breakpoint
CREATE INDEX `idx_sessions_kernel_project` ON `sessions` (`kernel_id`,`project_id`,`last_active_at_ms`);