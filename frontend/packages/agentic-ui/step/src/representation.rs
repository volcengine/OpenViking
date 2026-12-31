//! Resolve product geometry independently from dimension and annotation SDRs.
use crate::{part21::*, shell, Error::*, Mesh, Result};
use std::collections::{BTreeMap, BTreeSet};

const SHAPE: &str = "SHAPE_REPRESENTATION";
const LINK: &str = "SHAPE_REPRESENTATION_RELATIONSHIP";
const BREP: &str = "ADVANCED_BREP_SHAPE_REPRESENTATION";
const SURFACES: &str = "MANIFOLD_SURFACE_SHAPE_REPRESENTATION";
const CSG_REP: &str = "CSG_SHAPE_REPRESENTATION";
const SWEPT_REP: &str = "CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION";
pub const GBSR: &str = "GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION";

pub fn is_bounded_surface_item(f: &File, k: Id) -> Result<bool> {
    match f.kind(k)? {
        "CURVE_BOUNDED_SURFACE" | "RECTANGULAR_TRIMMED_SURFACE" => Ok(true),
        "OFFSET_SURFACE" => {
            let a = f.args(k, "OFFSET_SURFACE", 4)?;
            Ok(f.kind(id(a[1])?)? == "RECTANGULAR_TRIMMED_SURFACE")
        }
        _ => Ok(false),
    }
}

fn is_ignorable_gbsr_element(kind: &str) -> bool {
    matches!(
        kind,
        "CARTESIAN_POINT"
            | "POINT_ON_CURVE"
            | "POINT_ON_SURFACE"
            | "PLACEMENT"
            | "AXIS1_PLACEMENT"
            | "AXIS2_PLACEMENT_3D"
            | "DIRECTION"
            | "LINE"
            | "CIRCLE"
            | "ELLIPSE"
            | "PARABOLA"
            | "HYPERBOLA"
            | "POLYLINE"
            | "TRIMMED_CURVE"
            | "COMPOSITE_CURVE"
            | "COMPOSITE_CURVE_ON_SURFACE"
            | "BOUNDARY_CURVE"
            | "OUTER_BOUNDARY_CURVE"
            | "SURFACE_CURVE"
            | "SEAM_CURVE"
            | "INTERSECTION_CURVE"
            | "OFFSET_CURVE_3D"
            | "B_SPLINE_CURVE_WITH_KNOTS"
            | "QUASI_UNIFORM_CURVE"
            | "UNIFORM_CURVE"
            | "BEZIER_CURVE"
            | "GEOMETRIC_CURVE_SET"
            | "COMPOSITE_TEXT"
            | "TEXT_LITERAL"
            | "COMPOSITE_TEXT_WITH_EXTENT"
            | "LEADER_DIRECTED_CALLOUT"
            | "TEXT_LITERAL_WITH_EXTENT"
    )
}

/// Extract renderable bounded surfaces inside a `GEOMETRIC_SET`, ignoring
/// auxiliary points/curves/frames while rejecting unsupported surface types.
pub fn geometric_set_surfaces(f: &File, gs_id: Id) -> Result<Vec<Id>> {
    let mut out = Vec::new();
    let mut seen_surfaces = BTreeSet::new();
    let mut stack = vec![(gs_id, 0u8)];
    let mut visited = BTreeSet::new();
    while let Some((cur, depth)) = stack.pop() {
        if depth > 4 {
            return Err(Unsupported);
        }
        if !visited.insert(cur) {
            return Err(Invalid);
        }
        let a = f.args(cur, "GEOMETRIC_SET", 2)?;
        for elem in refs(a[1])? {
            let ek = f.kind(elem)?;
            if ek == "GEOMETRIC_SET" {
                stack.push((elem, depth + 1));
            } else if is_bounded_surface_item(f, elem)? {
                if seen_surfaces.insert(elem) {
                    if out.len() >= 512 {
                        return Err(Limit);
                    }
                    out.push(elem);
                }
            } else if is_ignorable_gbsr_element(ek)
                || (ek.is_empty() && f.raw(elem)?.contains("B_SPLINE_CURVE("))
            {
                // Ignore pure sketch curves and reference points.
            } else {
                return Err(Unsupported);
            }
        }
    }
    Ok(out)
}

pub struct GbsrContent {
    pub parts: Vec<Id>,
    pub mapped_items: Vec<Id>,
    pub axes: BTreeSet<Id>,
}

/// Inspect a `GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION`.
/// Pure sketch/point GBSRs (such as NIST auxiliary sketch sets) yield empty
/// `parts` and `mapped_items` so callers skip them without affecting existing models.
pub fn gbsr_content(f: &File, rep_id: Id) -> Result<GbsrContent> {
    let shape = f.args(rep_id, GBSR, 3)?;
    let mut parts = Vec::new();
    let mut mapped_items = Vec::new();
    let mut axes = BTreeSet::new();
    for item in refs(shape[1])? {
        let kind = f.kind(item)?;
        if kind == "AXIS2_PLACEMENT_3D" || f.is_transform_operator_3d(item)? {
            if !axes.insert(item) {
                return Err(Unsupported);
            }
        } else if kind == "MAPPED_ITEM" {
            if mapped_items.contains(&item) {
                return Err(Invalid);
            }
            mapped_items.push(item);
        } else if kind == "GEOMETRIC_SET" {
            let surfs = geometric_set_surfaces(f, item)?;
            if !surfs.is_empty() {
                parts.push(item);
            }
        } else if is_bounded_surface_item(f, item)? {
            parts.push(item);
        } else if is_ignorable_gbsr_element(kind)
            || (kind.is_empty() && f.raw(item)?.contains("B_SPLINE_CURVE("))
        {
            // Ignore pure sketch/point auxiliary items.
        } else {
            return Err(Unsupported);
        }
    }
    Ok(GbsrContent {
        parts,
        mapped_items,
        axes,
    })
}

