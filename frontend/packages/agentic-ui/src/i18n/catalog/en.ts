/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Messages } from "./zh-CN";

/**
 * English catalog. Typed against `Messages` so any missing or extra key is
 * caught at build time. Shared legacy `markdownStream.*` strings remain
 * English in both catalogs; newly introduced component-specific strings may
 * be localized by zh-CN.
 */
export const en: Messages = {
  markdownStream: {
    copyTitle: "Copy",
    copiedTitle: "Copied",
    expandTitle: "Expand",
    collapseTitle: "Collapse",
    mermaidLoadingText: "Rendering diagram…",
    mermaidUpdatingText: "Updating diagram…",
    mermaidErrorText: "Unable to render diagram",
    mermaidDiagramTitle: "Diagram",
    mermaidSourceTitle: "Source",
    mermaidZoomInTitle: "Zoom in",
    mermaidZoomOutTitle: "Zoom out",
    mermaidZoomResetTitle: "Reset zoom",
    mermaidDownloadTitle: "Download PNG",
    mermaidCopyTitle: "Copy source",
    mermaidCopiedTitle: "Copied",
    mermaidDownloadErrorText: "Unable to download diagram",
    codeBarLoadingText: "Running",
    codeBarExpandedFinishedText: "Hide Detail",
    codeBarUnExpandFinishedText: "Show Detail",
  },
  activityTimeline: {
    status: {
      queued: "Queued",
      running: "Running",
      success: "Done",
      failed: "Failed",
      declined: "Canceled",
      pendingApproval: "Awaiting approval",
    },
    commandTitle: {
      runningWithCommand: "Running {command}",
      commandFailed: "Command failed",
      commandPendingApproval: "Command awaiting approval",
      commandDone: "Command finished",
      runningSearchIn: "Searching {target} for files",
      runningReadMany: "Reading {count} files",
      runningReadOne: "Reading file",
      runningListFiles: "Listing files",
      runningExecute: "Executing command",
      readManyAndSearch: "Read {count} files and searched code",
      readMany: "Read {count} files",
      searchedCode: "Searched code",
      executedShort: "Executed {command}",
      readFile: "Read file",
      listedFiles: "Listed files",
      searchedFiles: "Searched files",
      executedCommand: "Executed command",
    },
    commandGroup: {
      running: "Running {count} commands",
      done: "Ran {count} commands",
    },
    commandRow: {
      subjectCommand: "Command",
      durationSuffix: ", elapsed {duration}",
    },
    commandRunPrefix: {
      running: "Running ",
      failed: "Failed ",
      pendingApproval: "Awaiting approval ",
      done: "Ran ",
    },
    commandShellStatus: {
      running: "Running",
      failed: "× Failed",
      pendingApproval: "Awaiting approval",
      success: "✓ Success",
    },
    shellBlock: {
      emptyOutput: "No output",
      label: "Shell",
    },
    fileChange: {
      title: {
        empty: "No files changed",
        runningMixed: "Modifying {count} files",
        doneMixed: "Modified {count} files",
        runningAdd: "Creating {count} files",
        doneAdd: "Created {count} files",
        runningDelete: "Deleting {count} files",
        doneDelete: "Deleted {count} files",
        runningEdit: "Editing {count} files",
        doneEdit: "Edited {count} files",
      },
      detail: {
        runningAdd: "Creating",
        doneAdd: "Created",
        runningDelete: "Deleting",
        doneDelete: "Deleted",
        runningEdit: "Editing",
        doneEdit: "Edited",
      },
    },
    mcpToolCall: {
      called: "Called {server}.{tool}",
      serverLabel: "Server",
      toolLabel: "Tool",
    },
    webSearch: {
      title: "Searched the web",
    },
    keyValue: {
      command: "Command",
      cwd: "cwd",
      exitCode: "Exit code",
    },
    actionLabel: {
      read: "read {name}",
      list: "list {path}",
      search: "search {query}",
      filesFallback: "files",
      codeFallback: "code",
    },
    operationLine: {
      read: "Read",
      listed: "Listed",
      searchedFor: "Searched for",
    },
    approval: {
      defaultReason: "This command needs approval before it runs.",
      approveOnce: "Approve once",
      approveSession: "Approve session",
      deny: "Deny",
    },
    output: {
      showMore: "Show {count} more lines",
    },
    aria: {
      copyCommandOutput: "Copy command output",
      parsedCommandActions: "Parsed command actions",
      openDiffFor: "Open diff for {path}",
    },
  },
  conversationHistory: {
    searchPlaceholder: "Search",
    loadingText: "Loading...",
  },
  media: {
    videoError: {
      description: "Preview unavailable",
    },
  },
  messageList: {
    emptyState: "No messages yet.",
    loadingMessagesText: "Loading messages...",
    aria: {
      loadingHistory: "Loading history",
      loadingMessages: "Loading messages",
      messageNavigation: "Message navigation",
      messageNumber: "Message {number}",
      noMessages: "No messages",
      scrollToBottom: "Scroll to bottom",
    },
  },
  preview: {
    audio: {
      defaultTitle: "Audio",
      gifAlt: "audio",
    },
    video: {
      defaultLabelPrefix: "Video",
    },
  },
  sendMessageQueue: {
    queue: "Queued messages",
    immediatelySend: "Send now",
    edit: "Edit",
    delete: "Delete",
    editing: "Editing…",
    drag: "Reorder",
    message: "Message",
    attachments: "{count} attachments",
    dragInstructions:
      "Focus a reorder button and press Space to start sorting, use the up and down arrows to move, press Space to confirm or Escape to cancel.",
    dragAnnouncements: {
      start: "Sorting started.",
      over: "Message moved to position {position} of {count}.",
      end: "Sorting ended.",
      cancel: "Sorting cancelled.",
    },
  },
  senderMobile: {
    placeholder: "Send a message...",
    stopTitle: "Stop",
    sendTitle: "Send",
    switchToVoiceTitle: "Switch to voice input",
    switchToTextTitle: "Switch to text input",
    voiceCancelHint: "Release to cancel",
    voiceSendHint: "Release to send  Slide up to cancel",
    voicePressHold: "Hold to talk",
    cameraTitle: "Open camera",
  },
  voiceInput: {
    retryLabel: "Retry",
    connecting: "Connecting to speech recognition...",
    recognizing: "Recognizing speech...",
    missingConfig:
      "Please configure the speech recognition endpoint or apiKey first.",
    errorDisconnected:
      "Speech recognition failed to connect. Check network proxies or request-header extensions and retry.",
    errorConnectionTimeout:
      "Speech recognition timed out. Check network proxies or request-header extensions and retry.",
    errorEmptyResult: "No speech detected. Please try again.",
    errorPermissionDenied: "Microphone permission denied.",
    errorSecureContext:
      "Speech recognition requires a secure context (HTTPS or localhost).",
    errorMicNotSupported: "This browser does not support microphone capture.",
    errorWebAudio: "This browser does not support the Web Audio API.",
    errorGzip: "This browser does not support Gzip compression streams.",
    errorCompression: "This browser does not support CompressionStream.",
    errorDecompression: "This browser does not support DecompressionStream.",
    errorWsNotConnected: "WebSocket is not connected yet.",
  },
  senderVoice: {
    realtimeLabel: "Voice",
    startRealtime: "Use realtime voice",
    endRealtime: "End realtime voice",
    muteMicrophone: "Mute microphone",
    unmuteMicrophone: "Unmute microphone",
    showTranscript: "Show conversation",
    showImmersive: "Return to immersive voice",
    phase: {
      idle: "Not started",
      connecting: "Connecting",
      listening: "Listening",
      "user-speaking": "Listening",
      thinking: "Thinking",
      "assistant-speaking": "Speaking",
      error: "Connection error",
    },
  },
  quoteReference: {
    summaryDefault: "{count} annotations",
    textLabel: "Selected text:",
    commentLabel: "Comment:",
    clearAriaLabel: "Clear quotes",
    addToConversation: "Add to conversation",
    commentPlaceholder: "Add an optional comment…",
    deleteAriaLabel: "Delete",
    editAriaLabel: "Edit",
    editAnnotationAriaLabel: "Edit annotation {index}",
    cancel: "Cancel",
    save: "Save",
  },
  longTextTag: {
    tooltip: "Pasted content exceeds {maxLength} characters, click to view all",
    overflowTip:
      "Showing the first {previewLength} characters; {restCount} more omitted, download the original to view all",
  },
  modeSelect: {
    title: "Select mode",
    docLinkLabel: "Docs",
  },
  thinkingStep: {
    titleDone: "Deep thinking complete{durationSuffix}",
    titleDoneDuration: " (took {seconds}s)",
    titleThinking: "Thinking...",
  },
  upload: {
    mimeLabel: {
      image: "Image",
      video: "Video",
      audio: "Audio",
    },
    uploadingProgress: "Uploading... {percent}%",
    uploadButtonLabel: "Upload",
    previewUnsupported: "Preview unavailable",
    dropHint: "Release and add more",
  },
  webSearch: {
    sourcesCount: "{count} sources",
  },
  promptSet: {
    defaultActionLabel: "Try it",
  },
};
