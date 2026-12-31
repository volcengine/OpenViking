use ov_step_preview::parse;
fn fixture() -> String {
    let cylinder = include_str!("cylinder.step").replace("(#2),#3", "(#12,#2),#3");
    cylinder.replace(
        "ENDSEC;\nEND-ISO",
        concat!(include_str!("placements.inc"), "ENDSEC;\nEND-ISO"),
    )
}

#[test]
fn reuses_definition_and_transforms_points_and_normals() {
    for (unit, k) in [(".MILLI.", 1.), (".CENTI.", 10.)] {
        // Chord height is measured in millimetres. Compare both occurrences
        // with a standalone solid of the same physical radius.
        let part = parse(
            include_str!("cylinder.step")
                .replace(".MILLI.", unit)
                .as_bytes(),
        )
        .unwrap();
        let m = parse(fixture().replace(".MILLI.", unit).as_bytes()).unwrap();
        let count = part.positions.len();
        assert_eq!(m.faces, 6);
        let len = part.indices.len() as u32;
        assert_eq!(part.bodies, [[2, 0, len, 0]]);
        assert_eq!(m.bodies, [[2, 0, len, 0], [2, len, len, 0]]);
        assert_eq!(m.positions.len(), count * 2);
        for (i, &[x, y, z]) in part.positions.iter().enumerate() {
            let [nx, ny, nz] = part.normals[i];
            for (got, exp) in [
                (m.positions[i], [20. * k + z, -y, 4. * k + x]),
                (m.positions[i + count], [x, y, 40. * k + z]),
            ] {
                assert!(got.iter().zip(exp).all(|(v, w)| (v - w).abs() < 1e-4));
            }
            assert_eq!(m.normals[i], [nz, -ny, nx]);
            assert_eq!(m.normals[i + count], part.normals[i]);
        }
        assert!(m.indices[count..].iter().all(|&i| i as usize >= count));
        assert!((m.volume / part.volume - 2.).abs() < 0.01);
    }
}

#[test]
fn refuses_incomplete_graphs() {
    for (from, to) in [
        ("#105,#106,$", "#106,#105,$"),
        ("#105,#106,$", "#105,#105,$"),
        ("#131,#133", "#121,#133"),
        ("#131,#133", "#131,#123"),
        ("#1,#100)", "#100,#1)"),
        ("#12,#102", "#11,#102"),
        ("#12,#102", "#12,#101"),
        ("#103,#8,#7", "#103,#8,#8"),
        ("#101,#102", "#101,#12"),
        (
            "#112=SHAPE_DEFINITION_REPRESENTATION(#113,#1)",
            "#112=SHAPE_DEFINITION_REPRESENTATION(#113,#100)",
        ),
        ("#132)SHAPE", "#122)SHAPE"),
        ("DATA;", "DATA;#199=MANIFOLD_SOLID_BREP('',#6);"),
        (
            "DATA;",
            "DATA;#199=NEXT_ASSEMBLY_USAGE_OCCURRENCE('3','','',#105,#106,$);",
        ),
        ("DATA;", "DATA;#199=MAPPED_ITEM(#2,#3);"),
        (
            "#104=CARTESIAN_POINT('',(0.,0.,50.))",
            "#104=CARTESIAN_POINT('',(0.,0.,1.E10))",
        ),
    ] {
        let s = fixture().replacen(from, to, 1);
        assert_ne!(s, fixture());
        assert!(parse(s.as_bytes()).is_err(), "{from}");
    }
}

#[test]
fn rejects_quantisation_distortion_before_triangles_collapse() {
    let bytes = fixture().replace("(0.,0.,50.)", "(0.,0.,1.E8)");
    assert!(parse(bytes.as_bytes()).is_err());
}

#[test]
fn converts_cross_product_mixed_units_and_rejects_excess_occurrences() {
    let context = concat!(
        "DATA;#201=(GEOMETRIC_REPRESENTATION_CONTEXT(3) ",
        "GLOBAL_UNIT_ASSIGNED_CONTEXT((#202,#5)) REPRESENTATION_CONTEXT('',''));",
        "#202=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.CENTI.,.METRE.));"
    );
    // Parent assembly #100 is in cm (10 mm) while child part #1 stays in mm (1 mm).
    // Child local origin (10,0,0) mm mapped to parent (30,0,4) cm = (300,0,40) mm and (0,0,50) cm = (0,0,500) mm.
    let mixed = fixture()
        .replace("#101,#102),#3", "#101,#102),#201")
        .replace("DATA;", context);
    let m = parse(mixed.as_bytes()).unwrap();
    assert_eq!(m.instances.len(), 2);
    assert_eq!(m.instances[0][..4], m.instances[1][..4]);
    let [first, second] = m.instances[..] else {
        unreachable!()
    };
    // Occurrence 1: src #12 (0,0,10) mm -> dst #101 (300,0,40) mm with R(x->z, y->-y, z->x):
    // o = (300,0,40) - R*(0,0,10) = (300,0,40) - (10,0,0) = (290,0,40) mm.
    assert!((first[13] - 290.).abs() < 1e-3);
    assert!(first[14].abs() < 1e-3);
    assert!((first[15] - 40.).abs() < 1e-3);
    // Occurrence 2: src #12 (0,0,10) mm -> dst #102 (0,0,500) mm with identity rotation -> (0, 0, 490) mm.
    assert!(second[13].abs() < 1e-3);
    assert!(second[14].abs() < 1e-3);
    assert!((second[15] - 490.).abs() < 1e-3);
    // Child prototype volume remains 40*PI mm^3 (1x mm scale).
    assert!((m.volume / (40. * std::f64::consts::PI) - 1.).abs() < 0.01);

    let extras = (300..555)
        .map(|i| format!("#{i}=NEXT_ASSEMBLY_USAGE_OCCURRENCE('3','','',#105,#106,$);"))
        .collect::<String>();
    assert_eq!(
        parse(
            fixture()
                .replace("DATA;", &format!("DATA;{extras}"))
                .as_bytes()
        )
        .err(),
        Some(ov_step_preview::Error::Limit)
    );
}

