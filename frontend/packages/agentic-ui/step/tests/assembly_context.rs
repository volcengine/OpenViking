use ov_step_preview::parse;

const TREE: &str = include_str!("nested.step");

#[test]
fn plain_geometry_links_are_bidirectional_but_transforms_are_not() {
    let reverse = TREE.replace("#200,#1);", "#1,#200);").replace(
        "REPRESENTATION_RELATIONSHIP('','',",
        "REPRESENTATION_RELATIONSHIP('',$,",
    );
    assert_ne!(reverse, TREE);
    let mesh = parse(reverse.as_bytes()).unwrap();
    assert_eq!(mesh.instances, parse(TREE.as_bytes()).unwrap().instances);
    // Reversing just the endpoints of a transformation must not detach
    // the placement from its product and source frame.
    assert!(parse(reverse.replace("#207,#100)", "#100,#207)").as_bytes()).is_err());
}

#[test]
fn validation_and_drawing_references_do_not_create_extra_occurrences() {
    let with_property = TREE.replace(
        "DATA;",
        "DATA;
      #401=SHAPE_DEFINITION_REPRESENTATION(#402,#404);
      #402=PROPERTY_DEFINITION('','',#403);
      #403=SHAPE_ASPECT('','',#204,.F.);
      #404=SHAPE_REPRESENTATION('',(#2),#3);
      #405=SHAPE_DEFINITION_REPRESENTATION(#406,#407);
      #406=PROPERTY_DEFINITION('','',#204);
      #407=SHAPE_REPRESENTATION('',(#9),#3);
      #408=DRAUGHTING_MODEL('',(#409,#101),#3);
      #409=MAPPED_ITEM('',#410,#101);
      #410=REPRESENTATION_MAP(#11,#200);",
    );
    let mesh = parse(with_property.as_bytes()).unwrap();
    assert_eq!(mesh.instances, parse(TREE.as_bytes()).unwrap().instances);
    for invalid in [
        with_property.replace("#204,.F.", "#111,.F."),
        with_property.replace("#409,#101", "#101"),
        with_property.replace(
            "#407=SHAPE_REPRESENTATION('',(#9)",
            "#407=SHAPE_REPRESENTATION('',(#6)",
        ),
    ] {
        assert_ne!(invalid, with_property);
        assert!(parse(invalid.as_bytes()).is_err());
    }
}

#[test]
fn distinct_source_placements_are_applied_independently() {
    let file = TREE
        .replace("#11,#101,#102", "#101,#102")
        .replace("#12,#215", "#12,#215,#401")
        .replace("#12,#102", "#401,#102")
        .replace("DATA;", "DATA;#401=AXIS2_PLACEMENT_3D('',#9,#7,#8);");
    let mesh = parse(file.as_bytes()).unwrap();
    assert_eq!(mesh.instances[0][13..16], [20., 0., 9.]);
    assert_eq!(mesh.instances[1][13..16], [5., 0., 50.]);
    assert!(parse(file.replace("#401,#102", "#11,#102").as_bytes()).is_err());
    assert!(parse(file.replace("#401,#102", "#215,#102").as_bytes()).is_err());
}

#[test]
fn rejects_ambiguous_mixed_angle_contexts() {
    let degrees=TREE.replace("DATA;", "DATA;
       #401=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#4,#402)) REPRESENTATION_CONTEXT('',''));
       #402=(CONVERSION_BASED_UNIT('degree',#403) NAMED_UNIT(*) PLANE_ANGLE_UNIT());
       #403=PLANE_ANGLE_MEASURE_WITH_UNIT(PLANE_ANGLE_MEASURE(0.0174532925199433),#5);");
    let mixed = degrees.replace("(#2),#3", "(#2),#401");
    assert!(parse(mixed.as_bytes()).is_err());
    let uniform = degrees.replace("),#3);", "),#401);");
    assert_eq!(parse(uniform.as_bytes()).unwrap().instances.len(), 2);
}
