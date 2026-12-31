//! Resolve product geometry independently from dimension and annotation SDRs.
use crate::{part21::*, shell, Error::*, Mesh, Result};
use std::collections::{BTreeMap, BTreeSet};
const SHAPE: &str = "SHAPE_REPRESENTATION";
const LINK: &str = "SHAPE_REPRESENTATION_RELATIONSHIP";
const BREP: &str = "ADVANCED_BREP_SHAPE_REPRESENTATION";
const SURFACES: &str = "MANIFOLD_SURFACE_SHAPE_REPRESENTATION";
const CSG_REP: &str = "CSG_SHAPE_REPRESENTATION";

pub fn has_geometry_mapped_item(f: &File) -> Result<bool> {
    if f.ids("MAPPED_ITEM").next().is_none() {
        return Ok(false);
    }
    for rep_kind in [SHAPE, BREP, SURFACES, CSG_REP] {
        for rep in f.ids(rep_kind) {
            for item in refs(f.args(rep, rep_kind, 3)?[1])? {
                if f.kind(item)? == "MAPPED_ITEM" {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

pub fn standalone(f: &File) -> Result<Option<Mesh>> {
    if f.ids("NEXT_ASSEMBLY_USAGE_OCCURRENCE").next().is_some()
        || f.ids("SHAPE_DEFINITION_REPRESENTATION").next().is_none()
        || has_geometry_mapped_item(f)?
        || f.ids("CARTESIAN_TRANSFORMATION_OPERATOR_3D")
            .next()
            .is_some()
        || (f.ids(SHAPE).next().is_none()
            && f.ids("ADVANCED_BREP_SHAPE_REPRESENTATION").count() == 1
            && f.ids("MAPPED_ITEM").next().is_none()
            && f.ids("SHAPE_DEFINITION_REPRESENTATION").count() == 1
            && f.ids("VERTEX_LOOP").next().is_none()
            && f.ids("MANIFOLD_SOLID_BREP").count() == 1
            && f.ids("FACE_BASED_SURFACE_MODEL").next().is_none()
            && f.ids("CSG_SOLID").next().is_none())
    {
        return Ok(None);
    }
    standalone_forced(f).map(Some)
}

pub fn standalone_forced(f: &File) -> Result<Mesh> {
    for (k, body) in f.entities() {
        let name = body.split_once('(').ok_or(Invalid)?.0;
        if name == "TESSELLATED_SHAPE_REPRESENTATION"
            && crate::tessellated::is_auxiliary_coord_tess_rep(f, k)?
        {
            continue;
        }
        if (name.ends_with("_SOLID") && name != "CSG_SOLID")
            || name.ends_with("_SOLID_MODEL")
            || name.ends_with("_ASSEMBLY_USAGE")
            || matches!(
                name,
                "SOLID_MODEL"
                    | "FACETED_BREP"
                    | "ITEM_DEFINED_TRANSFORMATION"
                    | "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION"
                    | "CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM"
                    | "EXTERNALLY_DEFINED_ITEM"
                    | "TESSELLATED_SHAPE_REPRESENTATION"
                    | "BOOLEAN_RESULT"
            )
            || body.contains("REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(")
        {
            return Err(Unsupported);
        }
    }
    let mut graph = BTreeMap::<Id, Vec<Id>>::new();
    for (n, k) in f.ids(LINK).enumerate() {
        if n >= 2048 {
            return Err(Limit);
        }
        let a = f.args(k, LINK, 4)?;
        let (l, r) = (id(a[2])?, id(a[3])?);
        if l == r {
            return Err(Invalid);
        }
        graph.entry(l).or_default().push(r);
        graph.entry(r).or_default().push(l);
    }
    let mut stack = vec![];
    for k in f.ids("SHAPE_DEFINITION_REPRESENTATION") {
        let a = f.args(k, "SHAPE_DEFINITION_REPRESENTATION", 2)?;
        let p = id(a[0])?;
        if f.kind(p)? == "PRODUCT_DEFINITION_SHAPE"
            && f.kind(id(f.args(p, "PRODUCT_DEFINITION_SHAPE", 3)?[2])?)? == "PRODUCT_DEFINITION"
        {
            stack.push(id(a[1])?);
        }
    }
    let mut seen = BTreeSet::new();
    let mut parts = BTreeSet::new();
    let mut units = None;
    while let Some(k) = stack.pop() {
        if !seen.insert(k) {
            continue;
        }
        if seen.len() > 2048 {
            return Err(Limit);
        }
        if let Some(more) = graph.get(&k) {
            stack.extend(more)
        }
        let kind = f.kind(k)?;
        match kind {
            SHAPE | BREP | SURFACES | CSG_REP => {}
            "TESSELLATED_SHAPE_REPRESENTATION"
                if crate::tessellated::is_auxiliary_coord_tess_rep(f, k)? =>
            {
                continue;
            }
            "GEOMETRICALLY_BOUNDED_WIREFRAME_SHAPE_REPRESENTATION"
            | "GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION"
            | "GEOMETRICALLY_BOUNDED_2D_WIREFRAME_REPRESENTATION" => continue,
            _ => return Err(Unsupported),
        }
        let a = f.args(k, kind, 3)?;
        let ctx = id(a[2])?;
        let measure = (f.scale(ctx)?, f.angle_scale(ctx)?);
        if units.replace(measure).is_some_and(|u| u != measure) {
            return Err(Unsupported);
        }
        for item in refs(a[1])? {
            match f.kind(item)? {
                "AXIS2_PLACEMENT_3D"
                | "GEOMETRIC_CURVE_SET"
                | "COMPOSITE_TEXT"
                | "TEXT_LITERAL" => {}
                "MANIFOLD_SOLID_BREP"
                | "BREP_WITH_VOIDS"
                | "SHELL_BASED_SURFACE_MODEL"
                | "FACE_BASED_SURFACE_MODEL"
                | "CSG_SOLID"
                    if parts.insert(item) => {}
                _ => return Err(Unsupported),
            }
        }
    }
    if parts.is_empty()
        || f.ids(BREP).any(|k| !seen.contains(&k))
        || f.ids(SURFACES).any(|k| !seen.contains(&k))
        || f.ids(CSG_REP).any(|k| !seen.contains(&k))
    {
        return Err(Incomplete);
    }
    if parts.len() > 512 || f.ids("ADVANCED_FACE").count() > 16384 {
        return Err(Limit);
    }
    let (scale, angle) = units.ok_or(Incomplete)?;
    let mut mesh = Mesh::default();
    for (part, [v, n, i, m]) in shell::build(f, parts, scale, angle, &mut mesh)? {
        let mut row = [0.; 20];
        row[..4].copy_from_slice(&[v as f32, n as f32, i as f32, m as f32]);
        row[4] = 1.;
        row[8] = 1.;
        row[12] = 1.;
        mesh.instances.push(row);
        let surface = matches!(
            f.kind(part)?,
            "SHELL_BASED_SURFACE_MODEL" | "FACE_BASED_SURFACE_MODEL"
        );
        mesh.record_body(part, i, m, surface);
    }
    Ok(mesh)
}
