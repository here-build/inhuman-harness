import { Shape, ShapeStream } from "@electric-sql/client";
import type { LiveShape } from "@inhuman.tools/scope-plane";

/**
 * Bind an `@electric-sql/client` `Shape` (built over `ShapeStream`) directly to a `LiveShape`
 * (e.g. `session_nodes` with `WHERE session_id = $1` or `scope_nodes` with `WHERE scope_id = $1`).
 */
export function subscribeElectricLiveShape<TRow extends Record<string, unknown>, TModel = TRow>(
  shape: LiveShape<string, TRow, TModel>,
  options: ConstructorParameters<typeof ShapeStream<TRow>>[0],
): () => void {
  const abortController = new AbortController();
  const stream = new ShapeStream<TRow>({
    ...options,
    signal: abortController.signal,
    onError: (err) => {
      shape.reportError(err);
      return options.onError?.(err);
    },
  });
  const electricShape = new Shape<TRow>(stream);
  let offset = 0;
  let initialized = false;
  let prevByKey = new Map<string, TRow>();

  const unsub = electricShape.subscribe(({ value }) => {
    if (!initialized) {
      initialized = true;
      prevByKey = new Map(value);
      shape.applyFrame({
        kind: "shape/delta",
        subscriptionId: shape.subscriptionId,
        offset: ++offset,
        upserts: [...value.values()],
        deletes: [],
        reset: true,
      });
      return;
    }

    const deletes: string[] = [];
    for (const [electricKey, prevRow] of prevByKey) {
      if (!value.has(electricKey)) {
        const resolved = shape.rowKey(prevRow);
        if (resolved !== "") {
          deletes.push(resolved);
        } else {
          const slashIdx = electricKey.lastIndexOf("/");
          const seg = slashIdx !== -1 ? electricKey.slice(slashIdx + 1) : electricKey;
          deletes.push(seg.replaceAll(/^"+|"+$/g, ""));
        }
      }
    }

    const upserts: TRow[] = [];
    for (const [electricKey, row] of value) {
      if (prevByKey.get(electricKey) !== row) {
        upserts.push(row);
      }
    }

    prevByKey = new Map(value);
    if (upserts.length === 0 && deletes.length === 0) {
      return;
    }

    shape.applyFrame({
      kind: "shape/delta",
      subscriptionId: shape.subscriptionId,
      offset: ++offset,
      upserts,
      deletes,
    });
  });

  return () => {
    unsub();
    electricShape.unsubscribeAll();
    abortController.abort();
  };
}

export {
  compileElectricLaneQuery,
  ElectricShapeSource,
  type ElectricLaneOrderBy,
  type ElectricLaneQuerySpec,
  type ElectricShapeMessage,
  type ElectricShapeSourceOptions,
  type ElectricShapeStreamFactory,
  type ElectricShapeStreamLike,
} from "./shape-source.js";
