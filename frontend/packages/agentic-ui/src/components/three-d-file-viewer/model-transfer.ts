/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  AnimationClip,
  BooleanKeyframeTrack,
  Bone,
  Box3,
  BufferAttribute,
  BufferGeometry,
  ColorKeyframeTrack,
  DirectionalLight,
  InterleavedBufferAttribute,
  InstancedMesh,
  Material,
  Mesh,
  NumberKeyframeTrack,
  Object3D,
  ObjectLoader,
  QuaternionKeyframeTrack,
  Skeleton,
  SkinnedMesh,
  Source,
  Sphere,
  SpotLight,
  StringKeyframeTrack,
  Texture,
  Vector3,
  VectorKeyframeTrack,
  type AnimationBlendMode,
  type InterpolationModes,
  type JSONMeta,
  type KeyframeTrack,
  type MaterialJSON,
  type SkeletonJSON,
  type TextureJSON,
  type TypedArray,
} from "three";
import { hasModelSpline, restoreModelSpline } from "./model-animation";
import { MODEL_LIMITS, modelLimitError, validateModel } from "./model-limits";
import { runModelTasks } from "./model-loading";

interface AttributeData {
  array: TypedArray;
  itemSize: number;
  normalized: boolean;
}
interface GeometryData {
  uuid: string;
  name: string;
  attributes: Record<string, AttributeData>;
  index?: AttributeData;
  morphAttributes: Record<string, AttributeData[]>;
  morphTargetsRelative: boolean;
  groups: BufferGeometry["groups"];
  drawRange: BufferGeometry["drawRange"];
  min: number[];
  max: number[];
  center: number[];
  radius: number;
  userData: Record<string, unknown>;
}
interface ModelNode {
  uuid: string;
  type: string;
  children?: ModelNode[];
  skeleton?: string;
  target?: string;
  [key: string]: unknown;
}
interface TrackData {
  name: string;
  type: string;
  times: Float32Array;
  values: TypedArray | Array<string | boolean>;
  interpolation: InterpolationModes;
  spline: boolean;
}
interface ClipData {
  uuid: string;
  name: string;
  duration: number;
  blendMode: AnimationBlendMode;
  tracks: TrackData[];
}
interface ImageData {
  uuid: string;
  image:
    | ImageBitmap
    | { data: TypedArray; width: number; height: number }
    | null;
}

export interface ModelPacket {
  object: ModelNode;
  geometries: GeometryData[];
  materials: MaterialJSON[];
  textures: TextureJSON[];
  images: ImageData[];
  skeletons: SkeletonJSON[];
  clips: ClipData[];
  animationIds: string[];
  morphs: Record<
    string,
    { influences?: number[]; dictionary?: Record<string, number> }
  >;
  objectBounds: Record<
    string,
    { min: number[]; max: number[]; center: number[]; radius: number }
  >;
}

