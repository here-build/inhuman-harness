/** Light client facade: start/stop, loopback helpers, and the process log path. Does not import executable composition. */
export {
  daemonRunning as daemonRunning,
  ensure as ensure,
  stop as stop,
  type EnsureOptions as EnsureOptions,
} from "./ensure.js";
export { fileInsideRoots, hostAllowed, originAllowed } from "./web-app-routes.js";
export {
  type AttachmentEnrichResult,
  type AttachmentEnricher,
  type AttachmentPreviewBinary,
  extractAttachmentPreviewText,
  normalizeAttachmentName,
  type SessionAttachmentHostPort,
  validateAndClassifyAttachment,
} from "./daemon/session/attachment-host.js";
export * from "./step.js";
export * from "./web-door.js";
