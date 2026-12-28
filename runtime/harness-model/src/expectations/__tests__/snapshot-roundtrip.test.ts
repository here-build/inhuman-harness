import { DocumentContainer, model, state } from "@inhuman.tools/model";
import { describe, expect, it } from "vitest";

import {
  Job,
  type JobEffectOwner,
  type JobResolution,
  type UnknownOutcomeRecovery,
  WorkContainer,
  WorkExpectation,
} from "../shared/index.js";

@model("test:SnapshotJob")
class SnapshotJob extends Job<string, string> {
  override readonly owner: JobEffectOwner = "session-runtime";
  override readonly intent = "";
  override readonly checkpoint = "";
  override readonly dispatch = "";
  override readonly settlement = "";
  override readonly cancel = "";
  override readonly unknownRecovery: UnknownOutcomeRecovery = "resume-queued";
  override readonly unknownNote = "";
  override readonly intentRequired = false;

  @state accessor customPayload: string = "";

  override get result(): JobResolution<string, string> | null {
    if (this.endedAtMs == null) return null;
    return { status: "fulfilled", value: this.customPayload };
  }
}

@model("test:SnapshotExpectation")
class SnapshotExpectation extends WorkExpectation<{ value: string }, { note: string }> {
  @state accessor memo: string = "";

  override applySettlement(result: { value: string }): void {
    this.memo = result.value;
  }
}

@model("test:SnapshotRoot")
class SnapshotRoot extends WorkContainer {
  @state.childList accessor jobs: Job[] = [];
  @state.childList accessor expectations: WorkExpectation[] = [];

  get work(): readonly WorkContainer[] {
    return [...this.jobs, ...this.expectations];
  }
}

describe("DocumentContainer snapshot & hydration round-trip", () => {
  it("serializes complex Job and WorkExpectation graph and hydrates sibling refs and settlements identically", async () => {
    const root = new SnapshotRoot();
    const container = new DocumentContainer(root);

    const jobA = new SnapshotJob();
    jobA.customPayload = "payload-A";

    const jobB = new SnapshotJob();
    jobB.customPayload = "payload-B";
    jobB.after.push(jobA);

    const jobC = new SnapshotJob();
    jobC.customPayload = "payload-C";

    const jobD = new SnapshotJob();
    jobD.customPayload = "payload-D";
    jobD.after.push(jobB);

    jobC.registerJob(jobD);

    const exp1 = new SnapshotExpectation({ connectionId: "conn-1" });

    root.jobs.push(jobA, jobB, jobC);
    root.expectations.push(exp1);

    jobA.markStarted(1000);
    jobA.markComplete(1500);

    exp1.markStarted(1100);
    exp1.succeed("settled", "ok", JSON.stringify({ note: "report-1" }), { result: { value: "settled-val" } });

    expect(exp1.isDone).toBe(true);

    const snapshot = container.toSnapshot();
    const serializedJson = JSON.stringify(snapshot);
    const parsedSnapshot = JSON.parse(serializedJson);

    const hydratedContainer = DocumentContainer.fromSnapshot<SnapshotRoot>(parsedSnapshot);
    const hydratedRoot = hydratedContainer.root;

    const [hA, hB, hC] = hydratedRoot.jobs as [SnapshotJob, SnapshotJob, SnapshotJob];
    const [hExp1] = hydratedRoot.expectations as [SnapshotExpectation];
    const hD = hC?.children[0] as SnapshotJob | undefined;

    expect({
      rootIsSnapshotRoot: hydratedRoot instanceof SnapshotRoot,
      jobCount: hydratedRoot.jobs.length,
      expectationCount: hydratedRoot.expectations.length,
      uuids: {
        a: hA?.uuid,
        b: hB?.uuid,
        c: hC?.uuid,
        d: hD?.uuid,
        exp1: hExp1?.uuid,
      },
      hA: {
        completed: hA?.completed,
        startedAtMs: hA?.startedAtMs,
        endedAtMs: hA?.endedAtMs,
        durationMs: hA?.durationMs(),
        customPayload: hA?.customPayload,
      },
      hB: {
        afterCount: hB?.after.length,
        afterIsHA: hB?.after[0] === hA,
      },
      hC: {
        childCount: hC?.children.length,
      },
      hD: {
        customPayload: hD?.customPayload,
        parentIsHC: hD?.parent === hC,
        afterCount: hD?.after.length,
        afterIsHB: hD?.after[0] === hB,
      },
      hExp1: {
        outcome: hExp1?.outcome,
        endCause: hExp1?.endCause,
        endDetail: hExp1?.endDetail,
        memo: hExp1?.memo,
        report: hExp1?.report,
        isDone: hExp1?.isDone,
      },
    }).toEqual({
      rootIsSnapshotRoot: true,
      jobCount: 3,
      expectationCount: 1,
      uuids: {
        a: jobA.uuid,
        b: jobB.uuid,
        c: jobC.uuid,
        d: jobD.uuid,
        exp1: exp1.uuid,
      },
      hA: {
        completed: true,
        startedAtMs: 1000,
        endedAtMs: 1500,
        durationMs: 500,
        customPayload: "payload-A",
      },
      hB: {
        afterCount: 1,
        afterIsHA: true,
      },
      hC: {
        childCount: 1,
      },
      hD: {
        customPayload: "payload-D",
        parentIsHC: true,
        afterCount: 1,
        afterIsHB: true,
      },
      hExp1: {
        outcome: "successful",
        endCause: "settled",
        endDetail: "ok",
        memo: "settled-val",
        report: { note: "report-1" },
        isDone: true,
      },
    });

    expect(await Promise.all([hA, hExp1])).toEqual(["payload-A", "successful"]);

    hB.markComplete(2000);
    expect(hD?.after[0]?.completed).toBe(true);
  });
});
