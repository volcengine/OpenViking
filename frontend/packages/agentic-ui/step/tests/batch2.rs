use ov_step_preview::{parse, Error};
use std::f64::consts::PI;

const HEADER: &str = "ISO-10303-21;HEADER;FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));ENDSEC;DATA;";
const UNITS_MM_RAD: &str = "#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));";
const UNITS_MM_DEG: &str = "#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(CONVERSION_BASED_UNIT('DEGREE',#15)NAMED_UNIT(#16)PLANE_ANGLE_UNIT());
#15=PLANE_ANGLE_MEASURE_WITH_UNIT(PLANE_ANGLE_MEASURE(0.017453292519943295),#17);
#16=DIMENSIONAL_EXPONENTS(0.,0.,0.,0.,0.,0.,0.);
#17=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));";

fn mesh_area(m: &ov_step_preview::Mesh) -> f64 {
    let mut area = 0.0f64;
    for tri in m.indices.as_chunks::<3>().0 {
        let a = m.positions[tri[0] as usize];
        let b = m.positions[tri[1] as usize];
        let c = m.positions[tri[2] as usize];
        let u = [
            b[0] as f64 - a[0] as f64,
            b[1] as f64 - a[1] as f64,
            b[2] as f64 - a[2] as f64,
        ];
        let v = [
            c[0] as f64 - a[0] as f64,
            c[1] as f64 - a[1] as f64,
            c[2] as f64 - a[2] as f64,
        ];
        let cx = u[1] * v[2] - u[2] * v[1];
        let cy = u[2] * v[0] - u[0] * v[2];
        let cz = u[0] * v[1] - u[1] * v[0];
        area += 0.5 * (cx * cx + cy * cy + cz * cz).sqrt();
    }
    area
}

#[test]
fn polyline_trimmed_composite_and_intersection_curves_work_and_guard_invalid() {
    // Planar 3/4 disk (radius 4) bounded by:
    //  - TRIMMED_CURVE on CIRCLE from 0 deg to 90 deg with sense_agreement = .F. -> 270 deg major arc!
    //  - INTERSECTION_CURVE wrapping a 3-point POLYLINE from (0,4,0) -> (0,0,0) -> (4,0,0).
    // Note: major arc 0 -> -270 deg goes CW, so closing with (0,4)->(0,0)->(4,0) is CW;
    // FACE_OUTER_BOUND with orientation = .F. makes the planar loop CCW relative to +Z!
    // Expected area = 3/4 * PI * 16 = 12 * PI.
    let step = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_DEG}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));
#21=CARTESIAN_POINT('',(4.,0.,0.));
#22=CARTESIAN_POINT('',(0.,4.,0.));
#23=DIRECTION('',(0.,0.,1.));#24=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#23,#24);
#26=PLANE('',#25);
#27=CIRCLE('',#25,4.);
#28=TRIMMED_CURVE('',#27,(PARAMETER_VALUE(0.),#21),(PARAMETER_VALUE(90.),#22),.F.,.PARAMETER.);
#29=POLYLINE('',(#22,#20,#21));
#40=INTERSECTION_CURVE('',#29,(#26,#26),.CURVE_3D.);
#31=VERTEX_POINT('',#21);#32=VERTEX_POINT('',#22);
#33=EDGE_CURVE('',#31,#32,#28,.T.);
#34=EDGE_CURVE('',#32,#31,#40,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);#36=ORIENTED_EDGE('',*,*,#34,.T.);
#37=EDGE_LOOP('',(#35,#36));
#38=FACE_OUTER_BOUND('',#37,.F.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let m = parse(step.as_bytes()).unwrap();
    let area = mesh_area(&m);
    assert!(
        (area / (12. * PI) - 1.).abs() < 0.01,
        "expected 3/4 disk area 12*PI (~37.70), got {area}"
    );

    // INTERSECTION_CURVE with != 2 associated_geometry items must fail as Invalid.
    let bad_ic = step.replace("(#26,#26)", "(#26)");
    assert_eq!(parse(bad_ic.as_bytes()).err(), Some(Error::Invalid));

    // TRIMMED_CURVE with mismatched PARAMETER_VALUE vs CARTESIAN_POINT must fail as Invalid.
    let bad_trim = step.replace("PARAMETER_VALUE(90.),#22", "PARAMETER_VALUE(180.),#22");
    assert_eq!(parse(bad_trim.as_bytes()).err(), Some(Error::Invalid));

    // Over-full circle (> 360 deg) must fail as Unsupported.
    let over_full = step.replace(
        "(PARAMETER_VALUE(0.),#21),(PARAMETER_VALUE(90.),#22)",
        "(PARAMETER_VALUE(0.),#21),(PARAMETER_VALUE(400.),#22)",
    );
    assert!(parse(over_full.as_bytes()).is_err());

    // Single closed EDGE_CURVE driven by a 2-segment COMPOSITE_CURVE (two semicircles).
    let comp_disk = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_DEG}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));
#21=CARTESIAN_POINT('',(3.,0.,0.));
#22=CARTESIAN_POINT('',(-3.,0.,0.));
#23=DIRECTION('',(0.,0.,1.));#24=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#23,#24);
#26=PLANE('',#25);
#27=CIRCLE('',#25,3.);
#28=TRIMMED_CURVE('',#27,(PARAMETER_VALUE(0.)),(PARAMETER_VALUE(180.)),.T.,.PARAMETER.);
#29=TRIMMED_CURVE('',#27,(PARAMETER_VALUE(180.)),(PARAMETER_VALUE(360.)),.T.,.PARAMETER.);
#41=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#28);
#42=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#29);
#43=COMPOSITE_CURVE('',(#41,#42),.F.);
#31=VERTEX_POINT('',#21);
#33=EDGE_CURVE('',#31,#31,#43,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);
#37=EDGE_LOOP('',(#35));
#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let md = parse(comp_disk.as_bytes()).unwrap();
    let d_area = mesh_area(&md);
    assert!(
        (d_area / (9. * PI) - 1.).abs() < 0.01,
        "expected composite disk area 9*PI (~28.27), got {d_area}"
    );
}

