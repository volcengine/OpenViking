use ov_step_preview::{parse, Error};
const CYLINDER: &str = include_str!("cylinder.step");

#[test]
fn separate_data_sections_keep_global_references_and_validate_the_declared_schema() {
    let file = CYLINDER
        .replace(
            "AUTOMOTIVE_DESIGN",
            "AUTOMOTIVE_DESIGN { 1 2 10303 214 1 1 1 }",
        )
        .replace("DATA;", "DATA('root',('automotive_design'));")
        .replace(
            "#6=CLOSED",
            "ENDSEC;DATA('geometry',('AUTOMOTIVE_DESIGN'));#6=CLOSED",
        );
    assert_eq!(parse(file.as_bytes()).unwrap().faces, 3);
    assert!(parse(
        file.replace("geometry',('AUTOMOTIVE_DESIGN", "geometry',('WRONG")
            .as_bytes()
    )
    .is_err());
    assert!(parse(file.replace("#6=CLOSED", "#1=A();#6=CLOSED").as_bytes()).is_err());
    assert!(parse(
        CYLINDER
            .replace(
                "AUTOMOTIVE_DESIGN",
                "AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF"
            )
            .as_bytes()
    )
    .is_ok());
}

#[test]
fn conversion_units_follow_declared_factors_and_dimensions() {
    let file = CYLINDER
        .replace(
            "#4=(LENGTH_UNIT()",
            "#4=(CONVERSION_BASED_UNIT('inch',#61)LENGTH_UNIT()NAMED_UNIT(*));#60=(LENGTH_UNIT()",
        )
        .replace(
            "DATA;",
            "DATA;#61=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(25.4),#60);",
        );
    let radius = |s: &str| {
        parse(s.as_bytes())
            .unwrap()
            .positions
            .iter()
            .map(|p| p[0].abs())
            .fold(0., f32::max)
    };
    assert!((radius(&file) - 50.8).abs() < 0.001);
    let foot=file.replace("#4=(CONVERSION", "#4=(CONVERSION_BASED_UNIT('foot',#63)LENGTH_UNIT()NAMED_UNIT(*));#63=MEASURE_WITH_UNIT(LENGTH_MEASURE(12.),#62);#62=(CONVERSION");
    assert!((radius(&foot) - 609.6).abs() < 0.001);
    for bad in [
        file.replace("25.4", "0."),
        file.replace("25.4", "-1."),
        file.replace("25.4),#60", "25.4),#4"),
        file.replace("25.4),#60", "25.4),#5"),
        file.replace("LENGTH_MEASURE(25.4)", "PLANE_ANGLE_MEASURE(25.4)"),
    ] {
        assert!(parse(bad.as_bytes()).is_err());
    }
}

#[test]
fn byte_order_marks_and_encoded_colour_names_do_not_change_the_fill() {
    let file = CYLINDER.replace(
        "DATA;",
        r"DATA;
    #60=STYLED_ITEM('',(#61),#2);
    #61=PRESENTATION_STYLE_ASSIGNMENT((#62));
    #62=SURFACE_STYLE_USAGE(.BOTH.,#63);
    #63=SURFACE_SIDE_STYLE('',(#64));
    #64=SURFACE_STYLE_FILL_AREA(#65);
    #65=FILL_AREA_STYLE('',(#66));
    #66=FILL_AREA_STYLE_COLOUR('',#67);
    #67=DRAUGHTING_PRE_DEFINED_COLOUR('\X2\0072\X0\\X4\00000065\X0\\X\64');",
    );
    let utf16 = |be: bool| {
        std::iter::once(0xfeff)
            .chain(file.encode_utf16())
            .flat_map(|c| if be { c.to_be_bytes() } else { c.to_le_bytes() })
            .collect::<Vec<_>>()
    };
    for data in [
        [&[0xef, 0xbb, 0xbf][..], file.as_bytes()].concat(),
        utf16(true),
        utf16(false),
    ] {
        assert_eq!(parse(&data).unwrap().colours[0], [1., 0., 0.]);
    }
    let mut odd = utf16(false);
    odd.pop();
    assert!(parse(&odd).is_err());
}

#[test]
fn only_annotation_exclusive_coordinate_arrays_may_use_large_record_ranges() {
    let points = "(0.,0.,0.),".repeat(25000);
    let annotation = format!(
        "#60=COORDINATES_LIST('',25001,({points}(1.,2.,3.)));
    #61=COMPLEX_TRIANGULATED_SURFACE_SET('',#60,25001,(),(),(),((1,2,3)));
    #62=TESSELLATED_GEOMETRIC_SET('',(#61));
    #63=TESSELLATED_ANNOTATION_OCCURRENCE('',(),#62);"
    );
    let file = CYLINDER.replace("DATA;", &format!("DATA;{annotation}"));
    assert_eq!(parse(file.as_bytes()).unwrap().faces, 3);
    for extra in ["#70=BAD(#60);", "#70=BAD(#61);", "#70=BAD(#62);"] {
        assert_eq!(
            parse(file.replace("DATA;", &format!("DATA;{extra}")).as_bytes()).err(),
            Some(Error::Limit)
        );
    }
    assert_eq!(
        parse(
            file.replace("COORDINATES_LIST", "SOME_OTHER_ARRAY")
                .as_bytes()
        )
        .err(),
        Some(Error::Limit)
    );
}
