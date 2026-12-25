ALTER TABLE "kernel_state" ADD COLUMN IF NOT EXISTS "projection_json" text DEFAULT '{}' NOT NULL;
