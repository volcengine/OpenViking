/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../../../config-provider";

import { useEffect, useRef, useState } from "react";

import type { SenderRealtimeVoiceController } from "./interface";

const VERTEX_SHADER = `#version 300 es
in vec2 aPosition;
out vec2 vUv;
out vec2 vSdfPosition;

void main() {
  vUv = aPosition * 0.5 + 0.5;
  vSdfPosition = aPosition;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const INTERIOR_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform float uTime;
uniform float uLevel;
uniform float uPhase;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);

  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0)), f.x),
    f.y
  );
}

float fbm(vec2 p) {
  float value = 0.0;
  float amplitude = 0.52;
  mat2 rotation = mat2(0.80, -0.60, 0.60, 0.80);

  for (int i = 0; i < 4; i++) {
    value += amplitude * noise(p);
    p = rotation * p * 2.03 + 7.13;
    amplitude *= 0.48;
  }

  return value;
}

void main() {
  vec2 p = (vUv - 0.5) * 2.0;
  float speaking = step(2.5, uPhase);
  float energy = max(uLevel, 0.18 * speaking);
  float time = uTime * 0.24;

  float fieldA = fbm(p * 0.82 + vec2(time, -time * 0.62));
  float fieldB = fbm(p * 1.08 + vec2(-time * 0.54, time * 0.76));
  float fieldC = fbm(p * 1.62 + vec2(time * 0.38, time * 0.47));
  vec2 warped =
    p +
    vec2(fieldA - fieldB, fieldB - fieldC) * mix(0.16, 0.3, energy);
  float cloudCenter = 0.12 + sin(time * 0.82) * 0.16;
  float mainCloud =
    exp(-pow((warped.x - cloudCenter) * 1.38, 2.0)) *
    mix(0.22, 0.29, fieldB);
  float sideCloud =
    exp(-pow((warped.x + 0.62 + sin(time * 0.37) * 0.08) * 2.45, 2.0)) *
    0.11;

  float horizon =
    warped.y +
    sin((warped.x + fieldB * 0.18) * 1.82 - time * 1.7) *
      mix(0.09, 0.17, energy) +
    sin(warped.x * 3.45 + time * 0.93 + fieldC * 2.1) * 0.045 +
    (fieldA - 0.5) * 0.3 +
    (fieldC - 0.5) * 0.1 -
    mainCloud -
    sideCloud;
  float upperMask = smoothstep(-0.34, 0.34, horizon);

  vec3 amlPrimary = vec3(0.322, 0.322, 1.0);
  vec3 amlSoft = vec3(0.557, 0.588, 1.0);
  vec3 amlMist = vec3(0.929, 0.937, 0.988);
  vec3 amlPearl = vec3(0.961, 0.969, 1.0);

  float upperVariation = smoothstep(0.18, 0.88, fieldB);
  vec3 upper = mix(amlPrimary, amlSoft, upperVariation * 0.6);
  vec3 lower = mix(
    amlPearl,
    amlMist,
    smoothstep(0.2, 0.86, fieldA) * 0.42
  );
  vec3 color = mix(lower, upper, upperMask);

  float fogBand = exp(-pow(horizon * 2.15, 2.0));
  color = mix(color, vec3(0.89, 0.91, 1.0), fogBand * 0.3);

  float softLight = exp(-dot(p - vec2(-0.34, 0.28), p - vec2(-0.34, 0.28)) * 2.2);
  color = mix(color, vec3(0.675, 0.706, 1.0), softLight * 0.08);

  if (uPhase > 5.5) {
    color = mix(color, vec3(1.0, 0.72, 0.75), 0.38);
  }

  fragColor = vec4(color, 1.0);
}`;

const COMPOSITE_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
in vec2 vSdfPosition;
out vec4 fragColor;

uniform sampler2D uInteriorTexture;
uniform float uMicLevel;
uniform float uSurfaceScale;
uniform float uUserSpeakingScale;
uniform float uConnectionRevealAmount;

const float USER_SPEAKING_BASE_SCALE_REDUCTION = 0.075;
const float USER_SPEAKING_MIC_PULSE_SCALE = 0.085;
const float MIN_ORB_SCALE = 0.9;

float easeInOut(float value) {
  return value * value * (3.0 - 2.0 * value);
}

