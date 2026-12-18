/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { BrowserFloat32PcmPlayer, BrowserPcm16Recorder } from "./audio.js";
import {
  createGreetingEvents,
  createRealtimeEventId,
  createSessionEvent,
  DOUBAO_REALTIME_DEFAULTS,
  parseRealtimeServerEvent,
  uint8ArrayToBase64,
} from "./protocol.js";
import type {
  DoubaoRealtimeServerEvent,
  DoubaoRealtimeVoiceOptions,
  RealtimeVoiceError,
  RealtimeVoiceMessage,
  RealtimeVoicePhase,
  RealtimeVoicePlayer,
  RealtimeVoiceRecorder,
  RealtimeVoiceSnapshot,
  RealtimeVoiceWebSocket,
} from "./types.js";

const SOCKET_OPEN = 1;
const AUDIO_CHUNK_MS = 100;
const AUDIO_SEND_INTERVAL_MS = 100;
const AUDIO_CATCHUP_INTERVAL_MS = 50;
const MAX_AUDIO_QUEUE_MS = 1_500;
const KEEP_AUDIO_QUEUE_MS = 800;
const STALE_AUDIO_MS = 1_500;
const MAX_SOCKET_BUFFERED_BYTES = 512 * 1024;
const MAX_AUDIO_QUEUE_CHUNKS = Math.ceil(MAX_AUDIO_QUEUE_MS / AUDIO_CHUNK_MS);
const KEEP_AUDIO_QUEUE_CHUNKS = Math.ceil(KEEP_AUDIO_QUEUE_MS / AUDIO_CHUNK_MS);

interface PendingAudioChunk {
  bytes: Uint8Array;
  createdAt: number;
}

const INITIAL_SNAPSHOT: RealtimeVoiceSnapshot = {
  phase: "idle",
  messages: [],
  inputLevel: 0,
  microphoneMuted: false,
  speakerMuted: false,
};

function defaultWebSocketFactory(url: string): RealtimeVoiceWebSocket {
  if (typeof WebSocket === "undefined") {
    throw new Error("WebSocket is not available in the current environment.");
  }
  return new WebSocket(url);
}

function resolveWebSocketUrl(url: string) {
  const value = url.trim();
  if (!value) {
    throw new Error("Realtime WebSocket URL is required.");
  }
  if (/^wss?:\/\//i.test(value)) {
    return value;
  }
  if (typeof window === "undefined") {
    return value;
  }

  const resolved = new URL(value, window.location.href);
  if (resolved.protocol === "http:") {
    resolved.protocol = "ws:";
  } else if (resolved.protocol === "https:") {
    resolved.protocol = "wss:";
  }
  return resolved.toString();
}

async function readMessageData(data: unknown) {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof Blob) {
    return data.text();
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  throw new Error("Unsupported realtime WebSocket message payload.");
}

function getInitializationErrorMessage(error: unknown) {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "未获得麦克风权限，请在浏览器设置中允许访问。";
  }
  return error instanceof Error ? error.message : "实时语音初始化失败。";
}

/**
 * Browser-side controller for Doubao's OpenAI-compatible realtime voice
 * protocol. The host supplies an authenticated OpenSpeech WebSocket URL.
 */
export class DoubaoRealtimeVoiceSession {
  private options: DoubaoRealtimeVoiceOptions;
  private readonly listeners = new Set<() => void>();
  private readonly canceledResponseIds = new Set<string>();
  private snapshot: RealtimeVoiceSnapshot = INITIAL_SNAPSHOT;
  private socket: RealtimeVoiceWebSocket | undefined;
  private recorder: RealtimeVoiceRecorder | undefined;
  private player: RealtimeVoicePlayer | undefined;
  private connectToken = 0;
  private connectionTimer: ReturnType<typeof setTimeout> | undefined;
  private audioSendTimer: ReturnType<typeof setTimeout> | undefined;
  private audioQueue: PendingAudioChunk[] = [];
  private sessionReady = false;
  private greetingSent = false;
  private manuallyClosing = false;
  private currentUserMessageId: string | undefined;
  private currentAssistantMessageId: string | undefined;
  private activeResponseId: string | undefined;

  constructor(options: DoubaoRealtimeVoiceOptions) {
    this.options = options;
  }

