/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  AmbientLight,
  Box3,
  CanvasTexture,
  DirectionalLight,
  FrontSide,
  Group,
  HemisphereLight,
  MathUtils,
  Material,
  Mesh,
  MeshBasicMaterial,
  MeshMatcapMaterial,
  MeshNormalMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Object3D,
  PointLight,
  Sphere,
  SpotLight,
  Vector3,
  type PerspectiveCamera,
  type MeshPhysicalMaterialParameters,
  type Side,
  type WebGLRenderer,
} from "three";
import {
  BLENDER_DEFAULT_CAMERA_FOCAL_LENGTH,
  BLENDER_DEFAULT_CAMERA_SENSOR_WIDTH,
  buildSeed3DLighting,
  type ThreeDLightConfig,
} from "./config";
import type {
  ThreeDCameraOptions,
  ThreeDLightingPreset,
  ThreeDMaterialOptions,
  ThreeDShaderMode,
} from "./types";

const makeMatcapTexture = () => {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const gradient = context.createRadialGradient(128, 96, 8, 128, 128, 140);
  gradient.addColorStop(0, "#ffffff");
  gradient.addColorStop(0.4, "#a0a0a0");
  gradient.addColorStop(1, "#202020");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 256, 256);
  return new CanvasTexture(canvas);
};

const blenderRoughnessFromPhongShininess = (shininess: number) =>
  MathUtils.clamp(1 - Math.sqrt(Math.max(shininess, 0)) / 10, 0, 1);

const blenderMetalnessFromPhongReflectivity = (source: MeshPhongMaterial) => {
  // FBX ReflectionFactor defaults to 0 in Blender, while MeshPhongMaterial
  // defaults reflectivity to 1 when FBXLoader did not receive the property.
  return source.reflectivity === 1
    ? 0
    : MathUtils.clamp(source.reflectivity, 0, 1);
};

const cloneAsPhysical = (material: Material) => {
  if (
    !(material instanceof MeshStandardMaterial) &&
    !(material instanceof MeshPhongMaterial)
  ) {
    return new MeshPhysicalMaterial({
      name: material.name,
      depthWrite: material.depthWrite,
      opacity: material.opacity,
      side: material.side,
      transparent: material.transparent,
      vertexColors: material.vertexColors,
    });
  }
  const source = material;
  const isStandard = source instanceof MeshStandardMaterial;
  const parameters: MeshPhysicalMaterialParameters = {
    name: source.name,
    color: source.color,
    depthWrite: source.depthWrite,
    map: source.map,
    alphaMap: source.alphaMap,
    aoMap: source.aoMap,
    aoMapIntensity: source.aoMapIntensity,
    bumpMap: source.bumpMap,
    bumpScale: source.bumpScale,
    displacementMap: source.displacementMap,
    displacementScale: source.displacementScale,
    displacementBias: source.displacementBias,
    emissive: source.emissive,
    emissiveMap: source.emissiveMap,
    emissiveIntensity: source.emissiveIntensity,
    envMap: source.envMap,
    envMapIntensity: isStandard ? source.envMapIntensity : 1,
    flatShading: source.flatShading,
    lightMap: source.lightMap,
    lightMapIntensity: source.lightMapIntensity,
    metalness: isStandard
      ? source.metalness
      : blenderMetalnessFromPhongReflectivity(source),
    normalMap: source.normalMap,
    normalScale: source.normalScale,
    roughness: isStandard
      ? source.roughness
      : blenderRoughnessFromPhongShininess(source.shininess),
    side: source.side,
    transparent: source.transparent,
    opacity: source.opacity,
    vertexColors: source.vertexColors,
  };
  if (isStandard) {
    parameters.metalnessMap = source.metalnessMap;
    parameters.roughnessMap = source.roughnessMap;
  } else {
    // Blender's Principled importer cannot represent the FBX specular color,
    // but MeshPhysicalMaterial can preserve the information FBXLoader exposes.
    parameters.specularColor = source.specular;
    parameters.specularColorMap = source.specularMap;
  }
  return new MeshPhysicalMaterial(parameters);
};

