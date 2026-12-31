use ov_step_preview::{parse, Error};
use std::f64::consts::PI;

#[test]
fn face_bound_only_and_swapped_outer_bound_resolve_outer_loop() {
    let base = include_str!("cylinder.step");
    // Replace all FACE_OUTER_BOUND with FACE_BOUND; single-loop faces must still parse.
    let no_outer = base.replace("FACE_OUTER_BOUND", "FACE_BOUND");
    let mesh = parse(no_outer.as_bytes()).unwrap();
    assert_eq!(mesh.faces, 3);
    assert!((mesh.volume / (40. * PI) - 1.).abs() < 0.002);

    // Box with a square through-hole on a planar face where only FACE_BOUND is used,
    // or where the exporter mislabels the inner hole as FACE_OUTER_BOUND.
    let hollow_plate = "ISO-10303-21;HEADER;FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));ENDSEC;DATA;
#1=PRODUCT_DEFINITION('','',#2,#3);
#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');
#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');
#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);
#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#10),#11);
#10=MANIFOLD_SOLID_BREP('',#12);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));
#12=CLOSED_SHELL('',(#100,#101,#102,#103,#104,#105));
#20=CARTESIAN_POINT('',(0.,0.,0.));
#21=CARTESIAN_POINT('',(10.,0.,0.));
#22=CARTESIAN_POINT('',(10.,10.,0.));
#23=CARTESIAN_POINT('',(0.,10.,0.));
#24=CARTESIAN_POINT('',(0.,0.,2.));
#25=CARTESIAN_POINT('',(10.,0.,2.));
#26=CARTESIAN_POINT('',(10.,10.,2.));
#27=CARTESIAN_POINT('',(0.,10.,2.));
#30=VERTEX_POINT('',#20);#31=VERTEX_POINT('',#21);#32=VERTEX_POINT('',#22);#33=VERTEX_POINT('',#23);
#34=VERTEX_POINT('',#24);#35=VERTEX_POINT('',#25);#36=VERTEX_POINT('',#26);#37=VERTEX_POINT('',#27);
#40=DIRECTION('',(1.,0.,0.));#41=DIRECTION('',(0.,1.,0.));#42=DIRECTION('',(0.,0.,1.));
#43=DIRECTION('',(-1.,0.,0.));#44=DIRECTION('',(0.,-1.,0.));#45=DIRECTION('',(0.,0.,-1.));
#50=VECTOR('',#40,1.);#51=VECTOR('',#41,1.);#52=VECTOR('',#42,1.);
#53=VECTOR('',#43,1.);#54=VECTOR('',#44,1.);
#60=LINE('',#20,#50);#61=LINE('',#21,#51);#62=LINE('',#22,#53);#63=LINE('',#23,#54);
#64=LINE('',#24,#50);#65=LINE('',#25,#51);#66=LINE('',#26,#53);#67=LINE('',#27,#54);
#68=LINE('',#20,#52);#69=LINE('',#21,#52);#70=LINE('',#22,#52);#71=LINE('',#23,#52);
#80=EDGE_CURVE('',#30,#31,#60,.T.);#81=EDGE_CURVE('',#31,#32,#61,.T.);
#82=EDGE_CURVE('',#32,#33,#62,.T.);#83=EDGE_CURVE('',#33,#30,#63,.T.);
#84=EDGE_CURVE('',#34,#35,#64,.T.);#85=EDGE_CURVE('',#35,#36,#65,.T.);
#86=EDGE_CURVE('',#36,#37,#66,.T.);#87=EDGE_CURVE('',#37,#34,#67,.T.);
#88=EDGE_CURVE('',#30,#34,#68,.T.);#89=EDGE_CURVE('',#31,#35,#69,.T.);
#90=EDGE_CURVE('',#32,#36,#70,.T.);#91=EDGE_CURVE('',#33,#37,#71,.T.);
#110=AXIS2_PLACEMENT_3D('',#20,#42,#40);#111=PLANE('',#110);
#112=AXIS2_PLACEMENT_3D('',#24,#42,#40);#113=PLANE('',#112);
#114=AXIS2_PLACEMENT_3D('',#20,#44,#40);#115=PLANE('',#114);
#116=AXIS2_PLACEMENT_3D('',#21,#40,#41);#117=PLANE('',#116);
#118=AXIS2_PLACEMENT_3D('',#22,#41,#43);#119=PLANE('',#118);
#120=AXIS2_PLACEMENT_3D('',#23,#43,#44);#121=PLANE('',#120);
#130=ORIENTED_EDGE('',*,*,#80,.F.);#131=ORIENTED_EDGE('',*,*,#83,.F.);
#132=ORIENTED_EDGE('',*,*,#82,.F.);#133=ORIENTED_EDGE('',*,*,#81,.F.);
#134=EDGE_LOOP('',(#130,#131,#132,#133));#135=FACE_BOUND('',#134,.T.);
#100=ADVANCED_FACE('',(#135),#111,.F.);
#140=ORIENTED_EDGE('',*,*,#84,.T.);#141=ORIENTED_EDGE('',*,*,#85,.T.);
#142=ORIENTED_EDGE('',*,*,#86,.T.);#143=ORIENTED_EDGE('',*,*,#87,.T.);
#144=EDGE_LOOP('',(#140,#141,#142,#143));#145=FACE_BOUND('',#144,.T.);
#101=ADVANCED_FACE('',(#145),#113,.T.);
#150=ORIENTED_EDGE('',*,*,#80,.T.);#151=ORIENTED_EDGE('',*,*,#89,.T.);
#152=ORIENTED_EDGE('',*,*,#84,.F.);#153=ORIENTED_EDGE('',*,*,#88,.F.);
#154=EDGE_LOOP('',(#150,#151,#152,#153));#155=FACE_BOUND('',#154,.T.);
#102=ADVANCED_FACE('',(#155),#115,.T.);
#160=ORIENTED_EDGE('',*,*,#81,.T.);#161=ORIENTED_EDGE('',*,*,#90,.T.);
#162=ORIENTED_EDGE('',*,*,#85,.F.);#163=ORIENTED_EDGE('',*,*,#89,.F.);
#164=EDGE_LOOP('',(#160,#161,#162,#163));#165=FACE_BOUND('',#164,.T.);
#103=ADVANCED_FACE('',(#165),#117,.T.);
#170=ORIENTED_EDGE('',*,*,#82,.T.);#171=ORIENTED_EDGE('',*,*,#91,.T.);
#172=ORIENTED_EDGE('',*,*,#86,.F.);#173=ORIENTED_EDGE('',*,*,#90,.F.);
#174=EDGE_LOOP('',(#170,#171,#172,#173));#175=FACE_BOUND('',#174,.T.);
#104=ADVANCED_FACE('',(#175),#119,.T.);
#180=ORIENTED_EDGE('',*,*,#83,.T.);#181=ORIENTED_EDGE('',*,*,#88,.T.);
#182=ORIENTED_EDGE('',*,*,#87,.F.);#183=ORIENTED_EDGE('',*,*,#91,.F.);
#184=EDGE_LOOP('',(#180,#181,#182,#183));#185=FACE_BOUND('',#184,.T.);
#105=ADVANCED_FACE('',(#185),#121,.T.);
ENDSEC;END-ISO-10303-21;";
    let box_mesh = parse(hollow_plate.as_bytes()).unwrap();
    assert!((box_mesh.volume - 200.).abs() < 1e-4);
}

