/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import cn from "clsx";

export interface GlowBorderProps {
  /**
   * 圆角。默认 "auto"：运行时从父容器实际计算样式读取 border-radius，
   * 业务通过 className/style 改圆角也能自动贴合；传数字则强制指定。
   * @default "auto"
   */
  radius?: number | "auto";
  /**
   * 光环描边宽度。默认 "auto"：跟随父容器实际 border-width；传数字则强制指定。
   * @default "auto"
   */
  strokeWidth?: number | "auto";
  /** 彩色光段占周长比例（0~1） @default 0.5 */
  segment?: number;
  /** 绕行一圈耗时（秒） @default 2.7 */
  duration?: number;
  /**
   * 播放圈数：有限值播完自动淡出消失（进场强调）；`Infinity` 则无限循环（常亮流动）。
   * @default 1
   */
  loops?: number;
  /**
   * 触发时机："mount" 挂载即播；"manual" 挂载不播，需通过 ref 调用 `play()`。
   * @default "mount"
   */
  trigger?: "mount" | "manual";
  /** 渐变色标（沿光段方向） */
  colors?: string[];
  /** 非光段区域的静态底环颜色 @default var(--color-border-2) */
  baseColor?: string;
  className?: string;
}

/** 命令式句柄（对齐文档 controller 的 play/stop）。 */
export interface GlowBorderInstance {
  /** 开始/重新播放一轮流光（会从头重启动画）。 */
  play: () => void;
  /** 停止流光（回到仅静态底环的隐藏态）。 */
  stop: () => void;
}

const DEFAULT_COLORS = [
  "rgb(var(--primary-6))",
  "rgb(var(--primary-4))",
  "rgb(var(--primary-2))",
  "rgb(var(--warning-4))",
];
// 读不到计算样式时的兜底值，与 Sender 默认 less 对齐
const FALLBACK_RADIUS = 16;
const FALLBACK_STROKE = 1.5;
// 羽化层数：多层 rect 叠加 + opacity 指数衰减，形成彗星尾般的平滑渐隐拖尾
const FADE_LAYERS = 12;
// 指数衰减系数：opacity ∝ exp(-DECAY * t)，越大尾巴越短越锐利（对齐 vedesign 规格）
const DECAY = 4;

/**
 * 边框流光层（对齐 vedesign「Shimmer Border 流光边框」规格）：
 * 绝对定位的 SVG 覆盖层，用 12 层圆角矩形 rect 叠加，每层 opacity 沿 exp(-4t)
 * 指数衰减，形成首尾羽化的彗星拖尾；通过 stroke-dashoffset 让光段沿圆角矩形
 * 「实际周长」匀速绕行（不同于 conic-gradient 的按角度扫描，扁矩形上也真正匀速）。
 *
 * 正确性：radius / strokeWidth 默认从父容器的 getComputedStyle 实时读取，
 * 因此业务用 className/style 改了 border-radius、border-width 也能自动贴合，不会错位。
 * 尺寸变化由 ResizeObserver 跟踪（同一回调里一并重读圆角/边宽）。
 *
 * 自身在 padding box 内绘制「静态底环 + 移动羽化光段」，不受容器 overflow:hidden 裁切；
 * pointer-events:none 不拦截交互、不改动同级 DOM。想移除只需删掉此组件引用即可。
 * 父容器需 position: relative。
 *
 * 播放模型（对齐文档 loops/trigger）：
 *   - loops 有限值 → 播完 loops 圈后淡出消失（进场强调，文档默认 1）；
 *   - loops=Infinity → 无限循环常亮流动；
 *   - trigger="mount" 挂载即播；"manual" 挂载不播，需经 ref 调 play()。
 */
