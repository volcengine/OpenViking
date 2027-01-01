/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  Arc,
  AttributeBase,
  AttributeDefinition,
  Circle,
  Color,
  Dimension,
  Ellipse,
  Face3D,
  Hatch,
  Insert,
  Leader,
  Line,
  LwPolyline,
  MLine,
  MText,
  ModelerGeometry,
  MultiLeader,
  Point,
  PolygonMesh,
  PolyfaceMesh,
  Polyline,
  Polyline3D,
  ProxyCircle,
  ProxyCircularArc,
  ProxyMesh,
  ProxyPolygon,
  ProxyPolyline,
  ProxyShell,
  ProxyRawGeometry,
  ProxyScalarGeometry,
  Solid,
  Spline,
  TextEntity,
} from "@node-projects/acad-ts";
import type {
  BlockRecord,
  CadDocument,
  Entity,
  Layer,
  LineType,
} from "@node-projects/acad-ts";
import { ShapeUtils, Vector2 } from "three";
import { decodeProxyText2 } from "./proxy-text";
import { CAD_MAX_BATCHES } from "./limits";
import { findCadFocusBounds } from "./focus";
import type {
  CadDiagnostics,
  CadLayer,
  CadLimits,
  CadPoint,
  CadPrimitiveBatch,
  CadText,
  PreparedCadGeometry,
} from "./types";

