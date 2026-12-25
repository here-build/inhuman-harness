import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "vitest";

import { KernelStateStore } from "../state-store.js";
import { hostPropose, StateDirectory } from "../state.js";
import { Dict, toJS, type ReducerDecl } from "../behavior-session.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const REDUCER = {} as ReducerDecl;

test("project and global logs outlive the directory; private ones do not", () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-state-"));
  temps.push(root);
  const store = () =>
    new KernelStateStore(
      () => root,
      () => undefined,
    );
  const first = new StateDirectory(store());
  const project = first.ownerId("memo", "project", "/work", "state");
  const pocket = first.ownerId("memo", "private", "s1", "pocket");
  hostPropose(first, first.open(project, "project", "abi", REDUCER, new Map()), new Dict({ type: "put", n: 1 }));
  hostPropose(first, first.open(pocket, "private", "abi", REDUCER, new Map()), new Dict({ type: "put" }));

  const second = new StateDirectory(store());
  expect({
    files: readdirSync(join(root, "plugin-state")).length,
    project: second.open(project, "project", "abi", REDUCER, new Map()).log.map((action) => toJS(action)),
    pocket: second.open(pocket, "private", "abi", REDUCER, new Map()).log,
  }).toEqual({ files: 1, project: [{ type: "put", n: 1 }], pocket: [] });
});

test("KernelStateStore.load fails closed on corrupted JSON or non-array log (#17)", () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-state-bad-"));
  temps.push(root);
  const store = new KernelStateStore(
    () => root,
    () => undefined,
  );
  const owner = { plugin: "memo", scope: "global" as const, scopeId: "kernel", namespace: "state" };
  store.save(owner, [new Dict({ type: "ok" })]);
  const [file] = readdirSync(join(root, "plugin-state"));
  const filePath = join(root, "plugin-state", file!);

  writeFileSync(filePath, "{broken json");
  expect(store.load(owner)).toBeUndefined();

  writeFileSync(filePath, JSON.stringify({ log: { not: "an-array" } }));
  expect(store.load(owner)).toBeUndefined();
});
