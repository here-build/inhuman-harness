import { calibratedServerFromCatalogFile } from "./catalog-core.js";
import { HARNESS_TOOLKIT_CATALOG } from "./shipped-catalog.js";
import type { CalibratedServer } from "./types.js";

/** Dist toolkit derived from the generated catalog snapshot (canonical specs live in `@inhuman.tools/harness`). */
export const TOOLKIT: CalibratedServer = calibratedServerFromCatalogFile(HARNESS_TOOLKIT_CATALOG);
