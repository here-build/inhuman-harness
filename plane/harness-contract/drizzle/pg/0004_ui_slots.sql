CREATE TABLE IF NOT EXISTS "ui_slots" (
  "id" text PRIMARY KEY,
  "kernel_id" text DEFAULT 'local' NOT NULL,
  "session_id" text NOT NULL,
  "slot_id" text NOT NULL,
  "owner_id" text NOT NULL,
  "revision" integer DEFAULT 0 NOT NULL,
  "node_json" text NOT NULL,
  "updated_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ui_slots_kernel_session" ON "ui_slots" USING btree ("kernel_id","session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ui_slots_session_slot" ON "ui_slots" USING btree ("session_id","slot_id");
--> statement-breakpoint
ALTER TABLE "ui_slots" REPLICA IDENTITY FULL;