export const GlowBorder = forwardRef<GlowBorderInstance, GlowBorderProps>(
  function GlowBorder(props, ref) {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("sender");

    const {
      radius = "auto",
      strokeWidth = "auto",
      segment = 0.5,
      duration = 2.7,
      loops = 1,
      trigger = "mount",
      colors = DEFAULT_COLORS,
      baseColor = "var(--color-border-2)",
      className,
    } = props;

    const isLoop = loops === Infinity;
    // playing 决定是否挂动画类；playToken 变化触发 rect 重挂 → 让 CSS 动画从头重播
    const [playing, setPlaying] = useState(trigger === "mount");
    const [playToken, setPlayToken] = useState(0);

    useImperativeHandle(ref, () => ({
      play: () => {
        setPlaying(true);
        setPlayToken((t) => t + 1);
      },
      stop: () => setPlaying(false),
    }));

    const gradientId = useId();
    const hostRef = useRef<HTMLDivElement>(null);
    // w/h 为 padding box 尺寸；radius/border 为从父容器实测的外圆角与边宽
    const [box, setBox] = useState({
      w: 0,
      h: 0,
      radius: FALLBACK_RADIUS,
      border: FALLBACK_STROKE,
    });

    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;
      // GlowBorder 是 Sender 容器的直接子节点，parentElement 即带边框的容器
      const target = host.parentElement;

      const sync = () => {
        // host 为 absolute inset:0，其 rect 即容器 padding box（边框内侧）尺寸
        const rect = host.getBoundingClientRect();
        let cssRadius = FALLBACK_RADIUS;
        let cssBorder = FALLBACK_STROKE;
        if (target) {
          const cs = getComputedStyle(target);
          // 从真实渲染样式读取，业务改 CSS（className/style）也能拿到最终值
          const r = parseFloat(cs.borderTopLeftRadius);
          const b = parseFloat(cs.borderTopWidth);
          if (!Number.isNaN(r)) cssRadius = r;
          if (!Number.isNaN(b)) cssBorder = b;
        }
        setBox({
          w: rect.width,
          h: rect.height,
          radius: radius === "auto" ? cssRadius : radius,
          border: strokeWidth === "auto" ? cssBorder : strokeWidth,
        });
      };

      sync();
      // 观察容器尺寸变化（改宽高、内容撑高、改 border-width 都会触发），一并重读圆角/边宽
      const ro = new ResizeObserver(sync);
      ro.observe(host);
      if (target) ro.observe(target);
      return () => ro.disconnect();
    }, [radius, strokeWidth]);

    const { w, h, radius: outerRadius, border } = box;
    // 光段自身粗细：默认跟随边宽，但不小于设计最细值，保证细边也有可见流光
    const stroke = Math.max(border, FALLBACK_STROKE);
    const inset = stroke / 2;
    // 光段圆角 = 内圆角(外圆角 - 边宽) 再内收半个描边，保证四角与容器内轮廓贴合
    const rx = Math.max(outerRadius - border - inset, 0);
    // rect 描边中线所在矩形的宽高
    const rectW = Math.max(w - stroke, 0);
    const rectH = Math.max(h - stroke, 0);

    const baseRectProps = {
      x: inset,
      y: inset,
      width: rectW,
      height: rectH,
      rx,
      ry: rx,
      strokeWidth: stroke,
      fill: "none",
    } as const;

    // 圆角矩形描边中线的实际周长：直边总长 + 四个 1/4 圆弧（2πr）。
    // 以此为 dash 基准，才能保证光段在扁矩形上也匀速绕行、首尾无缝衔接。
    const perimeter = useMemo(() => {
      if (rectW <= 0 || rectH <= 0) return 0;
      return 2 * (rectW + rectH) - 8 * rx + 2 * Math.PI * rx;
    }, [rectW, rectH, rx]);

    // 彩色光段基准长度（占周长比例），各羽化层在此基础上按 t 递增长度
    const colorSegment = Math.max(perimeter * segment, 0);

    // 预计算 12 层的 dash 几何与归一化 opacity（彗星拖尾）
    const layers = useMemo(() => {
      if (perimeter <= 0) return [];
      const raw: {
        segLen: number;
        segGap: number;
        offset: number;
        weight: number;
      }[] = [];
      let totalWeight = 0;
      for (let i = 0; i < FADE_LAYERS; i++) {
        const t = i / (FADE_LAYERS - 1);
        const weight = Math.exp(-DECAY * t);
        const segLen = Math.max(colorSegment * (0.5 + 0.5 * t), 8);
        const segGap = Math.max(perimeter - segLen, 0);
        const offset = (colorSegment - segLen) / 2;
        raw.push({ segLen, segGap, offset, weight });
        totalWeight += weight;
      }
      return raw.map((l) => ({ ...l, opacity: l.weight / totalWeight }));
    }, [perimeter, colorSegment]);

    return (
      <div
        ref={hostRef}
        aria-hidden
        className={cn(`${prefixCls}-glow-border--host`, className)}
        style={
          {
            "--glow-duration": `${duration}s`,
            // 有限圈数注入 iteration-count；无限循环走 .loop 无需此变量
            "--glow-loops": isLoop ? undefined : loops,
          } as React.CSSProperties
        }
      >
        {w > 0 && h > 0 && (
          <svg
            width={w}
            height={h}
            viewBox={`0 0 ${w} ${h}`}
            fill="none"
            className={`${prefixCls}-glow-border--svg`}
          >
            <defs>
              <linearGradient
                id={gradientId}
                x1="0%"
                y1="0%"
                x2="100%"
                y2="0%"
                spreadMethod="reflect"
              >
                {colors.map((color, i) => (
                  <stop
                    key={i}
                    offset={`${(i / (colors.length - 1)) * 100}%`}
                    stopColor={color}
                  />
                ))}
              </linearGradient>
            </defs>
            {/* 静态底环：非光段区域的常驻淡边 */}
            <rect {...baseRectProps} stroke={baseColor} />
            {/* 移动羽化光段：12 层叠加，opacity 指数衰减形成彗星拖尾，沿周长匀速绕行。
                playing 时按 loops 挂 .loop（无限）或 .flow（有限，播完淡出）；
                key 混入 playToken，play() 时强制重挂 rect → CSS 动画从头重播。 */}
            {playing &&
              layers.map((layer, i) => (
                <g key={i} opacity={layer.opacity}>
                  <rect
                    key={playToken}
                    {...baseRectProps}
                    stroke={`url(#${gradientId})`}
                    strokeLinecap="round"
                    strokeDasharray={`${layer.segLen} ${layer.segGap}`}
                    className={cn(
                      `${prefixCls}-glow-border--track`,
                      isLoop
                        ? `${prefixCls}-glow-border--loop`
                        : `${prefixCls}-glow-border--flow`,
                    )}
                    style={
                      {
                        "--glow-start": layer.offset,
                        "--glow-perimeter": perimeter,
                      } as React.CSSProperties
                    }
                  />
                </g>
              ))}
          </svg>
        )}
      </div>
    );
  },
);

export default GlowBorder;
