ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "pending_approval_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_sessions_kernel_is_active" ON "sessions" USING btree ("kernel_id","is_active","last_active_at_ms");
--> statement-breakpoint
UPDATE "sessions" AS s
SET "pending_approval_count" = COALESCE((
  SELECT count(*)::integer
  FROM "pending_approvals" AS pa
  WHERE pa."kernel_id" = s."kernel_id" AND pa."session_id" = s."session_id"
), 0);
--> statement-breakpoint
UPDATE "sessions"
SET "is_active" = ("archived_at_ms" IS NULL AND ("running" OR "pending_approval_count" > 0));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "harness_sync_session_is_active"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW."is_active" := (NEW."archived_at_ms" IS NULL) AND (NEW."running" OR NEW."pending_approval_count" > 0);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_sessions_sync_is_active" ON "sessions";
--> statement-breakpoint
CREATE TRIGGER "trg_sessions_sync_is_active"
BEFORE INSERT OR UPDATE OF "archived_at_ms", "running", "pending_approval_count"
ON "sessions"
FOR EACH ROW
EXECUTE FUNCTION "harness_sync_session_is_active"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "harness_sync_session_pending_approval_count"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (OLD."kernel_id" IS DISTINCT FROM NEW."kernel_id" OR OLD."session_id" IS DISTINCT FROM NEW."session_id")) THEN
    EXECUTE format(
      'UPDATE %I."sessions" SET "pending_approval_count" = (SELECT count(*)::integer FROM %I."pending_approvals" WHERE "kernel_id" = $1 AND "session_id" = $2) WHERE "kernel_id" = $1 AND "session_id" = $2',
      TG_TABLE_SCHEMA,
      TG_TABLE_SCHEMA
    ) USING OLD."kernel_id", OLD."session_id";
  END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND (OLD."kernel_id" IS DISTINCT FROM NEW."kernel_id" OR OLD."session_id" IS DISTINCT FROM NEW."session_id")) THEN
    EXECUTE format(
      'UPDATE %I."sessions" SET "pending_approval_count" = (SELECT count(*)::integer FROM %I."pending_approvals" WHERE "kernel_id" = $1 AND "session_id" = $2) WHERE "kernel_id" = $1 AND "session_id" = $2',
      TG_TABLE_SCHEMA,
      TG_TABLE_SCHEMA
    ) USING NEW."kernel_id", NEW."session_id";
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_pending_approvals_sync_session_count" ON "pending_approvals";
--> statement-breakpoint
CREATE TRIGGER "trg_pending_approvals_sync_session_count"
AFTER INSERT OR DELETE OR UPDATE OF "kernel_id", "session_id"
ON "pending_approvals"
FOR EACH ROW
EXECUTE FUNCTION "harness_sync_session_pending_approval_count"();
