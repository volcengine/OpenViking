use ov_step_preview::{parse, Error};

const TESS: &str = "ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;
#1=TESSELLATED_SHAPE_REPRESENTATION('',(#2),#3);
#2=TESSELLATED_SOLID('',(#7),$);
#3=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#4,#5)) REPRESENTATION_CONTEXT('',''));
#4=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
#5=(PLANE_ANGLE_UNIT() NAMED_UNIT(*) SI_UNIT($,.RADIAN.));
#6=COORDINATES_LIST('',4,((1.,0.,0.),(0.,1.,0.),(0.,0.,1.),(0.,0.,0.)));
#7=COMPLEX_TRIANGULATED_FACE('',#6,4,$,$,(4,1,2,3),((1,3,2,4,4)),((1,2,4,3)));
#8=TESSELLATED_SHELL('',(#9),$);
#9=TRIANGULATED_FACE('',#6,3,((0.,0.,1.)),$,(4,1,2),((1,2,3)));
#10=CONSTRUCTIVE_GEOMETRY_REPRESENTATION('',(#8),#3);
ENDSEC;END-ISO-10303-21;";

const FACETS:&str="ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;
#1=FACETED_BREP_SHAPE_REPRESENTATION('',(#2),#3);
#2=FACETED_BREP('',#6);
#3=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#4,#5)) REPRESENTATION_CONTEXT('',''));
#4=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
#5=(PLANE_ANGLE_UNIT() NAMED_UNIT(*) SI_UNIT($,.RADIAN.));
#6=CLOSED_SHELL('',(#10,#11,#12,#13));
#10=FACE('',(#20));
#11=FACE('',(#21));
#12=FACE('',(#22));
#13=FACE('',(#23));
#20=FACE_OUTER_BOUND('',#30,.F.);
#21=FACE_OUTER_BOUND('',#31,.T.);
#22=FACE_OUTER_BOUND('',#32,.T.);
#23=FACE_OUTER_BOUND('',#33,.T.);
#30=POLY_LOOP('',(#40,#41,#42));
#31=POLY_LOOP('',(#40,#41,#43));
#32=POLY_LOOP('',(#40,#43,#42));
#33=POLY_LOOP('',(#41,#42,#43));
#40=CARTESIAN_POINT('',(0.,0.,0.));
#41=CARTESIAN_POINT('',(1.,0.,0.));
#42=CARTESIAN_POINT('',(0.,1.,0.));
#43=CARTESIAN_POINT('',(0.,0.,1.));
ENDSEC;END-ISO-10303-21;";

#[test]
fn strips_and_fans_preserve_winding_indirection_and_exclude_auxiliary_geometry() {
    let mesh = parse(TESS.as_bytes()).unwrap();
    assert_eq!(mesh.bodies, [[2, 0, 12, 0]]);
    assert_eq!(mesh.face_ranges, [[7, 0, 0, 12]]);
    assert_eq!(mesh.normals.len(), 12);
    assert!((mesh.volume - 1. / 6.).abs() < 1e-8);
    assert_eq!(mesh.positions[0], [0.; 3]);
    assert_eq!(mesh.positions[1], [0., 1., 0.]);
    assert_eq!(mesh.positions[2], [1., 0., 0.]);
    let cm = parse(TESS.replace(".MILLI.", ".CENTI.").as_bytes()).unwrap();
    assert!((cm.volume - 1000. / 6.).abs() < 1e-6);
}

