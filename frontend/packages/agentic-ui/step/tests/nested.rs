use ov_step_preview::parse;

const TREE: &str = include_str!("nested.step");

#[test]
fn shares_geometry_and_composes_nested_placements() {
    let mesh = parse(TREE.as_bytes()).unwrap();
    assert_eq!(mesh.faces, 3);
    assert_eq!(mesh.instances.len(), 2);
    let [first, second] = mesh.instances[..] else {
        unreachable!()
    };
    assert_eq!(first[..4], second[..4]);
    assert_eq!(first[13..16], [20., 0., 9.]);
    assert_eq!(second[13..16], [5., 0., 40.]);
    assert_eq!(first[16..20], [1., 0., 0., 1.]);
    assert_eq!(second[19], 0.);
    assert_eq!(mesh.colours[0], [1., 0., 0.]);
    assert!(mesh.colours.contains(&[0., 1., 0.]));
    assert!(mesh.volume > 120. && mesh.volume < 127.);
}

#[test]
fn fails_closed_for_partial_or_inverted_models() {
    for (a, b) in [
        ("#200,#1)", "#200,#207)"),
        ("#11,#215)", "#11,#12)"),
        ("#203,#216,$", "#216,#203,$"),
        ("#21,#22,#23", "#21,#22"),
        ("#13,.F.)", "#13,.T.)"),
        ("#219,#200)", "#100,#200)"),
        ("#230,(#121)", "#230,(#221)"),
        ("#207,#100)", "#200,#100)"),
        (
            "#207=SHAPE_REPRESENTATION('',(#12,#215)",
            "#207=SHAPE_REPRESENTATION('',(#12,#215,#19)",
        ),
    ] {
        let invalid = TREE.replacen(a, b, 1);
        assert_ne!(invalid, TREE);
        assert!(parse(invalid.as_bytes()).is_err(), "{a}");
    }
}

#[test]
fn accepts_direct_brep_child_and_rejects_a_dangling_definition() {
    let direct = TREE
        .replace("#206=SHAPE_REPRESENTATION_RELATIONSHIP('','',#200,#1);", "")
        .replace("#200=SHAPE_REPRESENTATION('',(#11,#201),#3);", "")
        .replace(
            "#1=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#2),#3);",
            "#200=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#11,#201,#2),#3);",
        );
    assert_eq!(parse(direct.as_bytes()).unwrap().instances.len(), 2);
    let orphan = direct.replace(
        "DATA;",
        "DATA;#401=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#2),#3);",
    );
    assert!(parse(orphan.as_bytes()).is_err());
}

#[test]
fn surface_fill_ignores_companion_curve_style_but_not_ambiguous_fills() {
    let mixed = TREE
        .replace(
            "PRESENTATION_STYLE_ASSIGNMENT((#240))",
            "PRESENTATION_STYLE_ASSIGNMENT((#250,#240))",
        )
        .replace(
            "DATA;",
            "DATA;#250=CURVE_STYLE('',#251,POSITIVE_LENGTH_MEASURE(0.1),#237);
             #251=DRAUGHTING_PRE_DEFINED_CURVE_FONT('continuous');",
        );
    let mesh = parse(mixed.as_bytes()).unwrap();
    assert_eq!(mesh.colours[0], [1., 0., 0.]);
    assert_eq!(mesh.instances[0][16..20], [1., 0., 0., 1.]);
    for invalid in [
        mixed.replace("#250,#240", "#232,#240"),
        mixed.replace("#250,#240", "#250"),
    ] {
        assert_eq!(
            parse(invalid.as_bytes()).err(),
            Some(ov_step_preview::Error::Unsupported)
        );
    }
    // Single-sided .POSITIVE. surface styles map to the visible surface fill.
    let positive = parse(mixed.replace(".BOTH.", ".POSITIVE.").as_bytes()).unwrap();
    assert_eq!(positive.colours[0], [1., 0., 0.]);
    assert_eq!(positive.instances[0][16..20], [1., 0., 0., 1.]);
}