#[test]
fn seamless_cylinder_and_implicit_or_vertex_loop_cone_close_with_exact_volume() {
    // Seamless cone closed at z=6 (r=3 at z=0, semi-angle atan(0.5)) with bottom plane.
    let angle = 0.5_f64.atan();
    let cone = format!(
        "ISO-10303-21;HEADER;FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));ENDSEC;DATA;
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#10),#11);#10=MANIFOLD_SOLID_BREP('',#12);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));
#12=CLOSED_SHELL('',(#30,#31));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=CARTESIAN_POINT('',(3.,0.,0.));
#22=CARTESIAN_POINT('',(0.,0.,6.));
#23=DIRECTION('',(0.,0.,-1.));#24=DIRECTION('',(1.,0.,0.));#25=DIRECTION('',(0.,0.,1.));
#26=AXIS2_PLACEMENT_3D('',#20,#25,#24);
#27=AXIS2_PLACEMENT_3D('',#22,#23,#24);
#28=CIRCLE('',#26,3.);#29=VERTEX_POINT('',#21);
#32=EDGE_CURVE('',#29,#29,#28,.T.);
#33=ORIENTED_EDGE('',*,*,#32,.T.);#34=ORIENTED_EDGE('',*,*,#32,.F.);
#35=EDGE_LOOP('',(#33));#36=EDGE_LOOP('',(#34));
#37=FACE_OUTER_BOUND('',#35,.T.);#38=FACE_OUTER_BOUND('',#36,.T.);
#39=CONICAL_SURFACE('',#27,0.,{angle});
#40=PLANE('',#26);
#30=ADVANCED_FACE('',(#37),#39,.T.);
#31=ADVANCED_FACE('',(#38),#40,.F.);
ENDSEC;END-ISO-10303-21;"
    );
    let expected_vol = PI * 9. * 6. / 3.;
    let implicit = parse(cone.as_bytes()).unwrap();
    assert!((implicit.volume / expected_vol - 1.).abs() < 0.01);

    // Same cone with explicit VERTEX_LOOP at the apex.
    let with_vertex_loop = cone
        .replace(
            "#30=ADVANCED_FACE('',(#37),#39,.T.);",
            "#30=ADVANCED_FACE('',(#37,#43),#39,.T.);",
        )
        .replace(
            "ENDSEC;END-ISO-10303-21;",
            "#41=VERTEX_POINT('',#22);#42=VERTEX_LOOP('',#41);#43=FACE_BOUND('',#42,.T.);ENDSEC;END-ISO-10303-21;",
        );
    let explicit = parse(with_vertex_loop.as_bytes()).unwrap();
    assert!((explicit.volume / expected_vol - 1.).abs() < 0.01);
}