void main() {
  float reveal = easeInOut(clamp(uConnectionRevealAmount, 0.0, 1.0));
  float baseScale =
    1.0 - uUserSpeakingScale * USER_SPEAKING_BASE_SCALE_REDUCTION;
  float pulseScale =
    uUserSpeakingScale * uMicLevel * USER_SPEAKING_MIC_PULSE_SCALE;
  float voiceScale = max(baseScale + pulseScale, MIN_ORB_SCALE);
  float revealScale = mix(0.055, 1.0, reveal);
  float totalScale = voiceScale * uSurfaceScale * revealScale;

  vec2 orbPosition = vSdfPosition / max(totalScale, 0.001);
  float sdf = length(orbPosition) - 0.99;
  float antialias = max(fwidth(sdf) * 1.35, 0.001);
  float bodyAlpha = 1.0 - smoothstep(-antialias, antialias, sdf);

  vec2 textureUv = orbPosition * 0.5 + 0.5;
  vec3 interior = texture(uInteriorTexture, textureUv).rgb;
  float edgeLight =
    (1.0 - smoothstep(0.0, 0.045, abs(sdf))) * bodyAlpha * 0.055;
  interior = mix(interior, vec3(0.929, 0.937, 1.0), edgeLight);

  fragColor = vec4(interior * bodyAlpha, bodyAlpha);
}`;

const PHASE_VALUE: Record<SenderRealtimeVoiceController["phase"], number> = {
  idle: 0,
  connecting: 1,
  listening: 2,
  "user-speaking": 3,
  thinking: 4,
  "assistant-speaking": 5,
  error: 6,
};

type RealtimeVoiceOrbProps = {
  compact?: boolean;
  inputLevel: number;
  phase: SenderRealtimeVoiceController["phase"];
};

type OrbRenderer = {
  dispose: () => void;
  render: (
    time: number,
    level: number,
    phase: number,
    reveal: number,
    userSpeaking: number,
  ) => void;
  resize: () => void;
};

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
) {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error("Unable to create WebGL shader.");
  }

  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "Unknown shader error.";
    gl.deleteShader(shader);
    throw new Error(log);
  }

  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
) {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);
    throw new Error("Unable to create WebGL program.");
  }

  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.bindAttribLocation(program, 0, "aPosition");
  gl.linkProgram(program);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? "Unknown program error.";
    gl.deleteProgram(program);
    throw new Error(log);
  }

  return program;
}

function requireUniform(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  name: string,
) {
  const location = gl.getUniformLocation(program, name);
  if (!location) {
    throw new Error(`Missing WebGL uniform: ${name}`);
  }
  return location;
}

function createOrbRenderer(canvas: HTMLCanvasElement): OrbRenderer {
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    depth: false,
    premultipliedAlpha: true,
    powerPreference: "high-performance",
  });
  if (!gl) {
    throw new Error("WebGL2 is unavailable.");
  }

  const interiorProgram = createProgram(
    gl,
    VERTEX_SHADER,
    INTERIOR_FRAGMENT_SHADER,
  );
  const compositeProgram = createProgram(
    gl,
    VERTEX_SHADER,
    COMPOSITE_FRAGMENT_SHADER,
  );
  const buffer = gl.createBuffer();
  const framebuffer = gl.createFramebuffer();
  const texture = gl.createTexture();
  if (!buffer || !framebuffer || !texture) {
    throw new Error("Unable to create WebGL render resources.");
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    texture,
    0,
  );
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  const interiorUniforms = {
    level: requireUniform(gl, interiorProgram, "uLevel"),
    phase: requireUniform(gl, interiorProgram, "uPhase"),
    time: requireUniform(gl, interiorProgram, "uTime"),
  };
  const compositeUniforms = {
    connectionReveal: requireUniform(
      gl,
      compositeProgram,
      "uConnectionRevealAmount",
    ),
    interiorTexture: requireUniform(gl, compositeProgram, "uInteriorTexture"),
    micLevel: requireUniform(gl, compositeProgram, "uMicLevel"),
    surfaceScale: requireUniform(gl, compositeProgram, "uSurfaceScale"),
    userSpeaking: requireUniform(gl, compositeProgram, "uUserSpeakingScale"),
  };

  let textureWidth = 0;
  let textureHeight = 0;

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(rect.width * pixelRatio));
    const height = Math.max(1, Math.round(rect.height * pixelRatio));
    if (canvas.width === width && canvas.height === height) {
      return;
    }

    canvas.width = width;
    canvas.height = height;
    textureWidth = width;
    textureHeight = height;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      textureWidth,
      textureHeight,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
  };

  const render = (
    time: number,
    level: number,
    phase: number,
    reveal: number,
    userSpeaking: number,
  ) => {
    resize();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.viewport(0, 0, textureWidth, textureHeight);
    gl.useProgram(interiorProgram);
    gl.uniform1f(interiorUniforms.time, time);
    gl.uniform1f(interiorUniforms.level, level);
    gl.uniform1f(interiorUniforms.phase, phase);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(compositeProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(compositeUniforms.interiorTexture, 0);
    gl.uniform1f(compositeUniforms.micLevel, level);
    gl.uniform1f(compositeUniforms.surfaceScale, 0.99);
    gl.uniform1f(compositeUniforms.userSpeaking, userSpeaking);
    gl.uniform1f(compositeUniforms.connectionReveal, reveal);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  };

  return {
    dispose: () => {
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(framebuffer);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(interiorProgram);
      gl.deleteProgram(compositeProgram);
    },
    render,
    resize,
  };
}

const clampLevel = (value: number) => Math.min(Math.max(value, 0), 1);

export function RealtimeVoiceOrb({
  compact = false,
  inputLevel,
  phase,
}: RealtimeVoiceOrbProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const levelRef = useRef(inputLevel);
  const phaseRef = useRef(phase);
  const [webglReady, setWebglReady] = useState(false);

  levelRef.current = inputLevel;
  phaseRef.current = phase;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    let renderer: OrbRenderer;
    try {
      renderer = createOrbRenderer(canvas);
    } catch {
      setWebglReady(false);
      return;
    }

    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(renderer.resize);
    resizeObserver?.observe(canvas);

    let animationFrame = 0;
    let smoothedLevel = clampLevel(levelRef.current);
    let smoothedUserSpeaking = phaseRef.current === "user-speaking" ? 1 : 0;
    const startedAt = performance.now();
    let previousFrame = startedAt;

    const draw = (now: number) => {
      const elapsedSeconds = Math.min((now - previousFrame) / 1000, 0.05);
      previousFrame = now;
      const microphoneLevel = clampLevel(levelRef.current);
      const targetLevel =
        phaseRef.current === "assistant-speaking"
          ? 0.44 +
            Math.sin(now * 0.00135) * 0.08 +
            Math.sin(now * 0.00053) * 0.04
          : phaseRef.current === "user-speaking"
            ? 0.16 + microphoneLevel * 0.62
            : 0.14;
      const smoothing = 1 - Math.exp(-elapsedSeconds * 3.6);
      smoothedLevel += (targetLevel - smoothedLevel) * smoothing;
      const speakingSmoothing = 1 - Math.exp(-elapsedSeconds * 3);
      const targetUserSpeaking = phaseRef.current === "user-speaking" ? 1 : 0;
      smoothedUserSpeaking +=
        (targetUserSpeaking - smoothedUserSpeaking) * speakingSmoothing;
      const reveal = reducedMotion ? 1 : Math.min((now - startedAt) / 680, 1);

      renderer.render(
        reducedMotion ? 0 : now / 1000,
        smoothedLevel,
        PHASE_VALUE[phaseRef.current],
        reveal,
        smoothedUserSpeaking,
      );

      if (!reducedMotion) {
        animationFrame = requestAnimationFrame(draw);
      }
    };

    setWebglReady(true);
    animationFrame = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(animationFrame);
      resizeObserver?.disconnect();
      renderer.dispose();
    };
  }, []);

  return (
    <span
      aria-hidden="true"
      className={`${prefixCls}-voice-orb ${compact ? "is-compact" : ""} ${webglReady ? "has-webgl" : ""}`}
      data-phase={phase}
    >
      <span className={`${prefixCls}-voice-orb-fallback`} />
      <canvas className={`${prefixCls}-voice-orb-canvas`} ref={canvasRef} />
    </span>
  );
}
