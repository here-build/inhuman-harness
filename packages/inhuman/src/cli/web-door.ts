import { fileURLToPath } from "node:url";

import { realProbe, startDoorProcess, writeDoorRecord, type DoorProbe, type DoorRecord } from "@inhuman.tools/harness";

export { realProbe, writeDoorRecord, type DoorProbe, type DoorRecord };

/** Spawn `inhuman web-door` detached and wait until it has recorded itself and answers. */
export function startDoor(kernel: string, port: number): Promise<DoorRecord> {
  const entry = fileURLToPath(new URL("../bin.js", import.meta.url));
  return startDoorProcess(entry, kernel, port);
}

export {
  clearDoorRecord,
  DOOR_PROBE_MS,
  DOOR_MISSES_TO_LEAVE,
  doorRecordPath,
  doorLogPath,
  parseDoorRecord,
  liveDoor,
  readDoorRecord,
  pidAlive,
} from "@inhuman.tools/harness";
