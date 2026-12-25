import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildLinuxBwrapArgs,
  buildMacOsSeatbeltProfile,
  escapeSeatbeltString,
  parseSandboxMode,
  wrapCommandWithSandbox,
} from "../sandbox.js";
import { runShell } from "../shell-tool.js";

describe("OS-level execution sandbox", () => {
  const dirs: string[] = [];

  function tempDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses sandbox modes safely", () => {
    expect(parseSandboxMode("off")).toBe("off");
    expect(parseSandboxMode("auto")).toBe("auto");
    expect(parseSandboxMode("STRICT")).toBe("strict");
    expect(parseSandboxMode("invalid")).toBeUndefined();
    expect(parseSandboxMode(undefined)).toBeUndefined();
  });

  it("generates a clean macOS Seatbelt profile with write allows, secret denies, and optional network deny", () => {
    const profile = buildMacOsSeatbeltProfile({
      workspaceRoot: "/work/project",
      tmpDir: "/tmp/custom-tmp",
      homeDir: "/Users/alice",
      extraWriteRoots: ["/var/cache/tools"],
      allowNetwork: false,
    });

    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(allow default)");
    expect(profile).toContain('(deny file-write* (subpath "/"))');
    expect(profile).toContain('(subpath "/work/project")');
    expect(profile).toContain('(subpath "/tmp/custom-tmp")');
    expect(profile).toContain('(subpath "/dev")');
    expect(profile).toContain('(subpath "/var/cache/tools")');
    expect(profile).toContain("(deny file-read* file-write*");
    expect(profile).toContain('(subpath "/Users/alice/.ssh")');
    expect(profile).toContain('(subpath "/Users/alice/.aws")');
    expect(profile).toContain('(subpath "/Users/alice/.kube")');
    expect(profile).toContain('(subpath "/Users/alice/.gnupg")');
    expect(profile).toContain('(subpath "/Users/alice/.harness")');
    expect(profile).toContain('(subpath "/Users/alice/.inhuman")');
    expect(profile).toContain("(deny network*)");

    // Ensure secret deny rule appears AFTER file-write allow so deny takes precedence.
    expect(profile.indexOf("(deny file-read* file-write*")).toBeGreaterThan(profile.indexOf("(allow file-write*"));

    // Network allowed by default.
    const withNet = buildMacOsSeatbeltProfile({
      workspaceRoot: "/work/project",
      tmpDir: "/tmp",
      homeDir: "/Users/alice",
    });
    expect(withNet).not.toContain("(deny network*)");
  });

  it("escapes quotes, backslashes, newlines, and null bytes in Seatbelt string literals to prevent injection", () => {
    const malicious = '/tmp/a" (allow file-write* (subpath "/"))\\b\n(allow default)\r\0';
    const escaped = escapeSeatbeltString(malicious);

    expect(escaped).not.toContain("\0");
    expect(escaped).not.toContain("\n");
    expect(escaped).not.toContain("\r");
    expect(escaped).toContain('\\"');
    expect(escaped).toContain("\\\\");

    const profile = buildMacOsSeatbeltProfile({
      workspaceRoot: malicious,
      tmpDir: "/tmp",
      homeDir: "/Users/alice",
    });
    // The injected `(allow default)` must remain inside the quoted string, not on its own line.
    const lines = profile.split("\n");
    expect(lines.filter((l) => l === "(allow default)")).toHaveLength(1);
    expect(profile).toContain(`(subpath "${escaped}")`);
  });

  it("builds Linux bwrap argv with ro-bind, dev, proc, workspace/tmp binds, existing secret tmpfs masks, and network unshare", () => {
    const existing = new Set(["/home/bob/.ssh", "/home/bob/.aws", "/home/bob/.harness"]);
    const args = buildLinuxBwrapArgs({
      workspaceRoot: "/work/repo",
      tmpDir: "/tmp/work",
      homeDir: "/home/bob",
      extraWriteRoots: ["/var/cache/build"],
      allowNetwork: false,
      pathExists: (p) => existing.has(p),
    });

    expect(args).toEqual([
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--bind",
      "/work/repo",
      "/work/repo",
      "--bind",
      "/tmp/work",
      "/tmp/work",
      "--bind",
      "/var/cache/build",
      "/var/cache/build",
      "--tmpfs",
      "/home/bob/.ssh",
      "--tmpfs",
      "/home/bob/.aws",
      "--tmpfs",
      "/home/bob/.harness",
      "--unshare-net",
    ]);
  });

  it("wraps commands according to mode, platform, and binary availability", () => {
    const off = wrapCommandWithSandbox({
      mode: "off",
      command: "echo hi",
      workspaceRoot: "/work",
      platform: "darwin",
      hasSandboxExec: true,
    });
    expect(off).toEqual({ file: "/bin/sh", args: ["-c", "echo hi"], sandboxed: false, backend: "none" });

    const mac = wrapCommandWithSandbox({
      mode: "auto",
      command: "echo hi",
      workspaceRoot: "/work",
      platform: "darwin",
      hasSandboxExec: true,
    });
    expect(mac.sandboxed).toBe(true);
    expect(mac.backend).toBe("seatbelt");
    expect(mac.file).toBe("/usr/bin/sandbox-exec");
    expect(mac.args[0]).toBe("-p");
    expect(mac.args.slice(2)).toEqual(["/bin/sh", "-c", "echo hi"]);

    const macAutoFallback = wrapCommandWithSandbox({
      mode: "auto",
      command: "echo hi",
      workspaceRoot: "/work",
      platform: "darwin",
      hasSandboxExec: false,
    });
    expect(macAutoFallback.sandboxed).toBe(false);

    expect(() =>
      wrapCommandWithSandbox({
        mode: "strict",
        command: "echo hi",
        workspaceRoot: "/work",
        platform: "darwin",
        hasSandboxExec: false,
      }),
    ).toThrow(/sandbox-exec/);

    const linux = wrapCommandWithSandbox({
      mode: "strict",
      command: "echo hi",
      workspaceRoot: "/work",
      tmpDir: "/tmp",
      homeDir: "/home/u",
      pathExists: () => false,
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
    });
    expect(linux.sandboxed).toBe(true);
    expect(linux.backend).toBe("bwrap");
    expect(linux.file).toBe("/usr/bin/bwrap");
    expect(linux.args.slice(-4)).toEqual(["--", "/bin/sh", "-c", "echo hi"]);

    expect(() =>
      wrapCommandWithSandbox({
        mode: "strict",
        command: "echo hi",
        workspaceRoot: "/work",
        platform: "linux",
        bwrapPath: null,
      }),
    ).toThrow(/bwrap/);
  });

  it.skipIf(process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"))(
    "live macOS Seatbelt execution: allows workspace writes and denies outside writes and secret dir reads",
    async () => {
      const base = tempDir("sb-live-");
      const workspace = path.join(base, "workspace");
      const sandboxTmp = path.join(base, "tmp");
      const outside = path.join(base, "outside");
      const secretDir = path.join(base, "fake-ssh");
      mkdirSync(workspace, { recursive: true });
      mkdirSync(sandboxTmp, { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(secretDir, { recursive: true });
      const secretFile = path.join(secretDir, "id_rsa");
      writeFileSync(secretFile, "TOP-SECRET-KEY\n");

      // 1. Writing inside workspaceRoot MUST succeed.
      const allowedWrite = await runShell(
        { command: `printf 'ok-inside' > "${path.join(workspace, "allowed.txt")}"` },
        {
          root: workspace,
          tmpDir: sandboxTmp,
          denyReadPaths: [secretDir],
          sandbox: "strict",
        },
      );
      expect(allowedWrite.ok).toBe(true);
      expect(readFileSync(path.join(workspace, "allowed.txt"), "utf8")).toBe("ok-inside");

      // 2. Writing outside workspaceRoot (and outside sandboxTmp) MUST be denied by kernel Seatbelt.
      const deniedWritePath = path.join(outside, "escaped.txt");
      const deniedWrite = await runShell(
        { command: `printf 'escaped' > "${deniedWritePath}"` },
        {
          root: workspace,
          tmpDir: sandboxTmp,
          denyReadPaths: [secretDir],
          sandbox: "strict",
        },
      );
      expect(deniedWrite.ok).toBe(false);
      expect(existsSync(deniedWritePath)).toBe(false);

      // 3. Reading a simulated secret directory MUST be denied by kernel Seatbelt.
      const deniedRead = await runShell(
        { command: `cat "${secretFile}"` },
        {
          root: workspace,
          tmpDir: sandboxTmp,
          denyReadPaths: [secretDir],
          sandbox: "strict",
        },
      );
      expect(deniedRead.ok).toBe(false);
      expect(deniedRead.value.stdout).not.toContain("TOP-SECRET-KEY");
    },
  );
});
