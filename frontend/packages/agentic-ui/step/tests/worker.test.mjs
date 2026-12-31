import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

const source = readFileSync(
  new URL('./cylinder.step', import.meta.url),
  'utf8',
);
const entry = new URL('../target/web/ov-cad.js', import.meta.url);

// Exercise the exact single-file worker and the structured clone transfer,
// including its inlined WASM. No server, network or browser globals required.
async function run(input, limit) {
  const thread = new Worker(
    `
    const {parentPort} = require('node:worker_threads');
    globalThis.self = globalThis;
    globalThis.postMessage = (message, transfers) => parentPort.postMessage(message, transfers);
    parentPort.on('message', data => globalThis.onmessage({data}));
    ${readFileSync(entry, 'utf8')}
  `,
    { eval: true },
  );
  const phases = [];
  try {
    const result = await new Promise((resolve, reject) => {
      thread.on('error', reject);
      thread.on('exit', (code) => reject(new Error('Worker exited: ' + code)));
      thread.on('message', (m) => {
        if (m.type === 'phase') phases.push(m.phase);
        if (m.type === 'error' || m.type === 'loaded') resolve(m);
      });
      thread.postMessage({
        format: 'step',
        source: new Blob([input]),
        maxFileBytes: limit,
      });
    });
    return { result, phases };
  } finally {
    await thread.terminate();
  }
}

test('embedded kernel returns a transferable mesh for a closed cylinder', async () => {
  const { result, phases } = await run(source);
  assert.equal(result.type, 'loaded', result.message);
  assert.deepEqual(phases, ['reading', 'parsing', 'preparing']);
  assert.ok(result.packet);
});

test('rejects truncated, invalid and oversized bodies, including a zero byte limit', async () => {
  for (const data of [source.slice(0, -30), 'invalid', '']) {
    const { result } = await run(data);
    assert.equal(result.type, 'error');
    assert.equal(result.packet, undefined);
  }
  const { result } = await run(source, 0);
  assert.equal(result.downloadReason, '3d-security-limit');
});

test('two occurrences load together and a broken second placement returns no packet', async () => {
  const placements = readFileSync(
    new URL('./placements.inc', import.meta.url),
    'utf8',
  );
  const assembly = source
    .replace('(#2),#3', '(#12,#2),#3')
    .replace('ENDSEC;\nEND-ISO', () => placements + 'ENDSEC;\nEND-ISO');
  const { result } = await run(assembly);
  assert.equal(result.type, 'loaded', result.message);
  assert.ok(result.packet);
  const broken = await run(assembly.replace('#12,#102', '#11,#102'));
  assert.equal(broken.result.type, 'error');
  assert.equal(broken.result.packet, undefined);
});

test('nested parts share buffers and retain distinct poses and appearance', async () => {
  const input = readFileSync(new URL('./nested.step', import.meta.url));
  const { result } = await run(input);
  assert.equal(result.type, 'loaded', result.message);
  const { object, geometries, materials } = result.packet;
  assert.equal(geometries.length, 1);
  assert.equal(object.children.length, 2);
  const [a, b] = object.children;
  assert.equal(a.geometry, b.geometry);
  assert.notEqual(a.material, b.material);
  assert.deepEqual(a.matrix.slice(12, 15), [20, 0, 9]);
  assert.deepEqual(b.matrix.slice(12, 15), [5, 0, 40]);
  assert.equal(materials.find((m) => m.uuid === a.material).color, 0xff0000);
  assert.equal(materials.find((m) => m.uuid === b.material).vertexColors, true);
  const array = geometries[0].attributes.color.array;
  assert.deepEqual([...array.slice(0, 3)], [1, 0, 0]);
  assert.deepEqual([...array.slice(-3)], [0, 1, 0]);
});

