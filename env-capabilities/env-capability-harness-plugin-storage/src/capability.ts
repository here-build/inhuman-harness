/**
 * Arrival `EnvCapability` (`harness/plugin-storage`).
 *
 * Exposes contextual KV storage (`storage/session/*`, `storage/project/*`, `storage/global/*`)
 * and cited hybrid memory (`storage/memory/*`) over a host-sealed `HarnessPluginStoragePort`.
 * Accepts either Arrival `config.pluginStorage` or a host-bound instance minted via
 * `createHarnessPluginStorageCapability(boundContext)` while honoring `readonly` / `writable`
 * from the active `scheme_repl` run context.
 */
import { EnvCapability, isSchemeValue, toJS, type SchemeValue } from "@here.build/arrival";
import { ASymbol } from "@here.build/arrival/reflect-internals";
import { z } from "zod";

import {
  codeAnchorSchema,
  episodeRowSchema,
  memoryCommitRowSchema,
  memoryNoteRowSchema,
  noteKindSchema,
  noteLinkSchema,
  notePrioritySchema,
  refKey,
  sourceRefSchema,
  sourceSliceSchema,
  type AnchorFreshnessProbe,
  type CreateNoteInput,
  type EmbedDocumentsHook,
  type EmbedQueryHook,
  type HarnessPluginStoragePort,
  type MemoryCommitInput,
  type MemoryCommitRow,
  type StorageScope,
  type UpdateNoteInput,
} from "./types.js";

export const HARNESS_PLUGIN_STORAGE_CAPABILITY_NAME = "harness/plugin-storage" as const;

export type PluginStorageSource =
  HarnessPluginStoragePort | (() => Promise<HarnessPluginStoragePort> | HarnessPluginStoragePort);

export interface PluginStorageRuntimeBindings {
  readonly pluginStorage: PluginStorageSource;
  readonly embedQuery?: EmbedQueryHook;
  readonly embedDocuments?: EmbedDocumentsHook;
  readonly freshnessProbe?: AnchorFreshnessProbe;
  readonly enrichAnchors?: (
    anchors: readonly NonNullable<CreateNoteInput["anchors"]>[number][],
  ) => CreateNoteInput["anchors"];
  readonly onMemoryCommitted?: (input: {
    readonly commit: MemoryCommitRow;
    readonly notes: readonly CreateNoteInput[];
  }) => Promise<void> | void;
  readonly readonly?: boolean;
}

type ResolvedPluginStorageRuntimeBindings = Omit<PluginStorageRuntimeBindings, "pluginStorage"> & {
  readonly pluginStorage: HarnessPluginStoragePort;
};

type SelfContext = {
  readonly configuration: {
    readonly pluginStorage?: PluginStorageSource;
    readonly embedQuery?: EmbedQueryHook;
    readonly embedDocuments?: EmbedDocumentsHook;
    readonly freshnessProbe?: AnchorFreshnessProbe;
    readonly enrichAnchors?: PluginStorageRuntimeBindings["enrichAnchors"];
    readonly onMemoryCommitted?: PluginStorageRuntimeBindings["onMemoryCommitted"];
    readonly readonly?: boolean;
    readonly writable?: boolean;
    readonly host?: { readonly readonly?: boolean };
  };
};

function isStoragePort(value: unknown): value is HarnessPluginStoragePort {
  return (
    typeof value === "object" &&
    value !== null &&
    "readScoped" in value &&
    typeof (value as HarnessPluginStoragePort).readScoped === "function" &&
    "commitMemory" in value &&
    typeof (value as HarnessPluginStoragePort).commitMemory === "function"
  );
}

function isToJsConvertible(value: unknown): value is SchemeValue {
  return isSchemeValue(value) && "arrival/toJS" in value;
}

function unwrapJs(value: unknown): unknown {
  return isToJsConvertible(value) ? toJS(value) : value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof ASymbol);
}

