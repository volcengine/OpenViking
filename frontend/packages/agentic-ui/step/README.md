# STEP part and assembly preview

This is an opt-in source build of the Agentic UI viewer. The Cargo workspace is
local to this directory and has no third-party crates. Nothing is published to
crates.io or npm. The normal React build does not import this entry.

## Build and verify

Use the frontend workspace's locked dependencies, a recent stable Rust toolchain
(1.88 or newer) and its wasm32-unknown-unknown target. In this directory:

```sh
cargo test --locked -j 2 -- --test-threads=2
cargo clippy --locked --all-targets -- -D warnings
cargo run --locked -j 2 --example inspect -- /path/to/part.step
```

In the parent agentic-ui directory run `npm run build` for the full source
viewer's assets and `npm run test:step` to compile and exercise the actual
single-file worker. Use `npm run build:step` for just the STEP build. The build
emits a classic worker with embedded WASM and a manifest under target/web.
Do not commit these artifacts. The host must bundle the URL as an asset,
preserve the generated worker bytes and serve it from a trusted location.
Check the manifest against the delivered worker, including clean and cached
builds. The module checks its embedded payload before instantiation.

In a browser application built from this workspace, import `enableStepPreview`
from this directory's `enable.ts` and call it once before mounting FileViewer
or FilePreview. The host must resolve the same source instance of Agentic UI
for registration and rendering. Include the host's usual theme and Arco
styles. Importing a copy alongside a prebuilt npm library will not enable
STEP inside the library. Do not pass data-controlled script URLs.
Use a secure context with WebAssembly, Web Workers, Web Crypto and WebGL.
Check worker loading and the content security policy in the actual host.
The byte check alone does not authenticate executable code.

### Inspect a local corpus

After `npm run build:step`, run `node verify.mjs /path/to/*.step` from this
directory. The offline command writes one JSON line per input in argument
order. It checks the worker and kernel hashes against the build manifest,
then runs the raw kernel in a fresh instance. Input and output hashes help
distinguish duplicate inputs and detect changed meshes. Do not commit
private results. The command exits nonzero for invalid input, broken mesh
invariants, unexpected open or non-manifold edges, inconsistent winding,
or triangles whose winding disagrees with the mean vertex normal. Edge
counts weld identical float positions within a single body. Separate open
surface models may have boundary edges. Investigate flagged triangles against the original face and trims.

Each body reports surface area (mm²), surface center (mm), and, for closed
solids only, signed volume (mm³) and volume centroid (mm). Inner shells
subtract from volume. These are estimates of the preview triangles before
viewer centering. A component repeated in an assembly is reported at each
placement. Summing occurrences does not yield the volume of their union.
A successful run alone does not establish CAD fidelity or verify rendering.

## Contract

The worker handles one bounded input and terminates. The Rust interface
reserves input, parses it and returns indexed triangle buffers in millimetres.
Copy each output from the current linear memory after parsing, before another
call mutates it. The host transfers the copies via the existing model packet.
Cancellation terminates the worker. Input is limited to 24 MiB and 400,000
records. The WASM memory ceiling is 192 MiB and the worker deadline is 45
seconds. Host and GPU memory are separate. These limits are preview safeguards.

### Geometry and appearance

- The single-solid and flat path checks the closure of each trimmed solid.
  A flat assembly can expand up to 256 occurrences, 4,096 unique faces and
  100,000 triangles including copies. All representations use the same metric
  length unit. The reader supports paired seams on complete analytic bands.
  Circular edges target a 0.01 mm chord height with a 5° angular cap. If
  that would exceed 1,024 segments per edge, the original 0.025 mm target
  applies under the same cap. Flat assemblies that exceed the expanded
  triangle limit retry once at the original resolution within the same work
  budget. Sampling targets do not guarantee surface accuracy.