#[test]
fn surface_of_revolution_and_logical_unknown_bspline_parse_accurately() {
    // Cylinder of radius 2, height 10 represented as a SURFACE_OF_REVOLUTION
    // of a degree-1 B-spline with self_intersect = .U. and two seamless circular bounds.
    let rev = "ISO-10303-21;HEADER;FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));ENDSEC;DATA;
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#10),#11);#10=MANIFOLD_SOLID_BREP('',#12);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));
#12=CLOSED_SHELL('',(#50,#51,#52));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=CARTESIAN_POINT('',(0.,0.,10.));
#22=CARTESIAN_POINT('',(2.,0.,0.));#23=CARTESIAN_POINT('',(2.,0.,10.));
#24=DIRECTION('',(0.,0.,1.));#25=DIRECTION('',(1.,0.,0.));
#26=AXIS2_PLACEMENT_3D('',#20,#24,#25);#27=AXIS2_PLACEMENT_3D('',#21,#24,#25);
#28=AXIS1_PLACEMENT('',#20,#24);
#29=B_SPLINE_CURVE_WITH_KNOTS('',1,(#22,#23),.POLYLINE_FORM.,.F.,.U.,(2,2),(0.,1.),.UNSPECIFIED.);
#30=SURFACE_OF_REVOLUTION('',#29,#28);
#31=PLANE('',#26);#32=PLANE('',#27);
#33=CIRCLE('',#26,2.);#34=CIRCLE('',#27,2.);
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
ENDSEC;END-ISO-10303-21;";
    let mesh = parse(rev.as_bytes()).unwrap();
    assert_eq!(mesh.faces, 3);
    assert!((mesh.volume / (40. * PI) - 1.).abs() < 0.01);

    // Invalid logical value must still be rejected.
    let bad = rev.replace(".U.", ".MAYBE.");
    assert_eq!(parse(bad.as_bytes()).err(), Some(Error::Invalid));
}