pub fn gbsr_is_auxiliary(f: &File, rep_id: Id) -> Result<bool> {
    let c = gbsr_content(f, rep_id)?;
    Ok(c.parts.is_empty() && c.mapped_items.is_empty())
}

pub fn has_non_auxiliary_gbsr(f: &File) -> Result<bool> {
    for rep in f.ids(GBSR) {
        if !gbsr_is_auxiliary(f, rep)? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn is_surface_only_part(f: &File, part_id: Id) -> Result<bool> {
    Ok(matches!(
        f.kind(part_id)?,
        "SHELL_BASED_SURFACE_MODEL"
            | "FACE_BASED_SURFACE_MODEL"
            | "GEOMETRIC_SET"
            | "CURVE_BOUNDED_SURFACE"
            | "RECTANGULAR_TRIMMED_SURFACE"
            | "OFFSET_SURFACE"
    ))
}

pub fn has_geometry_mapped_item(f: &File) -> Result<bool> {
    if f.ids("MAPPED_ITEM").next().is_none() {
        return Ok(false);
    }
    for rep_kind in [SHAPE, BREP, SURFACES, CSG_REP, SWEPT_REP, GBSR] {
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
        || f.has_transform_operator_3d()?
        || (f.ids(SHAPE).next().is_none()
            && f.ids("ADVANCED_BREP_SHAPE_REPRESENTATION").count() == 1
            && f.ids("MAPPED_ITEM").next().is_none()
            && f.ids("SHAPE_DEFINITION_REPRESENTATION").count() == 1
            && f.ids("VERTEX_LOOP").next().is_none()
            && f.ids("MANIFOLD_SOLID_BREP").count() == 1
            && f.ids("FACE_BASED_SURFACE_MODEL").next().is_none()
            && f.ids("CSG_SOLID").next().is_none()
            && f.ids("EXTRUDED_AREA_SOLID").next().is_none()
            && f.ids("REVOLVED_AREA_SOLID").next().is_none()
            && f.ids("EXTRUDED_FACE_SOLID").next().is_none()
            && f.ids("REVOLVED_FACE_SOLID").next().is_none()
            && f.ids(SWEPT_REP).next().is_none()
            && !has_non_auxiliary_gbsr(f)?)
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
        if (name.ends_with("_SOLID")
            && !matches!(
                name,
                "CSG_SOLID"
                    | "EXTRUDED_AREA_SOLID"
                    | "REVOLVED_AREA_SOLID"
                    | "EXTRUDED_FACE_SOLID"
                    | "REVOLVED_FACE_SOLID"
            ))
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
            SHAPE | BREP | SURFACES | CSG_REP | SWEPT_REP => {}
            GBSR => {
                let c = gbsr_content(f, k)?;
                if c.parts.is_empty() && c.mapped_items.is_empty() {
                    continue;
                }
                let a = f.args(k, GBSR, 3)?;
                let ctx = id(a[2])?;
                let measure = (f.scale(ctx)?, f.angle_scale(ctx)?);
                if units.replace(measure).is_some_and(|u| u != measure) {
                    return Err(Unsupported);
                }
                for item in c.parts {
                    if !parts.insert(item) {
                        return Err(Unsupported);
                    }
                }
                continue;
            }
            "TESSELLATED_SHAPE_REPRESENTATION"
                if crate::tessellated::is_auxiliary_coord_tess_rep(f, k)? =>
            {
                continue;
            }
            "GEOMETRICALLY_BOUNDED_WIREFRAME_SHAPE_REPRESENTATION"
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
                | "EXTRUDED_AREA_SOLID"
                | "REVOLVED_AREA_SOLID"
                | "EXTRUDED_FACE_SOLID"
                | "REVOLVED_FACE_SOLID"
                    if parts.insert(item) => {}
                _ => return Err(Unsupported),
            }
        }
    }
    let mut missed_gbsr = false;
    for k in f.ids(GBSR) {
        if !seen.contains(&k) && !gbsr_is_auxiliary(f, k)? {
            missed_gbsr = true;
            break;
        }
    }
    if parts.is_empty()
        || missed_gbsr
        || f.ids(BREP).any(|k| !seen.contains(&k))
        || f.ids(SURFACES).any(|k| !seen.contains(&k))
        || f.ids(CSG_REP).any(|k| !seen.contains(&k))
        || f.ids(SWEPT_REP).any(|k| !seen.contains(&k))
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
        let surface = is_surface_only_part(f, part)?;
        mesh.record_body(part, i, m, surface);
    }
    Ok(mesh)
}