function parseKwargsRecord(verb: string, rest: readonly unknown[]): Record<string, unknown> {
  if (rest.length === 0) return {};
  if (rest.length === 1 && !(rest[0] instanceof ASymbol)) {
    const first = unwrapJs(rest[0]);
    if (isPlainRecord(first)) {
      return { ...first };
    }
  }
  if (rest.length % 2 !== 0) {
    throw new Error(`${verb}: dangling keyword argument ${String(rest.at(-1))}`);
  }
  const out: Record<string, unknown> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const rawKey = rest[i];
    const keyStr =
      rawKey instanceof ASymbol ? String(rawKey) : typeof rawKey === "string" && rawKey.startsWith(":") ? rawKey : null;
    if (!keyStr?.startsWith(":")) {
      throw new Error(`${verb}: expected keyword argument (:key value), got ${String(rawKey)}`);
    }
    const field = keyStr.slice(1);
    if (Object.hasOwn(out, field)) {
      throw new Error(`${verb}: duplicate keyword :${field}`);
    }
    out[field] = unwrapJs(rest[i + 1]);
  }
  return out;
}

const tocArgsSchema = z.object({
  limit: z.number().int().positive().max(200).optional(),
});

const findArgsSchema = z.object({
  query: z.string().default(""),
  kinds: z.array(noteKindSchema).optional(),
  paths: z.array(z.string()).optional(),
  limit: z.number().int().positive().max(50).default(10),
  tokenCeiling: z.number().int().positive().max(8000).optional(),
});

const readArgsSchema = z.object({
  episodeId: z.string().optional(),
  noteId: z.string().optional(),
  toc: z.boolean().optional(),
  limit: z.number().int().positive().max(200).optional(),
  verifyAnchorPath: z.string().optional(),
  verifySymbol: z.string().optional(),
});