export const upgradeModelMaterials = (
  object: Object3D,
  upgradePhongToPhysical: boolean,
  shareMaterials = false,
) => {
  const replaced = new Map<Material, Material>();
  object.traverse((child) => {
    if (!(child instanceof Mesh)) return;
    const source = Array.isArray(child.material)
      ? child.material
      : [child.material];
    const upgraded = source.map((material) => {
      if (shareMaterials) {
        const existing = replaced.get(material);
        if (existing) return existing;
      }
      if (
        (material instanceof MeshStandardMaterial &&
          !(material instanceof MeshPhysicalMaterial)) ||
        (upgradePhongToPhysical && material instanceof MeshPhongMaterial)
      ) {
        const physical = cloneAsPhysical(material);
        replaced.set(material, physical);
        return physical;
      }
      return material;
    });
    child.material = Array.isArray(child.material) ? upgraded : upgraded[0];
  });
  for (const material of replaced.keys()) material.dispose();
};

export interface ThreeDMaterialController {
  apply: (mode: ThreeDShaderMode, options?: ThreeDMaterialOptions) => void;
  dispose: () => void;
}

export const createMaterialController = (
  object: Object3D,
): ThreeDMaterialController => {
  const originals = new Map<Mesh, Material | Material[]>();
  let generated: Material[] = [];
  let matcap: CanvasTexture | null = null;
  object.traverse((child) => {
    if (child instanceof Mesh) originals.set(child, child.material);
  });

  const restore = () => {
    originals.forEach((material, mesh) => {
      mesh.material = material;
    });
    generated.forEach((material) => material.dispose());
    generated = [];
  };

  const apply = (
    mode: ThreeDShaderMode,
    options: ThreeDMaterialOptions = {},
  ) => {
    restore();
    const override = options.override;
    originals.forEach((original, mesh) => {
      const source = Array.isArray(original) ? original : [original];
      const next = source.map((material) => {
        if (
          material instanceof MeshStandardMaterial ||
          material instanceof MeshPhysicalMaterial
        ) {
          material.envMapIntensity = options.envMapIntensity ?? 1;
          material.needsUpdate = true;
        }
        const side: Side = material.side ?? FrontSide;
        let result: Material = material;
        switch (mode) {
          case "white":
            result = new MeshStandardMaterial({
              color: options.whiteColor ?? "#ffffff",
              metalness: options.whiteMetalness ?? 0.1,
              roughness: options.whiteRoughness ?? 0.7,
              side,
            });
            break;
          case "wireframe":
            result = new MeshBasicMaterial({
              color: options.wireframeColor ?? "#cccccc",
              wireframe: true,
              side,
            });
            break;
          case "matcap":
            matcap ??= makeMatcapTexture();
            result = new MeshMatcapMaterial({ matcap, side });
            break;
          case "normal":
            result = new MeshNormalMaterial({ side });
            break;
          default:
            if (override?.enabled) {
              const physical = cloneAsPhysical(material);
              if (override.color) physical.color.set(override.color);
              if (override.metalness != null)
                physical.metalness = override.metalness;
              if (override.roughness != null)
                physical.roughness = override.roughness;
              if (override.clearcoat != null)
                physical.clearcoat = override.clearcoat;
              if (override.clearcoatRoughness != null)
                physical.clearcoatRoughness = override.clearcoatRoughness;
              if (override.transmission != null)
                physical.transmission = override.transmission;
              if (override.opacity != null) {
                physical.opacity = override.opacity;
                physical.transparent = override.opacity < 1;
              }
              result = physical;
            }
            break;
        }
        if (result !== material) generated.push(result);
        return result;
      });
      mesh.material = Array.isArray(original) ? next : next[0];
    });
  };

  return {
    apply,
    dispose: () => {
      restore();
      matcap?.dispose();
      matcap = null;
    },
  };
};

