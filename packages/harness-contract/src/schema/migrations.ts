import { fileURLToPath } from "node:url";

/** Directory containing versioned PostgreSQL Drizzle SQL migrations (`drizzle/pg`). */
export const HARNESS_PG_MIGRATIONS_DIR = fileURLToPath(new URL("../../drizzle/pg", import.meta.url));

/** Directory containing versioned SQLite Drizzle SQL migrations (`drizzle/sqlite`). */
export const HARNESS_SQLITE_MIGRATIONS_DIR = fileURLToPath(new URL("../../drizzle/sqlite", import.meta.url));
