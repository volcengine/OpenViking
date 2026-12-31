use ov_step_preview::{parse, Error};
use std::f64::consts::PI;

const HEADER: &str = "ISO-10303-21;HEADER;FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));ENDSEC;DATA;";
const UNITS_MM_RAD: &str = "#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));";

#[test]
fn parabola_and_offset_curve_3d_sample_accurately_and_guard_self_intersection() {
    // Open planar face bounded by PARABOLA (focal=1, t in [-1, 1] -> x=t^2, y=2t) and closing chord x=1.
    // Enclosed area = integral_{-2}^{2} (1 - y^2/4) dy = 8/3.
    let parabola_step = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));
#21=CARTESIAN_POINT('',(1.,-2.,0.));
#22=CARTESIAN_POINT('',(1.,2.,0.));
#23=DIRECTION('',(0.,0.,1.));#24=DIRECTION('',(1.,0.,0.));#25=DIRECTION('',(0.,-1.,0.));
#26=AXIS2_PLACEMENT_3D('',#20,#23,#24);
#27=VECTOR('',#25,1.);
#28=PARABOLA('',#26,1.);
#29=LINE('',#22,#27);
#31=VERTEX_POINT('',#21);#32=VERTEX_POINT('',#22);
#33=EDGE_CURVE('',#31,#32,#28,.T.);
#34=EDGE_CURVE('',#32,#31,#29,.T.);
#35=ORIENTED_EDGE('',*,*,#33,.T.);#36=ORIENTED_EDGE('',*,*,#34,.T.);
#37=EDGE_LOOP('',(#35,#36));
#38=FACE_OUTER_BOUND('',#37,.F.);
#39=PLANE('',#26);
#30=ADVANCED_FACE('',(#38),#39,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let m = parse(parabola_step.as_bytes()).unwrap();
    assert_eq!(m.faces, 1);
    assert_eq!(m.bodies[0][3], 1);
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
    assert!(
        (area - 8.0 / 3.0).abs() < 2e-2,
        "expected parabola area ~2.6667, got {area}"
    );

    // Planar disk bounded by OFFSET_CURVE_3D of a CCW circle r=3 with ref=(0,0,1) and distance=-1.
    // ISO 10303-42: ref x tangent points INWARD for a CCW circle, so d=-1 offsets OUTWARD to r=4!
    let offset_disk = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));
#21=CARTESIAN_POINT('',(4.,0.,0.));
#23=DIRECTION('',(0.,0.,1.));#24=DIRECTION('',(1.,0.,0.));
#26=AXIS2_PLACEMENT_3D('',#20,#23,#24);
#27=CIRCLE('',#26,3.);
#28=OFFSET_CURVE_3D('',#27,-1.,.F.,#23);
#31=VERTEX_POINT('',#21);
#32=EDGE_CURVE('',#31,#31,#28,.T.);
#33=ORIENTED_EDGE('',*,*,#32,.T.);
#34=EDGE_LOOP('',(#33));
#35=FACE_OUTER_BOUND('',#34,.T.);
#36=PLANE('',#26);
#30=ADVANCED_FACE('',(#35),#36,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let disk = parse(offset_disk.as_bytes()).unwrap();
    let max_r = disk
        .positions
        .iter()
        .map(|p| (p[0] as f64).hypot(p[1] as f64))
        .fold(0.0f64, f64::max);
    assert!(
        (max_r - 4.0).abs() < 1e-3,
        "expected offset radius 4, got {max_r}"
    );

    // Over-offset inward past center (d = +4 > r = 3, vertex at (-1,0,0)):
    // tangent reverses relative to base circle, must fail closed as Unsupported.
    let over_offset = offset_disk
        .replace("(4.,0.,0.)", "(-1.,0.,0.)")
        .replace("-1.,.F.", "4.,.U.");
    assert_eq!(
        parse(over_offset.as_bytes()).err(),
        Some(Error::Unsupported)
    );
}

