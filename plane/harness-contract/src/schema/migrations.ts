import { fileURLToPath } from "node:url";

/** Directory containing versioned PostgreSQL Drizzle SQL migrations (`drizzle/pg`). */
export const HARNESS_PG_MIGRATIONS_DIR = fileURLToPath(new URL("../../drizzle/pg", import.meta.url));