export const computeModelFitTransform = (
  object: Object3D,
  camera: PerspectiveCamera,
  options: ThreeDCameraOptions = {},
) => {
  const bbox = new Box3().setFromObject(object);
  if (bbox.isEmpty()) return null;
  const sphere = bbox.getBoundingSphere(new Sphere());
  if (!Number.isFinite(sphere.radius) || sphere.radius <= 0) return null;
  const cameraDistance = Math.max(camera.position.length(), 0.01);
  const halfHeight = cameraDistance * Math.tan((camera.fov * Math.PI) / 360);
  const targetRadius =
    Math.min(halfHeight * Math.max(camera.aspect, 0.01), halfHeight) *
    Math.min(Math.max(options.fillRatio ?? 0.82, 0.01), 1);
  const scale = targetRadius / sphere.radius;
  const center = bbox.getCenter(new Vector3());
  const size = bbox.getSize(new Vector3());
  const anchorY =
    bbox.min.y +
    size.y * Math.min(Math.max(options.verticalAnchorRatio ?? 0.5, 0), 1);
  return {
    scale,
    position: new Vector3(
      -center.x * scale,
      -anchorY * scale,
      -center.z * scale,
    ),
  };
};

export const fitModelToCamera = (
  object: Object3D,
  camera: PerspectiveCamera,
  options?: ThreeDCameraOptions,
) => {
  if (options?.autoFit === false) return;
  object.scale.setScalar(1);
  object.position.set(0, 0, 0);
  object.updateMatrixWorld(true);
  const fit = computeModelFitTransform(object, camera, options);
  if (!fit) return;
  object.scale.setScalar(fit.scale);
  object.position.copy(fit.position);
  object.updateMatrixWorld(true);
};

export const applyPerspectiveCameraOptions = (
  camera: PerspectiveCamera,
  options: ThreeDCameraOptions = {},
) => {
  camera.near = options.near ?? 0.01;
  camera.far = options.far ?? 10_000;
  camera.filmGauge = options.sensorWidth ?? BLENDER_DEFAULT_CAMERA_SENSOR_WIDTH;
  if (options.fov == null) {
    camera.setFocalLength(
      options.focalLength ?? BLENDER_DEFAULT_CAMERA_FOCAL_LENGTH,
    );
  } else {
    camera.fov = options.fov;
    camera.updateProjectionMatrix();
  }
};

const createConfiguredLight = (config: ThreeDLightConfig) => {
  const position = config.position ?? [0, 1, 0];
  if (config.kind === "point") {
    const light = new PointLight(
      config.color,
      config.intensity,
      config.distance ?? 0,
      config.decay ?? 2,
    );
    if (config.power != null) light.power = config.power;
    light.position.set(...position);
    light.castShadow = true;
    light.shadow.radius = config.shadowRadius ?? 1;
    return light;
  }
  if (config.kind === "spot") {
    const light = new SpotLight(config.color, config.intensity);
    light.position.set(...position);
    light.angle = config.angle ?? Math.PI / 8;
    light.penumbra = config.penumbra ?? 0.4;
    light.castShadow = true;
    return light;
  }
  const light = new DirectionalLight(config.color, config.intensity);
  light.position.set(...position);
  light.castShadow = true;
  return light;
};

export const configureSeed3DLights = (
  group: Group,
  renderer: WebGLRenderer,
  preset: ThreeDLightingPreset,
  brightness: number,
  exposure?: number,
  environmentEnabled = true,
) => {
  group.clear();
  // 关闭 HDR 时沿用工程预览的独立补光，避免 Blender 预设的背光面发黑。
  if (!environmentEnabled && (preset === "blender" || preset === "default")) {
    renderer.toneMappingExposure = exposure ?? 1;
    group.add(new HemisphereLight(0xffffff, 0xd7dee8, 2.4 * brightness));
    const key = new DirectionalLight(0xffffff, 2.2 * brightness);
    key.position.set(8, 10, 8);
    const fill = new DirectionalLight(0xffffff, 0.9 * brightness);
    fill.position.set(-7, 5, -4);
    group.add(key, fill);
    return;
  }
  const config = buildSeed3DLighting(preset, brightness);
  renderer.toneMappingExposure = exposure ?? config.exposure;
  group.add(new AmbientLight(config.ambient.color, config.ambient.intensity));
  group.add(createConfiguredLight(config.sun));
  ([config.rim, config.fill, config.graze] as const).forEach((light) => {
    if (light.intensity <= 0) return;
    group.add(createConfiguredLight({ kind: "spot", ...light }));
  });
};