#[test]
fn linear_extrusion_rectangular_trimmed_and_offset_surfaces_close_accurately() {
    // Cylinder r=2, h=10 via SURFACE_OF_LINEAR_EXTRUSION of a CIRCLE along +Z.
    let extrude = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#10),#11);#10=MANIFOLD_SOLID_BREP('',#12);
{UNITS_MM_RAD}
#12=CLOSED_SHELL('',(#50,#51,#52));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=CARTESIAN_POINT('',(0.,0.,10.));
#22=CARTESIAN_POINT('',(2.,0.,0.));#23=CARTESIAN_POINT('',(2.,0.,10.));
#24=DIRECTION('',(0.,0.,1.));#25=DIRECTION('',(1.,0.,0.));
#26=AXIS2_PLACEMENT_3D('',#20,#24,#25);#27=AXIS2_PLACEMENT_3D('',#21,#24,#25);
#28=VECTOR('',#24,1.);
#33=CIRCLE('',#26,2.);#34=CIRCLE('',#27,2.);
#30=SURFACE_OF_LINEAR_EXTRUSION('',#33,#28);
#31=PLANE('',#26);#32=PLANE('',#27);
#35=VERTEX_POINT('',#22);#36=VERTEX_POINT('',#23);
#37=EDGE_CURVE('',#35,#35,#33,.T.);#38=EDGE_CURVE('',#36,#36,#34,.T.);
#39=ORIENTED_EDGE('',*,*,#37,.T.);#40=ORIENTED_EDGE('',*,*,#37,.F.);
#41=ORIENTED_EDGE('',*,*,#38,.T.);#42=ORIENTED_EDGE('',*,*,#38,.F.);
#43=EDGE_LOOP('',(#39));#44=EDGE_LOOP('',(#40));
#45=EDGE_LOOP('',(#41));#46=EDGE_LOOP('',(#42));
#47=FACE_OUTER_BOUND('',#43,.T.);#48=FACE_OUTER_BOUND('',#46,.T.);
#49=FACE_OUTER_BOUND('',#44,.T.);#53=FACE_OUTER_BOUND('',#45,.T.);
#50=ADVANCED_FACE('',(#47,#48),#30,.T.);
#51=ADVANCED_FACE('',(#49),#31,.F.);
#52=ADVANCED_FACE('',(#53),#32,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let m = parse(extrude.as_bytes()).unwrap();
    assert!((m.volume / (40. * PI) - 1.).abs() < 0.01);

    // Wrap top plane in RECTANGULAR_TRIMMED_SURFACE with usense=.T., vsense=.F. (flips normal to -Z)
    // and flip ADVANCED_FACE #52 same_sense to .F. -> net outward normal stays +Z!
    let trimmed = extrude
        .replace(
            "#52=ADVANCED_FACE('',(#53),#32,.T.);",
            "#60=RECTANGULAR_TRIMMED_SURFACE('',#32,-5.,5.,-5.,5.,.T.,.F.);\n#52=ADVANCED_FACE('',(#53),#60,.F.);",
        );
    let mt = parse(trimmed.as_bytes()).unwrap();
    assert!((mt.volume / (40. * PI) - 1.).abs() < 0.01);

    // Offset a cylinder r=1.5 outward by d=+0.5 -> r=2.0 (same volume 40*PI).
    let offset_cyl = extrude.replace(
        "#30=SURFACE_OF_LINEAR_EXTRUSION('',#33,#28);",
        "#61=CYLINDRICAL_SURFACE('',#26,1.5);\n#30=OFFSET_SURFACE('',#61,0.5,.F.);",
    );
    let mo = parse(offset_cyl.as_bytes()).unwrap();
    assert!((mo.volume / (40. * PI) - 1.).abs() < 0.01);

    // Inward offset exceeding cylinder radius (1.5 - 2.0 < 0) must fail closed.
    let bad_offset = offset_cyl.replace("0.5,.F.", "-2.0,.F.");
    assert_eq!(parse(bad_offset.as_bytes()).err(), Some(Error::Unsupported));

    // General numerical OFFSET_SURFACE on a B-spline planar patch offset by +2 along Z.
    let bspline_offset = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=OPEN_SHELL('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=CARTESIAN_POINT('',(10.,0.,0.));
#22=CARTESIAN_POINT('',(0.,10.,0.));#23=CARTESIAN_POINT('',(10.,10.,0.));
#40=CARTESIAN_POINT('',(0.,0.,2.));#41=CARTESIAN_POINT('',(10.,0.,2.));
#42=CARTESIAN_POINT('',(10.,10.,2.));#43=CARTESIAN_POINT('',(0.,10.,2.));
#44=VERTEX_POINT('',#40);#45=VERTEX_POINT('',#41);#46=VERTEX_POINT('',#42);#47=VERTEX_POINT('',#43);
#50=DIRECTION('',(1.,0.,0.));#51=DIRECTION('',(0.,1.,0.));
#52=DIRECTION('',(-1.,0.,0.));#53=DIRECTION('',(0.,-1.,0.));
#54=VECTOR('',#50,1.);#55=VECTOR('',#51,1.);#56=VECTOR('',#52,1.);#57=VECTOR('',#53,1.);
#60=LINE('',#40,#54);#61=LINE('',#41,#55);#62=LINE('',#42,#56);#63=LINE('',#43,#57);
#70=EDGE_CURVE('',#44,#45,#60,.T.);#71=EDGE_CURVE('',#45,#46,#61,.T.);
#72=EDGE_CURVE('',#46,#47,#62,.T.);#73=EDGE_CURVE('',#47,#44,#63,.T.);
#74=ORIENTED_EDGE('',*,*,#70,.T.);#75=ORIENTED_EDGE('',*,*,#71,.T.);
#76=ORIENTED_EDGE('',*,*,#72,.T.);#77=ORIENTED_EDGE('',*,*,#73,.T.);
#78=EDGE_LOOP('',(#74,#75,#76,#77));#79=FACE_OUTER_BOUND('',#78,.T.);
#80=B_SPLINE_SURFACE_WITH_KNOTS('',1,1,((#20,#22),(#21,#23)),.PLANE_SURF.,.F.,.F.,.F.,(2,2),(2,2),(0.,1.),(0.,1.),.UNSPECIFIED.);
#81=OFFSET_SURFACE('',#80,2.,.F.);
#30=ADVANCED_FACE('',(#79),#81,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let mbo = parse(bspline_offset.as_bytes()).unwrap();
    assert!(mbo.positions.iter().all(|p| (p[2] - 2.0).abs() < 1e-4));
}

#[test]
fn face_based_surface_model_and_csg_single_primitives_work_while_boolean_fails_closed() {
    let fbsm = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=FACE_BASED_SURFACE_MODEL('',(#12));
{UNITS_MM_RAD}
#12=CONNECTED_FACE_SET('',(#30));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=CARTESIAN_POINT('',(4.,0.,0.));
#22=CARTESIAN_POINT('',(4.,5.,0.));#23=CARTESIAN_POINT('',(0.,5.,0.));
#24=DIRECTION('',(0.,0.,1.));#25=DIRECTION('',(1.,0.,0.));
#26=DIRECTION('',(0.,1.,0.));#27=DIRECTION('',(-1.,0.,0.));#28=DIRECTION('',(0.,-1.,0.));
#29=AXIS2_PLACEMENT_3D('',#20,#24,#25);
#31=VECTOR('',#25,1.);#32=VECTOR('',#26,1.);#33=VECTOR('',#27,1.);#34=VECTOR('',#28,1.);
#35=LINE('',#20,#31);#36=LINE('',#21,#32);#37=LINE('',#22,#33);#38=LINE('',#23,#34);
#40=VERTEX_POINT('',#20);#41=VERTEX_POINT('',#21);#42=VERTEX_POINT('',#22);#43=VERTEX_POINT('',#23);
#44=EDGE_CURVE('',#40,#41,#35,.T.);#45=EDGE_CURVE('',#41,#42,#36,.T.);
#46=EDGE_CURVE('',#42,#43,#37,.T.);#47=EDGE_CURVE('',#43,#40,#38,.T.);
#48=ORIENTED_EDGE('',*,*,#44,.T.);#49=ORIENTED_EDGE('',*,*,#45,.T.);
#50=ORIENTED_EDGE('',*,*,#46,.T.);#51=ORIENTED_EDGE('',*,*,#47,.T.);
#52=EDGE_LOOP('',(#48,#49,#50,#51));#53=FACE_OUTER_BOUND('',#52,.T.);
#54=PLANE('',#29);
#30=ADVANCED_FACE('',(#53),#54,.T.);
ENDSEC;END-ISO-10303-21;"
    );
    let m = parse(fbsm.as_bytes()).unwrap();
    assert_eq!(m.bodies[0][3], 1);
    assert_eq!(m.faces, 1);

    // CSG single primitives: BLOCK, SPHERE, RIGHT_CIRCULAR_CYLINDER, RIGHT_CIRCULAR_CONE (with DEGREE), TORUS.
    let csg_wrap = |prim: &str, units: &str| {
        format!(
            "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=CSG_SHAPE_REPRESENTATION('',(#10),#11);
#10=CSG_SOLID('',#20);
{units}
#30=CARTESIAN_POINT('',(0.,0.,0.));
#31=DIRECTION('',(0.,0.,1.));#32=DIRECTION('',(1.,0.,0.));
#33=AXIS2_PLACEMENT_3D('',#30,#31,#32);
#34=AXIS1_PLACEMENT('',#30,#31);
{prim}
ENDSEC;END-ISO-10303-21;"
        )
    };
    let block = parse(csg_wrap("#20=BLOCK('',#33,3.,4.,5.);", UNITS_MM_RAD).as_bytes()).unwrap();
    assert!((block.volume - 60.).abs() < 1e-4);

    let sphere = parse(csg_wrap("#20=SPHERE('',3.,#30);", UNITS_MM_RAD).as_bytes()).unwrap();
    let exp_sphere = 4. / 3. * PI * 27.;
    assert!((sphere.volume / exp_sphere - 1.).abs() < 0.02);

    let cyl =
        parse(csg_wrap("#20=RIGHT_CIRCULAR_CYLINDER('',#34,10.,2.);", UNITS_MM_RAD).as_bytes())
            .unwrap();
    assert!((cyl.volume / (40. * PI) - 1.).abs() < 0.01);

    // RIGHT_CIRCULAR_CONE with DEGREE angle unit: height=6 along -Z, top r=0, semi_angle=45 deg -> r_bot=6.
    // Volume = PI * 36 * 6 / 3 = 72 * PI. All z in [-6, 0].
    let units_deg = "#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(CONVERSION_BASED_UNIT('DEGREE',#15)NAMED_UNIT(#16)PLANE_ANGLE_UNIT());
#15=PLANE_ANGLE_MEASURE_WITH_UNIT(PLANE_ANGLE_MEASURE(0.017453292519943295),#17);
#16=DIMENSIONAL_EXPONENTS(0.,0.,0.,0.,0.,0.,0.);
#17=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));";
    let cone = parse(csg_wrap("#20=RIGHT_CIRCULAR_CONE('',#34,6.,0.,45.);", units_deg).as_bytes())
        .unwrap();
    assert!((cone.volume / (72. * PI) - 1.).abs() < 0.01);
    let min_z = cone
        .positions
        .iter()
        .map(|p| p[2])
        .fold(f32::INFINITY, f32::min);
    let max_z = cone
        .positions
        .iter()
        .map(|p| p[2])
        .fold(f32::NEG_INFINITY, f32::max);
    assert!((min_z + 6.0).abs() < 1e-4 && max_z.abs() < 1e-4);

    let torus = parse(csg_wrap("#20=TORUS('',#34,5.,2.);", UNITS_MM_RAD).as_bytes()).unwrap();
    let exp_torus = 2. * PI * PI * 5. * 4.;
    assert!((torus.volume / exp_torus - 1.).abs() < 0.03);

    // BOOLEAN_RESULT must remain unsupported and fail closed.
    let bool_step = csg_wrap(
        "#21=BLOCK('',#33,3.,4.,5.);#22=SPHERE('',2.,#30);#20=BOOLEAN_RESULT('',.DIFFERENCE.,#21,#22);",
        UNITS_MM_RAD,
    );
    assert_eq!(parse(bool_step.as_bytes()).err(), Some(Error::Unsupported));
}

#[test]
fn mapped_item_with_scaling_and_left_handed_mirror_bakes_positive_volume() {
    // Root SHAPE_REPRESENTATION places one BLOCK via two MAPPED_ITEMs:
    //  1) uniform scale 2.0 (volume 8 * 24 = 192)
    //  2) left-handed mirror axis2 = (0,-1,0) (volume 24, det = -1 -> flipped winding, positive volume)
    let step = format!(
        "{HEADER}
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=SHAPE_REPRESENTATION('root',(#50,#51),#11);
{UNITS_MM_RAD}
#20=CARTESIAN_POINT('',(0.,0.,0.));
#21=CARTESIAN_POINT('',(20.,0.,0.));
#22=DIRECTION('',(0.,0.,1.));#23=DIRECTION('',(1.,0.,0.));#24=DIRECTION('',(0.,-1.,0.));
#25=AXIS2_PLACEMENT_3D('',#20,#22,#23);
#30=CSG_SHAPE_REPRESENTATION('part',(#31,#25),#11);
#31=CSG_SOLID('',#32);
#32=BLOCK('',#25,2.,3.,4.);
#40=REPRESENTATION_MAP(#25,#30);
#41=CARTESIAN_TRANSFORMATION_OPERATOR_3D('scale','',#23,$,#20,2.,#22);
#42=CARTESIAN_TRANSFORMATION_OPERATOR_3D('mirror','',#23,#24,#21,$,#22);
#50=MAPPED_ITEM('',#40,#41);
#51=MAPPED_ITEM('',#40,#42);
ENDSEC;END-ISO-10303-21;"
    );
    let m = parse(step.as_bytes()).unwrap();
    assert_eq!(m.instances.len(), 2);
    // Both non-rigid instances are baked to identity rigid placements with total volume 192 + 24 = 216.
    assert!((m.volume - 216.).abs() < 1e-2);
    // Zero scale must be rejected as Invalid.
    let zero_scale = step.replace(",2.,#22", ",0.,#22");
    assert_eq!(parse(zero_scale.as_bytes()).err(), Some(Error::Invalid));
}

#[test]
fn tessellated_assembly_and_specular_reflectance_materials_work() {
    let tess_asm = format!(
        "{HEADER}
#1=APPLICATION_CONTEXT('');
#2=PRODUCT('root','',$,(#3));#3=PRODUCT_CONTEXT('',#1,'');
#4=PRODUCT_DEFINITION_FORMATION('','',#2);#5=PRODUCT_DEFINITION_CONTEXT('',#1,'design');
#6=PRODUCT_DEFINITION('root','',#4,#5);#7=PRODUCT_DEFINITION_SHAPE('','',#6);
#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=SHAPE_REPRESENTATION('root',(#20,#21,#22),#11);
#100=PRODUCT('part','',$,(#3));#101=PRODUCT_DEFINITION_FORMATION('','',#100);
#102=PRODUCT_DEFINITION('part','',#101,#5);#103=PRODUCT_DEFINITION_SHAPE('','',#102);
#104=SHAPE_DEFINITION_REPRESENTATION(#103,#105);
#105=TESSELLATED_SHAPE_REPRESENTATION('part',(#20,#110),#11);
{UNITS_MM_RAD}
#15=CARTESIAN_POINT('',(0.,0.,0.));#16=CARTESIAN_POINT('',(10.,0.,0.));
#17=DIRECTION('',(0.,0.,1.));#18=DIRECTION('',(1.,0.,0.));
#20=AXIS2_PLACEMENT_3D('',#15,#17,#18);
#21=AXIS2_PLACEMENT_3D('',#15,#17,#18);
#22=AXIS2_PLACEMENT_3D('',#16,#17,#18);
#106=COORDINATES_LIST('',4,((0.,0.,0.),(2.,0.,0.),(0.,2.,0.),(0.,0.,2.)));
#107=TRIANGULATED_SURFACE_SET('',#106,4,$,$,((1,3,2),(1,2,4),(2,3,4),(3,1,4)));
#110=TESSELLATED_SOLID('',(#107),$);
#200=NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','','',#6,#102,$);
#201=PRODUCT_DEFINITION_SHAPE('','',#200);
#202=ITEM_DEFINED_TRANSFORMATION('','',#20,#21);
#203=(REPRESENTATION_RELATIONSHIP('','',#105,#9)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#202)SHAPE_REPRESENTATION_RELATIONSHIP());
#204=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#203,#201);
#210=NEXT_ASSEMBLY_USAGE_OCCURRENCE('2','','',#6,#102,$);
#211=PRODUCT_DEFINITION_SHAPE('','',#210);
#212=ITEM_DEFINED_TRANSFORMATION('','',#20,#22);
#213=(REPRESENTATION_RELATIONSHIP('','',#105,#9)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#212)SHAPE_REPRESENTATION_RELATIONSHIP());
#214=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#213,#211);
#300=COLOUR_RGB('',0.8,0.8,0.85);
#301=COLOUR_RGB('',1.,1.,1.);
#302=SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR(0.1,0.7,0.9,64.,#301);
#303=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.CONSTANT_SHADING.,#300,(#302));
#304=SURFACE_SIDE_STYLE('',(#303));
#305=SURFACE_STYLE_USAGE(.BOTH.,#304);
#306=PRESENTATION_STYLE_ASSIGNMENT((#305));
#307=STYLED_ITEM('',(#306),#110);
ENDSEC;END-ISO-10303-21;"
    );
    let m = parse(tess_asm.as_bytes()).unwrap();
    assert_eq!(m.instances.len(), 2);
    assert_eq!(m.instances[0][0], m.instances[1][0]); // shared buffer!
    assert_eq!(m.materials.len(), m.positions.len());
    let [rough, metal] = m.materials[0];
    assert!(rough < 0.25 && metal > 0.7);

    // Negative specular_exponent must be rejected as Invalid.
    let bad_exp = tess_asm.replace("64.,#301", "-5.,#301");
    assert_eq!(parse(bad_exp.as_bytes()).err(), Some(Error::Invalid));

    // P0 #2 regression: unsupported BOOLEAN_RESULT or orphan PRODUCT_DEFINITION in a
    // tessellated assembly must fail closed.
    let with_bool = tess_asm.replace(
        "ENDSEC;END-ISO-10303-21;",
        "#900=BOOLEAN_RESULT('',.UNION.,#110,#110);\nENDSEC;END-ISO-10303-21;",
    );
    assert_eq!(parse(with_bool.as_bytes()).err(), Some(Error::Unsupported));

    let with_orphan_pd = tess_asm.replace(
        "ENDSEC;END-ISO-10303-21;",
        "#901=PRODUCT_DEFINITION('orphan','',#101,#5);\nENDSEC;END-ISO-10303-21;",
    );
    assert_eq!(
        parse(with_orphan_pd.as_bytes()).err(),
        Some(Error::Incomplete)
    );
}

#[test]
fn review_regressions_override_order_flat_colour_sync_and_un_sdr_mapped_link() {
    // 1) P0 #1: flat assembly with unstyled part (colours empty) + one overridden occurrence
    // must keep out.colours.len() == out.positions.len() without corrupting the un-overridden copy
    // in either occurrence order (override first OR override second).
    let flat_base = include_str!("cylinder.step")
        .replace("(#2),#3", "(#12,#2),#3")
        .replace(
            "ENDSEC;\nEND-ISO",
            concat!(include_str!("placements.inc"), "ENDSEC;\nEND-ISO"),
        );
    for link in ["#121", "#131"] {
        let flat_override = flat_base.replace(
            "ENDSEC;\nEND-ISO-10303-21;",
            &format!(
                "#901=COLOUR_RGB('',1.,0.,0.);
#902=FILL_AREA_STYLE_COLOUR('',#901);
#903=FILL_AREA_STYLE('',(#902));
#904=SURFACE_STYLE_FILL_AREA(#903);
#905=SURFACE_SIDE_STYLE('',(#904));
#906=SURFACE_STYLE_USAGE(.BOTH.,#905);
#907=PRESENTATION_STYLE_ASSIGNMENT((#906));
#910=DRAUGHTING_PRE_DEFINED_CURVE_FONT('continuous');
#911=CURVE_STYLE('',#910,POSITIVE_LENGTH_MEASURE(0.1),#901);
#912=SURFACE_STYLE_BOUNDARY(#911);
#913=SURFACE_SIDE_STYLE('',(#912));
#914=SURFACE_STYLE_USAGE(.BOTH.,#913);
#915=PRESENTATION_STYLE_ASSIGNMENT((#914));
#908=STYLED_ITEM('',(#915),#2);
#909=CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM('',(#907),#1,#908,({link}));
ENDSEC;\nEND-ISO-10303-21;"
            ),
        );
        let m = parse(flat_override.as_bytes()).unwrap();
        assert_eq!(m.colours.len(), m.positions.len());
        let half = m.positions.len() / 2;
        if link == "#121" {
            assert!(m.colours[..half].iter().all(|&c| c == [1., 0., 0.]));
            assert!(m.colours[half..].iter().all(|&c| c != [1., 0., 0.]));
        } else {
            assert!(m.colours[..half].iter().all(|&c| c != [1., 0., 0.]));
            assert!(m.colours[half..].iter().all(|&c| c == [1., 0., 0.]));
        }
    }

    // 2) P1 #4: same-level Face override with lower ID than Part override still wins on target face.
    let nested = include_str!("nested.step");
    let ordered_override = nested.replace(
        "#241=CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM('',(#239),#207,#230,(#121));",
        "#241=CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM('',(#231),#207,#238,(#121));
#242=CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM('',(#239),#207,#230,(#121));",
    );
    let mo = parse(ordered_override.as_bytes()).unwrap();
    let v0 = mo.instances[0][0] as usize;
    let n0 = mo.instances[0][1] as usize;
    // Whole part #2 overridden to red (#239), while face #21 overridden to green (#231).
    assert!(mo.colours[v0..v0 + n0].contains(&[1., 0., 0.]));
    assert!(mo.colours[v0..v0 + n0].contains(&[0., 1., 0.]));

    // 3) P1 #5a + #7: un-SDR'd SHAPE_REPRESENTATION referenced by MAPPED_ITEM, holding a
    // SHAPE_REPRESENTATION_RELATIONSHIP to CSG_SHAPE_REPRESENTATION and CTO3D in items.
    let un_sdr_link = format!(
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
#29=SHAPE_REPRESENTATION('sub',(#25),#11);
#30=CSG_SHAPE_REPRESENTATION('csg',(#31,#25),#11);
#31=CSG_SOLID('',#32);#32=BLOCK('',#25,2.,3.,4.);
#33=SHAPE_REPRESENTATION_RELATIONSHIP('','',#29,#30);
#40=REPRESENTATION_MAP(#25,#29);
#41=CARTESIAN_TRANSFORMATION_OPERATOR_3D('scale','',#23,$,#20,2.,#22);
#50=MAPPED_ITEM('',#40,#41);
ENDSEC;END-ISO-10303-21;"
    );
    let mu = parse(un_sdr_link.as_bytes()).unwrap();
    assert_eq!(mu.instances.len(), 1);
    assert!((mu.volume - 192.).abs() < 1e-2);

    // 4) Round-2 P1 regression: a direct geometry representation that already owns
    // a PRODUCT_DEFINITION SDR cannot be re-attached via SHAPE_REPRESENTATION_RELATIONSHIP
    // even when targeted by a MAPPED_ITEM.
    let conflict_link = un_sdr_link.replace(
        "#29=SHAPE_REPRESENTATION('sub',(#25),#11);",
        "#60=PRODUCT('sub','',$,(#6));#61=PRODUCT_DEFINITION_FORMATION('','',#60);
#62=PRODUCT_DEFINITION('sub','',#61,#3);#63=PRODUCT_DEFINITION_SHAPE('','',#62);
#64=SHAPE_DEFINITION_REPRESENTATION(#63,#30);
#29=SHAPE_REPRESENTATION('sub',(#25),#11);
#65=REPRESENTATION_MAP(#25,#30);#66=MAPPED_ITEM('',#65,#25);",
    );
    assert_eq!(parse(conflict_link.as_bytes()).err(), Some(Error::Invalid));
}
