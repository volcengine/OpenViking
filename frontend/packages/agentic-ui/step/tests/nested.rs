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
        mixed.replace(".BOTH.", ".POSITIVE."),
    ] {
        assert_eq!(
            parse(invalid.as_bytes()).err(),
            Some(ov_step_preview::Error::Unsupported)
        );
    }
}

#[test]
fn refuses_a_face_override_that_cannot_be_encoded_as_one_instance_material() {
    let face = TREE.replace("#207,#230,(#121)", "#207,#238,(#121)");
    assert_eq!(
        parse(face.as_bytes()).err(),
        Some(ov_step_preview::Error::Unsupported)
    );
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