#[test]
fn boundary_only_styles_fall_back_and_transparency_propagates_to_opacities() {
    let base = include_str!("cylinder.step");
    // Boundary-only surface style carries no fill and must not reject the solid.
    let outline = base.replace(
        "ENDSEC;\nEND-ISO-10303-21;",
        "#901=DRAUGHTING_PRE_DEFINED_CURVE_FONT('continuous');
#902=COLOUR_RGB('',0.1,0.2,0.3);
#903=CURVE_STYLE('',#901,POSITIVE_LENGTH_MEASURE(0.1),#902);
#904=SURFACE_STYLE_BOUNDARY(#903);
#905=SURFACE_SIDE_STYLE('',(#904));
#906=SURFACE_STYLE_USAGE(.BOTH.,#905);
#907=PRESENTATION_STYLE_ASSIGNMENT((#906));
#908=STYLED_ITEM('',(#907),#2);
ENDSEC;\nEND-ISO-10303-21;",
    );
    let outline_mesh = parse(outline.as_bytes()).unwrap();
    assert!(outline_mesh.colours.is_empty());
    assert!(outline_mesh.opacities.is_empty());

    // Transparent rendering style propagates opacity = 1.0 - transparency.
    let transparent = base.replace(
        "ENDSEC;\nEND-ISO-10303-21;",
        "#902=COLOUR_RGB('',1.,0.,0.);
#903=SURFACE_STYLE_TRANSPARENT(0.5);
#904=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.CONSTANT_SHADING.,#902,(#903));
#905=SURFACE_SIDE_STYLE('',(#904));
#906=SURFACE_STYLE_USAGE(.BOTH.,#905);
#907=PRESENTATION_STYLE_ASSIGNMENT((#906));
#908=STYLED_ITEM('',(#907),#2);
ENDSEC;\nEND-ISO-10303-21;",
    );
    let mesh = parse(transparent.as_bytes()).unwrap();
    assert_eq!(mesh.opacities.len(), mesh.positions.len());
    assert!(mesh.opacities.iter().all(|&a| (a - 0.5).abs() < 1e-6));
}

#[test]
fn applies_single_face_occurrence_override_only_to_target_face_and_rejects_unrelated() {
    let face = TREE.replace("(#239),#207,#230,(#121)", "(#231),#207,#238,(#121)");
    let mesh = parse(face.as_bytes()).unwrap();
    assert_eq!(mesh.instances.len(), 2);
    // Instance 0 is baked with red face #21 overridden to green (whole body now green);
    // instance 1 retains its original red face #21 + green body.
    let v0 = mesh.instances[0][0] as usize;
    let n0 = mesh.instances[0][1] as usize;
    let v1 = mesh.instances[1][0] as usize;
    let n1 = mesh.instances[1][1] as usize;
    assert_ne!(v0, v1);
    assert_eq!(mesh.instances[0][19], 0.);
    assert!(mesh.colours[v0..v0 + n0].iter().all(|c| *c == [0., 1., 0.]));
    assert!(mesh.colours[v1..v1 + n1].contains(&[1., 0., 0.]));
    assert!(mesh.colours[v1..v1 + n1].contains(&[0., 1., 0.]));

    let unrelated = TREE.replace("#207,#230,(#121)", "#219,#230,(#221)");
    assert_eq!(
        parse(unrelated.as_bytes()).err(),
        Some(ov_step_preview::Error::Incomplete)
    );
}

fn two_bodies() -> String {
    // Copy the synthetic cylinder with disjoint ids to exercise two bodies
    // on the same occurrence path without sharing topological entities.
    let mut copy = String::new();
    for line in TREE.lines().filter(|line| line.starts_with('#')) {
        let n = line[1..].split_once('=').unwrap().0.parse::<u32>().unwrap();
        if n != 2 && !(6..=53).contains(&n) {
            continue;
        }
        for token in line.split('#').skip(1) {
            let end = token.bytes().take_while(u8::is_ascii_digit).count();
            let id = token[..end].parse::<u32>().unwrap();
            copy.push_str(&format!("#{}{}", id + 300, &token[end..]));
        }
    }
    TREE.replace("(#2),#3", "(#2,#302),#3")
        .replace("DATA;", &format!("DATA;{copy}"))
}

#[test]
fn occurrence_fills_are_scoped_to_the_overridden_item_and_path() {
    let input = two_bodies();
    let mesh = parse(input.as_bytes()).unwrap();
    assert_eq!(mesh.instances.len(), 4);
    assert_eq!(mesh.instances[0][16..20], [1., 0., 0., 1.]);
    assert!(mesh.instances[1..].iter().all(|row| row[19] == 0.));

    // A mapped root applies to both bodies on the first path. A narrower
    // child override recolours just the first body on both paths.
    let mapped = input
        .replace("#207,#230,(#121)", "#207,#401,(#121)")
        .replace(
            "DATA;",
            "DATA;
            #401=STYLED_ITEM('',(#402),#403);
            #402=PRESENTATION_STYLE_ASSIGNMENT((NULL_STYLE(.NULL.)));
            #403=MAPPED_ITEM('',#404,#11);
            #404=REPRESENTATION_MAP(#11,#100);
            #405=CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM('',(#231),#200,#230,(#211));",
        );
    let mesh = parse(mapped.as_bytes()).unwrap();
    assert_eq!(mesh.instances[0][16..20], [0., 1., 0., 1.]);
    assert_eq!(mesh.instances[1][16..20], [1., 0., 0., 1.]);
    assert_eq!(mesh.instances[2][16..20], [0., 1., 0., 1.]);
    assert_eq!(mesh.instances[3][19], 0.);
}