const createNoteArgSchema = z.object({
  id: z.string().optional(),
  slug: z.string().optional(),
  kind: noteKindSchema.default("fact"),
  priority: notePrioritySchema.default("medium"),
  summary: z.string(),
  body: z.string(),
  anchors: z.array(codeAnchorSchema).default([]),
  citations: z.array(sourceRefSchema).default([]),
  links: z.array(noteLinkSchema).default([]),
  tags: z.array(z.string()).default([]),
  confidence: z.number().optional(),
  validAt: z.number().optional(),
  invalidAt: z
    .number()
    .nullish()
    .transform((v) => v ?? null),
  supersedesId: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

const updateNoteArgSchema = z.object({
  noteId: z.string(),
  expectedRevision: z.number().int().positive(),
  slug: z.string().optional(),
  kind: noteKindSchema.optional(),
  priority: notePrioritySchema.optional(),
  summary: z.string().optional(),
  body: z.string().optional(),
  anchors: z.array(codeAnchorSchema).optional(),
  citations: z.array(sourceRefSchema).optional(),
  links: z.array(noteLinkSchema).optional(),
  tags: z.array(z.string()).optional(),
  confidence: z.number().optional(),
  validAt: z.number().optional(),
  invalidAt: z
    .number()
    .nullish()
    .transform((v) => (v === undefined ? undefined : v)),
});

const episodeArgSchema = z.object({
  id: z.string().optional(),
  requestId: z.string().optional(),
  workspaceId: z.string().optional(),
  callerSessionId: z.string().nullable().optional(),
  originTurnId: z.string().nullable().optional(),
  headCommit: z.string().nullable().optional(),
  sourceDigest: z.string(),
  slices: z.array(sourceSliceSchema),
});

const legacyFactArgSchema = z.object({
  body: z.string(),
  validAt: z.number().optional(),
  invalidAt: z
    .number()
    .nullish()
    .transform((v) => v ?? null),
  supersedesId: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  confidence: z.number().optional(),
  citations: z.array(sourceRefSchema),
  tags: z.array(z.string()).default([]),
});

const candidateBodySchema = z.object({
  episode: episodeArgSchema.nullish().transform((v) => v ?? null),
  notes: z.array(createNoteArgSchema).optional(),
  updates: z.array(updateNoteArgSchema).optional(),
  facts: z.array(legacyFactArgSchema).default([]),
  emptyReason: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

const commitArgsSchema = z.object({
  requestId: z.string().min(1),
  inputDigest: z.string().min(1),
  contributionRevision: z.string().optional(),
  candidate: candidateBodySchema.optional(),
  episode: episodeArgSchema.nullish().transform((v) => v ?? undefined),
  notes: z.array(createNoteArgSchema).optional(),
  updates: z.array(updateNoteArgSchema).optional(),
  facts: z.array(legacyFactArgSchema).optional(),
  emptyReason: z
    .string()
    .nullish()
    .transform((v) => (v === undefined ? undefined : v)),
});

function deriveSummary(body: string): string {
  const firstLine = body.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine.length <= 140) return firstLine || "Memory note";
  return `${firstLine.slice(0, 137)}...`;
}

export async function executeMemoryFindPack(
  bindings: PluginStorageRuntimeBindings,
  rawArgs: unknown,
): Promise<{
  readonly snapshotRevision: number;
  readonly tokenCount: number;
  readonly items: ReadonlyArray<Record<string, unknown>>;
}> {
  const storage =
    typeof bindings.pluginStorage === "function" ? await bindings.pluginStorage() : bindings.pluginStorage;
  const input = findArgsSchema.parse(rawArgs ?? {});
  let queryVector: readonly number[] | null = null;
  let modelId: string | null = null;
  if (bindings.embedQuery !== undefined && input.query.trim() !== "") {
    try {
      const embedded = await bindings.embedQuery(input.query);
      if (embedded !== null && embedded.vector.length > 0) {
        queryVector = embedded.vector;
        modelId = embedded.modelId;
      }
    } catch {
      /* degrade gracefully to exact + subword lexical FTS */
    }
  }
  const pack = await storage.findMemory({
    query: input.query,
    queryVector,
    modelId,
    kinds: input.kinds,
    paths: input.paths,
    limit: input.limit,
    tokenCeiling: input.tokenCeiling,
    freshnessProbe: bindings.freshnessProbe,
  });
  return {
    snapshotRevision: pack.snapshotRevision,
    tokenCount: pack.tokenCount,
    items: pack.items.map((card) => ({
      factId: card.noteId,
      noteId: card.noteId,
      slug: card.slug,
      kind: card.kind,
      priority: card.priority,
      summary: card.summary,
      episodeId: card.episodeId ?? "",
      snippet: card.snippet,
      score: card.score,
      revision: card.revision,
      validAt: card.validAt,
      invalidAt: card.invalidAt,
      anchors: card.anchors,
      freshness: card.freshness,
      driftedPaths: card.driftedPaths,
      citations: card.citations,
    })),
  };
}

export async function executeMemoryCommit(
  bindings: PluginStorageRuntimeBindings,
  rawArgs: unknown,
): Promise<MemoryCommitRow> {
  const storage =
    typeof bindings.pluginStorage === "function" ? await bindings.pluginStorage() : bindings.pluginStorage;
  const parsed = commitArgsSchema.parse(rawArgs);
  const episode = parsed.candidate?.episode ?? parsed.episode ?? null;
  const rawNotes = parsed.candidate?.notes ?? parsed.notes ?? [];
  const rawUpdates = parsed.candidate?.updates ?? parsed.updates ?? [];
  const rawFacts = parsed.candidate?.facts ?? parsed.facts ?? [];
  const emptyReason = parsed.candidate?.emptyReason ?? parsed.emptyReason ?? null;

  const sliceRefSet = new Set((episode?.slices ?? []).map((slice) => refKey(slice.ref)));
  const notes: CreateNoteInput[] = [];
  for (const note of rawNotes) {
    if (
      sliceRefSet.size > 0 &&
      note.citations.length > 0 &&
      !note.citations.every((ref) => sliceRefSet.has(refKey(ref)))
    ) {
      continue;
    }
    const enrichedAnchors =
      bindings.enrichAnchors !== undefined && note.anchors.length > 0
        ? bindings.enrichAnchors(note.anchors)
        : note.anchors;
    notes.push({
      id: note.id,
      slug: note.slug,
      kind: note.kind,
      priority: note.priority,
      summary: note.summary,
      body: note.body,
      anchors: enrichedAnchors,
      citations: note.citations,
      links: note.links,
      tags: note.tags,
      confidence: note.confidence,
      validAt: note.validAt,
      invalidAt: note.invalidAt,
      supersedesId: note.supersedesId,
    });
  }

  for (const fact of rawFacts) {
    if (fact.body.trim() === "" || fact.citations.length === 0) continue;
    if (sliceRefSet.size > 0 && !fact.citations.every((ref) => sliceRefSet.has(refKey(ref)))) {
      continue;
    }
    notes.push({
      kind: "fact",
      priority: "medium",
      summary: deriveSummary(fact.body),
      body: fact.body.trim(),
      citations: fact.citations,
      tags: fact.tags,
      confidence: fact.confidence,
      validAt: fact.validAt,
      invalidAt: fact.invalidAt,
      supersedesId: fact.supersedesId,
    });
  }

  const updates: UpdateNoteInput[] = rawUpdates.map((upd) => ({ ...upd }));
  const commitInput: MemoryCommitInput = {
    requestId: parsed.requestId,
    inputDigest: parsed.inputDigest,
    contributionRevision: parsed.contributionRevision ?? "plugin-storage-v1",
    episode,
    notes,
    updates,
    emptyReason,
  };
  const committed = await storage.commitMemory(commitInput);

  if (committed.kind === "retained" && committed.factIds.length > 0 && bindings.embedDocuments !== undefined) {
    try {
      const loaded = (await Promise.all(committed.factIds.map((id) => storage.readMemoryNote(id)))).filter(
        (n) => n !== null,
      );
      if (loaded.length > 0) {
        const embedded = await bindings.embedDocuments(loaded.map((n) => `${n.summary}\n${n.body}`));
        if (embedded !== null && embedded.vectors.length === loaded.length) {
          await storage.upsertEmbeddings(
            loaded.map((n, idx) => ({
              noteId: n.id,
              modelId: embedded.modelId,
              vector: embedded.vectors[idx]!,
            })),
          );
        }
      }
    } catch {
      /* lexical index remains authoritative if background embedding provider is unreachable */
    }
  }

  if (committed.kind === "retained" && bindings.onMemoryCommitted !== undefined) {
    await bindings.onMemoryCommitted({ commit: committed, notes });
  }

  return memoryCommitRowSchema.parse(committed);
}

function definePluginStorageCapability(bound?: PluginStorageRuntimeBindings) {
  const resolveBindings = async (self: SelfContext): Promise<ResolvedPluginStorageRuntimeBindings> => {
    const rawSource = bound?.pluginStorage ?? self.configuration.pluginStorage;
    if (rawSource === undefined) {
      throw new Error("harness/plugin-storage: pluginStorage port is not configured in this environment");
    }
    const port = typeof rawSource === "function" ? await rawSource() : rawSource;
    const readonly =
      bound?.readonly === true ||
      self.configuration.readonly === true ||
      self.configuration.writable === false ||
      self.configuration.host?.readonly === true;
    return {
      pluginStorage: port,
      embedQuery: bound?.embedQuery ?? self.configuration.embedQuery,
      embedDocuments: bound?.embedDocuments ?? self.configuration.embedDocuments,
      freshnessProbe: bound?.freshnessProbe ?? self.configuration.freshnessProbe,
      enrichAnchors: bound?.enrichAnchors ?? self.configuration.enrichAnchors,
      onMemoryCommitted: bound?.onMemoryCommitted ?? self.configuration.onMemoryCommitted,
      readonly,
    };
  };

  const assertWritable = (verb: string, bindings: ResolvedPluginStorageRuntimeBindings): void => {
    if (bindings.readonly === true) {
      throw new Error(`${verb}: storage mutation is forbidden in readonly mode`);
    }
  };

  const makeScopedVerbs = (
    scope: StorageScope,
    symbol: Parameters<NonNullable<Parameters<typeof EnvCapability.define>[1]["symbols"]>>[0],
    sz: Parameters<NonNullable<Parameters<typeof EnvCapability.define>[1]["symbols"]>>[1],
  ) => ({
    [`storage/${scope}/read`]:
      symbol.rosetta`storage/${scope}/read: read a JSON value by key from ${scope} storage (#f or fallback if absent)`(
        { input: [sz.string, sz.dynamic.optional()], output: [sz.dynamic] },
        async function (key: string, fallback?: unknown) {
          const { pluginStorage } = await resolveBindings(this as SelfContext);
          const val = await pluginStorage.readScoped(scope, key);
          if (val === undefined) {
            return fallback !== undefined ? unwrapJs(fallback) : false;
          }
          return val;
        },
      ),
    [`storage/${scope}/write`]:
      symbol.rosetta`storage/${scope}/write: write a JSON value under key in ${scope} storage`(
        { input: [sz.string, sz.dynamic], output: [sz.dynamic] },
        async function (key: string, value: unknown) {
          const bindings = await resolveBindings(this as SelfContext);
          assertWritable(`storage/${scope}/write`, bindings);
          return await bindings.pluginStorage.writeScoped(scope, key, unwrapJs(value));
        },
      ),
    [`storage/${scope}/delete`]: symbol.rosetta`storage/${scope}/delete: delete key from ${scope} storage`(
      { input: [sz.string], output: [sz.boolean] },
      async function (key: string) {
        const bindings = await resolveBindings(this as SelfContext);
        assertWritable(`storage/${scope}/delete`, bindings);
        return await bindings.pluginStorage.deleteScoped(scope, key);
      },
    ),
    [`storage/${scope}/list`]:
      symbol.rosetta`storage/${scope}/list: list keys in ${scope} storage matching optional prefix`(
        { input: [sz.string.optional()], output: [sz.dynamic] },
        async function (prefix?: string) {
          const { pluginStorage } = await resolveBindings(this as SelfContext);
          return [...(await pluginStorage.listScopedKeys(scope, prefix ?? ""))];
        },
      ),
  });

  return EnvCapability.define(HARNESS_PLUGIN_STORAGE_CAPABILITY_NAME, {
    configuration: {
      pluginStorage: z
        .custom<PluginStorageSource>((v) => v === undefined || typeof v === "function" || isStoragePort(v))
        .optional(),
      embedQuery: z.custom<EmbedQueryHook>((v) => v === undefined || typeof v === "function").optional(),
      embedDocuments: z.custom<EmbedDocumentsHook>((v) => v === undefined || typeof v === "function").optional(),
      freshnessProbe: z.custom<AnchorFreshnessProbe>((v) => v === undefined || typeof v === "function").optional(),
      enrichAnchors: z
        .custom<PluginStorageRuntimeBindings["enrichAnchors"]>((v) => v === undefined || typeof v === "function")
        .optional(),
      onMemoryCommitted: z
        .custom<PluginStorageRuntimeBindings["onMemoryCommitted"]>((v) => v === undefined || typeof v === "function")
        .optional(),
      readonly: z.boolean().optional(),
      writable: z.boolean().optional(),
      host: z.custom<{ readonly readonly?: boolean }>(() => true).optional(),
    },
    symbols: (symbol, sz) => ({
      ...makeScopedVerbs("session", symbol, sz),
      ...makeScopedVerbs("project", symbol, sz),
      ...makeScopedVerbs("global", symbol, sz),

      "storage/memory/toc": symbol.rosetta`storage/memory/toc: list active cited memory notes table of contents`(
        { input: [], inputRest: sz.dynamic, output: [sz.dynamic] },
        async function (...rest: unknown[]) {
          const { pluginStorage } = await resolveBindings(this as SelfContext);
          const args = tocArgsSchema.parse(parseKwargsRecord("storage/memory/toc", rest));
          return await pluginStorage.tocMemory(args);
        },
      ),

      "storage/memory/find":
        symbol.rosetta`storage/memory/find: hybrid lexical + vector + 1-hop graph search over cited memory`(
          { input: [], inputRest: sz.dynamic, output: [sz.dynamic] },
          async function (...rest: unknown[]) {
            const bindings = await resolveBindings(this as SelfContext);
            const single = rest.length === 1 && !(rest[0] instanceof ASymbol) ? unwrapJs(rest[0]) : undefined;
            const raw = typeof single === "string" ? { query: single } : parseKwargsRecord("storage/memory/find", rest);
            return await executeMemoryFindPack(bindings, raw);
          },
        ),

      "storage/memory/read":
        symbol.rosetta`storage/memory/read: read a memory note (:noteId), episode (:episodeId), toc (:toc #t), or verify workspace anchor (:verifyAnchorPath)`(
          { input: [], inputRest: sz.dynamic, output: [sz.dynamic] },
          async function (...rest: unknown[]) {
            const bindings = await resolveBindings(this as SelfContext);
            const input = readArgsSchema.parse(parseKwargsRecord("storage/memory/read", rest));
            if (input.toc === true) {
              return await bindings.pluginStorage.tocMemory({ limit: input.limit });
            }
            if (input.verifyAnchorPath !== undefined && input.verifyAnchorPath.trim() !== "") {
              if (bindings.pluginStorage.verifyAnchor === undefined) {
                return {
                  exists: false,
                  freshness: "unverified" as const,
                  headCommit: null,
                  blobSha: null,
                  snippet: "",
                };
              }
              return await bindings.pluginStorage.verifyAnchor(input.verifyAnchorPath.trim(), input.verifySymbol);
            }
            if (input.noteId !== undefined && input.noteId.trim() !== "") {
              const note = await bindings.pluginStorage.readMemoryNote(input.noteId.trim(), {
                freshnessProbe: bindings.freshnessProbe,
              });
              return note === null ? false : memoryNoteRowSchema.parse(note);
            }
            if (input.episodeId !== undefined && input.episodeId.trim() !== "") {
              const ep = await bindings.pluginStorage.readMemoryEpisode(input.episodeId.trim());
              return ep === null ? false : episodeRowSchema.parse(ep);
            }
            throw new Error("storage/memory/read requires :noteId, :episodeId, :toc #t, or :verifyAnchorPath");
          },
        ),

      "storage/memory/commit":
        symbol.rosetta`storage/memory/commit: atomically commit cited episode slices and memory notes/updates`(
          { input: [], inputRest: sz.dynamic, output: [sz.dynamic] },
          async function (...rest: unknown[]) {
            const bindings = await resolveBindings(this as SelfContext);
            assertWritable("storage/memory/commit", bindings);
            const raw = parseKwargsRecord("storage/memory/commit", rest);
            return await executeMemoryCommit(bindings, raw);
          },
        ),

      "storage/memory/read-commit":
        symbol.rosetta`storage/memory/read-commit: read commit receipt by requestId (#f if absent)`(
          { input: [], inputRest: sz.dynamic, output: [sz.dynamic] },
          async function (...rest: unknown[]) {
            const { pluginStorage } = await resolveBindings(this as SelfContext);
            const single = rest.length === 1 && !(rest[0] instanceof ASymbol) ? unwrapJs(rest[0]) : undefined;
            const requestId =
              typeof single === "string"
                ? single.trim()
                : z
                    .object({ requestId: z.string().min(1) })
                    .parse(parseKwargsRecord("storage/memory/read-commit", rest)).requestId;
            const row = await pluginStorage.readMemoryCommit(requestId);
            return row === null ? false : memoryCommitRowSchema.parse(row);
          },
        ),
    }),
  });
}

export const harnessPluginStorageCapability = definePluginStorageCapability();

export function createHarnessPluginStorageCapability(bindings: PluginStorageRuntimeBindings) {
  return definePluginStorageCapability(bindings);
}