fn repeated(extra_count: usize) -> String {
    let mut extra = String::new();
    let mut frames = String::new();
    for i in 0..extra_count {
        let n = 300 + i * 10;
        let [a, b, c, d, e, f] = [n, n + 1, n + 2, n + 3, n + 4, n + 5];
        frames.push_str(&format!(",#{a}"));
        extra.push_str(&format!(
            "
#{a}=AXIS2_PLACEMENT_3D('',#104,#7,#8);
#{b}=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#{c},#{e});
#{c}=(REPRESENTATION_RELATIONSHIP('','',#1,#100)
REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#{d})SHAPE_REPRESENTATION_RELATIONSHIP());
#{d}=ITEM_DEFINED_TRANSFORMATION('','',#12,#{a});
#{e}=PRODUCT_DEFINITION_SHAPE('','',#{f});
#{f}=NEXT_ASSEMBLY_USAGE_OCCURRENCE('extra','','',#105,#106,$);
"
        ));
    }
    fixture()
        .replace("#101,#102),", &format!("#101,#102{frames}),"))
        .replace("DATA;", &format!("DATA;{extra}"))
}

#[test]
fn triangle_limit_counts_every_copy() {
    let input = repeated(40);
    let m = parse(input.as_bytes()).unwrap();
    assert_eq!(m.faces, 42 * 3);
    let metres = input.replace(".MILLI.", "$");
    assert_eq!(
        parse(metres.as_bytes()).err(),
        Some(ov_step_preview::Error::Limit)
    );
}

#[test]
fn repeated_cylinders_keep_all_instances_when_fine_sampling_exceeds_the_budget() {
    let make = |extra| {
        repeated(extra)
            .replace("#11,2.", "#11,92.")
            .replace("#12,2.", "#12,92.")
            .replace("(2.,0.,", "(92.,0.,")
    };
    let fine = parse(make(0).as_bytes()).unwrap();
    assert!(fine.indices.len() * 60 > 300_000);
    let m = parse(make(118).as_bytes()).unwrap();
    assert_eq!(m.faces, 360);
    assert_eq!(m.indices.len(), 120 * (4 * 135 - 4) * 3);
    assert!((m.volume / (120. * 92. * 92. * 10. * std::f64::consts::PI) - 1.).abs() < 0.001);
    assert_eq!(
        parse(make(198).as_bytes()).err(),
        Some(ov_step_preview::Error::Limit)
    );
}

#[test]
fn flat_occurrence_overrides_are_baked_only_into_the_target_body() {
    let styles = include_str!("nested.step")
        .split_once("#230=")
        .unwrap()
        .1
        .split_once("ENDSEC;")
        .unwrap()
        .0
        .replace("#207,#230,(#121)", "#1,#230,(#121)");
    let step = fixture().replace(
        "ENDSEC;\nEND-ISO",
        &format!("#230={styles}ENDSEC;\nEND-ISO"),
    );
    let mesh = parse(step.as_bytes()).unwrap();
    let half = mesh.positions.len() / 2;
    assert_eq!(mesh.colours.len(), 2 * half);
    assert!(mesh.colours[..half].iter().all(|c| *c == [1., 0., 0.]));
    assert!(mesh.colours[half..].contains(&[0., 1., 0.]));
    // Single-face occurrence override succeeds by baking the overridden occurrence
    // and recolouring only the targeted face (#21, originally red -> green) on instance 0.
    let face_override = step.replace("(#239),#1,#230,(#121)", "(#231),#1,#238,(#121)");
    let face_mesh = parse(face_override.as_bytes()).unwrap();
    assert_eq!(face_mesh.instances.len(), 2);
    let inst0_v0 = face_mesh.instances[0][0] as usize;
    let inst0_n = face_mesh.instances[0][1] as usize;
    let inst1_v0 = face_mesh.instances[1][0] as usize;
    let inst1_n = face_mesh.instances[1][1] as usize;
    assert_ne!(inst0_v0, inst1_v0);
    assert!(face_mesh.colours[inst0_v0..inst0_v0 + inst0_n]
        .iter()
        .all(|c| *c == [0., 1., 0.]));
    assert!(face_mesh.colours[inst1_v0..inst1_v0 + inst1_n].contains(&[1., 0., 0.]));
    assert!(face_mesh.colours[inst1_v0..inst1_v0 + inst1_n].contains(&[0., 1., 0.]));
}
