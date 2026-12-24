import path from "node:path";

import { liveShapePkg, pglitePkg, postgresPkg, shapeSourcePkg } from "../lib/deps.mjs";
import { compareAgainstFloor, measureTimed, withTempDir } from "../lib/harness.mjs";

const { openPgliteDriver } = pglitePkg;
const { PostgresKvStore } = postgresPkg;
const { CommitDiffShapeSource } = shapeSourcePkg;
const { LiveShape, createLocalShapeTransport } = liveShapePkg;

export async function runLiveShapeFanoutBench() {
  return await withTempDir("harness-bench-s02-", async (dir) => {
    const counts = [1, 10, 50];
    const results = {};

    for (const subscribers of counts) {
      // --- Theoretical Floor: single update map + JSON stringify + N Map observers ---
      const floorSessions = new Map();
      const now0 = Date.now();
      for (let i = 0; i < 40; i++) {
        floorSessions.set(`s-${i}`, {
          sessionId: `s-${i}`,
          title: `Session ${i}`,
          running: false,
          lastActiveAtMs: now0 - i * 1000,
        });
      }
      const subscriberMaps = Array.from({ length: subscribers }, () => new Map(floorSessions));
      let floorStep = 0;
      const floorStats = await measureTimed({
        warmup: 10,
        iterations: 150,
        fn: () => {
          const step = floorStep++;
          const targetId = `s-${step % 25}`;
          const updated = {
            sessionId: targetId,
            title: `Updated ${step}`,
            running: step % 2 === 0,
            lastActiveAtMs: now0 + step * 10,
          };
          floorSessions.set(targetId, updated);
          const wireFrame = JSON.stringify({
            kind: "shape/delta",
            subscriptionId: "recent",
            offset: step,
            upserts: [updated],
            deletes: [],
          });
          const parsed = JSON.parse(wireFrame);
          for (let j = 0; j < subscribers; j++) {
            const map = subscriberMaps[j];
            for (const row of parsed.upserts) {
              map.set(row.sessionId, row);
            }
          }
        },
      });

      // --- Actual Stack: PostgresKvStore(PGlite) -> CommitDiffShapeSource -> N LiveShape observers ---
      const driver = openPgliteDriver(path.join(dir, `fanout-${subscribers}-pg`));
      const store = new PostgresKvStore(driver, { ownsDriver: true });
      await store.bootstrap();

      const baseMs = Date.now();
      const seedRows = [];
      const rowMap = new Map();
      for (let i = 0; i < 40; i++) {
        const row = {
          sessionId: `s-${i}`,
          kernelId: "local",
          title: `Session ${i}`,
          workspacePath: "/workspace/a",
          mode: "assistant",
          permissionMode: "manual",
          running: false,
          createdAtMs: baseMs - i * 1000,
          lastActiveAtMs: baseMs - i * 1000,
        };
        seedRows.push(row);
        rowMap.set(row.sessionId, row);
      }
      await store.setMany("sessions", seedRows);

      const hub = new CommitDiffShapeSource(store);
      const deliveredOffsets = new Array(subscribers).fill(0);
      const waiters = new Set();
      const notifyWaiters = () => {
        for (const w of [...waiters]) {
          if (deliveredOffsets.every((off) => off >= w.targetOffset)) {
            waiters.delete(w);
            w.resolve();
          }
        }
      };

      const shapes = [];
      for (let j = 0; j < subscribers; j++) {
        const transport = createLocalShapeTransport(hub, `client-${j}`);
        const shape = new LiveShape("recent_sessions", { limit: 25 }, "sessionId", undefined, transport, {
          onDelta(delta) {
            if (delta.offset > deliveredOffsets[j]) {
              deliveredOffsets[j] = delta.offset;
              notifyWaiters();
            }
          },
        });
        await shape.ready();
        shapes.push(shape);
      }

      const waitForOffset = (targetOffset) => {
        if (deliveredOffsets.every((off) => off >= targetOffset)) {
          return Promise.resolve();
        }
        return new Promise((resolve) => {
          waiters.add({ targetOffset, resolve });
        });
      };

      let actualStep = 0;
      const actualStats = await measureTimed({
        warmup: 10,
        iterations: 150,
        fn: async () => {
          const step = actualStep++;
          const targetId = `s-${step % 25}`;
          const updated = {
            ...rowMap.get(targetId),
            title: `Updated ${step}`,
            running: step % 2 === 0,
            lastActiveAtMs: baseMs + step * 10,
          };
          rowMap.set(targetId, updated);
          const diff = await store.set("sessions", updated);
          await waitForOffset(diff.offset);
        },
      });

      for (const s of shapes) s.dispose();
      hub.dispose();
      await store.close();

      results[`n_${subscribers}`] = {
        subscribers,
        floor: floorStats,
        actual: actualStats,
        ratio: compareAgainstFloor(floorStats, actualStats),
      };
    }

    return {
      suite: "02-live-shape-fanout",
      scenarios: results,
    };
  });
}
