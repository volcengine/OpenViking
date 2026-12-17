/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Widen } from "../types";

/**
 * zh-CN is the source-of-truth catalog. `Messages` is derived from its shape
 * — English (and any future locale) must satisfy the same structure.
 *
 * Namespaces map 1:1 to component families; keys within a namespace are
 * addressed by the dotted path passed to `useT("<ns>")("<a.b.c>")`.
 *
 * Design notes:
 *   - Aria strings (`activityTimeline.aria.*`) stay English in *both* locales
 *     to keep screen-reader wording stable across products.
 *   - Existing shared `markdownStream.*` strings stay English in both locales
 *     for compatibility. Mermaid-specific additions are localized because
 *     they are introduced together with the new interaction surface.
 */
export const zhCN = {
  markdownStream: {
    copyTitle: "Copy",
    copiedTitle: "Copied",
    expandTitle: "Expand",
    collapseTitle: "Collapse",
    mermaidLoadingText: "正在渲染图表…",
    mermaidUpdatingText: "正在更新图表…",
    mermaidErrorText: "无法渲染图表",
    mermaidDiagramTitle: "图表",
    mermaidSourceTitle: "源码",
    mermaidZoomInTitle: "放大",
    mermaidZoomOutTitle: "缩小",
    mermaidZoomResetTitle: "重置缩放",
    mermaidDownloadTitle: "下载 PNG",
    mermaidCopyTitle: "复制源码",
    mermaidCopiedTitle: "已复制",
    mermaidDownloadErrorText: "图表下载失败",
    codeBarLoadingText: "Running",
    codeBarExpandedFinishedText: "Hide Detail",
    codeBarUnExpandFinishedText: "Show Detail",
  },
  activityTimeline: {
    status: {
      queued: "待处理",
      running: "处理中",
      success: "已处理",
      failed: "处理失败",
      declined: "已取消",
      pendingApproval: "待确认",
    },
    commandTitle: {
      runningWithCommand: "正在运行 {command}",
      commandFailed: "运行命令失败",
      commandPendingApproval: "待确认运行命令",
      commandDone: "已运行命令",
      runningSearchIn: "正在搜索 {target} 文件夹中的文件",
      runningReadMany: "正在读取{count} 个文件",
      runningReadOne: "正在读取文件",
      runningListFiles: "正在读取文件列表",
      runningExecute: "正在执行命令",
      readManyAndSearch: "已读取{count} 个文件和已搜索代码",
      readMany: "已读取{count} 个文件",
      searchedCode: "已搜索代码",
      executedShort: "已执行 {command}",
      readFile: "已读取文件",
      listedFiles: "已列出文件",
      searchedFiles: "已搜索文件",
      executedCommand: "已执行命令",
    },
    commandGroup: {
      running: "正在运行 {count} 条命令",
      done: "已运行 {count} 条命令",
    },
    commandRow: {
      subjectCommand: "命令",
      durationSuffix: "， 已持续 {duration}",
    },
    commandRunPrefix: {
      running: "正在运行 ",
      failed: "运行失败 ",
      pendingApproval: "待确认 ",
      done: "已运行 ",
    },
    commandShellStatus: {
      running: "运行中",
      failed: "× 失败",
      pendingApproval: "待确认",
      success: "✓ 成功",
    },
    shellBlock: {
      emptyOutput: "无输出",
      label: "Shell",
    },
    fileChange: {
      title: {
        empty: "未修改文件",
        runningMixed: "正在修改 {count} 个文件",
        doneMixed: "已修改 {count} 个文件",
        runningAdd: "正在创建 {count} 个文件",
        doneAdd: "已创建 {count} 个文件",
        runningDelete: "正在删除 {count} 个文件",
        doneDelete: "已删除 {count} 个文件",
        runningEdit: "正在编辑 {count} 个文件",
        doneEdit: "编辑了 {count} 个文件",
      },
      detail: {
        runningAdd: "正在创建",
        doneAdd: "已创建",
        runningDelete: "正在删除",
        doneDelete: "已删除",
        runningEdit: "正在编辑",
        doneEdit: "编辑了",
      },
    },
    mcpToolCall: {
      called: "已调用 {server}.{tool}",
      serverLabel: "Server",
      toolLabel: "Tool",
    },
    webSearch: {
      title: "已搜索网页",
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
      codeFallback: "代码",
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
    searchPlaceholder: "搜索",
    loadingText: "加载中...",
  },
  media: {
    videoError: {
      description: "暂不支持预览",
    },
  },
  messageList: {
    emptyState: "No messages yet.",
    loadingMessagesText: "Loading messages...",
    aria: {
      loadingHistory: "Loading history",
      loadingMessages: "Loading messages",
      messageNavigation: "消息导航",
      messageNumber: "第 {number} 条消息",
      noMessages: "暂无消息",
      scrollToBottom: "Scroll to bottom",
    },
  },
  preview: {
    audio: {
      defaultTitle: "音频",
      gifAlt: "audio",
    },
    video: {
      defaultLabelPrefix: "视频",
    },
  },
  sendMessageQueue: {
    queue: "待发送消息",
    immediatelySend: "立即发送",
    edit: "编辑",
    delete: "删除",
    editing: "编辑中…",
    drag: "拖动排序",
    message: "消息",
    attachments: "{count} 个附件",
    dragInstructions:
      "聚焦排序按钮后按空格键开始，使用上下方向键移动，按空格键确认，按 Escape 取消。",
    dragAnnouncements: {
      start: "已开始排序。",
      over: "消息移至第 {position} 位，共 {count} 条。",
      end: "排序已结束。",
      cancel: "已取消排序。",
    },
  },
  senderMobile: {
    placeholder: "发消息...",
    stopTitle: "停止发送",
    sendTitle: "发送",
    switchToVoiceTitle: "切换到语音输入",
    switchToTextTitle: "切换到文字输入",
    voiceCancelHint: "松手取消",
    voiceSendHint: "松手发送  上移取消",
    voicePressHold: "按住说话",
    cameraTitle: "打开相机",
  },
  voiceInput: {
    retryLabel: "重试",
    connecting: "正在连接语音识别服务...",
    recognizing: "正在识别语音...",
    missingConfig: "请先配置语音识别服务地址或 apiKey。",
    errorDisconnected: "语音识别连接失败，请检查网络代理或请求头扩展后重试。",
    errorConnectionTimeout:
      "语音识别服务连接超时，请检查网络代理或请求头扩展后重试。",
    errorEmptyResult: "未识别到有效语音内容，请重试。",
    errorPermissionDenied: "麦克风权限被拒绝。",
    errorSecureContext:
      "语音识别需要在安全上下文中运行（HTTPS 或 localhost）。",
    errorMicNotSupported: "当前浏览器不支持麦克风采集。",
    errorWebAudio: "当前浏览器不支持 Web Audio API。",
    errorGzip: "当前浏览器不支持 Gzip 压缩流。",
    errorCompression: "当前浏览器不支持 CompressionStream。",
    errorDecompression: "当前浏览器不支持 DecompressionStream。",
    errorWsNotConnected: "WebSocket 尚未建立连接。",
  },
  senderVoice: {
    realtimeLabel: "语音",
    startRealtime: "使用实时语音",
    endRealtime: "结束实时语音",
    muteMicrophone: "关闭麦克风",
    unmuteMicrophone: "打开麦克风",
    showTranscript: "展开对话记录",
    showImmersive: "返回沉浸语音界面",
    phase: {
      idle: "未开始",
      connecting: "正在连接",
      listening: "我在听",
      "user-speaking": "正在聆听",
      thinking: "正在思考",
      "assistant-speaking": "正在回答",
      error: "连接出错",
    },
  },
  quoteReference: {
    summaryDefault: "{count} 条注释",
    textLabel: "所选文本：",
    commentLabel: "用户评论：",
    clearAriaLabel: "清空引用",
    addToConversation: "添加到对话",
    commentPlaceholder: "添加可选评论…",
    deleteAriaLabel: "删除",
    editAriaLabel: "编辑",
    editAnnotationAriaLabel: "编辑第 {index} 条注释",
    cancel: "取消",
    save: "保存",
  },
  longTextTag: {
    tooltip: "粘贴内容超 {maxLength} 字符，点击查看全部",
    overflowTip:
      "仅展示前 {previewLength} 字符，剩余 {restCount} 字符已省略，下载原文查看全部",
  },
  modeSelect: {
    title: "选择模式",
    docLinkLabel: "接入指南",
  },
  thinkingStep: {
    titleDone: "已完成深度思考{durationSuffix}",
    titleDoneDuration: "（耗时{seconds}秒）",
    titleThinking: "思考中...",
  },
  upload: {
    mimeLabel: {
      image: "图片",
      video: "视频",
      audio: "音频",
    },
    uploadingProgress: "上传中...{percent}%",
    uploadButtonLabel: "上传",
    previewUnsupported: "暂不支持预览",
    dropHint: "松开即可添加",
  },
  webSearch: {
    sourcesCount: "{count}个来源",
  },
  promptSet: {
    defaultActionLabel: "体验同款",
  },
} as const;

/**
 * Structural type derived from the zh-CN catalog. English (and any future
 * locale) must be assignable to this — missing/extra keys become compile
 * errors.
 */
export type Messages = Widen<typeof zhCN>;