test('offline inspection checks source ids, closed mass properties and repeated bodies', async () => {
  const { loadKernel, inspect } = await import('../verify.mjs');
  const kernel = loadKernel();
  const sparse = source.replace(/#2(?!\d)/g, '#4294967295');
  const part = inspect(kernel, Buffer.from(sparse));
  const [body] = part.bodies;
  assert.equal(body.id, 4294967295);
  assert.equal(body.opposed, 0);
  assert.equal(body.faceCount, 3);
  assert.ok(Math.abs(body.volume / (40 * Math.PI) - 1) < 0.002);
  assert.ok(Math.abs(body.area / (48 * Math.PI) - 1) < 0.002);
  assert.ok(body.centroid.every((v, i) => Math.abs(v - [0, 0, 5][i]) < 1e-6));
  const tree = inspect(
    kernel,
    readFileSync(new URL('./nested.step', import.meta.url)),
  );
  assert.equal(tree.bodies.length, 2);
  assert.equal(tree.bodies[0].start, tree.bodies[1].start);
  assert.deepEqual(tree.bodies[0].override, [1, 0, 0]);
  assert.equal(tree.bodies[1].override, null);
  assert.equal(tree.triangles, (2 * tree.bodies[0].count) / 3);
  assert.throws(() => inspect(kernel, Buffer.from('bad')), /parse status/);

  // Open tessellated surface without an instance table must pass surface audit.
  const openSurface = `ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;
#1=TESSELLATED_SHAPE_REPRESENTATION('',(#2),#3);
#2=TRIANGULATED_SURFACE_SET('',#6,4,$,(),((1,2,3)));
#3=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#4,#5)) REPRESENTATION_CONTEXT('',''));
#4=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
#5=(PLANE_ANGLE_UNIT() NAMED_UNIT(*) SI_UNIT($,.RADIAN.));
#6=COORDINATES_LIST('',4,((1.,0.,0.),(0.,1.,0.),(0.,0.,1.),(0.,0.,0.)));
ENDSEC;END-ISO-10303-21;`;
  const open = inspect(kernel, Buffer.from(openSurface));
  assert.equal(open.bodies.length, 1);
  assert.equal(open.bodies[0].volume, null);
  assert.equal(open.bodies[0].boundaryEdges, 3);
  assert.equal(open.bodies[0].opposed, 0);
  assert.equal(open.bodies[0].nonManifoldEdges, 0);
  assert.equal(open.bodies[0].windingConflicts, 0);
});

test('transparent STEP styles transfer transparent Three.js materials through the worker', async () => {
  const transparent = source.replace(
    'ENDSEC;\nEND-ISO-10303-21;',
    `#902=COLOUR_RGB('',1.,0.,0.);
#903=SURFACE_STYLE_TRANSPARENT(0.5);
#904=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.CONSTANT_SHADING.,#902,(#903));
#905=SURFACE_SIDE_STYLE('',(#904));
#906=SURFACE_STYLE_USAGE(.BOTH.,#905);
#907=PRESENTATION_STYLE_ASSIGNMENT((#906));
#908=STYLED_ITEM('',(#907),#2);
ENDSEC;\nEND-ISO-10303-21;`,
  );
  const { result } = await run(transparent);
  assert.equal(result.type, 'loaded', result.message);
  const mats = result.packet.materials;
  assert.equal(mats.length, 1);
  assert.equal(mats[0].transparent, true);
  assert.ok(Math.abs(mats[0].opacity - 0.5) < 1e-4);
  assert.equal(mats[0].depthWrite, false);
});

test('edge audit distinguishes seams, boundaries, and conflicting uses', async () => {
  const { inspectEdges } = await import('../verify.mjs');
  const p = new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, -1, 0,
  ]);
  const check = (...idx) => inspectEdges(p, idx, 0, 6);
  assert.deepEqual(check(0, 1, 2, 3, 4, 5), {
    boundaryEdges: 4,
    nonManifoldEdges: 0,
    windingConflicts: 0,
  });
  assert.equal(check(0, 1, 2, 4, 3, 5).windingConflicts, 1);
  assert.equal(check(0, 1, 2, 3, 4, 5, 0, 1, 5).nonManifoldEdges, 1);
});

test('specular reflectance styles transfer roughness and metalness through the worker', async () => {
  const shinyMetal = source.replace(
    'ENDSEC;\nEND-ISO-10303-21;',
    `#902=COLOUR_RGB('',0.8,0.8,0.85);
#903=COLOUR_RGB('',1.,1.,1.);
#904=SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR(0.1,0.5,0.9,100.,#903);
#905=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.NORMAL_SHADING.,#902,(#904));
#906=SURFACE_SIDE_STYLE('',(#905));
#907=SURFACE_STYLE_USAGE(.BOTH.,#906);
#908=PRESENTATION_STYLE_ASSIGNMENT((#907));
#909=STYLED_ITEM('',(#908),#2);
ENDSEC;\nEND-ISO-10303-21;`,
  );
  const { result } = await run(shinyMetal);
  assert.equal(result.type, 'loaded', result.message);
  const mats = result.packet.materials;
  assert.equal(mats.length, 1);
  assert.ok(!mats[0].transparent);
  assert.ok(mats[0].roughness < 0.25, `expected low roughness, got ${mats[0].roughness}`);
  assert.ok(mats[0].metalness > 0.65, `expected high metalness, got ${mats[0].metalness}`);
});

