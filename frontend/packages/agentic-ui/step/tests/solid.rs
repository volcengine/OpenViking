use ov_step_preview::{parse, Error};

// Analytic cylinder, r = 2 mm, h = 10 mm. Both trims reuse their cap
// circles. Component ordering intentionally includes forward references.
const SOLID: &str = include_str!("cylinder.step");

#[test]
fn cylinder_closes_and_scales_by_volume() {
    let m = parse(SOLID.as_bytes()).unwrap();
    assert_eq!(m.faces, 3);
    let exact = 40. * std::f64::consts::PI;
    assert!((m.volume / exact - 1.).abs() < 0.002);
    assert_eq!(m.positions.len(), m.normals.len());
    assert!(m.indices.iter().all(|&i| (i as usize) < m.positions.len()));
    let cm = parse(SOLID.replace(".MILLI.", ".CENTI.").as_bytes()).unwrap();
    assert!((cm.volume / exact / 1000. - 1.).abs() < 0.002);
}

fn cylinder(radius: &str) -> String {
    SOLID
        .replace("#11,2.", &format!("#11,{radius}"))
        .replace("#12,2.", &format!("#12,{radius}"))
        .replace("(2.,0.,", &format!("({radius},0.,"))
}

#[test]
fn circular_wall_chords_follow_the_physical_deflection_target() {
    // A cap's triangulation can contain diameters. Only measure the wall,
    // including its diagonals and the closing segment across the seam.
    for step in [
        cylinder("92."),
        cylinder("9.2").replace(".MILLI.", ".CENTI."),
    ] {
        let mesh = parse(step.as_bytes()).unwrap();
        let mut max_error = 0_f64;
        let mut walls = 0;
        for tri in mesh.indices.as_chunks::<3>().0 {
            if mesh.normals[tri[0] as usize][2].abs() > 0.5 {
                continue;
            }
            walls += 1;
            for j in 0..3 {
                let a = mesh.positions[tri[j] as usize];
                let b = mesh.positions[tri[(j + 1) % 3] as usize];
                let mid = |k: usize| (f64::from(a[k]) + f64::from(b[k])) * 0.5;
                max_error = max_error.max((mid(0).hypot(mid(1)) - 92.).abs());
            }
        }
        assert!(walls > 0);
        assert!(max_error <= 0.01001, "wall deflection {max_error} mm");
    }
}

#[test]
fn large_circles_preserve_the_previous_segment_limit() {
    // At 3 m radius the finer target alone would exceed 1024 segments.
    let mesh = parse(cylinder("3000.").as_bytes()).unwrap();
    assert!(mesh.indices.len() / 3 <= 4 * 1024);
    assert_eq!(
        parse(cylinder("7000.").as_bytes()).err(),
        Some(Error::Limit)
    );
}

#[test]
fn reject_incomplete_or_ambiguous_boundaries() {
    for (old, new) in [
        ("#21,#22,#23", "#21,#22"),
        ("#21,#22,#23", "#21,#21,#23"),
        ("#35,.T.", "#35,.X."),
        ("#34,.F.", "#34,.T."),
        ("#30,.F.", "#30,.T."),
        ("#19,(#45", "#999,(#45"),
        ("#15,#43", "#13,#43"),
        ("#28,.T.", "#28,.F."),
        ("#14,.T.", "#14,.F."),
        ("(2.,0.,10.)", "(2.,0.,11.)"),
        ("#11,2.", "#11,NaN"),
        ("END-ISO-10303-21;", ""),
    ] {
        let body = SOLID.replacen(old, new, 1);
        assert_ne!(body, SOLID);
        assert!(parse(body.as_bytes()).is_err(), "{old}");
    }
}
#[test]
fn refuse_an_extra_body_and_assemblies() {
    for record in [
        "CSG_SOLID('',#2)",
        "NEXT_ASSEMBLY_USAGE_OCCURRENCE('','','',#2,#2,$)",
        "SHAPE_REPRESENTATION('',(#2),#3)",
        "MANIFOLD_SOLID_BREP('',#6)",
    ] {
        let body = SOLID.replace("DATA;", &format!("DATA;#60={record};"));
        assert_eq!(parse(body.as_bytes()).err(), Some(Error::Unsupported));
    }
}
#[test]
fn limit_input_and_nesting() {
    assert_eq!(
        parse(&vec![0; 24 * 1024 * 1024 + 1]).err(),
        Some(Error::Limit)
    );
    assert!(parse(
        SOLID
            .replace("DATA;", &format!("DATA;#60=X{};", "(".repeat(68)))
            .as_bytes()
    )
    .is_err());
}

#[test]
fn seam_requires_distinct_periodic_images() {
    let broken = SOLID.replace("6.283185307179586", "0.");
    assert!(parse(broken.as_bytes()).is_err());
}

#[test]
fn face_fill_becomes_linear_vertex_colour() {
    let solid = SOLID.replace(
        "ENDSEC;\nEND-ISO",
        "
#101=STYLED_ITEM('',(#102),#21);
#102=PRESENTATION_STYLE_ASSIGNMENT((#103));
#103=SURFACE_STYLE_USAGE(.BOTH.,#104);
#104=SURFACE_SIDE_STYLE('',(#105));
#105=SURFACE_STYLE_FILL_AREA(#106);
#106=FILL_AREA_STYLE('',(#107));
#107=FILL_AREA_STYLE_COLOUR('',#108);
#108=COLOUR_RGB('',0.5,0.02,1.);
ENDSEC;
END-ISO",
    );
    let mesh = parse(solid.as_bytes()).unwrap();
    assert_eq!(mesh.positions.len(), mesh.colours.len());
    let [r, g, b] = mesh.colours[0];
    assert!((r - 0.21404114).abs() < 1e-6 && (g - 0.00154799).abs() < 1e-6 && b == 1.);
    assert!(parse(solid.replace("0.5,0.02", "1.5,0.02").as_bytes()).is_err());
}

#[test]
fn uses_solid_colour_when_the_face_has_no_style() {
    let coloured = SOLID.replace(
        "DATA;",
        "DATA;
#101=STYLED_ITEM('',(#102),#2);
#102=PRESENTATION_STYLE_ASSIGNMENT((#103));
#103=SURFACE_STYLE_USAGE(.BOTH.,#104);
#104=SURFACE_SIDE_STYLE('',(#105));
#105=SURFACE_STYLE_FILL_AREA(#106);
#106=FILL_AREA_STYLE('',(#107));
#107=FILL_AREA_STYLE_COLOUR('',#108);
#108=COLOUR_RGB('',0.,1.,1.);",
    );
    let part = parse(coloured.as_bytes()).unwrap();
    assert_eq!(part.colours.len(), part.positions.len());
    assert!(part.colours.iter().all(|c| *c == [0., 1., 1.]));
}
