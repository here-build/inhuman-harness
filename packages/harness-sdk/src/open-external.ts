/**
 * Fire-and-forget URL open. No display (SSH / container) is fine.
 * WIN_START: cmd.exe `start "" url` — without the empty title the quoted
 * URL becomes the window title and navigation is swallowed.
 */
import { spawn } from "node:child_process";

function detachSpawn(command: string, args: readonly string[]): void {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.once("error", () => undefined);
  child.unref();
}

export function openExternalUrl(url: string): void {
  if (!/^https?:\/\//i.test(url.trim())) return;
  try {
    const target = url.trim();
    if (process.platform === "darwin") {
      detachSpawn("open", [target]);
      return;
    }
    if (process.platform === "win32") {
      detachSpawn("cmd", ["/c", "start", "", target]);
      return;
    }
    detachSpawn("xdg-open", [target]);
  } catch {}
}
