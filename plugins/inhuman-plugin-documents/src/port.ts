import { SessionTurn, type SessionRoot, type UserAttachmentIdentity } from "@inhuman.tools/harness-model";

export interface SessionFilesPort {
  listFiles(sessionId: string): Promise<readonly UserAttachmentIdentity[]>;
  readFileBytes(
    sessionId: string,
    fileId: string,
  ): Promise<{ readonly file: UserAttachmentIdentity; readonly bytes: Uint8Array } | null>;
}

export interface DocumentOcrPort {
  recognizePage(input: {
    readonly bytes: Uint8Array;
    readonly mime: string;
    readonly page: number;
    readonly fileName: string;
  }): Promise<string>;
}

function collectTurnAttachments(root: SessionRoot): UserAttachmentIdentity[] {
  const seenTurns = new Set<SessionTurn>();
  const collected: UserAttachmentIdentity[] = [];
  const seenFiles = new Set<string>();
  let unit: unknown = root.head;
  while (unit instanceof SessionTurn && !seenTurns.has(unit)) {
    seenTurns.add(unit);
    for (const attachment of unit.attachments) {
      if (seenFiles.has(attachment.id)) continue;
      seenFiles.add(attachment.id);
      collected.push(attachment);
    }
    unit = unit.turnTail;
  }
  return collected;
}

/**
 * Builds a {@link SessionFilesPort} backed by `SessionRoot` turn history and a byte reader.
 * Walks `parentSessionId` links by default so delegated subagents can inspect parent session attachments.
 */
export function createSessionRootFilesPort(options: {
  readonly resolveRoot: (sessionId: string) => SessionRoot | null | undefined;
  readonly readBytes: (sessionId: string, file: UserAttachmentIdentity) => Promise<Uint8Array | null> | Uint8Array | null;
  readonly includeParentSessions?: boolean;
}): SessionFilesPort {
  const includeParents = options.includeParentSessions ?? true;

  const listOwned = (sessionId: string): Array<{ readonly ownerSessionId: string; readonly file: UserAttachmentIdentity }> => {
    const out: Array<{ readonly ownerSessionId: string; readonly file: UserAttachmentIdentity }> = [];
    const seenFiles = new Set<string>();
    const seenSessions = new Set<string>();
    let currentId: string | null = sessionId;

    while (currentId != null && currentId !== "" && !seenSessions.has(currentId)) {
      seenSessions.add(currentId);
      const root = options.resolveRoot(currentId);
      if (root == null) break;
      for (const file of collectTurnAttachments(root)) {
        if (seenFiles.has(file.id)) continue;
        seenFiles.add(file.id);
        out.push({ ownerSessionId: currentId, file });
      }
      if (!includeParents) break;
      const parentId = root.agent.spec.parentSessionId?.trim() ?? "";
      currentId = parentId !== "" ? parentId : null;
    }
    return out;
  };

  return {
    async listFiles(sessionId) {
      return listOwned(sessionId).map((entry) => entry.file);
    },
    async readFileBytes(sessionId, fileId) {
      const hit = listOwned(sessionId).find((entry) => entry.file.id === fileId);
      if (hit === undefined) return null;
      const bytes = await options.readBytes(hit.ownerSessionId, hit.file);
      if (bytes === null) return null;
      return { file: hit.file, bytes };
    },
  };
}
