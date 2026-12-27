/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { base64ToFloat32Array } from "./protocol.js";
import type {
  RealtimeVoicePlayer,
  RealtimeVoiceRecorder,
  RealtimeVoiceRecorderCallbacks,
} from "./types.js";

const AUDIO_FRAME_MS = 100;
const DEFAULT_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
};

const RECORDER_WORKLET_SOURCE = `
class AgenticRealtimeRecorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.bufferLength = options.processorOptions.bufferLength;
    this.buffer = new Float32Array(this.bufferLength);
    this.offset = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;

    let inputOffset = 0;
    while (inputOffset < channel.length) {
      const writable = Math.min(
        this.bufferLength - this.offset,
        channel.length - inputOffset,
      );
      this.buffer.set(
        channel.subarray(inputOffset, inputOffset + writable),
        this.offset,
      );
      this.offset += writable;
      inputOffset += writable;

      if (this.offset === this.bufferLength) {
        const output = this.buffer;
        this.port.postMessage({ type: "audio", samples: output }, [output.buffer]);
        this.buffer = new Float32Array(this.bufferLength);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("agentic-realtime-recorder", AgenticRealtimeRecorder);
`;

function resampleLinear(
  input: Float32Array,
  sourceRate: number,
  targetRate: number,
) {
  if (sourceRate === targetRate) {
    return input;
  }

  const outputLength = Math.max(
    1,
    Math.round(input.length * (targetRate / sourceRate)),
  );
  const output = new Float32Array(outputLength);
  const ratio = sourceRate / targetRate;
  for (let index = 0; index < outputLength; index += 1) {
    const position = index * ratio;
    const leftIndex = Math.floor(position);
    const rightIndex = Math.min(leftIndex + 1, input.length - 1);
    const mix = position - leftIndex;
    const left = input[leftIndex] ?? 0;
    const right = input[rightIndex] ?? left;
    output[index] = left + (right - left) * mix;
  }
  return output;
}

function float32ToPcm16(input: Float32Array) {
  const output = new Int16Array(input.length);
  for (let index = 0; index < input.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, input[index] ?? 0));
    output[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return new Uint8Array(output.buffer);
}

function calculateInputLevel(input: Float32Array) {
  if (input.length === 0) {
    return 0;
  }
  let sum = 0;
  for (const sample of input) {
    sum += sample * sample;
  }
  const rms = Math.sqrt(sum / input.length);
  return Math.max(0, Math.min(1, rms * 5));
}

export interface BrowserPcm16RecorderOptions {
  sampleRate?: number;
  audioConstraints?: MediaTrackConstraints;
}

/** Captures 100ms mono PCM16 frames and resamples them to the requested rate. */
export class BrowserPcm16Recorder implements RealtimeVoiceRecorder {
  private readonly targetSampleRate: number;
  private readonly audioConstraints: MediaTrackConstraints;
  private audioContext: AudioContext | undefined;
  private stream: MediaStream | undefined;
  private source: MediaStreamAudioSourceNode | undefined;
  private worklet: AudioWorkletNode | undefined;
  private silentGain: GainNode | undefined;
  private workletUrl: string | undefined;
  private startGeneration = 0;
  private starting = false;

  constructor(options: BrowserPcm16RecorderOptions = {}) {
    this.targetSampleRate = options.sampleRate ?? 16_000;
    this.audioConstraints =
      options.audioConstraints ?? DEFAULT_AUDIO_CONSTRAINTS;
  }

  private async releaseResources(resources: {
    audioContext?: AudioContext;
    stream?: MediaStream;
    source?: MediaStreamAudioSourceNode;
    worklet?: AudioWorkletNode;
    silentGain?: GainNode;
    workletUrl?: string;
  }) {
    resources.worklet?.disconnect();
    resources.source?.disconnect();
    resources.silentGain?.disconnect();
    resources.stream?.getTracks().forEach((track) => track.stop());
    if (resources.audioContext && resources.audioContext.state !== "closed") {
      await resources.audioContext.close();
    }
    if (resources.workletUrl) {
      URL.revokeObjectURL(resources.workletUrl);
    }
  }