- The nested path follows product links, shape representation relationships,
  context-dependent placements, cross-product multi-unit contexts, geometric
  `MAPPED_ITEM` instances, and `CARTESIAN_TRANSFORMATION_OPERATOR_3D`
  (single-entity and Part 21 complex-entity forms) scaling/mirroring (baking
  non-rigid instances with corrected normals and winding while sharing rigid
  buffers).
  It visits the geometry on parent nodes as well as on leaves. Empty coordinate
  frames, camera-only tessellated coordinate representations, and pure sketch
  `GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION` sets carry no mesh.
  It accepts explicit open surface models (`SHELL_BASED_SURFACE_MODEL`,
  `FACE_BASED_SURFACE_MODEL`, `GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION`
  with `CURVE_BOUNDED_SURFACE` / `RECTANGULAR_TRIMMED_SURFACE` / `GEOMETRIC_SET`),
  closed bodies with internal voids, single-primitive `CSG_SOLID` (`BLOCK`,
  `SPHERE`, `RIGHT_CIRCULAR_CYLINDER`, `RIGHT_CIRCULAR_CONE`, `TORUS`),
  procedural swept solids (`EXTRUDED_AREA_SOLID`, `REVOLVED_AREA_SOLID`,
  `EXTRUDED_FACE_SOLID`, `REVOLVED_FACE_SOLID`, including
  `CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION`), `FACETED_BREP` and AP242
  tessellated assemblies, `FACE_BOUND`-only and multi-outer-bound loops,
  `VERTEX_LOOP` poles, implicit conical/spherical caps, seamless periodic bands,
  `PARABOLA`, `POLYLINE`, `TRIMMED_CURVE`, `COMPOSITE_CURVE*`,
  `INTERSECTION_CURVE`, `OFFSET_CURVE_3D`, `SURFACE_OF_REVOLUTION`,
  `SURFACE_OF_LINEAR_EXTRUSION`, `RECTANGULAR_TRIMMED_SURFACE`,
  `OFFSET_SURFACE`, and polynomial or rational B-splines (clamped,
  unclamped/periodic, Bezier, uniform and quasi-uniform, with `LOGICAL` `.U.`
  flags and sub-arc trimming). Boundaries use 3D curves and numerical
  projection. Adaptive sampling is approximate.
- Nested graphs are bounded by 2,048 definitions and links of each supported
  kind, 32 levels below the root, 4,096 expanded links, 512 rendered instances,
  and 16,384 unique faces. Stored geometry is capped at one million vertices
  and one million triangles. The viewer also checks the expanded scene,
  including its own draw-call, vertex, triangle and upload budgets.
- ABI v2 returns separate vertex and index counts. For nested scenes every
  20-float row stores vertex start/count, index start/count, three rotation
  columns, translation in mm, optional linear RGB and its presence flag.
  The worker copies and rebases each unique index range once. The instance
  table is empty for the expanded single-solid and flat path.
- The optional inspection exports return contiguous u32 rows. Each of
  `step_body_count()` rows at `step_bodies()` stores STEP item ID, first index,
  index count and a surface-only flag. Flat placements are already in world
  space. Nested bodies align with the instance rows, so ranges may repeat.
  Each of `step_face_count()` rows at `step_face_ranges()` stores source face
  ID, first vertex, first index and index count for a stored face.
- The viewer supports RGB and named fills, single-sided surface usages
  (`.POSITIVE.`/`.NEGATIVE.`/`.BOTH.`), `SURFACE_STYLE_TRANSPARENT` opacity
  propagation (optional `step_opacities()` export), specular reflectance
  roughness/metalness propagation (`SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR`,
  optional `step_materials()` export), per-face and transparent occurrence
  overrides via baked instance copies, and ignores boundary-only or curve-only
  styles without rejecting geometry.
  The viewer uses the original part and face fills when available. An explicit
  occurrence override replaces the material for that occurrence or targeted
  face. Otherwise a face fill overrides the part fill. Unstyled geometry uses
  #4F8FBA. The host viewer's default AgX tone mapping preserves bright detail.

Unsupported geometry, missing faces or inconsistent references fall back to
download. Do not use the preview for measurement or manufacturing. General
mappings, arbitrary trim and appearance semantics, external references and
PMI are outside the supported subset. Keep real models and private comparison
results outside the repository. Test fixtures are synthetic. Check applicable
licensing, attribution and host packaging before distribution or reuse.

## Host example

For an application entry under `frontend/src` that uses the source build:

```tsx
import { enableStepPreview } from '../packages/agentic-ui/step/enable';
import { FilePreview } from '../packages/react/src/components/file-preview';

enableStepPreview();

export function Part({ file }: { file: File }) {
  const source = { fileName: file.name, file };
  const tab = { kind: 'file' as const, key: file.name, title: file.name, source };
  return <FilePreview tabs={[tab]} />;
}
```

For Electron, run this same entry in the sandboxed renderer. Use the host's
existing authorised binary read path. Do not expose filesystem paths, raw IPC
or Node APIs to the renderer. Resolve the emitted worker from the same trusted
app origin, with its JavaScript MIME type, in the packaged build. Verify CSP,
offline loading, input size enforcement, cancellation and switching resources
in a signed installation before enabling the feature. A browser run alone does
not verify the desktop host.

## Checking preview performance

Measure the same input and lighting mode in the actual host. Record the
intervals from file selection through binary read, worker startup, parsing,
scene preparation, transfer, scene restoration, GPU warm-up, and the first
complete render. The worker's parsing phase includes mesh construction.
A standalone WASM call in Node covers a different interval and runtime.

For static STEP instances the viewer shares material upgrades by source
identity. It warms each geometry/material pair once, with up to 16 probes
and 4 MiB of attributes and indices per batch. A larger individual geometry
is warmed alone and remains subject to the viewer's existing hard limits.
Other formats retain their per-object warm-up. The `test:step` command
also tests sharing, batch limits, cancellation and cleanup in the viewer.