export class CadCompileError extends Error {
  constructor(
    public readonly reason:
      | "cad-security-limit"
      | "cad-no-drawable-content"
      | "corrupt-or-unsupported-cad",
    message: string,
  ) {
    super(message);
  }
}
type P = { x: number; y: number; z?: number };
type Matrix = readonly number[];
const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const xyz = (p: P): CadPoint => [p.x, p.y, p.z ?? 0];
const cross = (a: CadPoint, b: CadPoint): CadPoint => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const length = (p: CadPoint) => Math.hypot(...p);
const normalize = (p: CadPoint): CadPoint => {
  const n = length(p);
  if (!Number.isFinite(n) || n < 1e-15)
    throw new CadCompileError(
      "corrupt-or-unsupported-cad",
      "图纸包含无效坐标系。",
    );
  return [p[0] / n, p[1] / n, p[2] / n];
};
export function multiply(a: Matrix, b: Matrix): Matrix {
  const result = new Array<number>(16).fill(0);
  for (let column = 0; column < 4; column++)
    for (let row = 0; row < 4; row++)
      for (let k = 0; k < 4; k++)
        result[column * 4 + row] += a[k * 4 + row] * b[column * 4 + k];
  return result;
}
export function transform(m: Matrix, p: CadPoint, vector = false): CadPoint {
  const point: CadPoint = [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + (vector ? 0 : m[12]),
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + (vector ? 0 : m[13]),
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + (vector ? 0 : m[14]),
  ];
  if (point.some((value) => !Number.isFinite(value) || Math.abs(value) > 1e15))
    throw new CadCompileError(
      "corrupt-or-unsupported-cad",
      "图纸包含无效或超出范围的坐标。",
    );
  return point;
}
/** Autodesk arbitrary-axis algorithm: entities with OCS coordinates use this basis once. */
export function ocs(normal: P): Matrix {
  const z = normalize(xyz(normal));
  const x = normalize(
    cross(
      Math.abs(z[0]) < 1 / 64 && Math.abs(z[1]) < 1 / 64
        ? [0, 1, 0]
        : [0, 0, 1],
      z,
    ),
  );
  const y = cross(z, x);
  return [
    x[0],
    x[1],
    x[2],
    0,
    y[0],
    y[1],
    y[2],
    0,
    z[0],
    z[1],
    z[2],
    0,
    0,
    0,
    0,
    1,
  ];
}
const translation = (p: CadPoint): Matrix => [
  1,
  0,
  0,
  0,
  0,
  1,
  0,
  0,
  0,
  0,
  1,
  0,
  ...p,
  1,
];
export function insertMatrix(insert: Insert, column = 0, row = 0): Matrix {
  const c = Math.cos(insert.rotation),
    s = Math.sin(insert.rotation);
  const rotation: Matrix = [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const scale: Matrix = [
    insert.xScale,
    0,
    0,
    0,
    0,
    insert.yScale,
    0,
    0,
    0,
    0,
    insert.zScale,
    0,
    0,
    0,
    0,
    1,
  ];
  const base = insert.block?.blockEntity.basePoint ?? { x: 0, y: 0, z: 0 };
  // MINSERT spacing is rotated but is not multiplied by block scale.
  return multiply(
    ocs(insert.normal),
    multiply(
      translation(xyz(insert.insertPoint)),
      multiply(
        rotation,
        multiply(
          translation([
            column * insert.columnSpacing,
            row * insert.rowSpacing,
            0,
          ]),
          multiply(scale, translation([-base.x, -base.y, -base.z])),
        ),
      ),
    ),
  );
}
const cleanText = (value: string) =>
  value
    .replace(/\\P/g, "\n")
    .replace(/\\~/g, " ")
    .replace(/%%[dD]/g, "°")
    .replace(/%%[pP]/g, "±")
    .replace(/%%[cC]/g, "⌀")
    .replace(/\\[A-Za-z][^;\\]*;/g, "")
    .replace(/[{}]/g, "")
    .replace(/\\[LlOoKk]/g, "");
interface Context {
  matrix: Matrix;
  layer?: Layer;
  color?: Color;
  lineType?: LineType;
  depth: number;
  blocks: ReadonlySet<BlockRecord>;
}
interface MutableBatch {
  kind: "lines" | "triangles" | "mixed";
  positions: number[];
  colors: number[];
  adaptiveColors: number[];
  primitiveKinds: number[];
  layerIndices: number[];
  drawOrders: number[];
  layerId: string;
  drawOrder: number;
}

interface SampledCurve {
  points?: Float64Array;
  pointCount: number;
  success: boolean;
}

export function compileCadDocument(
  document: CadDocument,
  limits: CadLimits,
  progress?: (value: number) => void,
): PreparedCadGeometry {
  const pendingBatches: MutableBatch[] = [],
    texts: CadText[] = [];
  const layers = new Map<string, CadLayer>();
  const layerIndices = new Map<string, number>();
  const splineSamples = new WeakMap<Spline, SampledCurve>();
  const ellipseSamples = new WeakMap<Ellipse, SampledCurve>();
  const hatchSamples = new WeakMap<
    object,
    { ring: Vector2[]; sampleCount: number }
  >();
  const blockEntities = new WeakMap<BlockRecord, Iterable<Entity>>();
  const adaptiveByRgb = new WeakMap<CadPoint, boolean>();
  const linePatterns = new WeakMap<
    CadPoint,
    { lengths: number[]; phase: number }
  >();
  const notices = new Map<
    string,
    { code: string; message: string; count: number }
  >();
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  let textCharacters = 0;
  let batch: MutableBatch | undefined,
    vertexCount = 0,
    geometryBytes = 0,
    expanded = 0,
    rendered = 0,
    skipped = 0,
    order = 0,
    has3d = false,
    requireThumbnail = false;
  const notice = (code: string, message: string) => {
    const previous = notices.get(code);
    if (previous) previous.count++;
    else if (notices.size < 64) notices.set(code, { code, message, count: 1 });
  };
  const flush = () => {
    if (!batch?.positions.length) return;
    if (pendingBatches.length >= CAD_MAX_BATCHES)
      throw new CadCompileError(
        "cad-security-limit",
        "图形绘制批次数超过安全预览上限。",
      );
    pendingBatches.push(batch);
    batch = undefined;
  };
  const addBounds = (point: CadPoint) => {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], point[i]);
      max[i] = Math.max(max[i], point[i]);
    }
    if (Math.abs(point[2]) > 1e-7) has3d = true;
  };
  const style = (entity: Entity, ctx: Context) => {
    const layer =
      entity.layer.name === "0" && ctx.layer ? ctx.layer : entity.layer;
    const id = String(layer.handle || layer.name);
    if (layer.name.length > 256 || (!layers.has(id) && layers.size >= 4096))
      throw new CadCompileError(
        "cad-security-limit",
        "图层信息超过安全预览上限。",
      );
    if (!layers.has(id)) {
      geometryBytes += layer.name.length * 2 + id.length * 2 + 64;
      layerIndices.set(id, layers.size);
      layers.set(id, {
        id,
        name: layer.name,
        visible: layer.isOn && !(layer.layerFlags & 1),
      });
    }
    let color = entity.color;
    if (color.isByBlock) color = ctx.color ?? layer.color;
    if (color.isByLayer) color = layer.color;
    const rgb: CadPoint =
      color.isByBlock || color.isByLayer
        ? [1, 1, 1]
        : [color.r / 255, color.g / 255, color.b / 255];
    adaptiveByRgb.set(rgb, color.index === 7 && !color.isTrueColor);
    let lineType = entity.lineType;
    if (lineType.name.toLowerCase() === "bylayer")
      lineType = layer.lineType ?? lineType;
    if (lineType.name.toLowerCase() === "byblock")
      lineType = ctx.lineType ?? lineType;
    if (lineType.segments.length > 0) {
      const scale =
        entity.lineTypeScale * (document.header?.lineTypeScale ?? 1);
      if (
        lineType.segments.length <= 64 &&
        Number.isFinite(scale) &&
        scale > 0 &&
        lineType.segments.every(
          (segment) =>
            !segment.isShape &&
            !segment.text &&
            Number.isFinite(segment.length),
        )
      ) {
        const lengths = lineType.segments.map(
          (segment) => segment.length * scale,
        );
        if (
          lengths.some((value) => value > 0) &&
          lengths.reduce((total, value) => total + Math.abs(value), 0) > 1e-10
        )
          linePatterns.set(rgb, { lengths, phase: 0 });
        else notice("linetype-approximation", "部分点线使用连续线近似显示。");
      } else
        notice("linetype-approximation", "部分复杂线型使用连续线近似显示。");
    }
    return {
      layer,
      id,
      color,
      rgb,
      lineType,
      visible: layer.isOn && !(layer.layerFlags & 1) && !entity.isInvisible,
    };
  };
  const rawEmit = (
    kind: "lines" | "triangles",
    points: readonly CadPoint[],
    matrix: Matrix,
    layerId: string,
    color: CadPoint,
  ) => {
    const primitiveSize = kind === "lines" ? 2 : 3;
    if (points.length % primitiveSize !== 0)
      throw new Error("Invalid CAD primitive boundary.");
    const metadataBytes = (points.length / primitiveSize) * 7;
    if (
      vertexCount + points.length > limits.maxVertices ||
      geometryBytes + points.length * 25 + metadataBytes >
        limits.maxGeometryBytes
    )
      throw new CadCompileError(
        "cad-security-limit",
        "图形复杂度超过安全预览上限。",
      );
    if (!batch || batch.positions.length + points.length * 3 > 96_000) {
      flush();
      batch = {
        kind,
        positions: [],
        colors: [],
        adaptiveColors: [],
        primitiveKinds: [],
        layerIndices: [],
        drawOrders: [],
        layerId,
        drawOrder: order,
      };
    }
    if (batch.kind !== kind) batch.kind = "mixed";
    for (let index = 0; index < points.length; index++) {
      if (index % primitiveSize === 0) {
        batch.primitiveKinds.push(kind === "lines" ? 0 : 1);
        batch.layerIndices.push(layerIndices.get(layerId)!);
        batch.drawOrders.push(order++);
      }
      const point = transform(matrix, points[index]);
      addBounds(point);
      batch.positions.push(...point);
      batch.colors.push(...color);
      batch.adaptiveColors.push(adaptiveByRgb.get(color) ? 1 : 0);
    }
    vertexCount += points.length;
    geometryBytes += points.length * 25 + metadataBytes;
  };
  const emit = (
    kind: "lines" | "triangles",
    points: readonly CadPoint[],
    matrix: Matrix,
    layerId: string,
    color: CadPoint,
  ) => {
    const pattern = kind === "lines" ? linePatterns.get(color) : undefined;
    if (!pattern || points.length !== 2) {
      rawEmit(kind, points, matrix, layerId, color);
      return;
    }
    const [a, b] = points;
    const distance = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const cycle = pattern.lengths.reduce(
      (total, value) => total + Math.abs(value),
      0,
    );
    if (distance < 1e-12) return;
    if (
      !Number.isFinite(distance) ||
      (distance / cycle) * pattern.lengths.length > 100_000
    )
      throw new CadCompileError(
        "cad-security-limit",
        "虚线密度超过安全预览上限。",
      );
    let offset = pattern.phase,
      part = 0;
    while (
      part < pattern.lengths.length - 1 &&
      offset >= Math.abs(pattern.lengths[part])
    )
      offset -= Math.abs(pattern.lengths[part++]);
    let cursor = 0,
      remaining = Math.abs(pattern.lengths[part]) - offset,
      iterations = 0;
    while (cursor < distance - 1e-12) {
      if (++iterations > 100_000)
        throw new CadCompileError(
          "cad-security-limit",
          "虚线密度超过安全预览上限。",
        );
      if (remaining < 1e-12) {
        part = (part + 1) % pattern.lengths.length;
        remaining = Math.abs(pattern.lengths[part]);
        continue;
      }
      const step = Math.min(remaining, distance - cursor);
      if (pattern.lengths[part] > 0) {
        const at = (value: number): CadPoint => [
          a[0] + ((b[0] - a[0]) * value) / distance,
          a[1] + ((b[1] - a[1]) * value) / distance,
          a[2] + ((b[2] - a[2]) * value) / distance,
        ];
        rawEmit(
          "lines",
          [at(cursor), at(cursor + step)],
          matrix,
          layerId,
          color,
        );
      }
      cursor += step;
      remaining -= step;
    }
    pattern.phase = (pattern.phase + distance) % cycle;
  };
  const path = (
    points: readonly CadPoint[] | SampledCurve,
    matrix: Matrix,
    layer: string,
    color: CadPoint,
    closed = false,
  ) => {
    if ("pointCount" in points) {
      const values = points.points;
      if (!values || points.pointCount === 0) return;
      const first: CadPoint = [values[0], values[1], values[2]];
      let previous = first;
      for (let index = 1; index < points.pointCount; index++) {
        const offset = index * 3;
        const current: CadPoint = [
          values[offset],
          values[offset + 1],
          values[offset + 2],
        ];
        emit("lines", [previous, current], matrix, layer, color);
        previous = current;
      }
      if (closed && points.pointCount > 2)
        emit("lines", [previous, first], matrix, layer, color);
      return;
    }
    for (let i = 1; i < points.length; i++)
      emit("lines", [points[i - 1], points[i]], matrix, layer, color);
    if (closed && points.length > 2)
      emit(
        "lines",
        [points[points.length - 1], points[0]],
        matrix,
        layer,
        color,
      );
  };
  const face = (
    points: readonly CadPoint[],
    matrix: Matrix,
    layer: string,
    color: CadPoint,
  ) => {
    if (points.length < 3) return;
    for (let i = 1; i + 1 < points.length; i++)
      emit(
        "triangles",
        [points[0], points[i], points[i + 1]],
        matrix,
        layer,
        color,
      );
  };
  const text = (
    value: string,
    location: P,
    height: number,
    rotation: number,
    width: number,
    normal: P,
    ctx: Context,
    layer: string,
    color: CadPoint,
    alignment: CadText["horizontalAlignment"] = "left",
    mirrors?: { backwards: boolean; upsideDown: boolean },
  ) => {
    value = cleanText(value);
    if (!value) return;
    textCharacters += value.length;
    geometryBytes += value.length * 2 + 256;
    if (textCharacters > 2_000_000 || geometryBytes > limits.maxGeometryBytes)
      throw new CadCompileError(
        "cad-security-limit",
        "文字内容超过安全预览上限。",
      );
    if (
      value.length > 16_384 ||
      texts.length >= 20_000 ||
      !Number.isFinite(height) ||
      height <= 0 ||
      !Number.isFinite(width) ||
      width <= 0
    )
      throw new CadCompileError(
        "cad-security-limit",
        "文字内容超过安全预览上限。",
      );
    const matrix = multiply(ctx.matrix, ocs(normal));
    const position = transform(matrix, xyz(location));
    const vertical = transform(
      matrix,
      [
        Math.sin(rotation) * (mirrors?.upsideDown ? 1 : -1),
        Math.cos(rotation) * (mirrors?.upsideDown ? -1 : 1),
        0,
      ],
      true,
    );
    const verticalScale = length(vertical);
    const horizontalScale =
      (width * (mirrors?.backwards ? -1 : 1)) / verticalScale;
    const direction = transform(
      matrix,
      [
        Math.cos(rotation) * horizontalScale,
        Math.sin(rotation) * horizontalScale,
        0,
      ],
      true,
    );
    const textHeight = height * length(vertical);
    const worldNormal = normalize(cross(direction, vertical));
    texts.push({
      value,
      position,
      direction,
      normal: worldNormal,
      vertical: vertical.map(
        (value) => value / verticalScale,
      ) as unknown as CadPoint,
      height: textHeight,
      color,
      adaptiveColor: adaptiveByRgb.get(color),
      layerId: layer,
      drawOrder: order++,
      horizontalAlignment: alignment,
    });
    addBounds(position);
    addBounds([
      position[0] +
        direction[0] * textHeight * value.length * 0.65 +
        vertical[0] * height,
      position[1] +
        direction[1] * textHeight * value.length * 0.65 +
        vertical[1] * height,
      position[2] +
        direction[2] * textHeight * value.length * 0.65 +
        vertical[2] * height,
    ]);
    notice(
      "font-substitution",
      "文字使用浏览器字体替代，字形、宽度和换行可能不同。",
    );
  };
  const arc = (
    center: P,
    radius: number,
    start: number,
    sweep: number,
  ): CadPoint[] => {
    if (![radius, start, sweep].every(Number.isFinite) || radius < 0)
      throw new CadCompileError(
        "corrupt-or-unsupported-cad",
        "图纸包含无效圆弧。",
      );
    const segments = Math.max(
      4,
      Math.min(256, Math.ceil(Math.abs(sweep) / (Math.PI / 64))),
    );
    const result: CadPoint[] = [];
    for (let i = 0; i <= segments; i++) {
      const a = start + (sweep * i) / segments;
      result.push([
        center.x + radius * Math.cos(a),
        center.y + radius * Math.sin(a),
        center.z ?? 0,
      ]);
    }
    return result;
  };
  const poly = (
    points: readonly {
      location: P;
      bulge?: number;
      startWidth?: number;
      endWidth?: number;
    }[],
    closed: boolean,
    elevation: number,
    matrix: Matrix,
    layer: string,
    color: CadPoint,
    constantWidth = 0,
  ) => {
    for (let i = 0; i < points.length - (closed ? 0 : 1); i++) {
      const a = points[i],
        b = points[(i + 1) % points.length],
        p = a.location,
        q = b.location;
      const bulge = a.bulge ?? 0;
      let curve: CadPoint[];
      if (Math.abs(bulge) < 1e-12)
        curve = [
          [p.x, p.y, p.z ?? elevation],
          [q.x, q.y, q.z ?? elevation],
        ];
      else {
        const chord = Math.hypot(q.x - p.x, q.y - p.y);
        const h = (chord * (1 - bulge * bulge)) / (4 * bulge);
        const center = {
          x: (p.x + q.x) / 2 - ((q.y - p.y) / chord) * h,
          y: (p.y + q.y) / 2 + ((q.x - p.x) / chord) * h,
          z: elevation,
        };
        curve = arc(
          center,
          (chord * (1 + bulge * bulge)) / (4 * Math.abs(bulge)),
          Math.atan2(p.y - center.y, p.x - center.x),
          4 * Math.atan(bulge),
        );
      }
      const startWidth = a.startWidth || constantWidth,
        endWidth = a.endWidth || constantWidth;
      if (!startWidth && !endWidth) path(curve, matrix, layer, color);
      else
        for (let j = 1; j < curve.length; j++) {
          const v = curve[j - 1],
            w = curve[j];
          const dx = w[0] - v[0],
            dy = w[1] - v[1],
            distance = Math.hypot(dx, dy);
          if (distance < 1e-12) continue;
          const widthA =
            (startWidth +
              ((endWidth - startWidth) * (j - 1)) / (curve.length - 1)) /
            2;
          const widthB =
            (startWidth + ((endWidth - startWidth) * j) / (curve.length - 1)) /
            2;
          face(
            [
              [
                v[0] - (dy / distance) * widthA,
                v[1] + (dx / distance) * widthA,
                v[2],
              ],
              [
                v[0] + (dy / distance) * widthA,
                v[1] - (dx / distance) * widthA,
                v[2],
              ],
              [
                w[0] + (dy / distance) * widthB,
                w[1] - (dx / distance) * widthB,
                w[2],
              ],
              [
                w[0] - (dy / distance) * widthB,
                w[1] + (dx / distance) * widthB,
                w[2],
              ],
            ],
            matrix,
            layer,
            color,
          );
        }
    }
  };
  const hatch = (
    entity: Hatch,
    ctx: Context,
    layer: string,
    color: CadPoint,
  ) => {
    const matrix = multiply(ctx.matrix, ocs(entity.normal));
    const rings: Vector2[][] = [];
    let pointCount = 0;
    for (const boundary of entity.paths) {
      let sampled = hatchSamples.get(boundary);
      if (!sampled) {
        // Cache the final planar samples, rather than an acad XYZ list followed
        // by a second Vector2 list. Charge the cache record, array and callback.
        geometryBytes += 128;
        if (geometryBytes > limits.maxGeometryBytes)
          throw new CadCompileError(
            "cad-security-limit",
            "填充边界超过安全预览上限。",
          );
        const ring: Vector2[] = [];
        let sampleCount = 0;
        boundary._cadVisitPoints(64, (x, y) => {
          if (
            pointCount + sampleCount + 1 > 16_384 ||
            geometryBytes + 40 > limits.maxGeometryBytes
          )
            throw new CadCompileError(
              "cad-security-limit",
              "填充边界超过安全预览上限。",
            );
          // A retained Vector2 plus its array reference is conservatively 40B.
          geometryBytes += 40;
          sampleCount++;
          ring.push(new Vector2(x, y));
        });
        if (
          ring.length > 1 &&
          ring[0].distanceToSquared(ring[ring.length - 1]) < 1e-16
        )
          ring.pop();
        sampled = { ring, sampleCount };
        hatchSamples.set(boundary, sampled);
      }
      pointCount += sampled.sampleCount;
      if (pointCount > 16_384)
        throw new CadCompileError(
          "cad-security-limit",
          "填充边界超过安全预览上限。",
        );
      let ring = sampled.ring;
      // Three removes one exact closing duplicate during triangulation. Keep
      // cached samples immutable when a second duplicate survives our trim.
      if (ring.length > 1 && ring[0].equals(ring[ring.length - 1])) {
        geometryBytes += 32 + ring.length * 8;
        if (geometryBytes > limits.maxGeometryBytes)
          throw new CadCompileError(
            "cad-security-limit",
            "填充边界超过安全预览上限。",
          );
        ring = ring.slice();
      }
      if (ring.length >= 3) rings.push(ring);
    }
    if (!entity.isSolid) {
      if (entity.pattern.lines.length > 64 || rings.length > 512)
        throw new CadCompileError(
          "cad-security-limit",
          "图案填充超过安全预览上限。",
        );
      const allPoints = rings.flat();
      if (allPoints.length === 0) return;
      let operations = 0;
      for (const definition of entity.pattern.lines) {
        const dx = Math.cos(definition.angle),
          dy = Math.sin(definition.angle),
          nx = -dy,
          ny = dx;
        const step = definition.offset.x * nx + definition.offset.y * ny;
        const baseProjection =
          definition.basePoint.x * nx + definition.basePoint.y * ny;
        let low = Infinity,
          high = -Infinity;
        for (const point of allPoints) {
          const projection = point.x * nx + point.y * ny;
          low = Math.min(low, projection);
          high = Math.max(high, projection);
        }
        const first =
          Math.abs(step) < 1e-12
            ? 0
            : Math.floor(
                Math.min(
                  (low - baseProjection) / step,
                  (high - baseProjection) / step,
                ),
              ) - 1;
        const last =
          Math.abs(step) < 1e-12
            ? 0
            : Math.ceil(
                Math.max(
                  (low - baseProjection) / step,
                  (high - baseProjection) / step,
                ),
              ) + 1;
        operations += (last - first + 1) * allPoints.length;
        if (
          !Number.isSafeInteger(first) ||
          !Number.isSafeInteger(last) ||
          last - first > 20_000 ||
          operations > 5_000_000 ||
          definition.dashLengths.length > 64 ||
          !definition.dashLengths.every(Number.isFinite)
        )
          throw new CadCompileError(
            "cad-security-limit",
            "图案填充计算量超过安全预览上限。",
          );
        for (let index = first; index <= last; index++) {
          const bx = definition.basePoint.x + definition.offset.x * index,
            by = definition.basePoint.y + definition.offset.y * index;
          const projection = bx * nx + by * ny;
          const hits: number[] = [];
          for (const ring of rings)
            for (let edge = 0; edge < ring.length; edge++) {
              const a = ring[edge],
                b = ring[(edge + 1) % ring.length];
              const pa = a.x * nx + a.y * ny,
                pb = b.x * nx + b.y * ny;
              // Half-open crossings count a shared vertex exactly once.
              if (
                !(
                  (pa <= projection && pb > projection) ||
                  (pb <= projection && pa > projection)
                )
              )
                continue;
              const t = (projection - pa) / (pb - pa);
              hits.push(
                (a.x + (b.x - a.x) * t - bx) * dx +
                  (a.y + (b.y - a.y) * t - by) * dy,
              );
            }
          hits.sort((a, b) => a - b);
          for (let hit = 0; hit + 1 < hits.length; hit += 2) {
            const start = hits[hit],
              end = hits[hit + 1];
            const draw = (from: number, to: number) =>
              rawEmit(
                "lines",
                [
                  [bx + dx * from, by + dy * from, entity.elevation],
                  [bx + dx * to, by + dy * to, entity.elevation],
                ],
                matrix,
                layer,
                color,
              );
            const dash = definition.dashLengths;
            if (dash.length === 0) {
              if (end > start) draw(start, end);
              continue;
            }
            const cycle = dash.reduce(
              (total, value) => total + Math.abs(value),
              0,
            );
            if (cycle < 1e-12) continue;
            let offset = ((start % cycle) + cycle) % cycle,
              part = 0;
            while (part < dash.length - 1 && offset >= Math.abs(dash[part]))
              offset -= Math.abs(dash[part++]);
            let cursor = start,
              remaining = Math.abs(dash[part]) - offset,
              iterations = 0;
            while (cursor < end - 1e-10) {
              if (++iterations > 100_000)
                throw new CadCompileError(
                  "cad-security-limit",
                  "图案虚线密度超过安全预览上限。",
                );
              if (remaining < 1e-12) {
                part = (part + 1) % dash.length;
                remaining = Math.abs(dash[part]);
                continue;
              }
              const distance = Math.min(remaining, end - cursor);
              if (dash[part] > 0) draw(cursor, cursor + distance);
              cursor += distance;
              remaining -= distance;
            }
          }
        }
      }
      notice("hatch-pattern-approximation", "图案填充按当前保存参数近似显示。");
      return;
    }
    const inside = (p: Vector2, ring: Vector2[]) => {
      let hit = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++)
        if (
          ring[i].y > p.y !== ring[j].y > p.y &&
          p.x <
            ((ring[j].x - ring[i].x) * (p.y - ring[i].y)) /
              (ring[j].y - ring[i].y) +
              ring[i].x
        )
          hit = !hit;
      return hit;
    };
    const parents = rings.map(
      (ring, index) =>
        rings
          .map((candidate, parent) => ({
            parent,
            area: Math.abs(ShapeUtils.area(candidate)),
          }))
          .filter(
            ({ parent, area }) =>
              parent !== index &&
              area > Math.abs(ShapeUtils.area(ring)) &&
              inside(ring[0], rings[parent]),
          )
          .sort((a, b) => a.area - b.area)[0]?.parent ?? -1,
    );
    const depth = (index: number): number => {
      let d = 0;
      for (let parent = parents[index]; parent >= 0; parent = parents[parent]) {
        if (++d > rings.length)
          throw new CadCompileError(
            "corrupt-or-unsupported-cad",
            "填充边界无效。",
          );
      }
      return d;
    };
    rings.forEach((ring, index) => {
      if (depth(index) % 2) return;
      const holes = rings.filter(
        (_candidate, child) => parents[child] === index,
      );
      const triangles = ShapeUtils.triangulateShape(ring, holes);
      const all = [ring, ...holes].flat();
      for (const triangle of triangles)
        emit(
          "triangles",
          triangle.map((i): CadPoint => [all[i].x, all[i].y, entity.elevation]),
          matrix,
          layer,
          color,
        );
    });
  };
  const walkBlock = (block: BlockRecord, ctx: Context) => {
    if (ctx.depth > limits.maxBlockDepth || ctx.blocks.has(block))
      throw new CadCompileError(
        "cad-security-limit",
        "块引用嵌套过深或存在循环。",
      );
    if (block.blockFlags & 4) {
      requireThumbnail = true;
      notice("missing-external-reference", "图纸引用了未提供的外部图形文件。");
      return;
    }
    const next: Context = {
      ...ctx,
      depth: ctx.depth + 1,
      blocks: new Set([...ctx.blocks, block]),
    };
    let entities = blockEntities.get(block);
    if (!entities) {
      entities = block.sortEntitiesTable
        ? block.getSortedEntities()
        : block.entities;
      blockEntities.set(block, entities);
    }
    for (const entity of entities) walk(entity, next);
  };
  const walk = (entity: Entity, ctx: Context): void => {
    if (++expanded > limits.maxExpandedEntities)
      throw new CadCompileError(
        "cad-security-limit",
        "展开后的图形数量超过安全预览上限。",
      );
    if (expanded % 1024 === 0)
      progress?.(Math.min(0.95, expanded / limits.maxExpandedEntities));
    const { layer, id, color, rgb, lineType, visible } = style(entity, ctx);
    if (!visible || (entity instanceof AttributeBase && entity.flags & 1))
      return;
    const before = vertexCount + texts.length;
    if (entity instanceof Insert) {
      if (!entity.block) {
        requireThumbnail = true;
        notice("missing-block", "部分块引用缺少图形定义。");
        return;
      }
      const rows = entity.rowCount || 1,
        columns = entity.columnCount || 1;
      if (
        !Number.isSafeInteger(rows) ||
        !Number.isSafeInteger(columns) ||
        rows < 1 ||
        columns < 1 ||
        rows * columns > limits.maxExpandedEntities
      )
        throw new CadCompileError(
          "cad-security-limit",
          "阵列块数量超过安全预览上限。",
        );
      for (let row = 0; row < rows; row++)
        for (let column = 0; column < columns; column++)
          walkBlock(entity.block, {
            matrix: multiply(ctx.matrix, insertMatrix(entity, column, row)),
            layer,
            color,
            lineType,
            depth: ctx.depth,
            blocks: ctx.blocks,
          });
      // Attribute coordinates are already in the INSERT's owning coordinate system.
      for (const attribute of entity.attributes)
        walk(attribute, { ...ctx, layer, color, lineType });
    } else if (entity instanceof Dimension) {
      if (entity.block) walkBlock(entity.block, ctx);
      else {
        skipped++;
        notice("missing-dimension-block", "部分尺寸没有保存的显示图形。");
      }
    } else if (entity instanceof Line)
      emit(
        "lines",
        [xyz(entity.startPoint), xyz(entity.endPoint)],
        ctx.matrix,
        id,
        rgb,
      );
    else if (entity instanceof Arc) {
      let sweep = entity.endAngle - entity.startAngle;
      if (sweep <= 0) sweep += Math.PI * 2;
      path(
        arc(entity.center, entity.radius, entity.startAngle, sweep),
        multiply(ctx.matrix, ocs(entity.normal)),
        id,
        rgb,
      );
    } else if (entity instanceof Circle)
      path(
        arc(entity.center, entity.radius, 0, Math.PI * 2),
        multiply(ctx.matrix, ocs(entity.normal)),
        id,
        rgb,
      );
    else if (entity instanceof Ellipse) {
      let sampled = ellipseSamples.get(entity);
      if (!sampled) {
        // Cache record and consumer callback; allocate the buffer only after
        // the scalar visitor has produced its first valid sample.
        const capacity = 128;
        geometryBytes += 128;
        if (geometryBytes > limits.maxGeometryBytes)
          throw new CadCompileError(
            "cad-security-limit",
            "图形复杂度超过安全预览上限。",
          );
        let points: Float64Array | undefined;
        let pointCount = 0;
        entity._cadVisitPolygonalVertexes(128, (x, y, z) => {
          if (pointCount >= capacity)
            throw new CadCompileError(
              "cad-security-limit",
              "图形复杂度超过安全预览上限。",
            );
          if (!points) {
            // Float64 triples preserve the sampled numbers. Include both the
            // ArrayBuffer and typed view heads before allocating either.
            geometryBytes +=
              capacity * 3 * Float64Array.BYTES_PER_ELEMENT + 128;
            if (geometryBytes > limits.maxGeometryBytes)
              throw new CadCompileError(
                "cad-security-limit",
                "图形复杂度超过安全预览上限。",
              );
            points = new Float64Array(capacity * 3);
          }
          const offset = pointCount++ * 3;
          points[offset] = x;
          points[offset + 1] = y;
          points[offset + 2] = z;
        });
        sampled = { points, pointCount, success: true };
        ellipseSamples.set(entity, sampled);
      }
      path(sampled, ctx.matrix, id, rgb);
    } else if (entity instanceof LwPolyline)
      poly(
        entity.vertices,
        entity.isClosed,
        entity.elevation,
        multiply(ctx.matrix, ocs(entity.normal)),
        id,
        rgb,
        entity.constantWidth,
      );
    else if (entity instanceof PolygonMesh) {
      const vertices = Array.from(entity.vertices, (vertex) =>
        xyz((vertex as unknown as { location: P }).location),
      );
      const m = entity.mVertexCount,
        n = entity.nVertexCount;
      if (
        !Number.isSafeInteger(m * n) ||
        m < 1 ||
        n < 1 ||
        m * n > vertices.length
      )
        throw new CadCompileError(
          "corrupt-or-unsupported-cad",
          "三维网格索引无效。",
        );
      for (let i = 0; i < m - (entity.flags & 1 ? 0 : 1); i++)
        for (let j = 0; j < n - (entity.flags & 32 ? 0 : 1); j++)
          face(
            [
              vertices[i * n + j],
              vertices[((i + 1) % m) * n + j],
              vertices[((i + 1) % m) * n + ((j + 1) % n)],
              vertices[i * n + ((j + 1) % n)],
            ],
            ctx.matrix,
            id,
            rgb,
          );
    } else if (entity instanceof PolyfaceMesh) {
      const vertices = Array.from(entity.vertices, (vertex) =>
        xyz((vertex as unknown as { location: P }).location),
      );
      for (const record of entity.faces) {
        const indexes = [
          record.index1,
          record.index2,
          record.index3,
          record.index4,
        ]
          .filter(Boolean)
          .map((index) => Math.abs(index) - 1);
        if (indexes.some((index) => index >= vertices.length))
          throw new CadCompileError(
            "corrupt-or-unsupported-cad",
            "三维面索引无效。",
          );
        face(
          indexes.map((index) => vertices[index]),
          ctx.matrix,
          id,
          rgb,
        );
      }
    } else if (entity instanceof Polyline) {
      if (entity instanceof Polyline3D)
        path(
          Array.from(entity.vertices, (vertex) =>
            xyz((vertex as unknown as { location: P }).location),
          ),
          ctx.matrix,
          id,
          rgb,
          entity.isClosed,
        );
      else
        poly(
          Array.from(entity.vertices, (vertex) => {
            const v = vertex as unknown as {
              location: P;
              bulge: number;
              startWidth: number;
              endWidth: number;
            };
            return {
              ...v,
              location: {
                x: v.location.x,
                y: v.location.y,
                z: entity.elevation,
              },
            };
          }),
          entity.isClosed,
          entity.elevation,
          multiply(ctx.matrix, ocs(entity.normal)),
          id,
          rgb,
        );
    } else if (entity instanceof Face3D || entity instanceof Solid) {
      const points = [
        xyz(entity.firstCorner),
        xyz(entity.secondCorner),
        xyz(entity.thirdCorner),
        xyz(entity.fourthCorner),
      ];
      if (entity instanceof Solid)
        [points[2], points[3]] = [points[3], points[2]];
      face(
        points,
        entity instanceof Solid
          ? multiply(ctx.matrix, ocs(entity.normal))
          : ctx.matrix,
        id,
        rgb,
      );
    } else if (entity instanceof Spline) {
      let sampled = splineSamples.get(entity);
      if (!sampled) {
        const capacity = 129;
        geometryBytes += 128;
        if (geometryBytes > limits.maxGeometryBytes)
          throw new CadCompileError(
            "cad-security-limit",
            "图形复杂度超过安全预览上限。",
          );
        let points: Float64Array | undefined;
        let pointCount = 0;
        const success = entity._cadVisitPolygonalVertexes(128, (x, y, z) => {
          if (pointCount >= capacity)
            throw new CadCompileError(
              "cad-security-limit",
              "图形复杂度超过安全预览上限。",
            );
          if (!points) {
            geometryBytes +=
              capacity * 3 * Float64Array.BYTES_PER_ELEMENT + 128;
            if (geometryBytes > limits.maxGeometryBytes)
              throw new CadCompileError(
                "cad-security-limit",
                "图形复杂度超过安全预览上限。",
              );
            points = new Float64Array(capacity * 3);
          }
          const offset = pointCount++ * 3;
          points[offset] = x;
          points[offset + 1] = y;
          points[offset + 2] = z;
        });
        sampled = { success, points, pointCount };
        splineSamples.set(entity, sampled);
      }
      if (sampled.success) path(sampled, ctx.matrix, id, rgb, entity.isClosed);
      else {
        skipped++;
        notice("unsupported-spline", "部分样条曲线无法可靠计算。");
      }
    } else if (entity instanceof AttributeDefinition) {
      /* Template definitions are replaced by INSERT attributes. */
    } else if (entity instanceof TextEntity) {
      const alignment =
        entity.horizontalAlignment === 1
          ? "center"
          : entity.horizontalAlignment === 2
            ? "right"
            : "left";
      text(
        entity.value,
        entity.horizontalAlignment || entity.verticalAlignment
          ? entity.alignmentPoint
          : entity.insertPoint,
        entity.height,
        entity.rotation,
        entity.widthFactor,
        entity.normal,
        ctx,
        id,
        rgb,
        alignment,
      );
      if (
        entity.obliqueAngle ||
        entity.mirror ||
        entity.verticalAlignment ||
        entity.horizontalAlignment > 2
      )
        notice(
          "text-alignment-approximation",
          "部分文字倾斜、镜像或对齐方式采用近似显示。",
        );
    } else if (entity instanceof MText) {
      text(
        entity._cadPlainText,
        entity.insertPoint,
        entity.height,
        entity.rotation,
        1,
        entity.normal,
        ctx,
        id,
        rgb,
      );
      notice(
        "mtext-layout-approximation",
        "多行文字的格式和换行可能与原文件不同。",
      );
    } else if (entity instanceof Hatch) hatch(entity, ctx, id, rgb);
    else if (entity instanceof Leader) {
      path(entity.vertices.map(xyz), ctx.matrix, id, rgb);
      notice("leader-approximation", "引线箭头和关联文字采用近似显示。");
    } else if (entity instanceof MLine) {
      const elements = entity.style?.elements;
      if (elements?.length)
        for (let element = 0; element < elements.length; element++) {
          const points = entity.vertices.map((vertex): CadPoint => {
            const parameter =
              vertex.segments[element]?.parameters[0] ??
              elements[element].offset * entity.scaleFactor;
            return [
              vertex.position.x + vertex.miter.x * parameter,
              vertex.position.y + vertex.miter.y * parameter,
              vertex.position.z + vertex.miter.z * parameter,
            ];
          });
          let selected = elements[element].color;
          if (selected.isByBlock) selected = ctx.color ?? color;
          if (selected.isByLayer) selected = layer.color;
          const elementRgb: CadPoint = [
            selected.r / 255,
            selected.g / 255,
            selected.b / 255,
          ];
          adaptiveByRgb.set(
            elementRgb,
            selected.index === 7 && !selected.isTrueColor,
          );
          path(points, ctx.matrix, id, elementRgb, !!(entity.flags & 2));
        }
      else
        path(
          entity.vertices.map((vertex) => xyz(vertex.position)),
          ctx.matrix,
          id,
          rgb,
          !!(entity.flags & 2),
        );
      notice("mline-approximation", "多线端帽、接头和填充采用近似显示。");
    } else if (entity instanceof MultiLeader) {
      const data = entity.contextData;
      const contentRgb = (value: Color): CadPoint => {
        const selected = value.isByLayer
          ? layer.color
          : value.isByBlock
            ? (ctx.color ?? color)
            : value;
        const result: CadPoint = [
          selected.r / 255,
          selected.g / 255,
          selected.b / 255,
        ];
        adaptiveByRgb.set(
          result,
          selected.index === 7 && !selected.isTrueColor,
        );
        return result;
      };
      for (const root of data.leaderRoots)
        for (const line of root.lines)
          path(
            line.points.map(xyz),
            ctx.matrix,
            id,
            contentRgb(line.lineColor),
          );
      if (data.hasTextContents)
        text(
          data.textLabel,
          data.textLocation,
          data.textHeight,
          data.textRotation,
          1,
          data.textNormal,
          ctx,
          id,
          contentRgb(data.textColor),
        );
      notice(
        "multileader-approximation",
        "多重引线箭头、断线和文字布局采用近似显示。",
      );
      if (data.hasContentsBlock) {
        requireThumbnail = true;
        notice("unsupported-leader-block", "多重引线包含暂不支持的内容块。");
      }
    } else if (entity instanceof ModelerGeometry) {
      notice(
        "acis-not-supported",
        "3DSOLID / BODY / REGION 实体曲面暂不能还原，仅显示可读缓存图形，部分内容可能缺失。",
      );
      for (const wire of entity.wires) {
        const matrix: Matrix = wire.applyTransformPresent
          ? multiply(ctx.matrix, [
              wire.xAxis.x * wire.scale,
              wire.xAxis.y * wire.scale,
              wire.xAxis.z * wire.scale,
              0,
              wire.yAxis.x * wire.scale,
              wire.yAxis.y * wire.scale,
              wire.yAxis.z * wire.scale,
              0,
              wire.zAxis.x * wire.scale,
              wire.zAxis.y * wire.scale,
              wire.zAxis.z * wire.scale,
              0,
              wire.translation.x,
              wire.translation.y,
              wire.translation.z,
              1,
            ])
          : ctx.matrix;
        path(wire.points.map(xyz), matrix, id, rgb);
      }
    } else if (entity instanceof Point) {
      /* Construction points do not change the drawing extents. */
    } else {
      let supported = false;
      let proxyRgb = rgb,
        proxyFill = false;
      for (const proxy of entity.proxyGeometries) {
        if (proxy instanceof ProxyScalarGeometry && proxy.graphicsType === 14) {
          if (
            !Number.isSafeInteger(proxy.value) ||
            proxy.value < 0 ||
            proxy.value > 256
          ) {
            requireThumbnail = true;
            continue;
          }
          const selected =
            proxy.value === 0
              ? (ctx.color ?? color)
              : proxy.value === 256
                ? layer.color
                : new Color(proxy.value);
          proxyRgb = [selected.r / 255, selected.g / 255, selected.b / 255];
          adaptiveByRgb.set(
            proxyRgb,
            selected.index === 7 && !selected.isTrueColor,
          );
        } else if (
          proxy instanceof ProxyScalarGeometry &&
          proxy.graphicsType === 20
        ) {
          proxyFill = proxy.value !== 0;
        } else if (
          proxy.graphicsType === 1 ||
          [18, 19, 23, 24, 25, 26, 34, 35].includes(proxy.graphicsType)
        ) {
          if (proxy.graphicsType !== 1 && proxy.graphicsType !== 19)
            notice(
              "proxy-trait-approximation",
              "部分代理图形的线型、线宽、厚度或材质采用近似显示。",
            );
        } else if (
          proxy instanceof ProxyRawGeometry &&
          proxy.graphicsType === 11
        ) {
          const decoded = decodeProxyText2(
            proxy.data,
            document.header?.codePage,
          );
          if (
            !decoded ||
            decoded.vertical ||
            Math.abs(decoded.normal[0]) > 1e-8 ||
            Math.abs(decoded.normal[1]) > 1e-8 ||
            decoded.normal[2] < 0
          ) {
            requireThumbnail = true;
            continue;
          }
          text(
            decoded.value,
            {
              x: decoded.position[0],
              y: decoded.position[1],
              z: decoded.position[2],
            },
            decoded.height,
            Math.atan2(decoded.direction[1], decoded.direction[0]),
            decoded.widthFactor,
            {
              x: decoded.normal[0],
              y: decoded.normal[1],
              z: decoded.normal[2],
            },
            ctx,
            id,
            proxyRgb,
            "left",
            decoded,
          );
          if (
            decoded.obliqueAngle ||
            decoded.decorated ||
            decoded.tracking !== 1
          )
            notice(
              "proxy-text-style-approximation",
              "代理文字的倾斜、装饰和字距采用近似显示。",
            );
          supported = true;
        } else if (proxy instanceof ProxyCircle) {
          path(
            arc(proxy.center, proxy.radius, 0, Math.PI * 2),
            multiply(ctx.matrix, ocs(proxy.normal)),
            id,
            proxyRgb,
          );
          supported = true;
        } else if (proxy instanceof ProxyCircularArc) {
          path(
            arc(
              proxy.center,
              proxy.radius,
              Math.atan2(
                proxy.startVectorDirection.y,
                proxy.startVectorDirection.x,
              ),
              proxy.sweepAngle,
            ),
            multiply(ctx.matrix, ocs(proxy.normal)),
            id,
            proxyRgb,
          );
          supported = true;
        } else if (proxy instanceof ProxyPolygon) {
          if (proxyFill) face(proxy.points.map(xyz), ctx.matrix, id, proxyRgb);
          else path(proxy.points.map(xyz), ctx.matrix, id, proxyRgb, true);
          supported = true;
        } else if (proxy instanceof ProxyPolyline) {
          path(proxy.points.map(xyz), ctx.matrix, id, proxyRgb);
          supported = true;
        } else if (proxy instanceof ProxyShell) {
          for (const indexes of proxy.faces) {
            if (
              indexes.some((index) => Math.abs(index) >= proxy.vertices.length)
            )
              throw new CadCompileError(
                "corrupt-or-unsupported-cad",
                "代理图形索引无效。",
              );
            face(
              indexes.map((index) => xyz(proxy.vertices[Math.abs(index)])),
              ctx.matrix,
              id,
              proxyRgb,
            );
          }
          supported = true;
        } else if (proxy instanceof ProxyMesh) {
          for (let row = 0; row + 1 < proxy.rowCount; row++)
            for (let column = 0; column + 1 < proxy.columnCount; column++) {
              const a = row * proxy.columnCount + column,
                b = a + proxy.columnCount;
              if (b + 1 >= proxy.vertices.length)
                throw new CadCompileError(
                  "corrupt-or-unsupported-cad",
                  "代理网格索引无效。",
                );
              face(
                [
                  xyz(proxy.vertices[a]),
                  xyz(proxy.vertices[b]),
                  xyz(proxy.vertices[b + 1]),
                  xyz(proxy.vertices[a + 1]),
                ],
                ctx.matrix,
                id,
                proxyRgb,
              );
            }
          supported = true;
        } else {
          requireThumbnail = true;
          notice(
            "unsupported-proxy-command",
            "代理图形包含暂不支持的绘图指令，已切换保存时缩略图。",
          );
        }
      }
      if (supported)
        notice(
          "proxy-approximation",
          "部分自定义对象使用保存的代理图形近似显示。",
        );
      else {
        skipped++;
        requireThumbnail = true;
        notice(
          "unsupported-graphical-entity",
          "图纸包含无法可靠绘制的自定义或复杂对象，已切换保存时缩略图。",
        );
      }
    }
    if (vertexCount + texts.length > before) rendered++;
  };
  if (!document.modelSpace)
    throw new CadCompileError(
      "cad-no-drawable-content",
      "没有可预览的模型空间图形。",
    );
  walkBlock(document.modelSpace, {
    matrix: IDENTITY,
    depth: 0,
    blocks: new Set(),
  });
  flush();
  if (requireThumbnail)
    throw new CadCompileError(
      "corrupt-or-unsupported-cad",
      "图纸包含缺失的外部参照或暂不支持的复杂对象，已切换保存时缩略图。",
    );
  if (
    vertexCount + texts.length === 0 ||
    min.some((value) => !Number.isFinite(value))
  )
    throw new CadCompileError(
      "cad-no-drawable-content",
      "没有可可靠预览的图形。",
    );
  for (const block of document.blockRecords ?? [])
    if (/Paper_Space/i.test(block.name) && block.entities.count > 0) {
      notice(
        "paper-space-not-rendered",
        "当前仅显示模型空间，布局视口和纸空间未完整还原。",
      );
      break;
    }
  const diagnostics: CadDiagnostics = {
    notices: [...notices.values()],
    entityCount: expanded,
    renderedEntityCount: rendered,
    skippedEntityCount: skipped,
    has3d,
    partial:
      skipped > 0 ||
      notices.has("acis-not-supported") ||
      notices.has("paper-space-not-rendered"),
  };
  progress?.(1);
  // Rebase in double precision before creating Float32 GPU coordinates.
  const origin = min.map((value, index) => value + (max[index] - value) / 2);
  const focus = findCadFocusBounds(
    { min: min as unknown as CadPoint, max: max as unknown as CadPoint },
    pendingBatches,
    texts,
  );
  const focusBounds = focus
    ? {
        min: focus.min.map(
          (value, axis) => value - origin[axis],
        ) as unknown as CadPoint,
        max: focus.max.map(
          (value, axis) => value - origin[axis],
        ) as unknown as CadPoint,
      }
    : undefined;
  const batches: CadPrimitiveBatch[] = pendingBatches.map((pending) => {
    for (let index = 0; index < pending.positions.length; index++)
      pending.positions[index] -= origin[index % 3];
    return {
      ...pending,
      positions: new Float32Array(pending.positions),
      colors: new Float32Array(pending.colors),
      adaptiveColors: new Uint8Array(pending.adaptiveColors),
      primitiveKinds: new Uint8Array(pending.primitiveKinds),
      layerIndices: new Uint16Array(pending.layerIndices),
      drawOrders: new Uint32Array(pending.drawOrders),
    };
  });
  const rebasedTexts = texts.map((entry) => ({
    ...entry,
    position: entry.position.map(
      (value, index) => value - origin[index],
    ) as unknown as CadPoint,
  }));
  for (let index = 0; index < 3; index++) {
    min[index] -= origin[index];
    max[index] -= origin[index];
  }
  return {
    kind: "geometry",
    batches,
    texts: rebasedTexts,
    layers: [...layers.values()],
    bounds: {
      min: min as unknown as CadPoint,
      max: max as unknown as CadPoint,
    },
    diagnostics,
    focusBounds,
  };
}