#[test]
fn open_tessellated_shape_keeps_its_provided_normal() {
    let step = TESS
        .replace("#2=TESSELLATED_SOLID('',(#7),$);", "")
        .replace("(#2),#3", "(#8),#3")
        .replace("#10=CONSTRUCTIVE_GEOMETRY_REPRESENTATION('',(#8),#3);", "")
        .replace(
            "#7=COMPLEX_TRIANGULATED_FACE('',#6,4,$,$,(4,1,2,3),((1,3,2,4,4)),((1,2,4,3)));",
            "",
        );
    let mesh = parse(step.as_bytes()).unwrap();
    assert_eq!(mesh.bodies, [[8, 0, 3, 1]]);
    assert_eq!(mesh.normals, [[0., 0., 1.]; 3]);
    assert_eq!(mesh.volume, 0.);
    let shifted = step
        .replace(
            "(1.,0.,0.),(0.,1.,0.)",
            "(100000.0005,0.,0.),(100000.,1.,0.)",
        )
        .replace("(0.,0.,1.),(0.,0.,0.)", "(100000.,0.,1.),(100000.,0.,0.)");
    assert_eq!(parse(shifted.as_bytes()).err(), Some(Error::Incomplete));
    assert!(parse(step.replace("((0.,0.,1.))", "((0.,0.,-1.))").as_bytes()).is_err());
}

#[test]
fn malformed_mesh_never_silently_loses_a_face_or_body() {
    for (a, b) in [
        ("(1,3,2,4,4)", "(1,3,2)"),
        ("(1,3,2,4,4)", "(0,3,2,4,4)"),
        ("(1,3,2,4,4)", "(1,3,2,5,4)"),
        ("(4,1,2,3)", "(5,1,2,3)"),
        ("(4,1,2,3)", "(4,1,3)"),
        ("#6,4,$", " #6,999999999,$"),
        ("(#7),$", "(#7,#7),$"),
        ("(#2),#3", "(#2,#2),#3"),
        ("(#2),#3", "(#2,#8),#3"),
        ("#10=CONSTRUCTIVE_GEOMETRY_REPRESENTATION('',(#8),#3);", ""),
        ("COORDINATES_LIST('',4", "COORDINATES_LIST('',5"),
        ("DATA;", "DATA;#50=TESSELLATED_SOLID('',(#9),$);"),
    ] {
        let changed = TESS.replace(a, b);
        assert_ne!(changed, TESS);
        assert!(parse(changed.as_bytes()).is_err(), "{a}");
    }
}

#[test]
fn faceted_brep_preserves_oriented_polygon_boundaries() {
    let mesh = parse(FACETS.as_bytes()).unwrap();
    assert_eq!(mesh.faces, 4);
    assert_eq!(mesh.indices.len(), 12);
    assert!((mesh.volume - 1. / 6.).abs() < 1e-8);
    for (a, b) in [
        ("#30,.F.", "#30,.T."),
        ("#10,#11,#12,#13", "#10,#11,#12"),
        ("#40,#41,#42", "#40,#41,#41"),
    ] {
        let changed = FACETS.replace(a, b);
        assert_ne!(changed, FACETS);
        assert!(parse(changed.as_bytes()).is_err(), "{a}");
    }
    assert_eq!(
        parse(
            FACETS
                .replace("FACE('',(#20))", "FACE('',(#20,#20))")
                .as_bytes()
        )
        .err(),
        Some(Error::Unsupported)
    );
}

#[test]
fn multiple_direct_bodies_keep_separate_mesh_and_face_ranges() {
    let step = TESS
        .replace("(#2),#3", "(#2,#8),#3")
        .replace("#10=CONSTRUCTIVE_GEOMETRY_REPRESENTATION('',(#8),#3);", "");
    let mesh = parse(step.as_bytes()).unwrap();
    assert_eq!(mesh.bodies, [[2, 0, 12, 0], [8, 12, 3, 1]]);
    assert_eq!(mesh.face_ranges, [[7, 0, 0, 12], [9, 12, 12, 3]]);
    assert_eq!(mesh.indices[12..], [12, 13, 14]);
    assert!((mesh.volume - 1. / 6.).abs() < 1e-8);
}