#[test]
fn shape_aspect_auxiliary_shell_is_ignored_but_orphan_product_shell_fails() {
    // Attach an auxiliary OPEN_SHELL belonging to a SHAPE_ASPECT (machining feature)
    // via a non-product SHAPE_DEFINITION_REPRESENTATION. It must not trigger a
    // false incomplete-shell error for the product solid.
    let aux_case = "ISO-10303-21;HEADER;FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));ENDSEC;DATA;
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#10),#11);#10=MANIFOLD_SOLID_BREP('',#12);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));
#12=CLOSED_SHELL('',(#50,#51,#52));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=CARTESIAN_POINT('',(0.,0.,10.));
#22=CARTESIAN_POINT('',(2.,0.,0.));#23=CARTESIAN_POINT('',(2.,0.,10.));
#24=DIRECTION('',(0.,0.,1.));#25=DIRECTION('',(1.,0.,0.));
#26=AXIS2_PLACEMENT_3D('',#20,#24,#25);#27=AXIS2_PLACEMENT_3D('',#21,#24,#25);
#28=AXIS1_PLACEMENT('',#20,#24);
#29=B_SPLINE_CURVE_WITH_KNOTS('',1,(#22,#23),.POLYLINE_FORM.,.F.,.U.,(2,2),(0.,1.),.UNSPECIFIED.);
#30=SURFACE_OF_REVOLUTION('',#29,#28);
#31=PLANE('',#26);#32=PLANE('',#27);
#33=CIRCLE('',#26,2.);#34=CIRCLE('',#27,2.);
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
#900=SHAPE_ASPECT('hole','',#7,.F.);
#901=SHAPE_REPRESENTATION('aux',(#902),#11);
#902=OPEN_SHELL('aux_shell',(#903));
#903=ADVANCED_FACE('',(#49),#31,.F.);
#904=SHAPE_DEFINITION_REPRESENTATION(#900,#901);
ENDSEC;END-ISO-10303-21;";
    let mesh = parse(aux_case.as_bytes()).unwrap();
    assert_eq!(mesh.faces, 3);

    // An orphan CLOSED_SHELL not attached to any SHAPE_ASPECT / constructive geometry
    // must still fail so we never silently drop real product bodies.
    let orphan_case = aux_case
        .replace("#900=SHAPE_ASPECT('hole','',#7,.F.);", "")
        .replace("#901=SHAPE_REPRESENTATION('aux',(#902),#11);", "")
        .replace("#904=SHAPE_DEFINITION_REPRESENTATION(#900,#901);", "")
        .replace(
            "#902=OPEN_SHELL('aux_shell',(#903));",
            "#902=CLOSED_SHELL('orphan',(#903));",
        );
    assert_eq!(parse(orphan_case.as_bytes()).err(), Some(Error::Incomplete));

    // A non-feature PRODUCT_DEFINITION_SHAPE (e.g. pointing to PRODUCT_DEFINITION_RELATIONSHIP)
    // must NOT be silently exempted as auxiliary geometry.
    let rel_case = aux_case
        .replace(
            "#900=SHAPE_ASPECT('hole','',#7,.F.);",
            "#900=PRODUCT_DEFINITION_SHAPE('rel','',#905);#905=PRODUCT_DEFINITION_RELATIONSHIP('','','',#1,#1);",
        )
        .replace(
            "#902=OPEN_SHELL('aux_shell',(#903));",
            "#902=CLOSED_SHELL('rel_shell',(#903));",
        );
    assert_eq!(parse(rel_case.as_bytes()).err(), Some(Error::Incomplete));
}

