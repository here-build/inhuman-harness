import { createContext, useContext, useMemo, type ReactNode } from "react";

/** White-label voice and accessible copy strings used across UI primitives, blocks, and compositions. */
export interface VoiceCatalog {
  /** Optional BCP-47 locale(s) used by locale-aware formatters such as `Intl.ListFormat`. */
  readonly locale?: string | readonly string[];
  readonly common: {
    readonly close: string;
    readonly cancel: string;
    readonly clear: string;
    readonly moreOptions: string;
    readonly empty: string;
    readonly loading: string;
    readonly save: string;
    readonly retry: string;
    readonly tryAgain: string;
    readonly dismiss: string;
    readonly remove: string;
    readonly copy: string;
    readonly copied: string;
    readonly apply: string;
    readonly done: string;
    readonly back: string;
    readonly next: string;
  };
  readonly dialog: {
    readonly closeLabel: string;
  };
  readonly select: {
    readonly emptyText: string;
    readonly optionsLabel: string;
    readonly showSuggestions: string;
    readonly noMatches: string;
  };
  readonly date: {
    readonly calendarLabel: string;
    readonly previousMonth: string;
    readonly nextMonth: string;
    readonly today: string;
  };
  readonly navigation: {
    readonly breadcrumbLabel: string;
    readonly paginationLabel: string;
    readonly previousPage: string;
    readonly nextPage: string;
    readonly tabsLabel: string;
  };
  readonly transcript: {
    readonly failureDetailLabel: string;
    readonly failureHeading: string;
    readonly previewLabel: string;
    readonly copyCodeLabel: string;
    readonly copiedCodeLabel: string;
    readonly collapseLabel: string;
    readonly expandLabel: string;
    readonly binaryFileNotice: string;
    readonly previewTruncatedNotice: string;
    readonly previewUnavailable: string;
    readonly openingLabel: string;
    readonly noDiffChanges: string;
    readonly rawOutputLabel: string;
    readonly terminalLabel: string;
    readonly statusConnecting: string;
    readonly statusThinking: string;
    readonly statusWorking: string;
    readonly statusIdle: string;
    readonly statusStopped: string;
    readonly statusFailed: string;
    readonly reasoningLabel: string;
    readonly emptyResultNotice: string;
    readonly cellErrorNotice: string;
    readonly pictureLoadErrorNotice: string;
    readonly outcomeLiveLabel: string;
    readonly outcomeFailedLabel: string;
    readonly delegatedBriefLabel: string;
    readonly copyBriefLabel: string;
    readonly briefCopiedNotice: string;
    readonly briefCopyErrorNotice: string;
    readonly agentOpeningNotice: string;
    readonly agentOpenFailedNotice: string;
    readonly agentEmptyNotice: string;
    readonly agentResultHeading: string;
    readonly agentReasonHeading: string;
    readonly agentWorkingStatus: string;
    readonly agentCancelledStatus: string;
    readonly agentFailedStatus: string;
    readonly agentCompletedStatus: string;
    readonly agentAskingApprovalStatus: string;
    readonly agentAskingQuestionStatus: string;
    readonly memoryRecallLiveHeading: string;
    readonly memoryRecallHitHeading: string;
    readonly memoryRecallMissHeading: string;
    readonly memoryRecallFailedHeading: string;
    readonly memoryRecallCancelledHeading: string;
    readonly memoryOffloadLiveHeading: string;
    readonly memoryOffloadSavedHeading: string;
    readonly memoryOffloadEmptyHeading: string;
    readonly memoryOffloadFailedHeading: string;
    readonly memoryOffloadCancelledHeading: string;
    readonly userMessageLabel: string;
    readonly assistantMessageLabel: string;
    readonly editMessageAction: string;
    readonly editMessageRegionLabel: string;
    readonly editMessageInputLabel: string;
    readonly newConversationLabel: string;
    readonly imageNumberPrefix: string;
    readonly imageResizedFromPrefix: string;
    readonly schemeToolLabel: string;
    readonly lookReadVerb: string;
    readonly lookSearchVerb: string;
    readonly lookFindVerb: string;
    readonly lookInScope: string;
    readonly lookNoMatchesSuffix: string;
    readonly lookBinarySuffix: string;
    readonly revisitTurnVerb: string;
    readonly revisitEarlierTurnFallback: string;
    readonly failLinePrefix: string;
    readonly failVerbWrite: string;
    readonly failVerbEdit: string;
    readonly failVerbOverwrite: string;
    readonly failWhyPrefix: string;
    readonly callFailedFallback: string;
    readonly fileUpdateFailedFallback: string;
    readonly diffLabel: string;
    readonly diffEmptyFile: string;
    readonly diffNoChanges: string;
    readonly shellExitCodePrefix: string;
    readonly turnStoppedSummary: string;
    readonly unreadableStepSummary: string;
    readonly modelRequestInterruptedSummary: string;
    readonly modelRequestFailedSummary: string;
    readonly modelRequestFailedFallback: string;
    readonly agentDefaultName: string;
    readonly spawnedAgentsLabel: string;
    readonly agentsInFlightLabel: string;
    readonly annotationsLabel: string;
    readonly openAgentSessionLabel: string;
    readonly graphButtonLabel: string;
    readonly workflowHeading: string;
    readonly workflowStatusRunning: string;
    readonly workflowStatusDone: string;
    readonly workflowStatusFailed: string;
    readonly workflowStatusCancelled: string;
    readonly workflowStatusAsking: string;
    readonly workflowOpeningNotice: string;
    readonly workflowMissingNotice: string;
    readonly workflowEmptyNotice: string;
    readonly workflowToolsToggle: string;
    readonly workflowIterationsLabel: string;
    readonly workflowExpandLabel: string;
    readonly workflowCollapseLabel: string;
    readonly workflowPreviousIteration: string;
    readonly workflowNextIteration: string;
    readonly workflowCountSeparator: string;
    readonly workflowResultLabel: string;
    readonly sessionActivityLabel: string;
    readonly activityReady: string;
    readonly activityStopping: string;
    readonly activityApproval: string;
    readonly activityTools: string;
    readonly activityAgents: string;
    readonly activityCompacting: string;
    readonly activityWorking: string;
    readonly activityWaiting: string;
    readonly activityThinking: string;
    readonly activityResponding: string;
    readonly activityRetrying: string;
    readonly activityChecking: string;
    readonly activityTurnStopped: string;
    readonly lastAttemptFailedSummary: string;
    readonly autoUnavailableSummary: string;
    readonly autoApprovalsUnavailableNotice: string;
    readonly unsuccessfulForegroundAttemptsSuffix: string;
    readonly unsuccessfulBackgroundAttemptsSuffix: string;
    readonly connectingDaemonSrLabel: string;
    readonly connectingDaemonHint: string;
    readonly daemonUnavailableNotice: string;
    readonly workspaceEmptyHeading: string;
    readonly workspacePickProjectHint: string;
    readonly projectEmptyFirstMessageHint: string;
    readonly projectExistingSessionsHint: string;
    readonly goalProgressLabel: string;
    readonly goalClearedStatus: string;
    readonly goalLoopsLeftSuffix: string;
    readonly taskPendingStatus: string;
    readonly taskActiveStatus: string;
    readonly taskLimboStatus: string;
    readonly taskCompletedStatus: string;
    readonly taskDroppedStatus: string;
    readonly taskAfterPrefix: string;
  };
  readonly composer: {
    readonly promptLabel: string;
    readonly promptPlaceholder: string;
    readonly sendLabel: string;
    readonly stopLabel: string;
    readonly attachImageLabel: string;
    readonly removeAttachmentLabel: string;
    readonly dropHint: string;
    readonly attachmentsLabel: string;
    readonly modelLabel: string;
    readonly effortLabel: string;
    readonly permissionModeLabel: string;
    readonly slashCommandsLabel: string;
    readonly noSlashMatches: string;
    readonly acknowledgementHeading: string;
    readonly permissionsHeading: string;
    readonly allowLabel: string;
    readonly allowAlwaysLabel: string;
    readonly denyLabel: string;
  };
  readonly workspace: {
    readonly sessionsLabel: string;
    readonly newSessionLabel: string;
    readonly projectsLabel: string;
    readonly addProjectLabel: string;
    readonly settingsLabel: string;
    readonly filesLabel: string;
    readonly closeSidebarLabel: string;
    readonly openSidebarLabel: string;
    readonly welcomeHeading: string;
    readonly welcomeHint: string;
    readonly connectTitle: string;
    readonly connectCodeHint: string;
    readonly connectingLabel: string;
    readonly connectedLabel: string;
    readonly offlineNotice: string;
    readonly reconnectAction: string;
    readonly browseLabel: string;
    readonly closeInspectorLabel: string;
    readonly fileLabel: string;
    readonly closeFileLabel: string;
    readonly fileNotFound: string;
    readonly fileOpenError: string;
  };
  readonly settings: {
    readonly title: string;
    readonly navigationLabel: string;
    readonly providersGroup: string;
    readonly extensionsGroup: string;
    readonly policyGroup: string;
    readonly connectionsSection: string;
    readonly modelsSection: string;
    readonly memorySection: string;
    readonly webSection: string;
    readonly mcpSection: string;
    readonly pluginsSection: string;
    readonly skillsSection: string;
    readonly botsSection: string;
    readonly permissionsSection: string;
    readonly runtimeSection: string;
    readonly emptySection: string;
    readonly addLabel: string;
    readonly deleteLabel: string;
    readonly enabledLabel: string;
    readonly disabledLabel: string;
    readonly compactionThresholdsLabel: string;
  };
}