#[test]
fn complex_cartesian_transformation_operator_3d_scales_and_mirrors() {
    let step = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=SHAPE_REPRESENTATION('root',(#25,#41,#50),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));
#22=DIRECTION('',(0.,0.,1.));#23=DIRECTION('',(1.,0.,0.));#24=DIRECTION('',(0.,-1.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#22,#23);
#30=CSG_SHAPE_REPRESENTATION('part',(#31,#25),#11);
#31=CSG_SOLID('',#32);#32=BLOCK('',#25,2.,3.,4.);
#40=REPRESENTATION_MAP(#25,#30);
#41=(CARTESIAN_TRANSFORMATION_OPERATOR(#23,#24,#20,2.)CARTESIAN_TRANSFORMATION_OPERATOR_3D(#22)FUNCTIONALLY_DEFINED_TRANSFORMATION('m','')GEOMETRIC_REPRESENTATION_ITEM()REPRESENTATION_ITEM('m'));
#50=MAPPED_ITEM('',#40,#41);
ENDSEC;END-ISO-10303-21;"
    );
    let m = parse(step.as_bytes()).unwrap();
    assert_eq!(m.instances.len(), 1);
    // Mirrored + 2x scaled 2x3x4 block -> positive volume 24 * 8 = 192, y in [-6, 0].
    assert!((m.volume - 192.).abs() < 1e-2);
    let max_y = m
        .positions
        .iter()
        .map(|p| p[1])
        .fold(f32::NEG_INFINITY, f32::max);
    let min_y = m
        .positions
        .iter()
        .map(|p| p[1])
        .fold(f32::INFINITY, f32::min);
    assert!(max_y.abs() < 1e-4 && (min_y + 6.).abs() < 1e-4);

    // Unsupported 2D complex operator component must fail closed.
    let bad = step.replace(
        "CARTESIAN_TRANSFORMATION_OPERATOR_3D(#22)",
        "CARTESIAN_TRANSFORMATION_OPERATOR_2D()",
    );
    assert_eq!(parse(bad.as_bytes()).err(), Some(Error::Unsupported));
}

#[test]
fn cross_product_multi_unit_tessellated_assembly_converts_independently() {
    // Parent assembly in cm (scale = 10 mm), child tessellated tetrahedron in mm (scale = 1 mm).
    // Child placed at (5, 0, 0) cm = (50, 0, 0) mm; tetrahedron edge = 2 mm -> volume = 4/3 mm^3.
    let step = format!(
        "{HEADER}
#1=APPLICATION_CONTEXT('');
#2=PRODUCT('root','',$,(#3));#3=PRODUCT_CONTEXT('',#1,'');
#4=PRODUCT_DEFINITION_FORMATION('','',#2);#5=PRODUCT_DEFINITION_CONTEXT('',#1,'design');
#6=PRODUCT_DEFINITION('root','',#4,#5);#7=PRODUCT_DEFINITION_SHAPE('','',#6);
#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=SHAPE_REPRESENTATION('root',(#20,#21),#110);
#100=PRODUCT('part','',$,(#3));#101=PRODUCT_DEFINITION_FORMATION('','',#100);
#102=PRODUCT_DEFINITION('part','',#101,#5);#103=PRODUCT_DEFINITION_SHAPE('','',#102);
#104=SHAPE_DEFINITION_REPRESENTATION(#103,#105);
#105=TESSELLATED_SHAPE_REPRESENTATION('part',(#20,#115),#11);
{UNITS_MM_RAD}
#110=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#111,#14))REPRESENTATION_CONTEXT('',''));
#111=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.CENTI.,.METRE.));
#15=CARTESIAN_POINT('',(0.,0.,0.));#16=CARTESIAN_POINT('',(5.,0.,0.));
#17=DIRECTION('',(0.,0.,1.));#18=DIRECTION('',(1.,0.,0.));
#20=AXIS2_PLACEMENT_3D('',#15,#17,#18);
#21=AXIS2_PLACEMENT_3D('',#16,#17,#18);
#106=COORDINATES_LIST('',4,((0.,0.,0.),(2.,0.,0.),(0.,2.,0.),(0.,0.,2.)));
#107=TRIANGULATED_SURFACE_SET('',#106,4,$,$,((1,3,2),(1,2,4),(2,3,4),(3,1,4)));
#115=TESSELLATED_SOLID('',(#107),$);
#200=NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','','',#6,#102,$);
#201=PRODUCT_DEFINITION_SHAPE('','',#200);
#202=ITEM_DEFINED_TRANSFORMATION('','',#20,#21);
#203=(REPRESENTATION_RELATIONSHIP('','',#105,#9)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#202)SHAPE_REPRESENTATION_RELATIONSHIP());
#204=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#203,#201);
ENDSEC;END-ISO-10303-21;"
    );
    let m = parse(step.as_bytes()).unwrap();
    assert_eq!(m.instances.len(), 1);
    // Translation must be 5 cm = 50 mm, while local tetrahedron stays 2 mm (vol = 8/6 = 1.3333).
    assert!((m.instances[0][13] - 50.).abs() < 1e-3);
    assert!((m.volume - 8. / 6.).abs() < 1e-3);
}

#[test]
fn curve_bounded_surface_and_gbsr_mesh_with_holes_and_ignore_sketch_sets() {
    // GBSR containing:
    //  1) GEOMETRIC_SET with a 10x10 planar CURVE_BOUNDED_SURFACE having a 4x4 hole
    //     (outer boundary intentionally CW to test automatic unoriented normal/winding alignment!)
    //     plus auxiliary CARTESIAN_POINT & POLYLINE sketch items (ignored).
    //  2) Standalone RECTANGULAR_TRIMMED_SURFACE on a cylinder (r=2, u in [0, 90 deg], v in [0, 5])
    //     -> area = (PI/2 * 2) * 5 = 5*PI.
    //  3) A second purely auxiliary sketch GBSR linked to the same product (must be ignored).
    let step = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('gbsr','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=SHAPE_REPRESENTATION('root',(#25),#11);
#10=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('surf',(#80,#90),#11);
#18=SHAPE_REPRESENTATION_RELATIONSHIP('','',#9,#10);
#19=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('sketch_aux',(#95),#11);
#20=SHAPE_REPRESENTATION_RELATIONSHIP('','',#9,#19);
{UNITS_MM_DEG}
#21=CARTESIAN_POINT('',(0.,0.,0.));#22=DIRECTION('',(0.,0.,1.));#23=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#21,#22,#23);
#26=PLANE('',#25);
#30=CARTESIAN_POINT('',(0.,0.,0.));#31=CARTESIAN_POINT('',(0.,10.,0.));
#32=CARTESIAN_POINT('',(10.,10.,0.));#33=CARTESIAN_POINT('',(10.,0.,0.));
#34=POLYLINE('',(#30,#31,#32,#33,#30));
#35=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#34);
#36=OUTER_BOUNDARY_CURVE('',(#35),.F.);
#40=CARTESIAN_POINT('',(3.,3.,0.));#41=CARTESIAN_POINT('',(7.,3.,0.));
#42=CARTESIAN_POINT('',(7.,7.,0.));#43=CARTESIAN_POINT('',(3.,7.,0.));
#44=POLYLINE('',(#40,#41,#42,#43,#40));
#45=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#44);
#46=BOUNDARY_CURVE('',(#45),.F.);
#50=CURVE_BOUNDED_SURFACE('',#26,(#36,#46),.F.);
#80=GEOMETRIC_SET('',(#50,#21,#34));
#85=CARTESIAN_POINT('',(20.,0.,0.));#86=AXIS2_PLACEMENT_3D('',#85,#22,#23);
#87=CYLINDRICAL_SURFACE('',#86,2.);
#90=RECTANGULAR_TRIMMED_SURFACE('',#87,0.,90.,0.,5.,.T.,.T.);
#95=GEOMETRIC_SET('',(#21,#34));
ENDSEC;END-ISO-10303-21;"
    );
    let m = parse(step.as_bytes()).unwrap();
    assert_eq!(m.bodies.len(), 2);
    assert!(m.bodies.iter().all(|b| b[3] == 1)); // both marked surface-only
    let total_area = mesh_area(&m);
    let expected = (100. - 16.) + 5. * PI;
    assert!(
        (total_area / expected - 1.).abs() < 0.02,
        "expected area ~{expected}, got {total_area}"
    );
    // Verify all emitted triangles agree with their vertex normals (opposed == 0).
    for tri in m.indices.as_chunks::<3>().0 {
        let p = tri.map(|i| m.positions[i as usize]);
        let n = tri.map(|i| m.normals[i as usize]);
        let u = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
        let v = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
        let cx = u[1] * v[2] - u[2] * v[1];
        let cy = u[2] * v[0] - u[0] * v[2];
        let cz = u[0] * v[1] - u[1] * v[0];
        let dot = cx * (n[0][0] + n[1][0] + n[2][0])
            + cy * (n[0][1] + n[1][1] + n[2][1])
            + cz * (n[0][2] + n[1][2] + n[2][2]);
        assert!(dot > 0., "inverted triangle normal dot={dot}");
    }

    // CURVE_BOUNDED_SURFACE with implicit_outer = .T. on an infinite PLANE must fail closed.
    let inf_plane = step.replace("(#36,#46),.F.", "(#46),.T.");
    assert_eq!(parse(inf_plane.as_bytes()).err(), Some(Error::Unsupported));
}

#[test]
fn extruded_and_revolved_area_and_face_solids_close_with_exact_volumes() {
    // 1) EXTRUDED_AREA_SOLID: 10x10 square with 4x4 hole extruded 6 mm along -Z (opposite plane normal).
    // Volume = (100 - 16) * 6 = 504.
    let ext_area = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('ext','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION('',(#60),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#23=DIRECTION('',(0.,0.,-1.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#30=CARTESIAN_POINT('',(0.,0.,0.));#31=CARTESIAN_POINT('',(10.,0.,0.));
#32=CARTESIAN_POINT('',(10.,10.,0.));#33=CARTESIAN_POINT('',(0.,10.,0.));
#34=POLYLINE('',(#30,#31,#32,#33,#30));
#35=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#34);
#36=OUTER_BOUNDARY_CURVE('',(#35),.F.);
#40=CARTESIAN_POINT('',(3.,3.,0.));#41=CARTESIAN_POINT('',(7.,3.,0.));
#42=CARTESIAN_POINT('',(7.,7.,0.));#43=CARTESIAN_POINT('',(3.,7.,0.));
#44=POLYLINE('',(#40,#41,#42,#43,#40));
#45=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#44);
#46=BOUNDARY_CURVE('',(#45),.F.);
#50=CURVE_BOUNDED_SURFACE('',#26,(#36,#46),.F.);
#60=EXTRUDED_AREA_SOLID('',#50,#23,6.);
ENDSEC;END-ISO-10303-21;"
    );
    let m1 = parse(ext_area.as_bytes()).unwrap();
    assert!((m1.volume - 504.).abs() < 1e-2, "got {}", m1.volume);

    // Parallel extrusion direction (1,0,0) in XY plane must fail as Invalid.
    let bad_dir = ext_area.replace(
        "#60=EXTRUDED_AREA_SOLID('',#50,#23,6.);",
        "#60=EXTRUDED_AREA_SOLID('',#50,#22,6.);",
    );
    assert_eq!(parse(bad_dir.as_bytes()).err(), Some(Error::Invalid));

    // 2) EXTRUDED_FACE_SOLID with FACE_SURFACE + POLY_LOOP (must NOT trip ADVANCED_FACE count).
    let ext_face = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('extf','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CSG_SHAPE_REPRESENTATION('',(#60),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#30=CARTESIAN_POINT('',(0.,0.,0.));#31=CARTESIAN_POINT('',(4.,0.,0.));
#32=CARTESIAN_POINT('',(4.,5.,0.));#33=CARTESIAN_POINT('',(0.,5.,0.));
#34=POLY_LOOP('',(#30,#31,#32,#33));
#35=FACE_OUTER_BOUND('',#34,.T.);
#50=FACE_SURFACE('',(#35),#26,.T.);
#60=EXTRUDED_FACE_SOLID('',#50,#21,3.);
ENDSEC;END-ISO-10303-21;"
    );
    let m2 = parse(ext_face.as_bytes()).unwrap();
    assert!((m2.volume - 60.).abs() < 1e-2, "got {}", m2.volume);

    // 3) REVOLVED_AREA_SOLID:
    //  a) Rectangular profile r in [2, 5], z in [0, 4] revolved full 360 deg -> V = PI * (25 - 4) * 4 = 84*PI
    //  b) Same profile revolved -90 deg (negative angle!) -> V = 21*PI
    //  c) Right triangle touching axis: (0,0), (3,0), (0,6) revolved 360 deg -> cone V = 1/3 * PI * 9 * 6 = 18*PI
    let rev_ring = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('rev','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION('',(#60),#11);
{UNITS_MM_DEG}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,1.,0.));#22=DIRECTION('',(1.,0.,0.));
#23=DIRECTION('',(0.,0.,1.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#27=AXIS1_PLACEMENT('',#20,#23);
#30=CARTESIAN_POINT('',(2.,0.,0.));#31=CARTESIAN_POINT('',(5.,0.,0.));
#32=CARTESIAN_POINT('',(5.,0.,4.));#33=CARTESIAN_POINT('',(2.,0.,4.));
#34=POLYLINE('',(#30,#31,#32,#33,#30));
#35=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#34);
#36=OUTER_BOUNDARY_CURVE('',(#35),.F.);
#50=CURVE_BOUNDED_SURFACE('',#26,(#36),.F.);
#60=REVOLVED_AREA_SOLID('',#50,#27,360.);
ENDSEC;END-ISO-10303-21;"
    );
    let mr_full = parse(rev_ring.as_bytes()).unwrap();
    assert!(
        (mr_full.volume / (84. * PI) - 1.).abs() < 0.02,
        "expected 84*PI, got {}",
        mr_full.volume
    );
    let rev_neg = rev_ring.replace(",360.);", ",-90.);");
    let mr_neg = parse(rev_neg.as_bytes()).unwrap();
    assert!(
        (mr_neg.volume / (21. * PI) - 1.).abs() < 0.02,
        "expected 21*PI, got {}",
        mr_neg.volume
    );

    // Axis-touching cone via REVOLVED_FACE_SOLID on ADVANCED_FACE + POLY_LOOP.
    let rev_cone = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('cone','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CSG_SHAPE_REPRESENTATION('',(#60),#11);
{UNITS_MM_DEG}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,1.,0.));#22=DIRECTION('',(1.,0.,0.));
#23=DIRECTION('',(0.,0.,1.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#27=AXIS1_PLACEMENT('',#20,#23);
#30=CARTESIAN_POINT('',(0.,0.,0.));#31=CARTESIAN_POINT('',(3.,0.,0.));
#32=CARTESIAN_POINT('',(0.,0.,6.));
#34=POLY_LOOP('',(#30,#31,#32));
#35=FACE_OUTER_BOUND('',#34,.T.);
#50=ADVANCED_FACE('',(#35),#26,.T.);
#60=REVOLVED_FACE_SOLID('',#50,#27,360.);
ENDSEC;END-ISO-10303-21;"
    );
    let mcone = parse(rev_cone.as_bytes()).unwrap();
    assert!(
        (mcone.volume / (18. * PI) - 1.).abs() < 0.02,
        "expected cone 18*PI (~56.55), got {}",
        mcone.volume
    );

    // Profile crossing axis (x in [-2, 5]) must fail closed as Unsupported.
    let cross_axis = rev_ring
        .replace("(2.,0.,0.)", "(-2.,0.,0.)")
        .replace("(2.,0.,4.)", "(-2.,0.,4.)");
    assert_eq!(parse(cross_axis.as_bytes()).err(), Some(Error::Unsupported));

    // Tiny inner bore (r_min = 0.02 mm) must NOT collapse onto the revolution axis.
    let tiny_bore = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('bore','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION('',(#60),#11);
{UNITS_MM_DEG}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,1.,0.));#22=DIRECTION('',(1.,0.,0.));
#23=DIRECTION('',(0.,0.,1.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#27=AXIS1_PLACEMENT('',#20,#23);
#30=CARTESIAN_POINT('',(0.02,0.,0.));#31=CARTESIAN_POINT('',(1.,0.,0.));
#32=CARTESIAN_POINT('',(1.,0.,2.));#33=CARTESIAN_POINT('',(0.02,0.,2.));
#34=POLYLINE('',(#30,#31,#32,#33,#30));
#35=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#34);
#36=OUTER_BOUNDARY_CURVE('',(#35),.F.);
#50=CURVE_BOUNDED_SURFACE('',#26,(#36),.F.);
#60=REVOLVED_AREA_SOLID('',#50,#27,360.);
ENDSEC;END-ISO-10303-21;"
    );
    let mb = parse(tiny_bore.as_bytes()).unwrap();
    let min_r = mb
        .positions
        .iter()
        .map(|p| (p[0] as f64).hypot(p[1] as f64))
        .fold(f64::INFINITY, f64::min);
    assert!(
        (min_r - 0.02).abs() < 1e-3,
        "expected preserved 0.02 mm bore radius, got min_r={min_r}"
    );
}

