import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { PiCtx, PiHost, ToolCall } from "@inhuman.tools/policy-pi";
import { afterEach, describe, expect, it } from "vitest";

import { register, secretFile } from "../index.js";

describe("pi-jev-auto-mode", () => {
  const temps: string[] = [];

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  function ctx(cwd: string, ui: PiCtx["ui"], hasUI = true): PiCtx {
    return { hasUI, cwd, isProjectTrusted: () => true, ui };
  }

  async function seated(options: { env?: NodeJS.ProcessEnv; program?: string } = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), "policy-pi-jev-"));
    temps.push(dir);
    const cwd = path.join(dir, "project");
    const notes: string[] = [];
    const draft = { key: "secret-key" as string | undefined };
    const handlers: {
      tool?: (event: ToolCall, ctx: PiCtx) => Promise<{ block: true; reason: string } | undefined>;
      start?: (event: unknown, ctx: PiCtx) => void;
      command?: (args: string, ctx: PiCtx) => Promise<void>;
    } = {};
    const ui: PiCtx["ui"] = {
      notify(message) {
        notes.push(message);
      },
      input: async () => draft.key,
      editor: async () => '"allow"',
    };
    const pi: PiHost = {
      on(event, handler) {
        if (event === "tool_call") {
          // @ts-expect-error overload joins both handlers; this branch is tool_call
          handlers.tool = handler;
        } else {
          // @ts-expect-error overload joins both handlers; this branch is session_start
          handlers.start = handler;
        }
      },
      registerCommand(_name, command) {
        handlers.command = command.handler;
      },
    };
    register(pi, {
      agentDir: path.join(dir, "agent"),
      cwd,
      env: options.env ?? {},
      ...(options.program === undefined ? {} : { program: options.program }),
    });
    if (handlers.tool === undefined || handlers.start === undefined || handlers.command === undefined) {
      throw new Error("policy-pi-jev did not register");
    }
    return { dir, cwd, tool: handlers.tool, start: handlers.start, command: handlers.command, notes, ui, draft };
  }

  it("manages login (0600), program edit, logout, empty login, headless logout, and unknown command", async () => {
    const call = { toolName: "bash", input: { command: "rm -rf /tmp/x" } };

    const s1 = await seated();
    const h1 = ctx(s1.cwd, s1.ui);
    await s1.command("login", h1);
    const mode = (await stat(secretFile(path.join(s1.dir, "agent")))).mode & 0o777;
    await s1.command("program edit", h1);
    const allowedAfterEdit = await s1.tool(call, h1);
    await s1.command("status", h1);
    const statusAfterLogin = s1.notes.at(-1);

    await s1.command("logout", h1);
    const blockedAfterLogout = await s1.tool(call, h1);
    await s1.command("status", h1);
    await expect(stat(secretFile(path.join(s1.dir, "agent")))).rejects.toMatchObject({ code: "ENOENT" });

    const s2 = await seated();
    s2.draft.key = "  ";
    await s2.command("login", ctx(s2.cwd, s2.ui));
    await expect(stat(secretFile(path.join(s2.dir, "agent")))).rejects.toMatchObject({ code: "ENOENT" });

    const s3 = await seated();
    await s3.command("login", ctx(s3.cwd, s3.ui));
    await s3.command("logout", ctx(s3.cwd, s3.ui, false));
    await expect(stat(secretFile(path.join(s3.dir, "agent")))).rejects.toMatchObject({ code: "ENOENT" });

    const s4 = await seated();
    await s4.command("nope", ctx(s4.cwd, s4.ui));

    expect({
      mode,
      allowedAfterEdit,
      statusHasFile: statusAfterLogin?.includes("typesafe key from file"),
      blockedAfterLogout,
      statusAfterLogout: s1.notes.at(-1),
      emptyLoginNotes: s2.notes,
      headlessLogoutNotes: s3.notes,
      usageNotes: s4.notes,
    }).toEqual({
      mode: 0o600,
      allowedAfterEdit: undefined,
      statusHasFile: true,
      blockedAfterLogout: { block: true, reason: "not authorized" },
      statusAfterLogout: "no typesafe key; user program; gate on",
      emptyLoginNotes: ["no key stored"],
      headlessLogoutNotes: ["typesafe key stored"],
      usageNotes: ["usage: status | login | logout | program edit|clear"],
    });
  });

  it("enforces env key isolation and session_start warnings", async () => {
    const call = { toolName: "bash", input: { command: "rm -rf /tmp/x" } };
    const sTypesafe = await seated({ env: { TYPESAFE_API_KEY: "typesafe-env" }, program: '"allow"' });
    const sJev = await seated({ env: { JEV_API_KEY: "jev-env" }, program: '"allow"' });
    const sSage = await seated({ env: { SAGE_API_KEY: "sage-env" }, program: '"allow"' });
    const sNone = await seated();

    sNone.start(undefined, ctx(sNone.cwd, sNone.ui));
    sTypesafe.start(undefined, ctx(sTypesafe.cwd, sTypesafe.ui));
    sSage.start(undefined, ctx(sSage.cwd, sSage.ui));

    expect({
      typesafeCall: await sTypesafe.tool(call, ctx(sTypesafe.cwd, sTypesafe.ui)),
      jevCall: await sJev.tool(call, ctx(sJev.cwd, sJev.ui)),
      sageCall: await sSage.tool(call, ctx(sSage.cwd, sSage.ui)),
      warnNone: sNone.notes,
      warnTypesafe: sTypesafe.notes,
      warnSage: sSage.notes,
    }).toEqual({
      typesafeCall: undefined,
      jevCall: undefined,
      sageCall: { block: true, reason: "not authorized" },
      warnNone: ["policy-pi has no decision key; judged calls block"],
      warnTypesafe: [],
      warnSage: ["policy-pi has no decision key; judged calls block"],
    });
  });
});