/** Partial override shape accepted by {@link defineVoiceCatalog} and {@link VoiceProvider}. */
export type VoiceCatalogOverrides = {
  readonly locale?: string | readonly string[];
} & {
  readonly [K in Exclude<keyof VoiceCatalog, "locale">]?: Partial<VoiceCatalog[K]>;
};

/** Default English operator-grade copy catalog following the Graphic Precision text brandbook. */
export const enVoiceCatalog: VoiceCatalog = {
  common: {
    close: "Close",
    cancel: "Cancel",
    clear: "Clear",
    moreOptions: "More options",
    empty: "Empty",
    loading: "Loading",
    save: "Save",
    retry: "Retry",
    tryAgain: "Try again",
    dismiss: "Dismiss",
    remove: "Remove",
    copy: "Copy",
    copied: "Copied",
    apply: "Apply",
    done: "Done",
    back: "Back",
    next: "Next",
  },
  dialog: {
    closeLabel: "Close dialog",
  },
  select: {
    emptyText: "No options",
    optionsLabel: "Options",
    showSuggestions: "Show suggestions",
    noMatches: "No matches",
  },
  date: {
    calendarLabel: "Calendar",
    previousMonth: "Previous month",
    nextMonth: "Next month",
    today: "Today",
  },
  navigation: {
    breadcrumbLabel: "Breadcrumb",
    paginationLabel: "Pagination",
    previousPage: "Previous page",
    nextPage: "Next page",
    tabsLabel: "Tabs",
  },
  transcript: {
    failureDetailLabel: "Failure details",
    failureHeading: "Failure",
    previewLabel: "Preview",
    copyCodeLabel: "Copy code",
    copiedCodeLabel: "Copied",
    collapseLabel: "Hide details",
    expandLabel: "Show details",
    binaryFileNotice: "Binary file",
    previewTruncatedNotice: "Preview truncated",
    previewUnavailable: "Preview unavailable",
    openingLabel: "Opening…",
    noDiffChanges: "No text diff available",
    rawOutputLabel: "Raw output",
    terminalLabel: "Terminal output",
    statusConnecting: "Connecting",
    statusThinking: "Thinking",
    statusWorking: "Working",
    statusIdle: "Idle",
    statusStopped: "Stopped",
    statusFailed: "Failed",
    reasoningLabel: "Reasoning",
    emptyResultNotice: "No result yet.",
    cellErrorNotice: "This part of the conversation could not be shown.",
    pictureLoadErrorNotice: "The picture could not be loaded.",
    outcomeLiveLabel: "in progress",
    outcomeFailedLabel: "failed",
    delegatedBriefLabel: "Delegated brief",
    copyBriefLabel: "Copy brief",
    briefCopiedNotice: "Brief copied.",
    briefCopyErrorNotice: "Could not copy. Select the brief text to copy it.",
    agentOpeningNotice: "Opening the agent's session…",
    agentOpenFailedNotice: "This agent's session could not be opened.",
    agentEmptyNotice: "Nothing yet.",
    agentResultHeading: "Result",
    agentReasonHeading: "Reason",
    agentWorkingStatus: "Working",
    agentCancelledStatus: "Cancelled",
    agentFailedStatus: "Failed",
    agentCompletedStatus: "Completed",
    agentAskingApprovalStatus: "awaiting approval",
    agentAskingQuestionStatus: "has a question",
    memoryRecallLiveHeading: "Trying to recall",
    memoryRecallHitHeading: "Recalled",
    memoryRecallMissHeading: "Recalled nothing about",
    memoryRecallFailedHeading: "Recall failed",
    memoryRecallCancelledHeading: "Recall cancelled",
    memoryOffloadLiveHeading: "Saving to memory",
    memoryOffloadSavedHeading: "Saved to memory",
    memoryOffloadEmptyHeading: "Nothing saved",
    memoryOffloadFailedHeading: "Memory save failed",
    memoryOffloadCancelledHeading: "Memory save cancelled",
    userMessageLabel: "Your message",
    assistantMessageLabel: "Assistant message",
    editMessageAction: "Edit",
    editMessageRegionLabel: "Edit your message",
    editMessageInputLabel: "Edit message",
    newConversationLabel: "New conversation",
    imageNumberPrefix: "Image",
    imageResizedFromPrefix: "resized from",
    schemeToolLabel: "Scheme",
    lookReadVerb: "Reading",
    lookSearchVerb: "Searching for",
    lookFindVerb: "Finding",
    lookInScope: "in",
    lookNoMatchesSuffix: "(no matches)",
    lookBinarySuffix: "(binary)",
    revisitTurnVerb: "Revisited",
    revisitEarlierTurnFallback: "Revisited earlier turn",
    failLinePrefix: "Failed to",
    failVerbWrite: "write",
    failVerbEdit: "edit",
    failVerbOverwrite: "overwrite",
    failWhyPrefix: "Why this failed:",
    callFailedFallback: "The call failed.",
    fileUpdateFailedFallback: "The file could not be updated.",
    diffLabel: "Diff",
    diffEmptyFile: "Empty file",
    diffNoChanges: "No changes",
    shellExitCodePrefix: "exit code",
    turnStoppedSummary: "turn stopped",
    unreadableStepSummary: "unreadable step",
    modelRequestInterruptedSummary: "Model request interrupted",
    modelRequestFailedSummary: "Model request failed",
    modelRequestFailedFallback: "The model request did not complete. Resume the turn to try again.",
    agentDefaultName: "agent",
    spawnedAgentsLabel: "Spawned agents",
    agentsInFlightLabel: "Agents in flight",
    annotationsLabel: "Transcript annotations",
    openAgentSessionLabel: "Open session",
    graphButtonLabel: "Graph",
    workflowHeading: "workflow",
    workflowStatusRunning: "running",
    workflowStatusDone: "done",
    workflowStatusFailed: "failed",
    workflowStatusCancelled: "cancelled",
    workflowStatusAsking: "awaiting approval",
    workflowOpeningNotice: "Opening the graph…",
    workflowMissingNotice: "No graph was kept for this run.",
    workflowEmptyNotice: "Nothing has run yet.",
    workflowToolsToggle: "Tools",
    workflowIterationsLabel: "Iterations",
    workflowExpandLabel: "Expand",
    workflowCollapseLabel: "Collapse",
    workflowPreviousIteration: "Previous",
    workflowNextIteration: "Next",
    workflowCountSeparator: "of",
    workflowResultLabel: "result",
    sessionActivityLabel: "Session activity",
    activityReady: "Ready",
    activityStopping: "Stopping",
    activityApproval: "Waiting for your approval",
    activityTools: "Using tools",
    activityAgents: "Waiting for agents",
    activityCompacting: "Compacting context",
    activityWorking: "Working",
    activityWaiting: "Waiting for model",
    activityThinking: "Thinking",
    activityResponding: "Responding",
    activityRetrying: "Waiting to retry",
    activityChecking: "Checking with judge",
    activityTurnStopped: "Turn stopped",
    lastAttemptFailedSummary: "Last model request failed",
    autoUnavailableSummary: "Auto unavailable",
    autoApprovalsUnavailableNotice:
      "Automatic approvals are unavailable. Check the configured judge connection and model.",
    unsuccessfulForegroundAttemptsSuffix: "unsuccessful foreground attempts",
    unsuccessfulBackgroundAttemptsSuffix: "unsuccessful background attempts",
    connectingDaemonSrLabel: "Connecting to the harness daemon",
    connectingDaemonHint: "Waiting for the local daemon.",
    daemonUnavailableNotice: "Daemon connection unavailable.",
    workspaceEmptyHeading: "Your workspace",
    workspacePickProjectHint: "Pick a project from the tabs below. + Add is for adding a project.",
    projectEmptyFirstMessageHint: "Write the first message below. The session starts when you send it.",
    projectExistingSessionsHint: "Open a session, or write a first message below to start another.",
    goalProgressLabel: "Goal",
    goalClearedStatus: "cleared",
    goalLoopsLeftSuffix: "loops left",
    taskPendingStatus: "pending",
    taskActiveStatus: "active",
    taskLimboStatus: "limbo",
    taskCompletedStatus: "completed",
    taskDroppedStatus: "dropped",
    taskAfterPrefix: "after",
  },
  composer: {
    promptLabel: "Message",
    promptPlaceholder: "Ask anything, paste images, or type / for skills",
    sendLabel: "Send",
    stopLabel: "Stop",
    attachImageLabel: "Add image",
    removeAttachmentLabel: "Remove attachment",
    dropHint: "Drop here",
    attachmentsLabel: "Pictures",
    modelLabel: "Model",
    effortLabel: "Reasoning effort",
    permissionModeLabel: "Permission mode",
    slashCommandsLabel: "Skills",
    noSlashMatches: "No matching skills",
    acknowledgementHeading: "Acknowledgement",
    permissionsHeading: "Permissions",
    allowLabel: "Allow",
    allowAlwaysLabel: "Always allow",
    denyLabel: "Deny",
  },
  workspace: {
    sessionsLabel: "Sessions",
    newSessionLabel: "New session",
    projectsLabel: "Projects",
    addProjectLabel: "Open project",
    settingsLabel: "Settings",
    filesLabel: "Files",
    closeSidebarLabel: "Close sidebar",
    openSidebarLabel: "Open sidebar",
    welcomeHeading: "Start a session",
    welcomeHint: "Choose a workspace or connect a runtime to begin.",
    connectTitle: "Connect provider",
    connectCodeHint: "Enter the pairing code to authorize this device.",
    connectingLabel: "Connecting…",
    connectedLabel: "Connected",
    offlineNotice: "Runtime disconnected",
    reconnectAction: "Reconnect",
    browseLabel: "Browse",
    closeInspectorLabel: "Close inspector",
    fileLabel: "File",
    closeFileLabel: "Close file",
    fileNotFound: "File not found.",
    fileOpenError: "Could not open this file.",
  },
  settings: {
    title: "Settings",
    navigationLabel: "Settings sections",
    providersGroup: "Providers",
    extensionsGroup: "Extensions",
    policyGroup: "Policy & Runtime",
    connectionsSection: "Connections",
    modelsSection: "Models",
    memorySection: "Memory & Auxiliary",
    webSection: "Web",
    mcpSection: "MCP",
    pluginsSection: "Plugins",
    skillsSection: "Skills",
    botsSection: "Bots",
    permissionsSection: "Permissions",
    runtimeSection: "Runtime & Interface",
    emptySection: "Nothing configured yet.",
    addLabel: "Add",
    deleteLabel: "Delete",
    enabledLabel: "Enabled",
    disabledLabel: "Disabled",
    compactionThresholdsLabel: "Compaction thresholds",
  },
};