  updateOptions(options: DoubaoRealtimeVoiceOptions) {
    this.options = options;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  async connect() {
    if (this.snapshot.phase !== "idle" && this.snapshot.phase !== "error") {
      return;
    }

    const token = this.connectToken + 1;
    this.connectToken = token;
    this.manuallyClosing = false;
    this.sessionReady = false;
    this.greetingSent = false;
    this.currentUserMessageId = undefined;
    this.currentAssistantMessageId = undefined;
    this.activeResponseId = undefined;
    this.canceledResponseIds.clear();
    this.clearAudioQueue("connect");
    this.setSnapshot({
      phase: "connecting",
      sessionId: undefined,
      error: undefined,
      inputLevel: 0,
    });
    this.debug("connect.start");

    this.clearConnectionTimer();
    this.connectionTimer = setTimeout(() => {
      if (token === this.connectToken && this.snapshot.phase === "connecting") {
        this.debug("connection.timeout");
        void this.fail({
          code: "connection_timeout",
          message:
            "实时语音初始化或连接超时，请检查网络、麦克风权限与服务配置。",
        });
      }
    }, this.options.connectionTimeoutMs ??
      DOUBAO_REALTIME_DEFAULTS.connectionTimeoutMs);

    const inputSampleRate =
      this.options.inputSampleRate ?? DOUBAO_REALTIME_DEFAULTS.inputSampleRate;
    const outputSampleRate =
      this.options.outputSampleRate ??
      DOUBAO_REALTIME_DEFAULTS.outputSampleRate;
    let recorder: RealtimeVoiceRecorder | undefined;
    let player: RealtimeVoicePlayer | undefined;
    let audioReady: Promise<void> | undefined;

    try {
      recorder =
        this.options.recorderFactory?.() ??
        new BrowserPcm16Recorder({ sampleRate: inputSampleRate });
      player =
        this.options.playerFactory?.({
          sampleRate: outputSampleRate,
          onIdle: this.handlePlayerIdle,
        }) ??
        new BrowserFloat32PcmPlayer({
          sampleRate: outputSampleRate,
          onIdle: this.handlePlayerIdle,
        });
      this.recorder = recorder;
      this.player = player;
      player.setMuted(this.snapshot.speakerMuted);

      // Start browser media APIs before the first async URL lookup yields.
      // AudioContext.resume() and getUserMedia() need the original click's
      // user activation in Chromium; invoking them after await resolveUrl()
      // can leave the initialization promises pending forever.
      audioReady = Promise.all([
        player.prepare(),
        recorder.start({
          onChunk: this.handleAudioChunk,
          onLevel: (inputLevel) => {
            if (token === this.connectToken) {
              this.setSnapshot({ inputLevel });
            }
          },
        }),
      ]).then(() => undefined);
      this.debug("media.start");
      void audioReady.then(
        () => this.debug("media.ready"),
        (error) => {
          if (token !== this.connectToken) {
            return;
          }
          this.debug("media.error");
          void this.fail({ message: getInitializationErrorMessage(error) });
        },
      );

      const configuredUrl = this.options.resolveUrl
        ? await this.options.resolveUrl()
        : this.options.url;
      if (!configuredUrl) {
        throw new Error("Realtime WebSocket URL is required.");
      }
      this.debug("service-url.ready");
      if (token !== this.connectToken) {
        await this.releaseResources(recorder, player);
        return;
      }
      const url = resolveWebSocketUrl(configuredUrl);
      const factory = this.options.webSocketFactory ?? defaultWebSocketFactory;
      this.debug("socket.create");
      const socket = factory(url);
      this.socket = socket;
      socket.onopen = () => {
        if (token !== this.connectToken || this.socket !== socket) {
          socket.close();
          return;
        }
        this.debug("socket.open");
        this.sendJson(createSessionEvent(this.options));
      };
      socket.onmessage = (event) => {
        void this.handleSocketMessage(event.data, token, socket);
      };
      socket.onerror = () => {
        if (token === this.connectToken && this.socket === socket) {
          this.debug("socket.error");
          void this.fail({
            message: "实时语音连接失败，请检查 OpenSpeech 地址与 API Key。",
          });
        }
      };
      socket.onclose = (event) => {
        if (token !== this.connectToken || this.socket !== socket) {
          return;
        }
        this.socket = undefined;
        this.debug("socket.close", {
          code: event.code,
          reason: event.reason,
        });
        if (!this.manuallyClosing && this.snapshot.phase !== "idle") {
          void this.fail({
            code: event.code ? String(event.code) : undefined,
            message: event.reason || "实时语音连接已断开。",
          });
        }
      };
    } catch (error) {
      if (token !== this.connectToken) {
        await this.releaseResources(recorder, player);
        return;
      }
      await this.fail({ message: getInitializationErrorMessage(error) });
      throw error;
    }
  }

  async disconnect() {
    if (this.snapshot.phase === "idle") {
      return;
    }
    this.manuallyClosing = true;
    this.connectToken += 1;
    if (this.socket?.readyState === SOCKET_OPEN) {
      this.sendJson({
        event_id: createRealtimeEventId("close"),
        type: "session.close",
      });
    }
    this.socket?.close(1000, "client closed session");
    this.socket = undefined;
    // Detach the old resources before making the session available again.
    // Their asynchronous shutdown must not overwrite a newer connection.
    const cleanup = this.cleanupResources();
    this.setSnapshot({
      phase: "idle",
      sessionId: undefined,
      inputLevel: 0,
      error: undefined,
    });
    await cleanup;
  }

  async dispose() {
    await this.disconnect();
    this.listeners.clear();
  }

  interrupt() {
    if (!this.sessionReady) {
      return;
    }
    this.cancelActiveResponse("cancel");
    this.setSnapshot({ phase: "listening" });
  }

  /** @deprecated Seeduplex history injection does not trigger a text reply. Use application chat. */
  sendText(_text: string) {
    return false;
  }

  setMicrophoneMuted(muted: boolean) {
    this.setSnapshot({
      microphoneMuted: muted,
      ...(muted ? { inputLevel: 0 } : {}),
    });
  }

  setSpeakerMuted(muted: boolean) {
    this.player?.setMuted(muted);
    this.setSnapshot({ speakerMuted: muted });
  }

  clearMessages() {
    this.currentUserMessageId = undefined;
    this.currentAssistantMessageId = undefined;
    this.activeResponseId = undefined;
    this.canceledResponseIds.clear();
    this.setSnapshot({ messages: [] });
  }

  private readonly handleAudioChunk = (bytes: Uint8Array) => {
    if (!this.sessionReady || this.snapshot.phase === "idle") {
      return;
    }
    const capturedBytes = this.snapshot.microphoneMuted
      ? new Uint8Array(bytes.byteLength)
      : bytes.slice();
    this.audioQueue.push({ bytes: capturedBytes, createdAt: Date.now() });
    if (this.audioQueue.length > MAX_AUDIO_QUEUE_CHUNKS) {
      const dropped = this.audioQueue.length - KEEP_AUDIO_QUEUE_CHUNKS;
      this.audioQueue.splice(0, dropped);
      this.debug("audio.drop", { dropped, reason: "queue_window" });
    }
    this.scheduleAudioSend(0);
  };

  private scheduleAudioSend(delayMs: number) {
    if (this.audioSendTimer || this.audioQueue.length === 0) {
      return;
    }
    this.audioSendTimer = setTimeout(() => {
      this.audioSendTimer = undefined;
      this.flushAudioQueue();
    }, delayMs);
  }

  private flushAudioQueue() {
    const socket = this.socket;
    if (
      !this.sessionReady ||
      !socket ||
      socket.readyState !== SOCKET_OPEN ||
      this.audioQueue.length === 0
    ) {
      return;
    }

    const now = Date.now();
    let staleCount = 0;
    while (
      this.audioQueue[0] &&
      now - this.audioQueue[0].createdAt > STALE_AUDIO_MS
    ) {
      this.audioQueue.shift();
      staleCount += 1;
    }
    if (staleCount > 0) {
      this.debug("audio.drop", { dropped: staleCount, reason: "stale" });
    }
    if (this.audioQueue.length === 0) {
      return;
    }

    if (socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES) {
      if (this.audioQueue.length > KEEP_AUDIO_QUEUE_CHUNKS) {
        const dropped = this.audioQueue.length - KEEP_AUDIO_QUEUE_CHUNKS;
        this.audioQueue.splice(0, dropped);
        this.debug("audio.drop", {
          bufferedAmount: socket.bufferedAmount,
          dropped,
          reason: "socket_backpressure",
        });
      }
      this.scheduleAudioSend(AUDIO_CATCHUP_INTERVAL_MS);
      return;
    }

    const chunk = this.audioQueue.shift();
    if (!chunk) {
      return;
    }
    this.sendJson({
      event_id: createRealtimeEventId("audio"),
      type: "input_audio_buffer.append",
      audio: uint8ArrayToBase64(chunk.bytes),
    });
    if (this.audioQueue.length > 0) {
      this.scheduleAudioSend(
        this.audioQueue.length > 1
          ? AUDIO_CATCHUP_INTERVAL_MS
          : AUDIO_SEND_INTERVAL_MS,
      );
    }
  }

  private async handleSocketMessage(
    data: unknown,
    token: number,
    socket: RealtimeVoiceWebSocket,
  ) {
    try {
      const text = await readMessageData(data);
      if (token !== this.connectToken || this.socket !== socket) {
        return;
      }
      const event = parseRealtimeServerEvent(text);
      this.options.onProtocolEvent?.(event);
      this.handleProtocolEvent(event);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "无法解析实时语音事件。";
      await this.fail({ message });
    }
  }

  private handleProtocolEvent(event: DoubaoRealtimeServerEvent) {
    this.debug("protocol.event", { eventType: event.type });
    switch (event.type) {
      case "session.created":
      case "session.updated": {
        if (!this.sessionReady) {
          this.sessionReady = true;
          this.clearConnectionTimer();
          this.setSnapshot({
            phase: "listening",
            sessionId: event.session?.id,
          });
          this.sendGreeting();
        }
        break;
      }
      case "session.closed": {
        this.manuallyClosing = true;
        this.connectToken += 1;
        this.socket?.close(1000, "server closed session");
        this.socket = undefined;
        void this.cleanupResources().then(() => {
          this.setSnapshot({
            phase: "idle",
            sessionId: undefined,
            inputLevel: 0,
            error: undefined,
          });
        });
        break;
      }
      case "conversation.item.input_audio_transcription.started": {
        if (
          this.activeResponseId ||
          this.snapshot.phase === "thinking" ||
          this.snapshot.phase === "assistant-speaking"
        ) {
          this.cancelActiveResponse("barge_in");
        } else {
          this.player?.stop();
        }
        this.currentUserMessageId =
          event.item_id || createRealtimeEventId("user");
        this.setSnapshot({ phase: "user-speaking", error: undefined });
        break;
      }
      case "conversation.item.input_audio_transcription.delta": {
        const id = this.ensureMessageId("user", event.item_id);
        // Doubao emits the full in-progress ASR hypothesis on every delta
        // (for example "你" -> "你好" -> "你好，请..."). Replacing here
        // avoids duplicating cumulative hypotheses in the transcript.
        this.setStreamingMessageText(id, "user", event.delta ?? "");
        this.setSnapshot({ phase: "user-speaking" });
        break;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const id = this.ensureMessageId("user", event.item_id);
        this.completeMessage(id, "user", event.transcript ?? event.text);
        this.setSnapshot({ phase: "thinking" });
        break;
      }
      case "conversation.item.input_audio_transcription.failed": {
        this.removeMessageIfEmpty(this.currentUserMessageId);
        this.currentUserMessageId = undefined;
        this.setSnapshot({
          phase: "listening",
          error: {
            code: event.error?.code,
            message: event.error?.message || "没有识别出这段语音。",
          },
        });
        break;
      }
      case "response.output_text.delta": {
        if (!this.activateResponse(event.response_id)) {
          break;
        }
        const id = this.ensureMessageId("assistant", event.response_id);
        this.appendMessageText(id, "assistant", event.delta ?? "");
        if (this.snapshot.phase !== "assistant-speaking") {
          this.setSnapshot({ phase: "thinking" });
        }
        break;
      }
      case "response.output_text.done": {
        if (!this.activateResponse(event.response_id)) {
          break;
        }
        const id = this.ensureMessageId("assistant", event.response_id);
        this.completeMessage(id, "assistant", event.text);
        break;
      }
      case "response.output_audio.started": {
        if (!this.activateResponse(event.response_id)) {
          break;
        }
        this.ensureMessageId("assistant", event.response_id);
        this.setSnapshot({ phase: "assistant-speaking" });
        break;
      }
      case "response.output_audio.delta": {
        if (!this.activateResponse(event.response_id)) {
          break;
        }
        if (event.delta) {
          this.player?.push(event.delta);
        }
        this.setSnapshot({ phase: "assistant-speaking" });
        break;
      }
      case "response.output_audio.done": {
        if (!this.activateResponse(event.response_id)) {
          break;
        }
        this.markMessageCompleted(this.currentAssistantMessageId);
        if (!this.player?.hasPendingAudio()) {
          this.setSnapshot({ phase: "listening" });
        }
        break;
      }
      case "response.done": {
        if (this.isCanceledResponse(event.response_id)) {
          if (event.response_id) {
            this.canceledResponseIds.delete(event.response_id);
          }
          break;
        }
        if (!this.activateResponse(event.response_id)) {
          break;
        }
        this.markMessageCompleted(this.currentAssistantMessageId);
        if (!event.response_id || this.activeResponseId === event.response_id) {
          this.activeResponseId = undefined;
        }
        if (!this.player?.hasPendingAudio()) {
          this.setSnapshot({ phase: "listening" });
        }
        break;
      }
      case "error": {
        void this.fail({
          code: event.error?.code,
          message: event.error?.message || "实时语音服务返回错误。",
        });
        break;
      }
      default:
        break;
    }
  }

  private sendGreeting() {
    if (this.greetingSent || this.options.greeting === false) {
      return;
    }
    const greeting = this.options.greeting?.trim();
    if (!greeting) {
      return;
    }
    this.greetingSent = true;
    for (const event of createGreetingEvents(greeting)) {
      this.sendJson(event);
    }
    this.setSnapshot({ phase: "thinking" });
  }

  private activateResponse(responseId?: string) {
    if (!responseId) {
      return true;
    }
    if (this.canceledResponseIds.has(responseId)) {
      return false;
    }
    if (this.activeResponseId && this.activeResponseId !== responseId) {
      return false;
    }
    this.activeResponseId = responseId;
    return true;
  }

  private isCanceledResponse(responseId?: string) {
    return Boolean(responseId && this.canceledResponseIds.has(responseId));
  }

  private cancelActiveResponse(eventPrefix: string) {
    const responseId = this.activeResponseId ?? this.currentAssistantMessageId;
    if (responseId) {
      this.canceledResponseIds.add(responseId);
    }
    this.sendJson({
      event_id: createRealtimeEventId(eventPrefix),
      type: "response.cancel",
    });
    this.player?.stop();
    this.clearAudioQueue("interrupt");
    this.markMessageCompleted(this.currentAssistantMessageId);
    this.currentAssistantMessageId = undefined;
    this.activeResponseId = undefined;
    this.debug("response.cancel", responseId ? { responseId } : undefined);
  }

  private ensureMessageId(role: "user" | "assistant", suggestedId?: string) {
    if (role === "user") {
      if (suggestedId && this.currentUserMessageId !== suggestedId) {
        this.currentUserMessageId = suggestedId;
      }
      this.currentUserMessageId ??=
        suggestedId || createRealtimeEventId("user");
      return this.currentUserMessageId;
    }
    if (suggestedId && this.currentAssistantMessageId !== suggestedId) {
      this.currentAssistantMessageId = suggestedId;
    }
    this.currentAssistantMessageId ??=
      suggestedId || createRealtimeEventId("assistant");
    return this.currentAssistantMessageId;
  }

  private appendMessageText(
    id: string,
    role: "user" | "assistant",
    delta: string,
  ) {
    const existing = this.snapshot.messages.find(
      (message) => message.id === id,
    );
    this.upsertMessage({
      id,
      role,
      text: `${existing?.text ?? ""}${delta}`,
      status: "streaming",
    });
  }

  private setStreamingMessageText(
    id: string,
    role: "user" | "assistant",
    text: string,
  ) {
    const existing = this.snapshot.messages.find(
      (message) => message.id === id,
    );
    const nextText = text.trim() ? text : (existing?.text ?? "");
    if (!nextText.trim()) {
      return;
    }
    this.upsertMessage({
      id,
      role,
      text: nextText,
      status: "streaming",
    });
  }

  private completeMessage(
    id: string,
    role: "user" | "assistant",
    finalText?: string,
  ) {
    const existing = this.snapshot.messages.find(
      (message) => message.id === id,
    );
    const nextText = finalText?.trim() ? finalText : (existing?.text ?? "");
    if (!nextText.trim()) {
      this.removeMessageIfEmpty(id);
      if (role === "user") {
        this.currentUserMessageId = undefined;
      }
      return;
    }
    this.upsertMessage({
      id,
      role,
      text: nextText,
      status: "completed",
    });
    if (role === "user") {
      this.currentUserMessageId = undefined;
    }
  }

  private markMessageCompleted(id?: string) {
    if (!id) {
      return;
    }
    const message = this.snapshot.messages.find((item) => item.id === id);
    if (message) {
      this.upsertMessage({ ...message, status: "completed" });
    }
  }

  private removeMessageIfEmpty(id?: string) {
    if (!id) {
      return;
    }
    const messages = this.snapshot.messages.filter(
      (message) => message.id !== id || message.text.trim(),
    );
    if (messages.length !== this.snapshot.messages.length) {
      this.setSnapshot({ messages });
    }
  }

  private upsertMessage(message: RealtimeVoiceMessage) {
    const index = this.snapshot.messages.findIndex(
      (item) => item.id === message.id,
    );
    const messages = [...this.snapshot.messages];
    if (index === -1) {
      messages.push(message);
    } else {
      messages[index] = message;
    }
    this.setSnapshot({ messages });
  }

  private readonly handlePlayerIdle = () => {
    if (this.snapshot.phase === "assistant-speaking" && this.sessionReady) {
      this.setSnapshot({ phase: "listening" });
    }
  };

  private sendJson(event: Record<string, unknown>) {
    if (!this.socket || this.socket.readyState !== SOCKET_OPEN) {
      return false;
    }
    this.socket.send(JSON.stringify(event));
    return true;
  }

  private async fail(error: RealtimeVoiceError) {
    if (this.snapshot.phase === "error" && this.snapshot.error === error) {
      return;
    }
    this.connectToken += 1;
    this.manuallyClosing = true;
    const socket = this.socket;
    this.socket = undefined;
    // Publish the failure before touching the socket or media resources.
    // Closing a failed browser WebSocket can itself throw, while browser media
    // promises can remain pending. Neither cleanup path may keep the UI in
    // "connecting".
    this.setSnapshot({
      phase: "error",
      sessionId: undefined,
      inputLevel: 0,
      error,
    });
    this.debug("connection.failed", {
      code: error.code,
    });
    try {
      socket?.close();
    } catch {
      this.debug("socket.close-error");
    }
    await this.cleanupResources();
  }

  private async cleanupResources() {
    this.clearConnectionTimer();
    this.clearAudioQueue("cleanup");
    const recorder = this.recorder;
    const player = this.player;
    this.recorder = undefined;
    this.player = undefined;
    this.sessionReady = false;
    this.activeResponseId = undefined;
    this.canceledResponseIds.clear();
    await this.releaseResources(recorder, player);
  }

  private async releaseResources(
    recorder?: RealtimeVoiceRecorder,
    player?: RealtimeVoicePlayer,
  ) {
    if (this.recorder === recorder) {
      this.recorder = undefined;
    }
    if (this.player === player) {
      this.player = undefined;
    }
    await Promise.allSettled([recorder?.stop(), player?.destroy()]);
  }

  private clearAudioQueue(reason: string) {
    if (this.audioSendTimer) {
      clearTimeout(this.audioSendTimer);
      this.audioSendTimer = undefined;
    }
    const dropped = this.audioQueue.length;
    this.audioQueue = [];
    if (dropped > 0) {
      this.debug("audio.drop", { dropped, reason });
    }
  }

  private clearConnectionTimer() {
    if (this.connectionTimer) {
      clearTimeout(this.connectionTimer);
      this.connectionTimer = undefined;
    }
  }

  private setSnapshot(patch: Partial<RealtimeVoiceSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private debug(type: string, detail?: Record<string, unknown>) {
    this.options.onDebug?.({ type, detail });
  }
}

export function getRealtimeVoicePhaseLabel(phase: RealtimeVoicePhase) {
  switch (phase) {
    case "idle":
      return "未开始";
    case "connecting":
      return "正在连接";
    case "listening":
      return "我在听";
    case "user-speaking":
      return "正在聆听";
    case "thinking":
      return "正在思考";
    case "assistant-speaking":
      return "正在回答";
    case "error":
      return "连接出错";
  }
}
