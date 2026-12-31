/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export const CAD_LAYER_TEXTURE_SIZE = 64;

export const cadInstanceVertex = `
attribute vec3 cadA;
attribute vec3 cadB;
attribute vec3 cadC;
attribute vec3 cadColorA;
attribute vec3 cadColorB;
attribute vec3 cadColorC;
attribute vec3 cadAdaptive;
attribute float cadKind;
attribute float cadLayer;
uniform vec2 viewport;
uniform vec3 cadForeground;
uniform sampler2D cadVisibility;
uniform float cadPhase;
varying vec3 strokeColor;
varying vec2 textUv;
varying float textAtlas;
varying float isText;
void main() {
  float corner = position.x;
  isText = step(1.5, cadKind);
  textUv = vec2(0.0);
  textAtlas = 0.0;
  bool shouldDraw = (cadPhase < 0.5) || ((cadPhase < 1.5) && isText < 0.5) || ((cadPhase > 1.5) && isText > 0.5);
  if (!shouldDraw || texture2D(cadVisibility, (vec2(mod(cadLayer, ${CAD_LAYER_TEXTURE_SIZE}.0), floor(cadLayer / ${CAD_LAYER_TEXTURE_SIZE}.0)) + 0.5) / ${CAD_LAYER_TEXTURE_SIZE}.0).r < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    strokeColor = vec3(0.0);
    return;
  }
  if (cadKind < 0.5) {
    vec4 a = projectionMatrix * modelViewMatrix * vec4(cadA, 1.0);
    vec4 b = projectionMatrix * modelViewMatrix * vec4(cadB, 1.0);
    vec2 tangent = (b.xy / b.w - a.xy / a.w) * viewport;
    float segmentLength = length(tangent);
    vec2 normal = segmentLength > 0.0001 ? vec2(-tangent.y, tangent.x) / segmentLength : vec2(0.0, 1.0);
    vec4 point = (corner > 0.5 && corner < 2.5) ? b : a;
    point.xy += normal * (corner < 1.5 ? -1.0 : 1.0) / viewport * point.w;
    gl_Position = point;
    strokeColor = mix(cadColorA, cadForeground, cadAdaptive.x);
  } else if (cadKind < 1.5) {
    vec3 point = corner < 0.5 ? cadA : (corner < 1.5 ? cadB : cadC);
    vec3 color = corner < 0.5 ? cadColorA : (corner < 1.5 ? cadColorB : cadColorC);
    float adaptive = corner < 0.5 ? cadAdaptive.x : (corner < 1.5 ? cadAdaptive.y : cadAdaptive.z);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(point, 1.0);
    strokeColor = mix(color, cadForeground, adaptive);
  } else {
    vec3 point = corner < 0.5 ? cadA : (corner < 1.5 ? cadB : (corner < 2.5 ? cadC : cadA + cadC - cadB));
    gl_Position = projectionMatrix * modelViewMatrix * vec4(point, 1.0);
    textUv = vec2(corner > 0.5 && corner < 2.5 ? cadColorC.x : cadColorB.x, corner > 1.5 ? cadColorC.y : cadColorB.y);
    textAtlas = cadColorB.z;
    strokeColor = mix(cadColorA, cadForeground, cadAdaptive.x);
  }
}`;

export const cadInstanceFragment = `
uniform sampler2D cadAtlas0;
uniform sampler2D cadAtlas1;
uniform sampler2D cadAtlas2;
uniform sampler2D cadAtlas3;
uniform sampler2D cadAtlas4;
uniform sampler2D cadAtlas5;
uniform sampler2D cadAtlas6;
uniform sampler2D cadAtlas7;
varying vec3 strokeColor;
varying vec2 textUv;
varying float textAtlas;
varying float isText;
float glyphOpacity() {
  if (textAtlas < 0.5) return texture2D(cadAtlas0, textUv).a;
  if (textAtlas < 1.5) return texture2D(cadAtlas1, textUv).a;
  if (textAtlas < 2.5) return texture2D(cadAtlas2, textUv).a;
  if (textAtlas < 3.5) return texture2D(cadAtlas3, textUv).a;
  if (textAtlas < 4.5) return texture2D(cadAtlas4, textUv).a;
  if (textAtlas < 5.5) return texture2D(cadAtlas5, textUv).a;
  if (textAtlas < 6.5) return texture2D(cadAtlas6, textUv).a;
  return texture2D(cadAtlas7, textUv).a;
}
void main() {
  float opacity = isText > 0.5 ? glyphOpacity() : 1.0;
  if (opacity < 0.05) discard;
  gl_FragColor = vec4(strokeColor, opacity);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