/** Merges partial white-label or localized copy overrides onto a base {@link VoiceCatalog}. */
export function defineVoiceCatalog(
  overrides: VoiceCatalogOverrides,
  base: VoiceCatalog = enVoiceCatalog,
): VoiceCatalog {
  const locale = overrides.locale !== undefined ? overrides.locale : base.locale;
  return {
    ...(locale === undefined ? {} : { locale }),
    common: { ...base.common, ...overrides.common },
    dialog: { ...base.dialog, ...overrides.dialog },
    select: { ...base.select, ...overrides.select },
    date: { ...base.date, ...overrides.date },
    navigation: { ...base.navigation, ...overrides.navigation },
    transcript: { ...base.transcript, ...overrides.transcript },
    composer: { ...base.composer, ...overrides.composer },
    workspace: { ...base.workspace, ...overrides.workspace },
    settings: { ...base.settings, ...overrides.settings },
  };
}

const VoiceContext = createContext<VoiceCatalog>(enVoiceCatalog);

export interface VoiceProviderProps {
  /** Full catalog or partial overrides merged onto the parent provider's catalog. */
  readonly catalog: VoiceCatalog | VoiceCatalogOverrides;
  readonly children?: ReactNode;
}

/** Supplies white-label or localized UI strings to descendant primitives and blocks. */
export function VoiceProvider({ catalog, children }: VoiceProviderProps) {
  const parentCatalog = useContext(VoiceContext);
  const merged = useMemo(() => defineVoiceCatalog(catalog, parentCatalog), [catalog, parentCatalog]);
  return <VoiceContext.Provider value={merged}>{children}</VoiceContext.Provider>;
}

/** Reads the active {@link VoiceCatalog} from the nearest {@link VoiceProvider}. */
export function useVoice(): VoiceCatalog {
  return useContext(VoiceContext);
}