#[test]
fn review_regressions_cone_slant_closed_spline_large_circle_and_seam_trims() {
    // 1) Conical RECTANGULAR_TRIMMED_SURFACE: ISO 10303-42 v is slant distance along generator.
    // r0 = 2, semi_angle = 45 deg, u in [0, 90 deg], v in [0, 2*sqrt(2)] -> h = 2, r1 = 4.
    // Quarter frustum lateral area = 0.25 * PI * (2 + 4) * 2*sqrt(2) = 3*sqrt(2)*PI (~13.3286).
    let l = 2. * 2.0f64.sqrt();
    let cone_rts = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('cone_rts','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(#40),#11);
{UNITS_MM_DEG}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);
#30=CONICAL_SURFACE('',#25,2.,45.);
#40=RECTANGULAR_TRIMMED_SURFACE('',#30,0.,90.,0.,{l:.12},.T.,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let mc = parse(cone_rts.as_bytes()).unwrap();
    let area = mesh_area(&mc);
    let expected_cone = 3. * 2.0f64.sqrt() * PI;
    assert!(
        (area / expected_cone - 1.).abs() < 0.02,
        "expected cone slant area {expected_cone:.4}, got {area:.4}"
    );
    let max_z = mc
        .positions
        .iter()
        .map(|p| p[2] as f64)
        .fold(f64::NEG_INFINITY, f64::max);
    assert!(
        (max_z - 2.0).abs() < 0.02,
        "expected axial height 2.0, got {max_z}"
    );
    // Domain crossing the cone apex (r < 0) must fail closed as Unsupported.
    let cone_apex_cross = cone_rts.replace(&format!("0.,{l:.12}"), "-4.,0.");
    assert_eq!(
        parse(cone_apex_cross.as_bytes()).err(),
        Some(Error::Unsupported)
    );

    // 2) Closed periodic B_SPLINE_SURFACE full-period RECTANGULAR_TRIMMED_SURFACE (raw u in [0, 4]).
    // Four linear sides around square perimeter 4*2 = 8, height 5 -> area = 40.
    let closed_spline_rts = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('cspl','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(#40),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(1.,-1.,0.));#21=CARTESIAN_POINT('',(1.,-1.,5.));
#22=CARTESIAN_POINT('',(1.,1.,0.));#23=CARTESIAN_POINT('',(1.,1.,5.));
#24=CARTESIAN_POINT('',(-1.,1.,0.));#25=CARTESIAN_POINT('',(-1.,1.,5.));
#26=CARTESIAN_POINT('',(-1.,-1.,0.));#27=CARTESIAN_POINT('',(-1.,-1.,5.));
#30=B_SPLINE_SURFACE_WITH_KNOTS('',1,1,((#20,#21),(#22,#23),(#24,#25),(#26,#27),(#20,#21)),.UNSPECIFIED.,.T.,.F.,.F.,(2,1,1,1,2),(2,2),(0.,1.,2.,3.,4.),(0.,5.),.UNSPECIFIED.);
#40=RECTANGULAR_TRIMMED_SURFACE('',#30,0.,4.,0.,5.,.T.,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let ms = parse(closed_spline_rts.as_bytes()).unwrap();
    let s_area = mesh_area(&ms);
    assert!(
        (s_area / 40. - 1.).abs() < 0.02,
        "expected closed B-spline full-period area 40, got {s_area}"
    );

    // 3) Large-radius (R=5000 mm) full-circle TRIMMED_CURVE with 1e-5 mm floating-point endpoint drift.
    let large_circle = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('lc','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_DEG}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));
#21=CARTESIAN_POINT('',(5000.,0.,0.));
#22=CARTESIAN_POINT('',(5000.,0.00001,0.));
#23=DIRECTION('',(0.,0.,1.));#24=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#23,#24);
#26=PLANE('',#25);
#27=CIRCLE('',#25,5000.);
#28=TRIMMED_CURVE('',#27,(PARAMETER_VALUE(0.),#21),(PARAMETER_VALUE(360.),#22),.T.,.PARAMETER.);
#31=VERTEX_POINT('',#21);
#33=EDGE_CURVE('',#31,#31,#28,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);
#37=EDGE_LOOP('',(#35));
#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let mlc = parse(large_circle.as_bytes()).unwrap();
    let expected_lc = PI * 5000. * 5000.;
    assert!(
        (mesh_area(&mlc) / expected_lc - 1.).abs() < 0.02,
        "expected large circle area {expected_lc}, got {}",
        mesh_area(&mlc)
    );

    // 4) Periodic closed B_SPLINE_CURVE seam-crossing trim (u in [3.5, 0.5], sense=.T.)
    //    paired with complementary trim (u in [0.5, 3.5]) forming a 2x2 square (area = 4).
    let seam_bspline = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('sbs','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#40=CARTESIAN_POINT('',(1.,-1.,0.));#41=CARTESIAN_POINT('',(1.,1.,0.));
#42=CARTESIAN_POINT('',(-1.,1.,0.));#43=CARTESIAN_POINT('',(-1.,-1.,0.));
#44=B_SPLINE_CURVE_WITH_KNOTS('',1,(#40,#41,#42,#43,#40),.UNSPECIFIED.,.T.,.F.,(2,1,1,1,2),(0.,1.,2.,3.,4.),.UNSPECIFIED.);
#45=TRIMMED_CURVE('',#44,(PARAMETER_VALUE(3.5)),(PARAMETER_VALUE(0.5)),.T.,.PARAMETER.);
#46=TRIMMED_CURVE('',#44,(PARAMETER_VALUE(0.5)),(PARAMETER_VALUE(3.5)),.T.,.PARAMETER.);
#50=CARTESIAN_POINT('',(0.,-1.,0.));#51=CARTESIAN_POINT('',(1.,0.,0.));
#31=VERTEX_POINT('',#50);#32=VERTEX_POINT('',#51);
#33=EDGE_CURVE('',#31,#32,#45,.T.);#34=EDGE_CURVE('',#32,#31,#46,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);#36=ORIENTED_EDGE('',*,*,#34,.T.);
#37=EDGE_LOOP('',(#35,#36));#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let msb = parse(seam_bspline.as_bytes()).unwrap();
    assert!(
        (mesh_area(&msb) / 4. - 1.).abs() < 0.01,
        "expected seam-crossing B-spline square area 4, got {}",
        mesh_area(&msb)
    );

    // 5) Closed EDGE_CURVE whose vertex sits at 90 deg (interior of first semicircle segment).
    let mid_vtx_comp = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('mvc','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_DEG}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));
#21=CARTESIAN_POINT('',(0.,3.,0.));
#23=DIRECTION('',(0.,0.,1.));#24=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#23,#24);
#26=PLANE('',#25);#27=CIRCLE('',#25,3.);
#28=TRIMMED_CURVE('',#27,(PARAMETER_VALUE(0.)),(PARAMETER_VALUE(180.)),.T.,.PARAMETER.);
#29=TRIMMED_CURVE('',#27,(PARAMETER_VALUE(180.)),(PARAMETER_VALUE(360.)),.T.,.PARAMETER.);
#41=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#28);
#42=COMPOSITE_CURVE_SEGMENT(.CONTINUOUS.,.T.,#29);
#43=COMPOSITE_CURVE('',(#41,#42),.F.);
#31=VERTEX_POINT('',#21);
#33=EDGE_CURVE('',#31,#31,#43,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);
#37=EDGE_LOOP('',(#35));#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let mvc = parse(mid_vtx_comp.as_bytes()).unwrap();
    assert!(
        (mesh_area(&mvc) / (9. * PI) - 1.).abs() < 0.01,
        "expected mid-segment closed composite disk 9*PI, got {}",
        mesh_area(&mvc)
    );

    // 6) Malformed complex CARTESIAN_TRANSFORMATION_OPERATOR_3D missing base supertype -> Invalid.
    let bad_complex_cto = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=SHAPE_REPRESENTATION('root',(#25,#41,#50),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));
#22=DIRECTION('',(0.,0.,1.));#23=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#22,#23);
#30=CSG_SHAPE_REPRESENTATION('part',(#31,#25),#11);
#31=CSG_SOLID('',#32);#32=BLOCK('',#25,2.,3.,4.);
#40=REPRESENTATION_MAP(#25,#30);
#41=(CARTESIAN_TRANSFORMATION_OPERATOR_3D(#22)FUNCTIONALLY_DEFINED_TRANSFORMATION('m','')GEOMETRIC_REPRESENTATION_ITEM()REPRESENTATION_ITEM('m'));
#50=MAPPED_ITEM('',#40,#41);
ENDSEC;END-ISO-10303-21;"
    );
    assert_eq!(
        parse(bad_complex_cto.as_bytes()).err(),
        Some(Error::Invalid)
    );
}

#[test]
fn round2_review_regressions_offset_cone_sphere_band_cto3d_uniform_and_trims() {
    // 1) P0 #1: OFFSET_SURFACE(RECTANGULAR_TRIMMED_SURFACE(CONICAL_SURFACE(r0=2, 45 deg)), +sqrt(2))
    // Original cone: u in [0, 90 deg], v in [0, 2*sqrt(2)] -> z in [0, 2], r in [2, 4].
    // Offset +sqrt(2) along outward normal (cos45 r_hat - sin45 z_hat):
    // z' in [-1, 1], r' in [3, 5], slant = 2*sqrt(2), quarter area = 0.25*PI*(3+5)*2*sqrt(2) = 4*sqrt(2)*PI.
    let s2 = 2.0f64.sqrt();
    let l = 2. * s2;
    let offset_cone = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('offcone','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(#45),#11);
{UNITS_MM_DEG}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);
#30=CONICAL_SURFACE('',#25,2.,45.);
#40=RECTANGULAR_TRIMMED_SURFACE('',#30,0.,90.,0.,{l:.12},.T.,.T.);
#45=OFFSET_SURFACE('',#40,{s2:.12},.F.);
ENDSEC;END-ISO-10303-21;"
    );
    let moc = parse(offset_cone.as_bytes()).unwrap();
    let expected_oc = 4. * s2 * PI;
    let area_oc = mesh_area(&moc);
    assert!(
        (area_oc / expected_oc - 1.).abs() < 0.02,
        "expected offset cone area {expected_oc:.4}, got {area_oc:.4}"
    );
    let min_z = moc
        .positions
        .iter()
        .map(|p| p[2] as f64)
        .fold(f64::INFINITY, f64::min);
    let max_z = moc
        .positions
        .iter()
        .map(|p| p[2] as f64)
        .fold(f64::NEG_INFINITY, f64::max);
    assert!(
        (min_z + 1.0).abs() < 0.02 && (max_z - 1.0).abs() < 0.02,
        "expected offset cone z in [-1, 1], got [{min_z}, {max_z}]"
    );
    // Negative offset crossing the cone apex (-3*sqrt(2) -> r' = 2 - 3 = -1) must fail closed.
    let neg_offset_cone = offset_cone.replace(&format!("{s2:.12}"), &format!("{:.12}", -3. * s2));
    assert_eq!(
        parse(neg_offset_cone.as_bytes()).err(),
        Some(Error::Unsupported)
    );

    // 2) P1 #2: CARTESIAN_TRANSFORMATION_OPERATOR_3D with axis1 = $, axis2 = (1,0,0), axis3 = $.
    // u3=(0,0,1), u2=(1,0,0), u1 = u2 x u3 = (0,-1,0) -> valid 90 deg rotation, volume unchanged.
    let cto_omit_a1 = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=SHAPE_REPRESENTATION('root',(#25,#41,#50),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));
#22=DIRECTION('',(0.,0.,1.));#23=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#22,#23);
#30=CSG_SHAPE_REPRESENTATION('part',(#31,#25),#11);
#31=CSG_SOLID('',#32);#32=BLOCK('',#25,2.,3.,4.);
#40=REPRESENTATION_MAP(#25,#30);
#41=CARTESIAN_TRANSFORMATION_OPERATOR_3D('','',$,#23,#20,1.,$);
#50=MAPPED_ITEM('',#40,#41);
ENDSEC;END-ISO-10303-21;"
    );
    let mcto = parse(cto_omit_a1.as_bytes()).unwrap();
    assert!((mcto.volume - 24.).abs() < 1e-2);

    // 3) P1 #3: 4-control-point degree-3 UNIFORM_CURVE trimmed over ISO domain [0, 1].
    let uniform_trim = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('uc','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#40=CARTESIAN_POINT('',(0.,0.,0.));#41=CARTESIAN_POINT('',(0.,6.,0.));
#42=CARTESIAN_POINT('',(6.,6.,0.));#43=CARTESIAN_POINT('',(6.,0.,0.));
#44=UNIFORM_CURVE('',3,(#40,#41,#42,#43),.UNSPECIFIED.,.F.,.F.);
#45=TRIMMED_CURVE('',#44,(PARAMETER_VALUE(0.)),(PARAMETER_VALUE(1.)),.T.,.PARAMETER.);
#50=CARTESIAN_POINT('',(1.,5.,0.));#51=CARTESIAN_POINT('',(5.,5.,0.));
#52=CARTESIAN_POINT('',(5.,0.,0.));#53=CARTESIAN_POINT('',(1.,0.,0.));
#54=POLYLINE('',(#51,#52,#53,#50));
#31=VERTEX_POINT('',#50);#32=VERTEX_POINT('',#51);
#33=EDGE_CURVE('',#31,#32,#45,.T.);#34=EDGE_CURVE('',#32,#31,#54,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);#36=ORIENTED_EDGE('',*,*,#34,.T.);
#37=EDGE_LOOP('',(#35,#36));#38=FACE_OUTER_BOUND('',#37,.F.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let muc = parse(uniform_trim.as_bytes()).unwrap();
    assert!(mesh_area(&muc) > 15.0);

    // 4) P1 #4: Large (R=200 mm) closed degree-1 equilateral triangle B-spline with knots (0, 1/3, 2/3, 1).
    let r_tri = 200.0f64;
    let p0 = (r_tri, 0.0f64);
    let p1 = (r_tri * (2. * PI / 3.).cos(), r_tri * (2. * PI / 3.).sin());
    let p2 = (r_tri * (4. * PI / 3.).cos(), r_tri * (4. * PI / 3.).sin());
    let closed_tri = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('ctri','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#40=CARTESIAN_POINT('',({:.9},{:.9},0.));
#41=CARTESIAN_POINT('',({:.9},{:.9},0.));
#42=CARTESIAN_POINT('',({:.9},{:.9},0.));
#44=B_SPLINE_CURVE_WITH_KNOTS('',1,(#40,#41,#42,#40),.UNSPECIFIED.,.T.,.F.,(2,1,1,2),(0.,0.333333333333,0.666666666667,1.),.UNSPECIFIED.);
#45=TRIMMED_CURVE('',#44,(PARAMETER_VALUE(0.)),(PARAMETER_VALUE(1.)),.T.,.PARAMETER.);
#31=VERTEX_POINT('',#40);
#33=EDGE_CURVE('',#31,#31,#45,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);
#37=EDGE_LOOP('',(#35));#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;",
        p0.0, p0.1, p1.0, p1.1, p2.0, p2.1
    );
    let mtri = parse(closed_tri.as_bytes()).unwrap();
    let expected_tri = 0.75 * 3.0f64.sqrt() * r_tri * r_tri;
    assert!(
        (mesh_area(&mtri) / expected_tri - 1.).abs() < 1e-3,
        "expected sharp closed B-spline triangle area {expected_tri:.2}, got {:.2}",
        mesh_area(&mtri)
    );

    // 5) P1 #5: Full-revolution northern hemisphere spherical band u in [0, 360 deg], v in [10, 50 deg].
    // Exact spherical zone area = 2 * PI * R^2 * (sin(50 deg) - sin(10 deg)).
    let sphere_band = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('sband','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(#40),#11);
{UNITS_MM_DEG}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);
#30=SPHERICAL_SURFACE('',#25,10.);
#40=RECTANGULAR_TRIMMED_SURFACE('',#30,0.,360.,10.,50.,.T.,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let msb = parse(sphere_band.as_bytes()).unwrap();
    let expected_sb =
        2. * PI * 100. * ((50.0f64.to_radians()).sin() - (10.0f64.to_radians()).sin());
    assert!(
        (mesh_area(&msb) / expected_sb - 1.).abs() < 0.02,
        "expected spherical band area {expected_sb:.2}, got {:.2}",
        mesh_area(&msb)
    );

    // 6) P1 #6: Closed POLYLINE point-only trim on final segment P3 -> P0 & large-radius OFFSET_CURVE_3D full circle.
    let closed_poly_trim = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('cpt','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#40=CARTESIAN_POINT('',(0.,0.,0.));#41=CARTESIAN_POINT('',(4.,0.,0.));
#42=CARTESIAN_POINT('',(4.,4.,0.));#43=CARTESIAN_POINT('',(0.,4.,0.));
#44=POLYLINE('',(#40,#41,#42,#43,#40));
#45=TRIMMED_CURVE('',#44,(#40),(#43),.T.,.CARTESIAN.);
#46=TRIMMED_CURVE('',#44,(#43),(#40),.T.,.CARTESIAN.);
#31=VERTEX_POINT('',#40);#32=VERTEX_POINT('',#43);
#33=EDGE_CURVE('',#31,#32,#45,.T.);#34=EDGE_CURVE('',#32,#31,#46,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);#36=ORIENTED_EDGE('',*,*,#34,.T.);
#37=EDGE_LOOP('',(#35,#36));#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let mcpt = parse(closed_poly_trim.as_bytes()).unwrap();
    assert!((mesh_area(&mcpt) - 16.).abs() < 1e-2);

    // 7) P1 #7: Bowtie self-touching polygon rejected; axis-touching revolved cone with -2e-6 noise accepted.
    let bowtie = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('bow','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CSG_SHAPE_REPRESENTATION('',(#60),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#30=CARTESIAN_POINT('',(0.,0.,0.));#31=CARTESIAN_POINT('',(4.,0.,0.));
#32=CARTESIAN_POINT('',(2.,2.,0.));#33=CARTESIAN_POINT('',(4.,4.,0.));
#34=CARTESIAN_POINT('',(0.,4.,0.));
#35=POLY_LOOP('',(#30,#31,#32,#33,#34,#32));
#36=FACE_OUTER_BOUND('',#35,.T.);
#50=FACE_SURFACE('',(#36),#26,.T.);
#60=EXTRUDED_FACE_SOLID('',#50,#21,3.);
ENDSEC;END-ISO-10303-21;"
    );
    assert_eq!(parse(bowtie.as_bytes()).err(), Some(Error::Unsupported));

    let noisy_axis_cone = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('ncone','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CSG_SHAPE_REPRESENTATION('',(#60),#11);
{UNITS_MM_DEG}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,1.,0.));#22=DIRECTION('',(1.,0.,0.));
#23=DIRECTION('',(0.,0.,1.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#27=AXIS1_PLACEMENT('',#20,#23);
#30=CARTESIAN_POINT('',(-0.000002,0.,0.));#31=CARTESIAN_POINT('',(3.,0.,0.));
#32=CARTESIAN_POINT('',(-0.000002,0.,6.));
#34=POLY_LOOP('',(#30,#31,#32));
#35=FACE_OUTER_BOUND('',#34,.T.);
#50=ADVANCED_FACE('',(#35),#26,.T.);
#60=REVOLVED_FACE_SOLID('',#50,#27,360.);
ENDSEC;END-ISO-10303-21;"
    );
    let mnc = parse(noisy_axis_cone.as_bytes()).unwrap();
    assert!((mnc.volume / (18. * PI) - 1.).abs() < 0.02);

    // 8) r3 regression guard: polar spherical cap (30 deg latitude) with an off-axis
    //    circular hole centered at (60 deg lat, 0 deg lon, hole radius 1) must still
    //    re-centre its pole axis rather than falsely tripping is_polar_band.
    let r_sph = 10.0f64;
    let lat_outer = 30.0f64.to_radians();
    let r_outer = r_sph * lat_outer.cos();
    let z_outer = r_sph * lat_outer.sin();
    let hole_r = 1.0f64;
    let hole_d = (r_sph * r_sph - hole_r * hole_r).sqrt();
    let lat_h = 60.0f64.to_radians();
    let hc = (hole_d * lat_h.cos(), 0.0, hole_d * lat_h.sin());
    let hz = (lat_h.cos(), 0.0, lat_h.sin());
    let hx = (-lat_h.sin(), 0.0, lat_h.cos());
    let hp = (hc.0 + hole_r * hx.0, 0.0, hc.2 + hole_r * hx.2);
    let polar_cap_hole = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('pch','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=SPHERICAL_SURFACE('',#25,{r_sph:.6});
#40=CARTESIAN_POINT('',(0.,0.,{z_outer:.9}));
#41=AXIS2_PLACEMENT_3D('',#40,#21,#22);
#42=CIRCLE('',#41,{r_outer:.9});
#43=CARTESIAN_POINT('',({r_outer:.9},0.,{z_outer:.9}));
#44=VERTEX_POINT('',#43);#45=EDGE_CURVE('',#44,#44,#42,.T.);
#46=ORIENTED_EDGE('',*,*,#45,.T.);#47=EDGE_LOOP('',(#46));
#48=FACE_OUTER_BOUND('',#47,.T.);
#50=CARTESIAN_POINT('',({:.9},0.,{:.9}));
#51=DIRECTION('',({:.9},0.,{:.9}));
#52=DIRECTION('',({:.9},0.,{:.9}));
#53=AXIS2_PLACEMENT_3D('',#50,#51,#52);
#54=CIRCLE('',#53,{hole_r:.6});
#55=CARTESIAN_POINT('',({:.9},0.,{:.9}));
#56=VERTEX_POINT('',#55);#57=EDGE_CURVE('',#56,#56,#54,.T.);
#58=ORIENTED_EDGE('',*,*,#57,.F.);#59=EDGE_LOOP('',(#58));
#60=FACE_BOUND('',#59,.T.);
#30=ADVANCED_FACE('',(#48,#60),#26,.T.);
ENDSEC;END-ISO-10303-21;",
        hc.0, hc.2, hz.0, hz.2, hx.0, hx.2, hp.0, hp.2
    );
    let mpch = parse(polar_cap_hole.as_bytes()).unwrap();
    let expected_cap_area =
        2. * PI * r_sph * r_sph * (1. - lat_outer.sin()) - 2. * PI * r_sph * (r_sph - hole_d);
    assert!(
        (mesh_area(&mpch) / expected_cap_area - 1.).abs() < 0.03,
        "expected polar cap with off-axis hole area {expected_cap_area:.2}, got {:.2}",
        mesh_area(&mpch)
    );
}

#[test]
fn pr_review_regressions_scale_invariant_closed_spline_and_adaptive_hyperbola() {
    // 1) PR comment PRRT_kwDOQz3Mys7KwJEz:
    //    Closed B-spline half-loop trim must produce identical geometry under
    //    knot domain [0, 1] and tiny knot domain [0, 1e-5].
    let half_loop_for = |span: f64| {
        let k1 = 0.25 * span;
        let k2 = 0.5 * span;
        let k3 = 0.75 * span;
        format!(
            "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('tiny_bs','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#40=CARTESIAN_POINT('',(1.,-1.,0.));#41=CARTESIAN_POINT('',(1.,1.,0.));
#42=CARTESIAN_POINT('',(-1.,1.,0.));#43=CARTESIAN_POINT('',(-1.,-1.,0.));
#44=B_SPLINE_CURVE_WITH_KNOTS('',1,(#40,#41,#42,#43,#40),.UNSPECIFIED.,.T.,.F.,(2,1,1,1,2),(0.,{k1:.12},{k2:.12},{k3:.12},{span:.12}),.UNSPECIFIED.);
#45=TRIMMED_CURVE('',#44,(PARAMETER_VALUE(0.)),(PARAMETER_VALUE({k2:.12})),.T.,.PARAMETER.);
#46=POLYLINE('',(#42,#40));
#31=VERTEX_POINT('',#40);#32=VERTEX_POINT('',#42);
#33=EDGE_CURVE('',#31,#32,#45,.T.);#34=EDGE_CURVE('',#32,#31,#46,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);#36=ORIENTED_EDGE('',*,*,#34,.T.);
#37=EDGE_LOOP('',(#35,#36));#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
        )
    };
    let m_unit = parse(half_loop_for(1.0).as_bytes()).unwrap();
    let m_tiny = parse(half_loop_for(1e-5).as_bytes()).unwrap();
    let area_unit = mesh_area(&m_unit);
    let area_tiny = mesh_area(&m_tiny);
    // Half of 2x2 square = triangle area 2.0; both domains must match identically.
    assert!(
        (area_unit - 2.0).abs() < 1e-2 && (area_tiny - area_unit).abs() < 1e-6,
        "unit={area_unit}, tiny={area_tiny}"
    );
    let min_x = |m: &ov_step_preview::Mesh| {
        m.positions
            .iter()
            .map(|p| p[0] as f64)
            .fold(f64::INFINITY, f64::min)
    };
    assert!((min_x(&m_tiny) - min_x(&m_unit)).abs() < 1e-5);

    // Closed B-spline full-period parameter span with non-coincident endpoints must fail Invalid.
    let bad_full = half_loop_for(1.0).replace(
        "PARAMETER_VALUE(0.500000000000)",
        "PARAMETER_VALUE(1.000000000000),#42",
    );
    assert_eq!(parse(bad_full.as_bytes()).err(), Some(Error::Invalid));

    // Tiny-domain [0, 1e-5] closed B_SPLINE_SURFACE half-period RECTANGULAR_TRIMMED_SURFACE:
    // Half of perimeter 8 * height 5 = area 20 (must NOT treat 5e-6 as full period 1e-5!).
    let tiny_surf = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('tsurf','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(#40),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(1.,-1.,0.));#21=CARTESIAN_POINT('',(1.,-1.,5.));
#22=CARTESIAN_POINT('',(1.,1.,0.));#23=CARTESIAN_POINT('',(1.,1.,5.));
#24=CARTESIAN_POINT('',(-1.,1.,0.));#25=CARTESIAN_POINT('',(-1.,1.,5.));
#26=CARTESIAN_POINT('',(-1.,-1.,0.));#27=CARTESIAN_POINT('',(-1.,-1.,5.));
#30=B_SPLINE_SURFACE_WITH_KNOTS('',1,1,((#20,#21),(#22,#23),(#24,#25),(#26,#27),(#20,#21)),.UNSPECIFIED.,.T.,.F.,.F.,(2,1,1,1,2),(2,2),(0.,0.0000025,0.000005,0.0000075,0.00001),(0.,5.),.UNSPECIFIED.);
#40=RECTANGULAR_TRIMMED_SURFACE('',#30,0.,0.000005,0.,5.,.T.,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let mts = parse(tiny_surf.as_bytes()).unwrap();
    assert!(
        (mesh_area(&mts) - 20.0).abs() < 0.2,
        "expected half closed spline surface area 20, got {}",
        mesh_area(&mts)
    );

    // 2) PR comment PRRT_kwDOQz3Mys7KwJE6:
    //    Large-scale HYPERBOLA (semi-axes r=200, b=100, t in [0, 1]) must adaptively subdivide
    //    within the 1024-segment budget instead of failing Limit after fixed step check.
    let x1 = 200. * 1.0f64.cosh();
    let y1 = 100. * 1.0f64.sinh();
    let big_hyp = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('hyp','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#27=HYPERBOLA('',#25,200.,100.);
#40=CARTESIAN_POINT('',(200.,0.,0.));
#41=CARTESIAN_POINT('',({x1:.12},{y1:.12},0.));
#42=CARTESIAN_POINT('',(200.,{y1:.12},0.));
#43=POLYLINE('',(#41,#42,#40));
#31=VERTEX_POINT('',#40);#32=VERTEX_POINT('',#41);
#33=EDGE_CURVE('',#31,#32,#27,.T.);#34=EDGE_CURVE('',#32,#31,#43,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);#36=ORIENTED_EDGE('',*,*,#34,.T.);
#37=EDGE_LOOP('',(#35,#36));#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let mhyp = parse(big_hyp.as_bytes()).unwrap();
    // Exact area between hyperbola x=200*cosh(t), y=100*sinh(t) (t in [0,1]) and x=200, y=y1:
    // Integral_0^1 (200*cosh(t) - 200) * 100*cosh(t) dt = 10000 * (t + sinh(2t)/2) - 20000*sinh(t)
    //Wait: polygon goes (200,0) -> hyperbola -> (x1,y1) -> (200,y1) -> (200,0), area =
    // integral_0^y1 (x(y) - 200) dy = 200*100 * integral_0^1 (cosh^2(t) - cosh(t)) dt
    // = 20000 * (0.5*1 + 0.25*sinh(2) - sinh(1)).
    let expected_hyp = 20000. * (0.5 + 0.25 * 2.0f64.sinh() - 1.0f64.sinh());
    assert!(
        (mesh_area(&mhyp) / expected_hyp - 1.).abs() < 0.01,
        "expected large hyperbola area {expected_hyp:.2}, got {:.2}",
        mesh_area(&mhyp)
    );
}

#[test]
fn pr_review_regression_cross_seam_narrow_patch_vs_full_period() {
    // PR comment PRRT_kwDOQz3Mys7Kw6__:
    // Cylinder R=200 mm, H=10 mm, radian angle unit.
    let cyl_rts = |u1: f64, u2: f64, usense: &str| {
        format!(
            "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('seam','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(#40),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);
#30=CYLINDRICAL_SURFACE('',#25,200.);
#40=RECTANGULAR_TRIMMED_SURFACE('',#30,{u1:.15},{u2:.15},0.,10.,{usense},.T.);
ENDSEC;END-ISO-10303-21;"
        )
    };
    let tau = std::f64::consts::TAU;
    let full_area = tau * 200.0 * 10.0; // 12566.3706...

    // 1) Cross-seam narrow strip 0.0005 rad -> area = 200 * 0.0005 * 10 = 1.0 mm^2.
    let m05 = parse(cyl_rts(tau - 0.0005, 0.0, ".T.").as_bytes()).unwrap();
    let a05 = mesh_area(&m05);
    assert!(
        (a05 - 1.0).abs() < 0.02,
        "cross-seam 0.0005 rad expected ~1.0 mm^2, got {a05:.4}"
    );

    // 2) Cross-seam narrow strip 0.0007 rad -> area = 200 * 0.0007 * 10 = 1.4 mm^2.
    let m07 = parse(cyl_rts(tau - 0.0007, 0.0, ".T.").as_bytes()).unwrap();
    let a07 = mesh_area(&m07);
    assert!(
        (a07 - 1.4).abs() < 0.02,
        "cross-seam 0.0007 rad expected ~1.4 mm^2, got {a07:.4}"
    );

    // 3) Reversed-sense cross-seam narrow strip 0.0005 rad -> area = 1.0 mm^2.
    let m05_rev = parse(cyl_rts(0.0, tau - 0.0005, ".F.").as_bytes()).unwrap();
    let a05_rev = mesh_area(&m05_rev);
    assert!(
        (a05_rev - 1.0).abs() < 0.02,
        "reversed cross-seam 0.0005 rad expected ~1.0 mm^2, got {a05_rev:.4}"
    );

    // 4) True full-period forward (0 -> TAU, .T.), reverse (TAU -> 0, .F.),
    //    and 6-decimal truncated full period (0 -> 6.283185, .T.).
    for (label, u1, u2, sense) in [
        ("forward full", 0.0, tau, ".T."),
        ("reverse full", tau, 0.0, ".F."),
        ("truncated full", 0.0, (tau * 1e6).floor() / 1e6, ".T."),
    ] {
        let mf = parse(cyl_rts(u1, u2, sense).as_bytes()).unwrap();
        let af = mesh_area(&mf);
        assert!(
            (af - full_area).abs() < 5.0,
            "{label} expected ~{full_area:.2} mm^2, got {af:.2}"
        );
    }

    // 5) Genuine nearly-full arc with a real >0.025 mm gap (R=60 mm, 0 -> TAU - 0.0005, .T.,
    //    gap = 0.03 mm > 0.025 mm tol): must keep the gap instead of welding to a full period.
    let cyl_r60_gap = cyl_rts(0.0, tau - 0.0005, ".T.").replace(
        "CYLINDRICAL_SURFACE('',#25,200.);",
        "CYLINDRICAL_SURFACE('',#25,60.);",
    );
    let m_gap = parse(cyl_r60_gap.as_bytes()).unwrap();
    let expected_gap_area = 60.0 * (tau - 0.0005) * 10.0;
    let a_gap = mesh_area(&m_gap);
    assert!(
        (a_gap - expected_gap_area).abs() < 2.0,
        "nearly-full gapped cylinder expected ~{expected_gap_area:.2} mm^2, got {a_gap:.2}"
    );
    // Verify it is an open gapped patch (not a seamless closed band) by checking boundary count:
    // both axial seam edges (at u=0 and u=TAU-0.0005) remain unpaired open boundary edges.
    assert!(
        m_gap.positions.iter().any(|p| p[1] < -0.02 && p[0] > 59.9),
        "gapped cylinder should retain distinct u=TAU-0.0005 seam vertices near y=-0.03"
    );

    // 6) Over-period ranges with non-coincident endpoints must be rejected as Unsupported.
    assert_eq!(
        parse(cyl_rts(0.0, tau + 0.0005, ".T.").as_bytes()).err(),
        Some(Error::Unsupported)
    );
    assert_eq!(
        parse(cyl_rts(0.0, -(tau + 0.0005), ".T.").as_bytes()).err(),
        Some(Error::Unsupported)
    );

    // 7) Same root cause on closed B-spline TRIMMED_CURVE:
    //    cross-seam short arc (t1 = 1 - 5e-5 -> t2 = 0, sense = .T.) on a large square
    //    must NOT be misclassified as full-period or rejected as Invalid.
    let t1 = 1.0 - 5e-5;
    // On perimeter-800 square [(-100,-100)..(100,100)], last segment [0.75, 1.0] goes
    // from (-100,-100) to (100,-100), so u = 1 - 5e-5 is at x = 100 - 200*(5e-5/0.25) = 99.96, y = -100.
    let x_start = 100.0 - 200.0 * (5e-5 / 0.25);
    let bs_cross_seam = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('bs_seam','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#40=CARTESIAN_POINT('',(100.,-100.,0.));#41=CARTESIAN_POINT('',(100.,100.,0.));
#42=CARTESIAN_POINT('',(-100.,100.,0.));#43=CARTESIAN_POINT('',(-100.,-100.,0.));
#44=B_SPLINE_CURVE_WITH_KNOTS('',1,(#40,#41,#42,#43,#40),.UNSPECIFIED.,.T.,.F.,(2,1,1,1,2),(0.,0.25,0.5,0.75,1.),.UNSPECIFIED.);
#45=TRIMMED_CURVE('',#44,(PARAMETER_VALUE({t1:.12})),(PARAMETER_VALUE(0.)),.T.,.PARAMETER.);
#46=CARTESIAN_POINT('',({x_start:.12},-100.,0.));
#47=CARTESIAN_POINT('',(100.,-99.,0.));
#48=POLYLINE('',(#40,#47,#46));
#31=VERTEX_POINT('',#46);#32=VERTEX_POINT('',#40);
#33=EDGE_CURVE('',#31,#32,#45,.T.);#34=EDGE_CURVE('',#32,#31,#48,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);#36=ORIENTED_EDGE('',*,*,#34,.T.);
#37=EDGE_LOOP('',(#35,#36));#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let mbs = parse(bs_cross_seam.as_bytes()).unwrap();
    // Right triangle with base 0.04 mm (x: 99.96..100) and height 1.0 mm (y: -100..-99): area = 0.02 mm^2.
    let abs_area = mesh_area(&mbs);
    assert!(
        (abs_area - 0.02).abs() < 0.005,
        "cross-seam closed B-spline short arc expected ~0.02 mm^2, got {abs_area:.4}"
    );

    // 8) CIRCLE TRIMMED_CURVE cross-seam narrow arc (R=200, par1=TAU-5e-5, par2=0, sense=.T.):
    //    chord length is 0.01 mm (<= 0.025 mm tol), must stay a short arc, NOT a full circle!
    let d_ang = 5e-5f64;
    let cx = 200.0 * (tau - d_ang).cos();
    let cy = 200.0 * (tau - d_ang).sin();
    let circ_cross_seam = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('circ_seam','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);#26=PLANE('',#25);
#27=CIRCLE('',#25,200.);
#40=CARTESIAN_POINT('',({cx:.12},{cy:.12},0.));
#41=CARTESIAN_POINT('',(200.,0.,0.));
#42=CARTESIAN_POINT('',(199.,0.,0.));
#45=TRIMMED_CURVE('',#27,(PARAMETER_VALUE({u1:.15})),(PARAMETER_VALUE(0.)),.T.,.PARAMETER.);
#46=POLYLINE('',(#41,#42,#40));
#31=VERTEX_POINT('',#40);#32=VERTEX_POINT('',#41);
#33=EDGE_CURVE('',#31,#32,#45,.T.);#34=EDGE_CURVE('',#32,#31,#46,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);#36=ORIENTED_EDGE('',*,*,#34,.T.);
#37=EDGE_LOOP('',(#35,#36));#38=FACE_OUTER_BOUND('',#37,.T.);
#30=ADVANCED_FACE('',(#38),#26,.T.);
ENDSEC;END-ISO-10303-21;",
        u1 = tau - d_ang
    );
    let mcirc = parse(circ_cross_seam.as_bytes()).unwrap();
    // Triangle (200,0)-(199,0)-(200,-0.01) has area ~0.005 mm^2 (full circle would be ~125,664 mm^2!).
    let acirc = mesh_area(&mcirc);
    assert!(
        acirc > 0.001 && acirc < 0.05,
        "cross-seam CIRCLE short arc expected ~0.005 mm^2, got {acirc:.4}"
    );

    // 9) OFFSET_SURFACE around RTS(Cylinder(R=10)) with +50 mm offset -> effective R=60 mm:
    //    gap 0.0005 rad is 0.03 mm (> 0.025 mm tol) on the offset surface (only 0.005 mm on base).
    //    Coincidence test must evaluate the offset chart so the 0.03 mm gap is NOT welded!
    let off_gap = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('off_gap','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(#41),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);
#30=CYLINDRICAL_SURFACE('',#25,10.);
#40=RECTANGULAR_TRIMMED_SURFACE('',#30,0.,{u2:.15},0.,10.,.T.,.T.);
#41=OFFSET_SURFACE('',#40,50.,.F.);
ENDSEC;END-ISO-10303-21;",
        u2 = tau - 0.0005
    );
    let m_off_gap = parse(off_gap.as_bytes()).unwrap();
    assert!(
        m_off_gap
            .positions
            .iter()
            .any(|p| p[1] < -0.02 && p[0] > 59.9),
        "offset cylinder (effective R=60) should keep its 0.03 mm gap instead of welding via base R=10"
    );

    // 10) Torus inner narrow band (major=4000, minor=3500 -> inner R=500, outer R=7500)
    //     with v in [PI-0.01, PI+0.01] and slightly rounded full u2 = TAU + 3.47e-5:
    //     inner gap 500 * 3.47e-5 = 0.0173 mm <= tol (0.025 mm), so probing only inside the
    //     actual trimmed v range accepts it as full U instead of rejecting via outer R=7500.
    let torus_inner = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('torus_in','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(#40),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);
#30=TOROIDAL_SURFACE('',#25,4000.,3500.);
#40=RECTANGULAR_TRIMMED_SURFACE('',#30,0.,{u2:.15},{v1:.15},{v2:.15},.T.,.T.);
ENDSEC;END-ISO-10303-21;",
        u2 = tau + 3.47e-5,
        v1 = std::f64::consts::PI - 0.01,
        v2 = std::f64::consts::PI + 0.01,
    );
    let m_torus = parse(torus_inner.as_bytes()).unwrap();
    // Area ~ 2*pi*500 * (3500 * 0.02) = 219,911 mm^2.
    let a_torus = mesh_area(&m_torus);
    assert!(
        (a_torus / (tau * 500.0 * 70.0) - 1.0).abs() < 0.02,
        "torus inner band expected ~219911 mm^2, got {a_torus:.1}"
    );

    // 11) Dual-periodic Torus with v crossing 0 by 1e-10 (nearly full V via signed_norm < 0)
    //     must NOT bypass the full_u && full_v Unsupported guard.
    let torus_dual = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('torus_dual','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(#40),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=DIRECTION('',(0.,0.,1.));#22=DIRECTION('',(1.,0.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#21,#22);
#30=TOROIDAL_SURFACE('',#25,20.,5.);
#40=RECTANGULAR_TRIMMED_SURFACE('',#30,0.,{tau:.15},1.E-10,0.,.T.,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    assert_eq!(parse(torus_dual.as_bytes()).err(), Some(Error::Unsupported));
}