/** 只让小型场景描述参与结构化复制；几何、动画和图片直接转移所有权。 */
export const serializeModel = (
  object: Object3D,
  animations: AnimationClip[],
) => {
  const { nodes, geometries, textures } = validateModel(object);
  object.updateMatrixWorld(true);
  const meta: JSONMeta = {
    geometries: {},
    materials: {},
    textures: {},
    images: {},
    shapes: {},
    skeletons: {},
    animations: {},
    nodes: {},
  };
  const transfers = new Set<Transferable>();
  const buffer = (array: TypedArray) => {
    if (!(array.buffer instanceof ArrayBuffer)) array = array.slice();
    transfers.add(array.buffer as ArrayBuffer);
    return array;
  };
  const attributeData = (
    attribute: BufferAttribute | InterleavedBufferAttribute,
  ): AttributeData => {
    if (attribute instanceof InterleavedBufferAttribute) {
      const array = new Float32Array(attribute.count * attribute.itemSize);
      for (let i = 0; i < attribute.count; i += 1)
        for (let k = 0; k < attribute.itemSize; k += 1)
          array[i * attribute.itemSize + k] = attribute.getComponent(i, k);
      return {
        array: buffer(array),
        itemSize: attribute.itemSize,
        normalized: false,
      };
    }
    return {
      array: buffer(attribute.array),
      itemSize: attribute.itemSize,
      normalized: attribute.normalized,
    };
  };
  const geometryData: GeometryData[] = [];
  for (const geometry of geometries) {
    // 避免 Object3D.toJSON 把 TypedArray 展开成数百万个普通数字。
    meta.geometries[geometry.uuid] = {
      uuid: geometry.uuid,
      type: "BufferGeometry",
    };
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    const attributes: Record<string, AttributeData> = {};
    for (const [name, attribute] of Object.entries(geometry.attributes))
      attributes[name] = attributeData(attribute);
    const morphAttributes: Record<string, AttributeData[]> = {};
    for (const [name, attributes] of Object.entries(geometry.morphAttributes))
      if (attributes) morphAttributes[name] = attributes.map(attributeData);
    geometryData.push({
      uuid: geometry.uuid,
      name: geometry.name,
      attributes,
      index: geometry.index ? attributeData(geometry.index) : undefined,
      morphAttributes,
      morphTargetsRelative: geometry.morphTargetsRelative,
      groups: geometry.groups,
      drawRange: geometry.drawRange,
      min: geometry.boundingBox!.min.toArray(),
      max: geometry.boundingBox!.max.toArray(),
      center: geometry.boundingSphere!.center.toArray(),
      radius: geometry.boundingSphere!.radius,
      userData: geometry.userData,
    });
  }
  const images: ImageData[] = [];
  for (const texture of textures) {
    const source = texture.source;
    if (meta.images[source.uuid]) continue;
    meta.images[source.uuid] = { uuid: source.uuid, url: "" };
    let image = source.data as ImageData["image"];
    if (
      image &&
      typeof ImageBitmap !== "undefined" &&
      image instanceof ImageBitmap
    )
      transfers.add(image);
    else if (image && "data" in image && ArrayBuffer.isView(image.data))
      image = { ...image, data: buffer(image.data) };
    else if (image) throw new Error("Unsupported 3D texture source.");
    images.push({ uuid: source.uuid, image });
  }
  const clips = new Map<string, AnimationClip>();
  for (const clip of animations) clips.set(clip.uuid, clip);
  const morphs: ModelPacket["morphs"] = {};
  const objectBounds: ModelPacket["objectBounds"] = {};
  for (const node of nodes) {
    if (node instanceof SkinnedMesh || node instanceof InstancedMesh) {
      node.computeBoundingBox();
      node.computeBoundingSphere();
      objectBounds[node.uuid] = {
        min: node.boundingBox!.min.toArray(),
        max: node.boundingBox!.max.toArray(),
        center: node.boundingSphere!.center.toArray(),
        radius: node.boundingSphere!.radius,
      };
    }
    for (const clip of node.animations) clips.set(clip.uuid, clip);
    if (node instanceof Mesh && node.morphTargetInfluences)
      morphs[node.uuid] = {
        influences: node.morphTargetInfluences,
        dictionary: node.morphTargetDictionary,
      };
  }
  let animationBytes = 0;
  const clipData = [...clips.values()].map((clip): ClipData => {
    meta.animations[clip.uuid] = {
      uuid: clip.uuid,
      name: clip.name,
      duration: clip.duration,
      blendMode: clip.blendMode,
      tracks: [],
    };
    return {
      uuid: clip.uuid,
      name: clip.name,
      duration: clip.duration,
      blendMode: clip.blendMode,
      tracks: clip.tracks.map((track) => {
        let values = track.values as TrackData["values"];
        animationBytes +=
          track.times.byteLength +
          (ArrayBuffer.isView(values) ? values.byteLength : values.length * 16);
        if (animationBytes > MODEL_LIMITS.geometryBytes / 4)
          throw modelLimitError();
        const times = buffer(track.times) as Float32Array;
        if (ArrayBuffer.isView(values)) values = buffer(values);
        return {
          name: track.name,
          type: track.ValueTypeName,
          times,
          values,
          interpolation: track.getInterpolation(),
          spline: hasModelSpline(track),
        };
      }),
    };
  });
  const nodeData = object.toJSON(meta).object as unknown as ModelNode;
  const materials = Object.values(meta.materials),
    textureData = Object.values(meta.textures),
    skeletons = Object.values(meta.skeletons);
  const metadataBytes = new TextEncoder().encode(
    JSON.stringify({
      object: nodeData,
      materials,
      textures: textureData,
      skeletons,
      morphs,
      objectBounds,
      clips: clipData.map((clip) => ({
        ...clip,
        tracks: clip.tracks.map((track) => ({
          ...track,
          times: undefined,
          values: ArrayBuffer.isView(track.values) ? undefined : track.values,
        })),
      })),
      geometry: geometryData.map(({ uuid, name, groups, userData }) => ({
        uuid,
        name,
        groups,
        userData,
      })),
    }),
  ).byteLength;
  if (metadataBytes > MODEL_LIMITS.metadataBytes) throw modelLimitError();
  return {
    packet: {
      object: nodeData,
      geometries: geometryData,
      materials,
      textures: textureData,
      images,
      skeletons,
      clips: clipData,
      animationIds: animations.map((clip) => clip.uuid),
      morphs,
      objectBounds,
    } satisfies ModelPacket,
    transfers: [...transfers],
  };
};