#[test]
fn a_direct_shape_can_use_an_explicit_surface_set() {
    let step = TESS
        .replace(
            "#2=TESSELLATED_SOLID('',(#7),$);",
            "#2=TRIANGULATED_SURFACE_SET('',#6,4,$,(),((1,2,3)));",
        )
        .replace(
            "#7=COMPLEX_TRIANGULATED_FACE('',#6,4,$,$,(4,1,2,3),((1,3,2,4,4)),((1,2,4,3)));",
            "",
        );
    let mesh = parse(step.as_bytes()).unwrap();
    assert_eq!(mesh.bodies, [[2, 0, 3, 1]]);
    assert_eq!(mesh.faces, 1);
}

#[test]
fn tessellated_select_never_drops_surface_set_in_another_product_representation() {
    let step = "ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;
#1=TESSELLATED_SHAPE_REPRESENTATION('',(#2),#3);
#2=TESSELLATED_SOLID('',(#7),$);
#3=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#4,#5)) REPRESENTATION_CONTEXT('',''));
#4=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
#5=(PLANE_ANGLE_UNIT() NAMED_UNIT(*) SI_UNIT($,.RADIAN.));
#6=COORDINATES_LIST('',4,((1.,0.,0.),(0.,1.,0.),(0.,0.,1.),(0.,0.,0.)));
#7=COMPLEX_TRIANGULATED_FACE('',#6,4,$,$,(4,1,2,3),((1,3,2,4,4)),((1,2,4,3)));
#20=TRIANGULATED_SURFACE_SET('',#6,4,$,(),((1,2,3)));
#21=SHAPE_REPRESENTATION('',(#20),#3);
ENDSEC;END-ISO-10303-21;";
    // Without product SDR linking #21, #20 is unreferenced and must not be silently dropped.
    assert_eq!(parse(step.as_bytes()).err(), Some(Error::Incomplete));

    // When both representations are linked to product SDRs, both bodies are collected.
    let linked = step.replace(
        "ENDSEC;END-ISO-10303-21;",
        "#30=PRODUCT_DEFINITION('','',#31,#32);#31=PRODUCT_DEFINITION_FORMATION('','',#33);#32=PRODUCT_DEFINITION_CONTEXT('',#34,'design');#33=PRODUCT('','',$,(#35));#34=APPLICATION_CONTEXT('');#35=PRODUCT_CONTEXT('',#34,'');#36=PRODUCT_DEFINITION_SHAPE('','',#30);#37=SHAPE_DEFINITION_REPRESENTATION(#36,#1);#38=SHAPE_DEFINITION_REPRESENTATION(#36,#21);ENDSEC;END-ISO-10303-21;",
    );
    let mesh = parse(linked.as_bytes()).unwrap();
    assert_eq!(mesh.bodies.len(), 2);
}

#[test]
fn camera_only_tessellated_representation_is_ignored_for_brep_and_rejected_when_sole_content() {
    let cylinder = include_str!("cylinder.step");
    let with_camera = cylinder.replace(
        "ENDSEC;\nEND-ISO-10303-21;",
        "#800=COORDINATES_LIST('saved view camera coordinates',1,((0.,0.,0.)));\n#801=TESSELLATED_SHAPE_REPRESENTATION('',(#800),#3);\nENDSEC;\nEND-ISO-10303-21;",
    );
    let mesh = parse(with_camera.as_bytes()).unwrap();
    assert_eq!(mesh.faces, 3);

    // A file containing only a camera-coordinate TESSELLATED_SHAPE_REPRESENTATION has no body.
    let only_camera = "ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;
#1=TESSELLATED_SHAPE_REPRESENTATION('',(#6),#3);
#3=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#4,#5)) REPRESENTATION_CONTEXT('',''));
#4=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
#5=(PLANE_ANGLE_UNIT() NAMED_UNIT(*) SI_UNIT($,.RADIAN.));
#6=COORDINATES_LIST('saved view camera coordinates',1,((0.,0.,0.)));
ENDSEC;END-ISO-10303-21;";
    assert!(parse(only_camera.as_bytes()).is_err());
}
