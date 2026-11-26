import { execFile, spawn } from "node:child_process";

import { DisposableClass } from "@inhuman.tools/harness-commons";

export type DirectoryPicker = (signal?: AbortSignal) => Promise<string | null>;

const PROMPT = "Select a project folder";
const READY_MARKER = "__HARNESS_PICKER_READY__\n";

const DARWIN_JXA_SCRIPT = [
  'ObjC.import("AppKit");',
  'ObjC.import("Foundation");',
  'ObjC.import("stdlib");',
  "const app = $.NSApplication.sharedApplication;",
  "app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);",
  "const panel = $.NSOpenPanel.openPanel;",
  `panel.title = ${JSON.stringify(PROMPT)};`,
  `panel.message = ${JSON.stringify(PROMPT)};`,
  'panel.prompt = "Select";',
  "panel.canChooseFiles = false;",
  "panel.canChooseDirectories = true;",
  "panel.canCreateDirectories = true;",
  "panel.allowsMultipleSelection = false;",
  `$.NSFileHandle.fileHandleWithStandardOutput.writeData($(${JSON.stringify(READY_MARKER)}).dataUsingEncoding($.NSUTF8StringEncoding));`,
  "const trigger = $.NSFileHandle.fileHandleWithStandardInput.availableData;",
  "const cmd = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(trigger, $.NSUTF8StringEncoding));",
  "if (!cmd || cmd.length === 0) $.exit(0);",
  "app.activateIgnoringOtherApps(true);",
  'panel.runModal === $.NSModalResponseOK ? ObjC.unwrap(panel.URL.path) : "";',
].join(" ");

type CommandResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly enoent: boolean;
};

type WarmDarwinPicker = {
  readonly isAlive: () => boolean;
  readonly trigger: (signal?: AbortSignal) => Promise<CommandResult | null>;
  readonly dispose: () => void;
};

function stripReadyMarker(raw: string): string {
  const index = raw.indexOf(READY_MARKER);
  return index === -1 ? raw : raw.slice(index + READY_MARKER.length);
}

function spawnDarwinPicker(onClear?: (handle: WarmDarwinPicker) => void): WarmDarwinPicker {
  const child = spawn("osascript", ["-l", "JavaScript", "-e", DARWIN_JXA_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.unref();

  let stdout = "";
  let stderr = "";
  let exited = false;
  let claimed = false;
  let enoent = false;

  let resolveReady!: (ready: boolean) => void;
  const ready = new Promise<boolean>((resolve) => {
    resolveReady = resolve;
  });

  const done = new Promise<CommandResult>((resolve) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.includes(READY_MARKER)) resolveReady(true);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      exited = true;
      if (error.code === "ENOENT") enoent = true;
      stderr = stderr || error.message;
      resolveReady(false);
      if (!claimed) onClear?.(handle);
      resolve({ code: enoent ? 127 : 1, stdout: stripReadyMarker(stdout), stderr, enoent });
    });
    child.on("close", (code) => {
      exited = true;
      resolveReady(false);
      if (!claimed) onClear?.(handle);
      resolve({
        code: typeof code === "number" ? code : 1,
        stdout: stripReadyMarker(stdout),
        stderr,
        enoent,
      });
    });
  });

  const dispose = (): void => {
    onClear?.(handle);
    if (exited) return;
    try {
      child.stdin?.end();
    } catch {
      // Ignore broken pipe on teardown.
    }
    child.kill();
  };

  const handle: WarmDarwinPicker = {
    isAlive: () => !exited && !claimed,
    dispose,
    trigger: async (signal?: AbortSignal): Promise<CommandResult | null> => {
      if (claimed || exited) return null;
      claimed = true;
      onClear?.(handle);

      const isReady = await ready;
      if (!isReady || exited || child.stdin == null || child.stdin.destroyed) {
        dispose();
        return null;
      }
      if (signal?.aborted) {
        dispose();
        return { code: 1, stdout: "", stderr: "aborted", enoent: false };
      }

      child.ref();
      const onAbort = (): void => {
        dispose();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        child.stdin.end("1\n");
        return await done;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };

  return handle;
}

/** Instance-owned OS folder picker holding optional macOS Powerbox pre-warming state. */
export class NativeDirectoryPicker extends DisposableClass {
  #warmDarwin: WarmDarwinPicker | null = null;

  warm(platform: NodeJS.Platform = process.platform): void {
    if (this.disposed || platform !== "darwin") return;
    if (this.#warmDarwin !== null && this.#warmDarwin.isAlive()) return;
    this.#warmDarwin = spawnDarwinPicker((handle) => {
      if (this.#warmDarwin === handle) this.#warmDarwin = null;
    });
  }

  async pick(signal?: AbortSignal, platform: NodeJS.Platform = process.platform): Promise<string | null> {
    if (this.disposed || signal?.aborted) return null;
    if (platform === "darwin") {
      const candidate = this.#warmDarwin;
      this.#warmDarwin = null;
      let res = candidate !== null ? await candidate.trigger(signal) : null;
      if (res === null && !signal?.aborted && !this.disposed) {
        res = await spawnDarwinPicker().trigger(signal);
      }
      if (!signal?.aborted && !this.disposed && !process.env["VITEST"]) {
        this.warm(platform);
      }
      return decodeDarwinResult(res, signal);
    }
    return pickNonDarwinDirectory(signal, platform);
  }

  protected override dispose(): void {
    const held = this.#warmDarwin;
    this.#warmDarwin = null;
    held?.dispose();
  }
}

function normalizePickedPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed === "/" || /^[a-z]:\\?$/i.test(trimmed)) return trimmed;
  return trimmed.replace(/[/\\]+$/, "");
}