export const closeModelImages = (packet: ModelPacket) => {
  for (const { image } of packet.images)
    if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap)
      image.close();
};

const restoreTrack = (data: TrackData): KeyframeTrack => {
  let track: KeyframeTrack;
  if (data.type === "string")
    track = new StringKeyframeTrack(
      data.name,
      data.times,
      data.values as string[],
    );
  else if (data.type === "bool")
    track = new BooleanKeyframeTrack(
      data.name,
      data.times,
      data.values as boolean[],
    );
  else {
    const constructors = {
      number: NumberKeyframeTrack,
      vector: VectorKeyframeTrack,
      quaternion: QuaternionKeyframeTrack,
      color: ColorKeyframeTrack,
    };
    const Constructor = constructors[data.type as keyof typeof constructors];
    if (!Constructor) throw new Error("Unsupported 3D animation track.");
    track = new Constructor(
      data.name,
      data.times,
      data.values as TypedArray,
      data.interpolation,
    );
  }
  if (data.spline) restoreModelSpline(track);
  return track;
};

function* restoreModelTasks(
  packet: ModelPacket,
): Generator<void, { object: Object3D; animations: AnimationClip[] }> {
  const geometries: Record<string, BufferGeometry> = {},
    materials: Record<string, Material> = {},
    textures: Record<string, Texture> = {};
  const images: Record<string, Source> = {},
    animations: Record<string, AnimationClip> = {},
    objects = new Map<string, Object3D>();
  const skeletons = new Map<string, Skeleton>();
  const loader = new ObjectLoader();
  let complete = false;
  try {
    for (const image of packet.images) {
      images[image.uuid] = new Source(image.image);
      yield;
    }
    for (const texture of packet.textures) {
      Object.assign(textures, loader.parseTextures([texture], images));
      yield;
    }
    for (const material of packet.materials) {
      Object.assign(materials, loader.parseMaterials([material], textures));
      yield;
    }
    for (const data of packet.geometries) {
      const geometry = new BufferGeometry();
      geometries[data.uuid] = geometry;
      geometry.uuid = data.uuid;
      geometry.name = data.name;
      for (const [name, attribute] of Object.entries(data.attributes)) {
        geometry.setAttribute(
          name,
          new BufferAttribute(
            attribute.array,
            attribute.itemSize,
            attribute.normalized,
          ),
        );
        yield;
      }
      if (data.index)
        geometry.setIndex(new BufferAttribute(data.index.array, 1));
      for (const [name, attributes] of Object.entries(data.morphAttributes)) {
        if (name !== "position" && name !== "normal" && name !== "color")
          throw new Error("Unsupported 3D morph attribute.");
        geometry.morphAttributes[name] = attributes.map(
          (a) => new BufferAttribute(a.array, a.itemSize, a.normalized),
        );
      }
      geometry.morphTargetsRelative = data.morphTargetsRelative;
      geometry.groups = data.groups;
      geometry.drawRange = data.drawRange;
      geometry.userData = data.userData;
      geometry.boundingBox = new Box3(
        new Vector3().fromArray(data.min),
        new Vector3().fromArray(data.max),
      );
      geometry.boundingSphere = new Sphere(
        new Vector3().fromArray(data.center),
        data.radius,
      );
      yield;
    }
    for (const data of packet.clips) {
      const tracks: KeyframeTrack[] = [];
      for (const track of data.tracks) {
        tracks.push(restoreTrack(track));
        yield;
      }
      const clip = AnimationClip.parse({ ...data, tracks: [] });
      clip.tracks = tracks;
      animations[data.uuid] = clip;
    }
    // 复用 Three 的对象/材质语义，逐节点恢复，避免一次递归构建整个场景。
    loader.parseGeometries = () => geometries;
    loader.parseMaterials = () => materials;
    loader.parseImages = () => images;
    loader.parseTextures = () => textures;
    loader.parseAnimations = () => animations;
    const stack: Array<{ data: ModelNode; parent?: Object3D }> = [
      { data: packet.object },
    ];
    const records: ModelNode[] = [];
    while (stack.length) {
      const { data, parent } = stack.pop()!;
      const object = loader.parse({ object: { ...data, children: undefined } });
      objects.set(data.uuid, object);
      records.push(data);
      if (parent) parent.add(object);
      const morph = packet.morphs[data.uuid];
      if (object instanceof Mesh && morph) {
        object.morphTargetInfluences = morph.influences;
        object.morphTargetDictionary = morph.dictionary;
      }
      const bounds = packet.objectBounds[data.uuid];
      if (
        (object instanceof SkinnedMesh || object instanceof InstancedMesh) &&
        bounds
      ) {
        object.boundingBox = new Box3(
          new Vector3().fromArray(bounds.min),
          new Vector3().fromArray(bounds.max),
        );
        object.boundingSphere = new Sphere(
          new Vector3().fromArray(bounds.center),
          bounds.radius,
        );
      }
      for (let i = (data.children?.length ?? 0) - 1; i >= 0; i -= 1)
        stack.push({ data: data.children![i], parent: object });
      yield;
    }
    const bones: Record<string, Bone> = {};
    for (const [uuid, object] of objects)
      if (object instanceof Bone) bones[uuid] = object;
    for (const data of packet.skeletons) {
      const skeleton = new Skeleton();
      skeleton.fromJSON(data, bones);
      skeletons.set(data.uuid, skeleton);
      yield;
    }
    const root = objects.get(packet.object.uuid)!;
    root.updateMatrixWorld(true);
    for (const data of records) {
      const object = objects.get(data.uuid)!;
      if (object instanceof SkinnedMesh && data.skeleton) {
        const skeleton = skeletons.get(data.skeleton);
        if (!skeleton) throw new Error("Missing 3D skeleton.");
        object.bind(skeleton, object.bindMatrix);
      }
      if (
        (object instanceof DirectionalLight || object instanceof SpotLight) &&
        data.target
      )
        object.target = objects.get(data.target) ?? new Object3D();
      yield;
    }
    complete = true;
    return {
      object: root,
      animations: packet.animationIds.map((uuid) => animations[uuid]),
    };
  } finally {
    if (!complete) {
      Object.values(geometries).forEach((g) => g.dispose());
      Object.values(materials).forEach((m) => m.dispose());
      Object.values(textures).forEach((t) => t.dispose());
      skeletons.forEach((s) => s.dispose());
      closeModelImages(packet);
    }
  }
}

export const deserializeModel = (packet: ModelPacket, signal?: AbortSignal) => {
  if (signal?.aborted) {
    closeModelImages(packet);
    return Promise.reject(
      signal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  }
  return runModelTasks(restoreModelTasks(packet), signal);
};