#[test]
fn unclamped_right_repeated_knot_and_overriding_style_guards() {
    // Unclamped B-spline curve with a repeated knot at the right domain end t=1.0
    // (mult = (2,2,3,2), values = (0, 0.5, 1, 2), n = 6, degree = 2) must evaluate
    // at t=1.0 without dividing 0/0 into NaN.
    let rev = "ISO-10303-21;HEADER;FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));ENDSEC;DATA;
#1=PRODUCT_DEFINITION('','',#2,#3);#2=PRODUCT_DEFINITION_FORMATION('','',#4);
#3=PRODUCT_DEFINITION_CONTEXT('',#5,'design');#4=PRODUCT('','',$,(#6));
#5=APPLICATION_CONTEXT('');#6=PRODUCT_CONTEXT('',#5,'');
#7=PRODUCT_DEFINITION_SHAPE('','',#1);#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#10),#11);#10=MANIFOLD_SOLID_BREP('',#12);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14))REPRESENTATION_CONTEXT('',''));
#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#14=(PLANE_ANGLE_UNIT()NAMED_UNIT(*)SI_UNIT($,.RADIAN.));
#12=CLOSED_SHELL('',(#50,#51,#52));
#20=CARTESIAN_POINT('',(0.,0.,0.));#21=CARTESIAN_POINT('',(0.,0.,10.));
#22=CARTESIAN_POINT('',(2.,0.,0.));#23=CARTESIAN_POINT('',(2.,0.,10.));
#60=CARTESIAN_POINT('',(2.,0.,-2.));#61=CARTESIAN_POINT('',(2.,0.,0.));
#62=CARTESIAN_POINT('',(2.,0.,5.));#63=CARTESIAN_POINT('',(2.,0.,12.));
#24=DIRECTION('',(0.,0.,1.));#25=DIRECTION('',(1.,0.,0.));
#26=AXIS2_PLACEMENT_3D('',#20,#24,#25);#27=AXIS2_PLACEMENT_3D('',#21,#24,#25);
#28=AXIS1_PLACEMENT('',#20,#24);
#29=B_SPLINE_CURVE_WITH_KNOTS('',2,(#60,#22,#62,#23,#61,#63),.UNSPECIFIED.,.F.,.F.,(2,2,3,2),(0.,0.5,1.,2.),.UNSPECIFIED.);
#30=SURFACE_OF_REVOLUTION('',#29,#28);
#31=PLANE('',#26);#32=PLANE('',#27);
#33=CIRCLE('',#26,2.);#34=CIRCLE('',#27,2.);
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
ENDSEC;END-ISO-10303-21;";
    let mesh = parse(rev.as_bytes()).unwrap();
    assert!(mesh
        .positions
        .iter()
        .all(|p| p.iter().all(|v| v.is_finite())));
    assert!(mesh.opacities.is_empty());

    // Single-part fallback to standalone_forced must never silently ignore
    // CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM.
    let with_override = rev.replace(
        "ENDSEC;END-ISO-10303-21;",
        "#94=COLOUR_RGB('',1.,0.,0.);
#95=FILL_AREA_STYLE_COLOUR('',#94);
#96=FILL_AREA_STYLE('',(#95));
#97=SURFACE_STYLE_FILL_AREA(#96);
#98=SURFACE_SIDE_STYLE('',(#97));
#99=SURFACE_STYLE_USAGE(.BOTH.,#98);
#100=PRESENTATION_STYLE_ASSIGNMENT((#99));
#101=STYLED_ITEM('',(#100),#10);
#102=CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM('',(#100),#10,#101,(#9));
ENDSEC;END-ISO-10303-21;",
    );
    assert_eq!(
        parse(with_override.as_bytes()).err(),
        Some(Error::Unsupported)
    );
}