function runCommand(file: string, args: readonly string[], signal?: AbortSignal): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(file, [...args], { signal, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ code: 0, stdout, stderr, enoent: false });
        return;
      }
      const err = error as NodeJS.ErrnoException & { code?: number | string };
      if (err.code === "ENOENT") {
        resolve({ code: 127, stdout: stdout ?? "", stderr: stderr ?? "", enoent: true });
        return;
      }
      const exitCode = typeof err.code === "number" ? err.code : 1;
      resolve({ code: exitCode, stdout: stdout ?? "", stderr: stderr ?? error.message, enoent: false });
    });
  });
}

function decodeDarwinResult(res: CommandResult | null, signal?: AbortSignal): string | null {
  if (res == null || signal?.aborted) return null;
  if (res.code === 0) return normalizePickedPath(res.stdout);
  if (res.stderr.includes("-128") || /user cancel/i.test(res.stderr)) return null;
  throw new Error(res.stderr.trim() || "Could not open the macOS folder picker.");
}

async function pickNonDarwinDirectory(
  signal: AbortSignal | undefined,
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (platform === "linux") {
    const zenity = await runCommand("zenity", ["--file-selection", "--directory", `--title=${PROMPT}`], signal);
    if (signal?.aborted) return null;
    if (!zenity.enoent) {
      if (zenity.code === 0) return normalizePickedPath(zenity.stdout);
      if (zenity.code === 1 || zenity.code === 5) return null;
      throw new Error(zenity.stderr.trim() || "Could not open the folder picker.");
    }
    const kdialog = await runCommand("kdialog", ["--getexistingdirectory", ".", "--title", PROMPT], signal);
    if (signal?.aborted) return null;
    if (!kdialog.enoent) {
      if (kdialog.code === 0) return normalizePickedPath(kdialog.stdout);
      if (kdialog.code === 1) return null;
      throw new Error(kdialog.stderr.trim() || "Could not open the folder picker.");
    }
    throw new Error("No native folder picker found (install zenity or kdialog).");
  }

  if (platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$f = New-Object System.Windows.Forms.FolderBrowserDialog;",
      `$f.Description = '${PROMPT}';`,
      "$f.ShowNewFolderButton = $true;",
      "if ($f.ShowDialog() -eq 'OK') { [Console]::Out.Write($f.SelectedPath) }",
    ].join(" ");
    const res = await runCommand("powershell", ["-NoProfile", "-Sta", "-Command", script], signal);
    if (signal?.aborted) return null;
    if (res.code === 0) return normalizePickedPath(res.stdout);
    throw new Error(res.stderr.trim() || "Could not open the Windows folder picker.");
  }

  throw new Error(`Native folder picker is not supported on ${platform}.`);
}

/** Stateless OS folder chooser dialog (without shared warm state). */
export async function pickNativeDirectory(
  signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  if (signal?.aborted) return null;
  if (platform === "darwin") {
    const res = await spawnDarwinPicker().trigger(signal);
    return decodeDarwinResult(res, signal);
  }
  return pickNonDarwinDirectory(signal, platform);
}
