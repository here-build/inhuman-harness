import path from "node:path";

import { documentKvPkg, pglitePkg, postgresPkg } from "../lib/deps.mjs";
import { compareAgainstFloor, flatTextOfBytes, measureTimed, round2, withTempDir } from "../lib/harness.mjs";
import { BenchToolCallNode, createBenchSessionContainer } from "../lib/models.mjs";

const { commitSessionNodesInBatch } = documentKvPkg;
const { openPgliteDriver } = pglitePkg;
const { PostgresKvStore } = postgresPkg;

function buildBatchNodeInsertSql(rowCount) {
  const tuples = new Array(rowCount);
  for (let i = 0; i < rowCount; i++) {
    const base = i * 8;
    tuples[i] = `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`;
  }
  return `INSERT INTO session_nodes (id, kernel_id, session_id, node_id, tag, is_root, revision, row_json)
    VALUES ${tuples.join(", ")}
    ON CONFLICT(id) DO UPDATE SET
      tag = excluded.tag,
      is_root = excluded.is_root,
      revision = excluded.revision,
      row_json = excluded.row_json`;
}

export async function runStorageFlushBench() {
  return await withTempDir("harness-bench-s01-", async (dir) => {
    const initialTurns = 50;
    const callsPerTurn = 3; // 1 root + 50 turns + 150 calls = 201 nodes (~350-450 KB)

    // Prebuild immutable delta payload once for Initial Commit comparison
    const seedContainer = createBenchSessionContainer({
      sessionId: "seed",
      turnCount: initialTurns,
      callsPerTurn,
    });
    const seedDelta = seedContainer.takeNodeDelta();
    const rawPreSerializedRows = seedDelta.upserts.map((r) => ({
      id: `["s","${r.uuid}"]`,
      kernelId: "local",
      sessionId: "s",
      nodeId: r.uuid,
      tag: r.tag,
      isRoot: r.uuid === seedDelta.rootId,
      revision: seedDelta.revision,
      rowJson: JSON.stringify(r),
    }));
    const payloadBytes = rawPreSerializedRows.reduce((sum, r) => sum + Buffer.byteLength(r.rowJson), 0);
    seedContainer.destroy();

    // --- Part A: Initial Session Commit (201 nodes) ---
    let floorInitialIdx = 0;
    const floorDriver = openPgliteDriver(path.join(dir, "floor-init-pg"));
    const floorBootStore = new PostgresKvStore(floorDriver);
    await floorBootStore.bootstrap();
    await floorBootStore.close();

    const rawFloorPg = floorDriver.client;
    const batchNodeInsertSql = buildBatchNodeInsertSql(rawPreSerializedRows.length);
    const floorInitial = await measureTimed({
      warmup: 3,
      iterations: 20,
      fn: async () => {
        const sid = `f-${floorInitialIdx++}`;
        const now = Date.now();
        const params = new Array(rawPreSerializedRows.length * 8);
        for (let i = 0; i < rawPreSerializedRows.length; i++) {
          const r = rawPreSerializedRows[i];
          const base = i * 8;
          params[base] = `["${sid}","${r.nodeId}"]`;
          params[base + 1] = r.kernelId;
          params[base + 2] = sid;
          params[base + 3] = r.nodeId;
          params[base + 4] = r.tag;
          params[base + 5] = r.isRoot;
          params[base + 6] = r.revision;
          params[base + 7] = r.rowJson;
        }
        await rawFloorPg.transaction(async (tx) => {
          await tx.query(
            `INSERT INTO sessions (session_id, kernel_id, title, workspace_path, mode, permission_mode, running, revision, created_at_ms, last_active_at_ms)
             VALUES ($1, 'local', $2, '', 'assistant', 'manual', true, 1, $3, $4)`,
            [sid, "Floor Bench", now, now],
          );
          await tx.query(batchNodeInsertSql, params);
        });
      },
    });
    await floorDriver.close();

    let actualInitialIdx = 0;
    const actualInitDriver = openPgliteDriver(path.join(dir, "actual-init-pg"));
    const actualInitStore = new PostgresKvStore(actualInitDriver, { ownsDriver: true });
    await actualInitStore.bootstrap();
    const actualInitial = await measureTimed({
      warmup: 3,
      iterations: 20,
      fn: async () => {
        const sid = `a-${actualInitialIdx++}`;
        const container = createBenchSessionContainer({
          sessionId: sid,
          turnCount: initialTurns,
          callsPerTurn,
        });
        const delta = container.takeNodeDelta();
        const now = Date.now();
        await actualInitStore.batch((tx) => {
          tx.set("sessions", {
            sessionId: sid,
            kernelId: "local",
            title: "Actual Bench",
            workspacePath: "",
            mode: "assistant",
            permissionMode: "manual",
            running: true,
            revision: delta.revision,
            createdAtMs: now,
            lastActiveAtMs: now,
          });
          commitSessionNodesInBatch(tx, sid, delta);
        });
        container.destroy();
      },
    });
    await actualInitStore.close();

    // --- Part B: Incremental Active-Turn Flush (O(delta) on 100-turn seeded session) ---
    const incIterations = 100;
    const floorIncDriver = openPgliteDriver(path.join(dir, "floor-inc-pg"));
    const floorSeedStore = new PostgresKvStore(floorIncDriver);
    await floorSeedStore.bootstrap();
    const baseSess = createBenchSessionContainer({
      sessionId: "inc-floor",
      turnCount: 100,
      callsPerTurn: 3,
    });
    const floorSeedDelta = baseSess.takeNodeDelta();
    const nowFloorSeed = Date.now();
    await floorSeedStore.batch((tx) => {
      tx.set("sessions", {
        sessionId: "inc-floor",
        kernelId: "local",
        title: "Floor Inc",
        workspacePath: "",
        mode: "assistant",
        permissionMode: "manual",
        running: true,
        revision: 1,
        createdAtMs: nowFloorSeed,
        lastActiveAtMs: nowFloorSeed,
      });
      commitSessionNodesInBatch(tx, "inc-floor", floorSeedDelta);
    });
    const incSampleTurn = baseSess.root.turns.at(-1);
    const incTurnUuid = incSampleTurn.uuid;
    const incTurnRowJson = JSON.stringify({
      uuid: incTurnUuid,
      tag: "bench:session:turn",
      columns: {},
      state: {
        ordinal: incSampleTurn.ordinal,
        prompt: incSampleTurn.prompt,
        status: "running",
        responseText: incSampleTurn.responseText + flatTextOfBytes(256, "chunk"),
        responseThought: incSampleTurn.responseThought,
      },
      refs: {},
      refLists: {},
      children: {},
      childLists: { calls: [] },
      childRecords: {},
    });
    baseSess.destroy();
    await floorSeedStore.close();

    const rawIncPg = floorIncDriver.client;
    const incUpsertSql = buildBatchNodeInsertSql(2);
    const incPayloads = Array.from({ length: incIterations + 15 }, (_, i) => ({
      turnJson: incTurnRowJson,
      callId: `call-${i}`,
      callJson: JSON.stringify({
        uuid: `call-${i}`,
        tag: "bench:session:tool-call",
        columns: {},
        state: { toolName: "read_file", status: "completed", outcomeText: `chunk-${i}` },
        refs: {},
        refLists: {},
        children: {},
        childLists: {},
        childRecords: {},
      }),
    }));

    let incFloorStep = 0;
    const floorIncremental = await measureTimed({
      warmup: 10,
      iterations: incIterations,
      fn: async () => {
        const p = incPayloads[incFloorStep++];
        const rev = incFloorStep + 1;
        const now = Date.now();
        await rawIncPg.transaction(async (tx) => {
          await tx.query(
            `UPDATE sessions SET revision = $1, last_active_at_ms = $2 WHERE session_id = 'inc-floor'`,
            [rev, now],
          );
          await tx.query(incUpsertSql, [
            `["inc-floor","${incTurnUuid}"]`,
            "local",
            "inc-floor",
            incTurnUuid,
            "bench:session:turn",
            false,
            rev,
            p.turnJson,
            `["inc-floor","${p.callId}"]`,
            "local",
            "inc-floor",
            p.callId,
            "bench:session:tool-call",
            false,
            rev,
            p.callJson,
          ]);
        });
      },
    });
    await floorIncDriver.close();

    const actualIncDriver = openPgliteDriver(path.join(dir, "actual-inc-pg"));
    const actualIncStore = new PostgresKvStore(actualIncDriver, { ownsDriver: true });
    await actualIncStore.bootstrap();
    const liveContainer = createBenchSessionContainer({
      sessionId: "inc-actual",
      turnCount: 100,
      callsPerTurn: 3,
    });
    const nowActualSeed = Date.now();
    const incSessionRow = {
      sessionId: "inc-actual",
      kernelId: "local",
      title: "Actual Inc",
      workspacePath: "",
      mode: "assistant",
      permissionMode: "manual",
      running: true,
      revision: 1,
      createdAtMs: nowActualSeed,
      lastActiveAtMs: nowActualSeed,
    };
    const actualSeedDelta = liveContainer.takeNodeDelta();
    await actualIncStore.batch((tx) => {
      tx.set("sessions", incSessionRow);
      commitSessionNodesInBatch(tx, "inc-actual", actualSeedDelta);
    });
    const lastTurn = liveContainer.root.turns.at(-1);

    let incActualStep = 0;
    const actualIncremental = await measureTimed({
      warmup: 10,
      iterations: incIterations,
      fn: async () => {
        const step = incActualStep++;
        liveContainer.transact(() => {
          liveContainer.revision += 1;
          lastTurn.responseText = `Turn chunk ${step}: ${flatTextOfBytes(256, `delta-${step}`)}`;
          lastTurn.calls.push(
            new BenchToolCallNode({
              toolName: "read_file",
              status: "completed",
              argsJson: `{"path":"f-${step}.ts"}`,
              outcomeText: `outcome-${step}`,
              revision: liveContainer.revision,
            }),
          );
        });
        const delta = liveContainer.takeNodeDelta();
        await actualIncStore.batch((tx) => {
          tx.set("sessions", {
            ...incSessionRow,
            revision: delta.revision,
            lastActiveAtMs: Date.now(),
          });
          commitSessionNodesInBatch(tx, "inc-actual", delta);
        });
      },
    });
    liveContainer.destroy();
    await actualIncStore.close();

    return {
      suite: "01-storage-flush",
      initialCommit: {
        nodesCount: rawPreSerializedRows.length,
        payloadKb: round2(payloadBytes / 1024),
        floor: floorInitial,
        actual: actualInitial,
        ratio: compareAgainstFloor(floorInitial, actualInitial),
      },
      incrementalTurnFlush: {
        seededTurns: 100,
        floor: floorIncremental,
        actual: actualIncremental,
        ratio: compareAgainstFloor(floorIncremental, actualIncremental),
      },
    };
  });
}