test('offline inspection audits CSG primitives, mirrored mapped items, and tessellated assemblies', async () => {
  const { loadKernel, inspect } = await import('../verify.mjs');
  const kernel = loadKernel();

  // 1) CSG RIGHT_CIRCULAR_CONE with reflectance material
  const coneStep = `ISO-10303-21;HEADER;FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));ENDSEC;DATA;
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CSG_SHAPE_REPRESENTATION('',(#10),#11);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));
#20=CARTESIAN_POINT('',(0.,0.,10.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#23=AXIS1_PLACEMENT('',#20,#21);
#24=RIGHT_CIRCULAR_CONE('',#23,10.,0.,0.7853981633974483);
#10=CSG_SOLID('',#24);
#30=COLOUR_RGB('',0.9,0.5,0.1);
#31=SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR(0.1,0.5,0.7,40.,#30);
#32=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.NORMAL_SHADING.,#30,(#31));
#33=SURFACE_SIDE_STYLE('',(#32));#34=SURFACE_STYLE_USAGE(.BOTH.,#33);
#35=PRESENTATION_STYLE_ASSIGNMENT((#34));#36=STYLED_ITEM('',(#35),#10);
ENDSEC;END-ISO-10303-21;`;
  const cone = inspect(kernel, Buffer.from(coneStep));
  assert.equal(cone.bodies.length, 1);
  assert.equal(cone.bodies[0].opposed, 0);
  assert.equal(cone.bodies[0].boundaryEdges, 0);
  assert.ok(Math.abs(cone.bodies[0].volume / ((Math.PI * 1000) / 3) - 1) < 0.03);

  // 2) AP242 Tessellated assembly with two transformed occurrences
  const tessAsm = `ISO-10303-21;HEADER;FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));ENDSEC;DATA;
#1=APPLICATION_CONTEXT('');#2=PRODUCT_CONTEXT('',#1,'');
#3=PRODUCT('asm','',$,(#2));#4=PRODUCT_DEFINITION_FORMATION('','',#3);
#5=PRODUCT_DEFINITION_CONTEXT('',#1,'design');#6=PRODUCT_DEFINITION('','',#4,#5);
#7=PRODUCT_DEFINITION_SHAPE('','',#6);#8=SHAPE_REPRESENTATION('',(#20,#25),#11);
#9=SHAPE_DEFINITION_REPRESENTATION(#7,#8);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));
#20=AXIS2_PLACEMENT_3D('',#21,#22,#23);
#21=CARTESIAN_POINT('',(0.,0.,0.));#22=DIRECTION('',(0.,0.,1.));#23=DIRECTION('',(1.,0.,0.));
#24=CARTESIAN_POINT('',(10.,0.,0.));#25=AXIS2_PLACEMENT_3D('',#24,#22,#23);
#30=PRODUCT('part','',$,(#2));#31=PRODUCT_DEFINITION_FORMATION('','',#30);
#32=PRODUCT_DEFINITION('','',#31,#5);#33=PRODUCT_DEFINITION_SHAPE('','',#32);
#34=TESSELLATED_SHAPE_REPRESENTATION('',(#20,#39),#11);
#35=SHAPE_DEFINITION_REPRESENTATION(#33,#34);
#37=COORDINATES_LIST('',4,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.),(0.,0.,1.)));
#38=TRIANGULATED_FACE('',#37,4,$,$,(),((1,3,2),(1,2,4),(2,3,4),(3,1,4)));
#39=TESSELLATED_SOLID('',(#38),$);
#40=NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','','',#6,#32,$);
#41=PRODUCT_DEFINITION_SHAPE('','',#40);
#42=ITEM_DEFINED_TRANSFORMATION('','',#20,#20);
#43=(REPRESENTATION_RELATIONSHIP('','',#34,#8)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#42)SHAPE_REPRESENTATION_RELATIONSHIP());
#44=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#43,#41);
#50=NEXT_ASSEMBLY_USAGE_OCCURRENCE('2','','',#6,#32,$);
#51=PRODUCT_DEFINITION_SHAPE('','',#50);
#52=ITEM_DEFINED_TRANSFORMATION('','',#20,#25);
#53=(REPRESENTATION_RELATIONSHIP('','',#34,#8)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#52)SHAPE_REPRESENTATION_RELATIONSHIP());
#54=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#53,#51);
ENDSEC;END-ISO-10303-21;`;
  const asm = inspect(kernel, Buffer.from(tessAsm));
  assert.equal(asm.bodies.length, 2);
  assert.equal(asm.bodies[0].start, asm.bodies[1].start);
  assert.ok(Math.abs(asm.bodies[0].volume - 1 / 6) < 1e-4);
  assert.ok(Math.abs(asm.bodies[1].centroid[0] - 10.25) < 1e-4);

  // 3) Left-handed mirrored + scaled MAPPED_ITEM passes closed positive-volume audit
  const mirrored = `ISO-10303-21;HEADER;FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));ENDSEC;DATA;
#1=APPLICATION_CONTEXT('');#2=PRODUCT_CONTEXT('',#1,'');
#3=PRODUCT('p','',$,(#2));#4=PRODUCT_DEFINITION_FORMATION('','',#3);
#5=PRODUCT_DEFINITION_CONTEXT('',#1,'design');#6=PRODUCT_DEFINITION('','',#4,#5);
#7=PRODUCT_DEFINITION_SHAPE('','',#6);#8=SHAPE_REPRESENTATION('',(#20,#40),#11);
#9=SHAPE_DEFINITION_REPRESENTATION(#7,#8);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));
#20=AXIS2_PLACEMENT_3D('',#21,#22,#23);
#21=CARTESIAN_POINT('',(0.,0.,0.));#22=DIRECTION('',(0.,0.,1.));#23=DIRECTION('',(1.,0.,0.));
#24=DIRECTION('',(0.,-1.,0.));
#30=CSG_SHAPE_REPRESENTATION('',(#20,#32),#11);
#31=BLOCK('',#20,2.,3.,4.);#32=CSG_SOLID('',#31);
#33=REPRESENTATION_MAP(#20,#30);
#34=CARTESIAN_TRANSFORMATION_OPERATOR_3D('','',#23,#24,#21,2.,#22);
#40=MAPPED_ITEM('',#33,#34);
ENDSEC;END-ISO-10303-21;`;
  const mir = inspect(kernel, Buffer.from(mirrored));
  assert.equal(mir.bodies.length, 1);
  assert.equal(mir.bodies[0].opposed, 0);
  assert.equal(mir.bodies[0].boundaryEdges, 0);
  assert.ok(Math.abs(mir.bodies[0].volume - 24 * 8) < 1e-3);
  assert.ok(Math.abs(mir.bodies[0].centroid[1] + 3) < 1e-3);

  // 4) Batch 2: holed EXTRUDED_AREA_SOLID, negative-angle REVOLVED_AREA_SOLID, and GBSR CURVE_BOUNDED_SURFACE
  const sweptStep = `ISO-10303-21;HEADER;FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));ENDSEC;DATA;
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('swept','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION('',(#60,#61),#11);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#23=DIRECTION('',(0.,1.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#27=AXIS2_PLACEMENT_3D('',#20,#23,#22);#28=PLANE('',#27);
#29=AXIS1_PLACEMENT('',#20,#21);
#30=CARTESIAN_POINT('',(0.,0.,0.));#31=CARTESIAN_POINT('',(10.,0.,0.));
#32=CARTESIAN_POINT('',(10.,10.,0.));#33=CARTESIAN_POINT('',(0.,10.,0.));
#34=POLYLINE('',(#30,#31,#32,#33,#30));#35=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#34);
#36=OUTER_BOUNDARY_CURVE('',(#35),.F.);
#40=CARTESIAN_POINT('',(3.,3.,0.));#41=CARTESIAN_POINT('',(7.,3.,0.));
#42=CARTESIAN_POINT('',(7.,7.,0.));#43=CARTESIAN_POINT('',(3.,7.,0.));
#44=POLYLINE('',(#40,#41,#42,#43,#40));#45=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#44);
#46=BOUNDARY_CURVE('',(#45),.F.);
#50=CURVE_BOUNDED_SURFACE('',#26,(#36,#46),.F.);
#60=EXTRUDED_AREA_SOLID('',#50,#21,5.);
#70=CARTESIAN_POINT('',(2.,0.,0.));#71=CARTESIAN_POINT('',(5.,0.,0.));
#72=CARTESIAN_POINT('',(5.,0.,4.));#73=CARTESIAN_POINT('',(2.,0.,4.));
#74=POLYLINE('',(#70,#71,#72,#73,#70));#75=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#74);
#76=OUTER_BOUNDARY_CURVE('',(#75),.F.);
#77=CURVE_BOUNDED_SURFACE('',#28,(#76),.F.);
#61=REVOLVED_AREA_SOLID('',#77,#29,-1.5707963267948966);
ENDSEC;END-ISO-10303-21;`;
  const swept = inspect(kernel, Buffer.from(sweptStep));
  assert.equal(swept.bodies.length, 2);
  assert.equal(swept.bodies[0].opposed, 0);
  assert.equal(swept.bodies[0].boundaryEdges, 0);
  assert.ok(Math.abs(swept.bodies[0].volume - 420) < 1e-2);
  assert.equal(swept.bodies[1].opposed, 0);
  assert.equal(swept.bodies[1].boundaryEdges, 0);
  assert.ok(Math.abs(swept.bodies[1].volume / (21 * Math.PI) - 1) < 0.02);
});