  async start(callbacks: RealtimeVoiceRecorderCallbacks) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("The current browser does not support microphone input.");
    }
    if (typeof AudioWorkletNode === "undefined") {
      throw new Error("The current browser does not support AudioWorklet.");
    }
    if (this.audioContext || this.starting) {
      return;
    }

    const generation = ++this.startGeneration;
    this.starting = true;

    let stream: MediaStream | undefined;
    let audioContext: AudioContext | undefined;
    let workletUrl: string | undefined;
    let source: MediaStreamAudioSourceNode | undefined;
    let worklet: AudioWorkletNode | undefined;
    let silentGain: GainNode | undefined;

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: this.audioConstraints,
      });
      if (generation !== this.startGeneration) {
        await this.releaseResources({ stream });
        return;
      }

      audioContext = new AudioContext({ latencyHint: "interactive" });
      workletUrl = URL.createObjectURL(
        new Blob([RECORDER_WORKLET_SOURCE], {
          type: "application/javascript",
        }),
      );
      this.stream = stream;
      this.audioContext = audioContext;
      this.workletUrl = workletUrl;

      await audioContext.audioWorklet.addModule(workletUrl);
      if (generation !== this.startGeneration) {
        await this.releaseResources({ stream, audioContext, workletUrl });
        return;
      }

      const frameLength = Math.round(
        (audioContext.sampleRate * AUDIO_FRAME_MS) / 1000,
      );
      worklet = new AudioWorkletNode(audioContext, "agentic-realtime-recorder", {
        processorOptions: { bufferLength: frameLength },
      });
      source = audioContext.createMediaStreamSource(stream);
      silentGain = audioContext.createGain();
      silentGain.gain.value = 0;

      const activeAudioContext = audioContext;
      worklet.port.onmessage = (event: MessageEvent) => {
        if (
          generation !== this.startGeneration ||
          event.data?.type !== "audio"
        ) {
          return;
        }
        const sourceSamples = event.data.samples as Float32Array;
        const samples = resampleLinear(
          sourceSamples,
          activeAudioContext.sampleRate,
          this.targetSampleRate,
        );
        callbacks.onLevel(calculateInputLevel(samples));
        callbacks.onChunk(float32ToPcm16(samples));
      };

      source.connect(worklet);
      worklet.connect(silentGain);
      silentGain.connect(audioContext.destination);
      this.source = source;
      this.worklet = worklet;
      this.silentGain = silentGain;

      await audioContext.resume();
      if (generation !== this.startGeneration) {
        await this.releaseResources({
          stream,
          audioContext,
          workletUrl,
          source,
          worklet,
          silentGain,
        });
        return;
      }
    } catch (error) {
      if (generation === this.startGeneration) {
        await this.stop();
      } else {
        await this.releaseResources({
          stream,
          audioContext,
          workletUrl,
          source,
          worklet,
          silentGain,
        });
      }
      throw error;
    } finally {
      if (generation === this.startGeneration) {
        this.starting = false;
      }
    }
  }

  async stop() {
    this.startGeneration += 1;
    this.starting = false;

    const resources = {
      audioContext: this.audioContext,
      stream: this.stream,
      source: this.source,
      worklet: this.worklet,
      silentGain: this.silentGain,
      workletUrl: this.workletUrl,
    };

    this.audioContext = undefined;
    this.stream = undefined;
    this.source = undefined;
    this.worklet = undefined;
    this.silentGain = undefined;
    this.workletUrl = undefined;

    await this.releaseResources(resources);
  }
}

export interface BrowserFloat32PcmPlayerOptions {
  sampleRate?: number;
  onIdle?: () => void;
}

/** Schedules Doubao's raw little-endian Float32 PCM without gaps. */
export class BrowserFloat32PcmPlayer implements RealtimeVoicePlayer {
  private readonly sampleRate: number;
  private readonly onIdle: (() => void) | undefined;
  private audioContext: AudioContext | undefined;
  private gain: GainNode | undefined;
  private nextStartTime = 0;
  private muted = false;
  private readonly sources = new Set<AudioBufferSourceNode>();

  constructor(options: BrowserFloat32PcmPlayerOptions = {}) {
    this.sampleRate = options.sampleRate ?? 24_000;
    this.onIdle = options.onIdle;
  }

  async prepare() {
    if (!this.audioContext) {
      this.audioContext = new AudioContext({ latencyHint: "interactive" });
      this.gain = this.audioContext.createGain();
      this.gain.gain.value = this.muted ? 0 : 1;
      this.gain.connect(this.audioContext.destination);
    }
    if (this.audioContext.state === "suspended") {
      await this.audioContext.resume();
    }
  }

  push(base64Pcm: string) {
    const context = this.audioContext;
    const gain = this.gain;
    if (!context || !gain || !base64Pcm) {
      return;
    }

    const pcm = base64ToFloat32Array(base64Pcm);
    if (pcm.length === 0) {
      return;
    }
    const audioBuffer = context.createBuffer(1, pcm.length, this.sampleRate);
    const channel = audioBuffer.getChannelData(0);
    for (let index = 0; index < pcm.length; index += 1) {
      const sample = pcm[index] ?? 0;
      channel[index] = Number.isFinite(sample)
        ? Math.max(-1, Math.min(1, sample))
        : 0;
    }

    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(gain);
    const startAt = Math.max(context.currentTime + 0.015, this.nextStartTime);
    this.nextStartTime = startAt + audioBuffer.duration;
    this.sources.add(source);
    source.onended = () => {
      source.disconnect();
      this.sources.delete(source);
      if (this.sources.size === 0) {
        this.nextStartTime = 0;
        this.onIdle?.();
      }
    };
    source.start(startAt);
  }

  stop() {
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // The source may already have completed between iteration and stop().
      }
      source.disconnect();
    }
    this.sources.clear();
    this.nextStartTime = 0;
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    if (this.gain && this.audioContext) {
      this.gain.gain.setValueAtTime(
        muted ? 0 : 1,
        this.audioContext.currentTime,
      );
    }
  }

  hasPendingAudio() {
    return this.sources.size > 0;
  }

  async destroy() {
    this.stop();
    this.gain?.disconnect();
    if (this.audioContext && this.audioContext.state !== "closed") {
      await this.audioContext.close();
    }
    this.gain = undefined;
    this.audioContext = undefined;
  }
}
