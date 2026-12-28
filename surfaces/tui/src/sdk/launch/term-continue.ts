/**
 * Tab→session cookie stored locally in `<kernelRoot>/term-continue.json` (`0o600`).
 * `scope !== ""` is not a continue target (workers). Zero daemon RPC.
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import type { SessionRoot } from "@inhuman.tools/harness-model";

import { termContinuePath } from "@inhuman.tools/harness-commons/paths";
import { termSessionKey, type EnvBag } from "./term-session-key.js";

const fileQueues = new Map<string, Promise<void>>();

function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = resolve(filePath);
  const previous = fileQueues.get(lockKey) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  const cleanup = next.then(
    () => undefined,
    () => undefined,
  );
  fileQueues.set(lockKey, cleanup);
  void cleanup.finally(() => {
    if (fileQueues.get(lockKey) === cleanup) {
      fileQueues.delete(lockKey);
    }
  });
  return next;
}

function parseTermContinueJson(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return out;
  }
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (key === "" || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (typeof value !== "string" || value === "") continue;
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

async function readTermContinueFile(filePath: string): Promise<{ exists: boolean; map: Record<string, string> }> {
  try {
    const raw = await readFile(filePath, "utf8");
    return { exists: true, map: parseTermContinueJson(raw) };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return { exists: false, map: {} };
    }
    return { exists: false, map: {} };
  }
}

async function writeTermContinueAtomic(filePath: string, data: Record<string, string>): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.term-continue.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export function termContinuePayload(
  env: EnvBag,
  session: Pick<SessionRoot, "sessionId" | "agent">,
): { key: string; sessionId: string } | null {
  const key = termSessionKey(env);
  if (key == null || session.agent.spec.recipeScope !== "") return null;
  return { key, sessionId: session.sessionId };
}

export async function readTermContinue(kernelRoot: string): Promise<Record<string, string>> {
  const filePath = termContinuePath(kernelRoot);
  return await withFileLock(filePath, async () => {
    const { map } = await readTermContinueFile(filePath);
    return map;
  });
}

export async function stampTermContinue(
  kernelRoot: string,
  env: EnvBag,
  session: Pick<SessionRoot, "sessionId" | "agent">,
): Promise<void> {
  const payload = termContinuePayload(env, session);
  if (payload == null) return;
  const filePath = termContinuePath(kernelRoot);
  await withFileLock(filePath, async () => {
    const { exists, map } = await readTermContinueFile(filePath);
    if (exists && map[payload.key] === payload.sessionId) return;
    const next: Record<string, string> = { ...map };
    Object.defineProperty(next, payload.key, {
      value: payload.sessionId,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    await writeTermContinueAtomic(filePath, next);
  });
}

export async function clearTermContinue(kernelRoot: string, key: string): Promise<void> {
  if (key === "") return;
  const filePath = termContinuePath(kernelRoot);
  await withFileLock(filePath, async () => {
    const { exists, map } = await readTermContinueFile(filePath);
    if (!exists || !Object.hasOwn(map, key)) return;
    const next: Record<string, string> = {};
    for (const [entryKey, sessionId] of Object.entries(map)) {
      if (entryKey !== key) {
        Object.defineProperty(next, entryKey, {
          value: sessionId,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    await writeTermContinueAtomic(filePath, next);
  });
}
