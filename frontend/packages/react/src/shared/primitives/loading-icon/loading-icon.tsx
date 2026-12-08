const COMET_SEGMENTS = 48;
/** 外径按 24 的 viewBox 取 11.2，渲染后与旧圆环 1em 的占位基本一致。
 *  The radius keeps the rendered outer diameter close to the legacy 1em ring. */
const COMET_RADIUS = 11.2;
const COMET_HEAD_WIDTH = 3.2;
const COMET_TAIL_WIDTH = 0.5;
/** 头部圆帽：圆心落在头部端面的中线，半径取头宽的一半。 Head cap: centred on the head face. */
const COMET_HEAD_CENTER_RADIUS = COMET_RADIUS - COMET_HEAD_WIDTH / 2;

const round = (value: number) => Math.round(value * 100) / 100;

/**
 * 沿弧长线性收窄并淡出的彗星轨迹。锥形渐变只能改颜色，改不了粗细；等宽弧带看起来像拖线，
 * 所以这里按弧长切成小四边形，每段自带宽度和透明度。
 *
 * A comet trail that narrows and fades linearly along the arc. A conic gradient only varies
 * colour, not thickness, so an even-width arc reads as a dragged line; this splits the arc into
 * quads that each carry their own width and opacity.
 */
const cometSegments = Array.from({ length: COMET_SEGMENTS }, (_, index) => {
  const point = (radius: number, progress: number) => {
    // 旋转是顺时针，尾巴必须落在头部的逆时针一侧，否则尾巴会跑到运动方向的前面。
    // The spin is clockwise, so the tail has to sit counter-clockwise of the head; otherwise
    // the tail leads the motion instead of trailing it.
    const angle = ((270 - 180 * progress) * Math.PI) / 180;
    return [
      12 + radius * Math.cos(angle),
      12 + radius * Math.sin(angle),
    ] as const;
  };
  const width = (progress: number) =>
    COMET_HEAD_WIDTH + (COMET_TAIL_WIDTH - COMET_HEAD_WIDTH) * progress;
  const start = index / COMET_SEGMENTS;
  const end = (index + 1) / COMET_SEGMENTS;
  const outerStart = point(COMET_RADIUS, start);
  const outerEnd = point(COMET_RADIUS, end);
  const innerEnd = point(COMET_RADIUS - width(end), end);
  const innerStart = point(COMET_RADIUS - width(start), start);
  return {
    d: [
      `M${round(outerStart[0])} ${round(outerStart[1])}`,
      `L${round(outerEnd[0])} ${round(outerEnd[1])}`,
      `L${round(innerEnd[0])} ${round(innerEnd[1])}`,
      `L${round(innerStart[0])} ${round(innerStart[1])}Z`,
    ].join(''),
    opacity: round(1 - start),
  };
});

/**
 * The built-in decorative loading ring shared by internal controls.
 * The default keeps the legacy arc; `comet` draws a tapered trail with a bright head.
 */
export function LoadingIcon({
  className,
  variant,
}: {
  className?: string;
  variant?: 'comet';
}) {
  if (variant === 'comet') {
    return (
      <span
        className={['ov-loading-icon', 'ov-loading-icon--comet', className]
          .filter(Boolean)
          .join(' ')}
        aria-hidden="true"
      >
        <svg
          className="ov-loading-icon__comet"
          viewBox="0 0 24 24"
          focusable="false"
        >
          <circle
            cx={12}
            cy={12 - COMET_HEAD_CENTER_RADIUS}
            r={COMET_HEAD_WIDTH / 2}
            fill="currentColor"
          />
          {cometSegments.map((segment) => (
            <path
              key={segment.d}
              d={segment.d}
              fill="currentColor"
              fillOpacity={segment.opacity}
            />
          ))}
        </svg>
      </span>
    );
  }
  return (
    <span
      className={['ov-loading-icon', className].filter(Boolean).join(' ')}
      aria-hidden="true"
    />
  );
}
