//! Faceted B-reps and explicitly selected AP242 tessellations.
//! Coordinates, normals and strip indices have separate one-based domains.
use crate::{
    assembly::{product, relation},
    geometry::*,
    part21::*,
    style::{Appearance, OccurrenceFill, OverrideTarget, OVERRIDE},
    trim::{self, Budget},
    Error::*,
    Mesh, Result, MAX_INDICES,
};
use std::collections::{BTreeMap, BTreeSet};

const TESS: &str = "TESSELLATED_SHAPE_REPRESENTATION";
const FACETED: &str = "FACETED_BREP_SHAPE_REPRESENTATION";
const SHAPE: &str = "SHAPE_REPRESENTATION";
const LINK: &str = "SHAPE_REPRESENTATION_RELATIONSHIP";
const OCC: &str = "NEXT_ASSEMBLY_USAGE_OCCURRENCE";
const CONTEXT: &str = "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION";
const ITEM: &str = "ITEM_DEFINED_TRANSFORMATION";

#[derive(Clone, Copy)]
struct Paint {
    app: Appearance,
    has_transparency: bool,
    has_materials: bool,
}

pub fn applies(file: &File) -> bool {
    let has_brep_or_csg = [
        "ADVANCED_BREP_SHAPE_REPRESENTATION",
        "MANIFOLD_SURFACE_SHAPE_REPRESENTATION",
        "CSG_SHAPE_REPRESENTATION",
        "CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION",
        "MANIFOLD_SOLID_BREP",
        "BREP_WITH_VOIDS",
        "SHELL_BASED_SURFACE_MODEL",
        "FACE_BASED_SURFACE_MODEL",
        "CSG_SOLID",
        "EXTRUDED_AREA_SOLID",
        "REVOLVED_AREA_SOLID",
        "EXTRUDED_FACE_SOLID",
        "REVOLVED_FACE_SOLID",
    ]
    .iter()
    .any(|name| file.ids(name).next().is_some())
        || crate::representation::has_non_auxiliary_gbsr(file).unwrap_or(false);

    if file.ids("FACETED_BREP").next().is_some() || file.ids(FACETED).next().is_some() {
        return true;
    }
    if has_brep_or_csg {
        return false;
    }
    let has_non_aux_tess_rep = file
        .ids(TESS)
        .any(|k| !is_auxiliary_coord_tess_rep(file, k).unwrap_or(false));
    if has_non_aux_tess_rep || file.ids("TESSELLATED_SOLID").next().is_some() {
        return true;
    }
    let candidates: Vec<Id> = [
        "TESSELLATED_SHELL",
        "TRIANGULATED_SURFACE_SET",
        "COMPLEX_TRIANGULATED_SURFACE_SET",
        "TRIANGULATED_FACE",
        "COMPLEX_TRIANGULATED_FACE",
    ]
    .iter()
    .flat_map(|name| file.ids(name))
    .collect();
    if candidates.is_empty() {
        return false;
    }
    match collect_auxiliary(file) {
        Ok(aux) => candidates.iter().any(|k| !aux.contains(k)),
        Err(_) => true,
    }
}

// A coordinate pool can legitimately exceed the ordinary short-entity cap.
// The Part 21 record, list and total output limits still apply.
fn fields<'a>(file: &'a File, k: Id, name: &str, n: usize) -> Result<Vec<&'a str>> {
    let body = file.raw(k)?.strip_prefix(name).ok_or(Unsupported)?;
    let args = list(body)?;
    if args.len() != n {
        return Err(Invalid);
    }
    Ok(args)
}

fn positive(s: &str) -> Result<usize> {
    s.parse::<usize>().ok().filter(|&v| v > 0).ok_or(Invalid)
}

fn triples(s: &str) -> Result<Vec<V>> {
    list(s)?
        .into_iter()
        .map(|v| {
            let [x, y, z]: [&str; 3] = list(v)?.try_into().map_err(|_| Invalid)?;
            Ok(V(number(x)?, number(y)?, number(z)?))
        })
        .collect()
}

fn indices(s: &str, n: usize) -> Result<Vec<usize>> {
    list(s)?
        .into_iter()
        .map(|x| {
            let i = positive(x)?;
            if i > n {
                return Err(Invalid);
            }
            Ok(i - 1)
        })
        .collect()
}

fn emit(
    mesh: &mut Mesh,
    points: [V; 3],
    normals: Option<[V; 3]>,
    paint: Option<Paint>,
    max_indices: usize,
) -> Result<()> {
    if mesh.indices.len() >= max_indices {
        return Err(Limit);
    }
    let [a, b, c] = points;
    let normal = (b - a).cross(c - a).unit()?;
    let normals = normals.unwrap_or([normal; 3]);
    if normal.dot(normals[0] + normals[1] + normals[2]) <= 0. {
        return Err(Incomplete);
    }
    // Open shells do not run the volume check. Reject collapse or winding
    // reversal introduced by quantisation before passing them to WebGL.
    let [a, b, c] = points.map(|p| p.position());
    let positions = [a?, b?, c?];
    let [a, b, c] = positions.map(|[x, y, z]| V(x as f64, y as f64, z as f64));
    if (b - a).cross(c - a).dot(normal) <= 1e-12 {
        return Err(Incomplete);
    }
    for (p, n) in positions.into_iter().zip(normals) {
        mesh.indices.push(mesh.positions.len() as u32);
        mesh.positions.push(p);
        mesh.normals.push(n.array());
        if let Some(pt) = paint {
            mesh.colours.push(pt.app.rgb);
            if pt.has_transparency {
                mesh.opacities.push(pt.app.opacity);
            }
            if pt.has_materials {
                mesh.materials.push([pt.app.roughness, pt.app.metalness]);
            }
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn tessellate(
    file: &File,
    k: Id,
    mesh: &mut Mesh,
    scale: f64,
    pools: &mut BTreeMap<(Id, u64), Vec<V>>,
    paint: Option<Paint>,
    budget: &mut Budget,
    max_indices: usize,
) -> Result<()> {
    let kind = file.kind(k)?;
    let (link, complex) = match kind {
        "TRIANGULATED_FACE" => (true, false),
        "COMPLEX_TRIANGULATED_FACE" => (true, true),
        "TRIANGULATED_SURFACE_SET" => (false, false),
        "COMPLEX_TRIANGULATED_SURFACE_SET" => (false, true),
        _ => return Err(Unsupported),
    };
    let index = 4 + usize::from(link);
    let a = fields(file, k, kind, index + 2 + usize::from(complex))?;
    let coord = id(a[1])?;
    let pool_key = (coord, scale.to_bits());
    if let std::collections::btree_map::Entry::Vacant(slot) = pools.entry(pool_key) {
        let args = fields(file, coord, "COORDINATES_LIST", 3)?;
        let mut pool = triples(args[2])?;
        budget.spend(pool.len() * 8)?;
        if pool.len() != positive(args[1])? {
            return Err(Invalid);
        }
        for p in &mut pool {
            *p = *p * scale
        }
        slot.insert(pool);
    }
    let points = &pools[&pool_key];
    let n = positive(a[2])?;
    let map = if matches!(a[index], "$" | "()") {
        if n > points.len() {
            return Err(Invalid);
        }
        (0..n).collect()
    } else {
        indices(a[index], points.len())?
    };
    if map.len() != n {
        return Err(Invalid);
    }
    let normals = if matches!(a[3], "$" | "()") {
        vec![]
    } else {
        triples(a[3])?
    };
    if normals.len() > 1 && normals.len() != n {
        return Err(Invalid);
    }
    let ns = normals
        .into_iter()
        .map(V::unit)
        .collect::<Result<Vec<_>>>()?;
    let mut draw = |t: [usize; 3]| -> Result<()> {
        budget.spend(1)?;
        let [i, j, k] = t.map(|x| map[x]);
        if i == j || i == k || j == k {
            // Strip stitching can repeat an index. Such windows count
            // towards strip parity but cannot form a drawable triangle.
            return if complex { Ok(()) } else { Err(Invalid) };
        }
        let normals = match ns.len() {
            0 => None,
            1 => Some([ns[0]; 3]),
            _ => Some(t.map(|x| ns[x])),
        };
        emit(
            mesh,
            [points[i], points[j], points[k]],
            normals,
            paint,
            max_indices,
        )
    };
    for (mode, &runs) in a[index + 1..].iter().enumerate() {
        if complex && runs == "()" {
            continue;
        }
        for run in list(runs)? {
            let seq = indices(run, n)?;
            if seq.len() < 3 || (!complex && seq.len() != 3) {
                return Err(Invalid);
            }
            for i in 2..seq.len() {
                draw(if mode == 1 {
                    [seq[0], seq[i - 1], seq[i]]
                } else if i % 2 == 0 {
                    [seq[i - 2], seq[i - 1], seq[i]]
                } else {
                    [seq[i - 1], seq[i - 2], seq[i]]
                })?;
            }
        }
    }
    Ok(())
}

fn facet(
    file: &File,
    k: Id,
    mesh: &mut Mesh,
    scale: f64,
    paint: Option<Paint>,
    budget: &mut Budget,
    max_indices: usize,
) -> Result<()> {
    let face = match file.kind(k)? {
        "FACE" => file.args(k, "FACE", 2)?,
        "FACE_SURFACE" => file.args(k, "FACE_SURFACE", 4)?,
        _ => return Err(Unsupported),
    };
    let bounds = refs(face[1])?;
    if bounds.len() > 64 {
        return Err(Limit);
    }
    let mut rings = vec![];
    let mut has_outer = false;
    for &bound in &bounds {
        let name = file.kind(bound)?;
        let a = file.args(bound, name, 3)?;
        let points = refs(file.args(id(a[1])?, "POLY_LOOP", 2)?[1])?;
        if points.len() < 3 {
            return Err(Invalid);
        }
        budget.spend(points.len())?;
        let mut ring = points
            .into_iter()
            .map(|p| file.vector(p, "CARTESIAN_POINT"))
            .collect::<Result<Vec<_>>>()?;
        if !flag(a[2])? {
            ring.reverse()
        }
        if name == "FACE_OUTER_BOUND" && !has_outer {
            has_outer = true;
            rings.insert(0, ring);
        } else if name == "FACE_BOUND" {
            rings.push(ring);
        } else {
            return Err(Unsupported);
        }
    }
    if !has_outer && rings.len() != 1 {
        return Err(Unsupported);
    }
    let outer = &rings[0];
    let origin = outer[0];
    let normal = outer
        .windows(2)
        .fold(V::default(), |sum, p| {
            sum + (p[0] - origin).cross(p[1] - origin)
        })
        .unit()?;
    let x = (outer[1] - origin).unit()?;
    let surface = Surface {
        form: Form::Plane,
        f: Frame {
            o: origin,
            x,
            y: normal.cross(x).unit()?,
            z: normal,
        },
    };
    if face.len() == 4 {
        let plane = file.surface(id(face[2])?)?;
        let sense = if flag(face[3])? { 1. } else { -1. };
        if !matches!(plane.form, Form::Plane)
            || plane.f.z.dot(normal) * sense < 1. - 1e-8
            || plane.f.local(origin).2.abs() * scale > 0.001
        {
            return Err(Incomplete);
        }
    }
    if rings
        .iter()
        .flatten()
        .any(|&p| surface.f.local(p).2.abs() * scale > 0.001)
    {
        return Err(Incomplete);
    }
    for triangle in trim::patch(&surface, rings, budget)? {
        emit(mesh, triangle.map(|p| p * scale), None, paint, max_indices)?
    }
    Ok(())
}

pub(crate) fn is_auxiliary_coord_tess_rep(file: &File, k: Id) -> Result<bool> {
    let args = fields(file, k, TESS, 3)?;
    let items = refs(args[1])?;
    if items.is_empty() {
        return Ok(false);
    }
    for item in items {
        if !matches!(file.kind(item)?, "COORDINATES_LIST" | "AXIS2_PLACEMENT_3D") {
            return Ok(false);
        }
    }
    Ok(true)
}

fn collect_auxiliary(file: &File) -> Result<BTreeSet<Id>> {
    let mut auxiliary = BTreeSet::new();
    let mut pending = Vec::new();
    for rep in file.ids("CONSTRUCTIVE_GEOMETRY_REPRESENTATION") {
        let args = fields(file, rep, "CONSTRUCTIVE_GEOMETRY_REPRESENTATION", 3)?;
        pending.extend(refs(args[1])?);
    }
    for ann in file.ids("TESSELLATED_ANNOTATION_OCCURRENCE") {
        let raw = file.raw(ann)?;
        for token in raw.split('#').skip(1) {
            let end = token.bytes().take_while(u8::is_ascii_digit).count();
            let target = token[..end].parse::<Id>().map_err(|_| Invalid)?;
            if matches!(
                file.kind(target)?,
                "TESSELLATED_GEOMETRIC_SET"
                    | "TESSELLATED_SHELL"
                    | "TRIANGULATED_SURFACE_SET"
                    | "COMPLEX_TRIANGULATED_SURFACE_SET"
                    | "TRIANGULATED_FACE"
                    | "COMPLEX_TRIANGULATED_FACE"
                    | ""
            ) {
                pending.push(target);
            }
        }
    }
    while let Some(k) = pending.pop() {
        if !auxiliary.insert(k) {
            continue;
        }
        match file.kind(k)? {
            "TESSELLATED_SHELL" => {
                pending.extend(refs(fields(file, k, "TESSELLATED_SHELL", 3)?[1])?);
            }
            "TESSELLATED_GEOMETRIC_SET" => {
                pending.extend(refs(fields(file, k, "TESSELLATED_GEOMETRIC_SET", 2)?[1])?);
            }
            "" => {
                let raw = file.raw(k)?;
                if raw.contains("TESSELLATED_GEOMETRIC_SET(") {
                    for token in raw.split('#').skip(1) {
                        let end = token.bytes().take_while(u8::is_ascii_digit).count();
                        let target = token[..end].parse::<Id>().map_err(|_| Invalid)?;
                        if matches!(
                            file.kind(target)?,
                            "TESSELLATED_SHELL"
                                | "TRIANGULATED_SURFACE_SET"
                                | "COMPLEX_TRIANGULATED_SURFACE_SET"
                                | "TRIANGULATED_FACE"
                                | "COMPLEX_TRIANGULATED_FACE"
                        ) {
                            pending.push(target);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Ok(auxiliary)
}

fn select(file: &File) -> Result<(Vec<Id>, f64)> {
    let faceted = file.ids("FACETED_BREP").next().is_some();
    if [
        "NEXT_ASSEMBLY_USAGE_OCCURRENCE",
        "MANIFOLD_SOLID_BREP",
        "BREP_WITH_VOIDS",
        "SHELL_BASED_SURFACE_MODEL",
        "FACE_BASED_SURFACE_MODEL",
        "CSG_SOLID",
        "EXTRUDED_AREA_SOLID",
        "REVOLVED_AREA_SOLID",
        "EXTRUDED_FACE_SOLID",
        "REVOLVED_FACE_SOLID",
        "ADVANCED_BREP_SHAPE_REPRESENTATION",
        "MANIFOLD_SURFACE_SHAPE_REPRESENTATION",
        "CSG_SHAPE_REPRESENTATION",
        "CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION",
        "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION",
        "ITEM_DEFINED_TRANSFORMATION",
    ]
    .iter()
    .any(|name| file.ids(name).next().is_some())
        || crate::representation::has_non_auxiliary_gbsr(file)?
        || file
            .entities()
            .any(|(_, body)| body.contains("REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION("))
        || (faceted && file.ids(TESS).next().is_some())
    {
        return Err(Unsupported);
    }

    let mut roots = Vec::new();
    let mut has_product_sdr = false;
    for k in file.ids("SHAPE_DEFINITION_REPRESENTATION") {
        let a = file.args(k, "SHAPE_DEFINITION_REPRESENTATION", 2)?;
        let p = id(a[0])?;
        if file.kind(p)? == "PRODUCT_DEFINITION_SHAPE"
            && file.kind(id(file.args(p, "PRODUCT_DEFINITION_SHAPE", 3)?[2])?)?
                == "PRODUCT_DEFINITION"
        {
            has_product_sdr = true;
            roots.push(id(a[1])?);
        }
    }

    let mut graph = BTreeMap::<Id, Vec<Id>>::new();
    if has_product_sdr {
        for (n, k) in file.ids("SHAPE_REPRESENTATION_RELATIONSHIP").enumerate() {
            if n >= 2048 {
                return Err(Limit);
            }
            let a = file.args(k, "SHAPE_REPRESENTATION_RELATIONSHIP", 4)?;
            let (l, r) = (id(a[2])?, id(a[3])?);
            if l == r {
                return Err(Invalid);
            }
            graph.entry(l).or_default().push(r);
            graph.entry(r).or_default().push(l);
        }
    } else {
        let dedicated = if faceted { FACETED } else { TESS };
        let rep = if file.ids(dedicated).next().is_none() {
            "SHAPE_REPRESENTATION"
        } else {
            dedicated
        };
        let mut iter = file.ids(rep);
        let root = iter.next().ok_or(Unsupported)?;
        if iter.next().is_some() {
            return Err(Unsupported);
        }
        roots.push(root);
    }

    let mut seen_reps = BTreeSet::new();
    let mut bodies = Vec::new();
    let mut found = BTreeSet::new();
    let mut covered_faces = BTreeSet::new();
    let mut scale_opt = None;
    while let Some(rep_id) = roots.pop() {
        if !seen_reps.insert(rep_id) {
            continue;
        }
        if seen_reps.len() > 2048 {
            return Err(Limit);
        }
        if let Some(more) = graph.get(&rep_id) {
            roots.extend(more);
        }
        let kind = file.kind(rep_id)?;
        match kind {
            "SHAPE_REPRESENTATION" => {}
            FACETED if faceted => {}
            TESS if !faceted => {
                if is_auxiliary_coord_tess_rep(file, rep_id)? {
                    continue;
                }
            }
            "GEOMETRICALLY_BOUNDED_WIREFRAME_SHAPE_REPRESENTATION"
            | "GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION"
            | "GEOMETRICALLY_BOUNDED_2D_WIREFRAME_REPRESENTATION" => continue,
            _ => return Err(Unsupported),
        }
        let shape = fields(file, rep_id, kind, 3)?;
        let s = file.scale(id(shape[2])?)?;
        if scale_opt.replace(s).is_some_and(|prev| prev != s) {
            return Err(Unsupported);
        }
        for item in refs(shape[1])? {
            match file.kind(item)? {
                "AXIS2_PLACEMENT_3D" => {
                    file.frame(item)?;
                    continue;
                }
                "GEOMETRIC_CURVE_SET" | "COMPOSITE_TEXT" | "TEXT_LITERAL" => continue,
                "FACETED_BREP" if faceted => {}
                "TESSELLATED_SOLID" | "TESSELLATED_SHELL" if !faceted => {
                    covered_faces.extend(refs(fields(file, item, file.kind(item)?, 3)?[1])?);
                }
                "TRIANGULATED_SURFACE_SET"
                | "COMPLEX_TRIANGULATED_SURFACE_SET"
                | "TRIANGULATED_FACE"
                | "COMPLEX_TRIANGULATED_FACE"
                    if !faceted =>
                {
                    covered_faces.insert(item);
                }
                _ => return Err(Unsupported),
            }
            if !found.insert(item) {
                return Err(Invalid);
            }
            bodies.push(item);
        }
    }
    if bodies.is_empty() {
        return Err(Incomplete);
    }
    if bodies.len() > 256 {
        return Err(Limit);
    }
    let scale = scale_opt.ok_or(Incomplete)?;
    // PMI and constructive geometry may carry independent tessellated items.
    // Only explicitly designated auxiliary or annotation geometry may be omitted.
    let auxiliary = collect_auxiliary(file)?;
    if !found.is_disjoint(&auxiliary) || !covered_faces.is_disjoint(&auxiliary) {
        return Err(Unsupported);
    }
    for name in ["FACETED_BREP", "TESSELLATED_SOLID", "TESSELLATED_SHELL"] {
        for k in file.ids(name) {
            if !found.contains(&k) && !(name == "TESSELLATED_SHELL" && auxiliary.contains(&k)) {
                return Err(Incomplete);
            }
        }
    }
    if !faceted {
        for name in [
            "TRIANGULATED_SURFACE_SET",
            "COMPLEX_TRIANGULATED_SURFACE_SET",
            "TRIANGULATED_FACE",
            "COMPLEX_TRIANGULATED_FACE",
        ] {
            for k in file.ids(name) {
                if !covered_faces.contains(&k) && !auxiliary.contains(&k) {
                    return Err(Incomplete);
                }
            }
        }
    }
    Ok((bodies, scale))
}

#[allow(clippy::too_many_arguments)]
fn mesh_body_into(
    file: &File,
    body: Id,
    scale: f64,
    colors: &BTreeMap<Id, Appearance>,
    has_transparency: bool,
    has_materials: bool,
    pools: &mut BTreeMap<(Id, u64), Vec<V>>,
    visited: &mut BTreeSet<Id>,
    budget: &mut Budget,
    max_indices: usize,
    out: &mut Mesh,
) -> Result<([usize; 4], bool)> {
    let kind = file.kind(body)?;
    let facets = kind == "FACETED_BREP";
    let open = !matches!(kind, "TESSELLATED_SOLID" | "FACETED_BREP");
    let faces = match kind {
        "FACETED_BREP" => {
            let shell = id(file.args(body, kind, 2)?[1])?;
            refs(file.args(shell, "CLOSED_SHELL", 2)?[1])?
        }
        "TESSELLATED_SHELL" | "TESSELLATED_SOLID" => refs(fields(file, body, kind, 3)?[1])?,
        _ => vec![body],
    };
    if faces.len() + visited.len() > 16384 {
        return Err(Limit);
    }
    let mut mesh = Mesh::default();
    for face in faces {
        if !visited.insert(face) {
            return Err(Invalid);
        }
        let first = mesh.positions.len();
        let start = mesh.indices.len();
        let paint = (!colors.is_empty()).then(|| Paint {
            app: colors
                .get(&face)
                .or_else(|| colors.get(&body))
                .copied()
                .unwrap_or_default(),
            has_transparency,
            has_materials,
        });
        if facets {
            facet(file, face, &mut mesh, scale, paint, budget, max_indices)?;
        } else {
            tessellate(
                file,
                face,
                &mut mesh,
                scale,
                pools,
                paint,
                budget,
                max_indices,
            )?;
        }
        if mesh.indices.len() == start {
            return Err(Incomplete);
        }
        mesh.faces += 1;
        mesh.record_face(face, first, start);
    }
    if mesh.indices.is_empty() {
        return Err(Incomplete);
    }
    let v_start = out.positions.len();
    let i_start = out.indices.len();
    if i_start + mesh.indices.len() > max_indices || v_start + mesh.positions.len() > 1_000_000 {
        return Err(Limit);
    }
    if !open {
        mesh.check()?;
    }
    let offset = v_start as u32;
    let i_len = mesh.indices.len();
    let v_len = mesh.positions.len();
    out.indices
        .extend(mesh.indices.into_iter().map(|v| v + offset));
    out.face_ranges.extend(
        mesh.face_ranges
            .into_iter()
            .map(|[k, v, i, n]| [k, v + offset, i + i_start as u32, n]),
    );
    out.positions.append(&mut mesh.positions);
    out.normals.append(&mut mesh.normals);
    out.colours.append(&mut mesh.colours);
    out.opacities.append(&mut mesh.opacities);
    out.materials.append(&mut mesh.materials);
    out.faces += mesh.faces;
    out.volume += mesh.volume;
    Ok(([v_start, v_len, i_start, i_len], open))
}

fn has_tess_assembly(file: &File) -> Result<bool> {
    if file.ids(OCC).next().is_some()
        || file.ids(CONTEXT).next().is_some()
        || file.ids(ITEM).next().is_some()
        || file.has_transform_operator_3d()?
        || file.ids(OVERRIDE).next().is_some()
        || file
            .entities()
            .any(|(_, b)| b.contains("REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION("))
    {
        return Ok(true);
    }
    if file.ids("MAPPED_ITEM").next().is_some() {
        for rk in [SHAPE, TESS, FACETED] {
            for rep in file.ids(rk) {
                for item in refs(fields(file, rep, rk, 3)?[1])? {
                    if file.kind(item)? == "MAPPED_ITEM" {
                        return Ok(true);
                    }
                }
            }
        }
    }
    Ok(false)
}

fn build_assembly(file: &File) -> Result<Mesh> {
    let faceted = file.ids("FACETED_BREP").next().is_some() || file.ids(FACETED).next().is_some();
    if [
        "MANIFOLD_SOLID_BREP",
        "BREP_WITH_VOIDS",
        "SHELL_BASED_SURFACE_MODEL",
        "FACE_BASED_SURFACE_MODEL",
        "CSG_SOLID",
        "EXTRUDED_AREA_SOLID",
        "REVOLVED_AREA_SOLID",
        "EXTRUDED_FACE_SOLID",
        "REVOLVED_FACE_SOLID",
        "ADVANCED_BREP_SHAPE_REPRESENTATION",
        "MANIFOLD_SURFACE_SHAPE_REPRESENTATION",
        "CSG_SHAPE_REPRESENTATION",
        "CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION",
    ]
    .iter()
    .any(|name| file.ids(name).next().is_some())
        || crate::representation::has_non_auxiliary_gbsr(file)?
        || (faceted && file.ids(TESS).next().is_some())
    {
        return Err(Unsupported);
    }

    let expected_rel = file.tess_assembly_forms(faceted)?;
    if file.ids(SHAPE).count() > 2048
        || file.ids("SHAPE_DEFINITION_REPRESENTATION").count() > 2048
        || file.ids(LINK).count() > 2048
    {
        return Err(Limit);
    }

    struct TNode {
        product: Option<Id>,
        scale: f64,
        angle: f64,
        axes: BTreeSet<Id>,
        parts: Vec<Id>,
        mapped_items: Vec<Id>,
        children: Vec<(Id, Transform, Vec<OccurrenceFill>)>,
    }

    let parse_node = |rep: Id,
                      pd: Option<Id>,
                      found: &mut BTreeSet<Id>,
                      covered_faces: &mut BTreeSet<Id>|
     -> Result<TNode> {
        let kind = file.kind(rep)?;
        match kind {
            SHAPE => {}
            FACETED if faceted => {}
            TESS if !faceted => {}
            _ => return Err(Unsupported),
        }
        let shape = fields(file, rep, kind, 3)?;
        let ctx = id(shape[2])?;
        let s = file.scale(ctx)?;
        let ang = file.angle_scale(ctx)?;
        let mut node = TNode {
            product: pd,
            scale: s,
            angle: ang,
            axes: BTreeSet::new(),
            parts: Vec::new(),
            mapped_items: Vec::new(),
            children: Vec::new(),
        };
        for item in refs(shape[1])? {
            let ik = file.kind(item)?;
            if ik == "AXIS2_PLACEMENT_3D" || file.is_transform_operator_3d(item)? {
                if !node.axes.insert(item) {
                    return Err(Unsupported);
                }
                continue;
            }
            match ik {
                "MAPPED_ITEM" => {
                    if node.mapped_items.contains(&item) {
                        return Err(Invalid);
                    }
                    node.mapped_items.push(item);
                }
                "GEOMETRIC_CURVE_SET" | "COMPOSITE_TEXT" | "TEXT_LITERAL" => {}
                "FACETED_BREP" if faceted => {
                    if !found.insert(item) {
                        return Err(Invalid);
                    }
                    node.parts.push(item);
                }
                "TESSELLATED_SOLID" | "TESSELLATED_SHELL" if !faceted => {
                    if !found.insert(item) {
                        return Err(Invalid);
                    }
                    covered_faces.extend(refs(fields(file, item, file.kind(item)?, 3)?[1])?);
                    node.parts.push(item);
                }
                "TRIANGULATED_SURFACE_SET"
                | "COMPLEX_TRIANGULATED_SURFACE_SET"
                | "TRIANGULATED_FACE"
                | "COMPLEX_TRIANGULATED_FACE"
                    if !faceted =>
                {
                    if !found.insert(item) {
                        return Err(Invalid);
                    }
                    covered_faces.insert(item);
                    node.parts.push(item);
                }
                _ => return Err(Unsupported),
            }
        }
        Ok(node)
    };

    let mut nodes: BTreeMap<Id, TNode> = BTreeMap::new();
    let mut products = BTreeSet::new();
    let mut linked = BTreeSet::new();
    let mut properties = BTreeMap::new();
    let mut aux_reps = BTreeSet::new();
    let mut found = BTreeSet::new();
    let mut covered_faces = BTreeSet::new();

    for sdr in file.ids("SHAPE_DEFINITION_REPRESENTATION") {
        let a = file.args(sdr, "SHAPE_DEFINITION_REPRESENTATION", 2)?;
        let rep = id(a[1])?;
        let def = id(a[0])?;
        match file.kind(def)? {
            "PROPERTY_DEFINITION" => {
                let target = id(file.args(def, "PROPERTY_DEFINITION", 3)?[2])?;
                let owner = if file.kind(target)? == "SHAPE_ASPECT" {
                    id(file.args(target, "SHAPE_ASPECT", 4)?[2])?
                } else {
                    target
                };
                let pd = id(file.args(owner, "PRODUCT_DEFINITION_SHAPE", 3)?[2])?;
                if properties.insert(rep, pd).is_some() {
                    return Err(Invalid);
                }
                continue;
            }
            "SHAPE_ASPECT" => {
                aux_reps.insert(rep);
                continue;
            }
            "PRODUCT_DEFINITION_SHAPE" => {}
            _ => return Err(Unsupported),
        }
        let pd = product(file, a[0])?;
        if file.kind(pd)? != "PRODUCT_DEFINITION" {
            aux_reps.insert(rep);
            continue;
        }
        file.args(pd, "PRODUCT_DEFINITION", 4)?;
        let rk = file.kind(rep)?;
        if (rk == TESS && is_auxiliary_coord_tess_rep(file, rep)?)
            || (rk == crate::representation::GBSR
                && crate::representation::gbsr_is_auxiliary(file, rep)?)
        {
            aux_reps.insert(rep);
            continue;
        }
        if !products.insert(pd) || nodes.contains_key(&rep) {
            return Err(Unsupported);
        }
        if matches!(file.kind(rep)?, TESS | FACETED) {
            linked.insert(rep);
        }
        let node = parse_node(rep, Some(pd), &mut found, &mut covered_faces)?;
        nodes.insert(rep, node);
    }

    let mut all_mapped_targets = BTreeSet::new();
    for mi in file.ids("MAPPED_ITEM") {
        let a = file.args(mi, "MAPPED_ITEM", 3)?;
        let map = file.args(id(a[1])?, "REPRESENTATION_MAP", 2)?;
        all_mapped_targets.insert(id(map[1])?);
    }
    let target_kind = if faceted { FACETED } else { TESS };
    let mut link_pairs: BTreeMap<Id, Vec<Id>> = BTreeMap::new();
    let mut seen_link_reps = BTreeSet::new();
    for i in file.ids(LINK) {
        let a = file.args(i, LINK, 4)?;
        let (a_id, b_id) = (id(a[2])?, id(a[3])?);
        let (ka, kb) = (file.kind(a_id)?, file.kind(b_id)?);
        let (owner, rep) = match (ka, kb) {
            (SHAPE, k) if k == target_kind => (a_id, b_id),
            (k, SHAPE) if k == target_kind => (b_id, a_id),
            (SHAPE, crate::representation::GBSR)
                if crate::representation::gbsr_is_auxiliary(file, b_id)? =>
            {
                aux_reps.insert(b_id);
                continue;
            }
            (crate::representation::GBSR, SHAPE)
                if crate::representation::gbsr_is_auxiliary(file, a_id)? =>
            {
                aux_reps.insert(a_id);
                continue;
            }
            _ => return Err(Unsupported),
        };
        if !seen_link_reps.insert(rep) {
            return Err(Invalid);
        }
        if aux_reps.contains(&owner) || (!faceted && is_auxiliary_coord_tess_rep(file, rep)?) {
            aux_reps.insert(rep);
            continue;
        }
        link_pairs.entry(owner).or_default().push(rep);
    }

    // Unified fixed-point expansion of LINKs and geometric MAPPED_ITEMs.
    let mut mapped_reps = BTreeSet::new();
    let mut queue: Vec<Id> = nodes.keys().copied().collect();
    let mut expanded_mi = BTreeSet::new();
    while let Some(nid) = queue.pop() {
        let (owner_scale, owner_angle) = (nodes[&nid].scale, nodes[&nid].angle);
        if let Some(children) = link_pairs.remove(&nid) {
            for rep in children {
                let rep_shape = fields(file, rep, file.kind(rep)?, 3)?;
                let rep_ctx = id(rep_shape[2])?;
                if file.scale(rep_ctx)? != owner_scale || file.angle_scale(rep_ctx)? != owner_angle
                {
                    return Err(Unsupported);
                }
                if all_mapped_targets.contains(&rep) {
                    if nodes.get(&rep).is_some_and(|n| n.product.is_some()) {
                        return Err(Invalid);
                    }
                    mapped_reps.insert(rep);
                    if let std::collections::btree_map::Entry::Vacant(e) = nodes.entry(rep) {
                        linked.insert(rep);
                        let child_node = parse_node(rep, None, &mut found, &mut covered_faces)?;
                        e.insert(child_node);
                        queue.push(rep);
                    }
                    nodes.get_mut(&nid).unwrap().children.push((
                        rep,
                        Transform::identity(),
                        Vec::new(),
                    ));
                } else {
                    if !linked.insert(rep) {
                        return Err(Invalid);
                    }
                    let sub = parse_node(rep, None, &mut found, &mut covered_faces)?;
                    let owner_node = nodes.get_mut(&nid).unwrap();
                    owner_node.parts.extend(sub.parts);
                    for mi in sub.mapped_items {
                        if owner_node.mapped_items.contains(&mi) {
                            return Err(Invalid);
                        }
                        owner_node.mapped_items.push(mi);
                    }
                }
            }
        }
        let mis = nodes[&nid].mapped_items.clone();
        for mi in mis {
            if !expanded_mi.insert(mi) {
                continue;
            }
            let a = file.args(mi, "MAPPED_ITEM", 3)?;
            let map = file.args(id(a[1])?, "REPRESENTATION_MAP", 2)?;
            let child = id(map[1])?;
            mapped_reps.insert(child);
            if let std::collections::btree_map::Entry::Vacant(e) = nodes.entry(child) {
                if matches!(file.kind(child)?, TESS | FACETED) {
                    linked.insert(child);
                }
                let node = parse_node(child, None, &mut found, &mut covered_faces)?;
                e.insert(node);
                queue.push(child);
            }
        }
    }
    if !link_pairs.is_empty() {
        return Err(Invalid);
    }

    // Verify full coverage of products, direct tessellated/faceted reps, and SHAPE_REPRESENTATIONs.
    let owners: BTreeMap<_, _> = nodes
        .values()
        .filter_map(|node| Some((node.product?, node)))
        .collect();
    for (&rep, pd) in &properties {
        let owner = owners.get(pd).ok_or(Incomplete)?;
        if nodes.contains_key(&rep) {
            return Err(Invalid);
        }
        let prop = file.args(rep, SHAPE, 3)?;
        for item in refs(prop[1])? {
            let owned = owner.parts.contains(&item)
                || owner
                    .children
                    .iter()
                    .any(|(c, _, _)| nodes.get(c).is_some_and(|cn| cn.parts.contains(&item)));
            if !owned
                && !matches!(
                    file.kind(item)?,
                    "CARTESIAN_POINT" | "MEASURE_REPRESENTATION_ITEM"
                )
            {
                return Err(Unsupported);
            }
        }
    }
    let mut expected_direct = 0usize;
    for k in file.ids(target_kind) {
        if !aux_reps.contains(&k) && (faceted || !is_auxiliary_coord_tess_rep(file, k)?) {
            expected_direct += 1;
        }
    }
    let aux_shape = aux_reps
        .iter()
        .filter(|&&k| file.kind(k) == Ok(SHAPE))
        .count();
    let sdr_shape_count = nodes
        .iter()
        .filter(|(&k, _)| file.kind(k) == Ok(SHAPE))
        .count();
    if linked.len() != expected_direct
        || products.len() != file.ids("PRODUCT_DEFINITION").count()
        || sdr_shape_count + properties.len() + aux_shape != file.ids(SHAPE).count()
    {
        return Err(Incomplete);
    }

    let n_occ = file.ids(OCC).count();
    if n_occ > 2048 || nodes.len() > 2048 || found.len() > 512 {
        return Err(Limit);
    }
    if expected_rel != n_occ
        || file.ids(CONTEXT).count() != n_occ
        || file.ids(ITEM).count() != n_occ
    {
        return Err(Incomplete);
    }
    let mut occ_colors = file.occurrence_fills()?;
    let mut roots: BTreeSet<Id> = nodes.keys().copied().collect();
    for node in nodes.values() {
        for &(child, _, _) in &node.children {
            roots.remove(&child);
        }
    }
    let mut seen_occ = BTreeSet::new();
    let mut seen_tf = BTreeSet::new();
    let mut sources = BTreeMap::<Id, BTreeSet<Id>>::new();
    let mut nauo_pairs = BTreeSet::new();

    for i in file.ids(CONTEXT) {
        let a = file.args(i, CONTEXT, 2)?;
        let link = id(a[0])?;
        let (child, parent, t) = relation(file, link)?;
        let usage = product(file, a[1])?;
        let u = file.args(usage, OCC, 6)?;
        let m = file.args(t, ITEM, 4)?;
        let (src, dst) = (id(m[2])?, id(m[3])?);
        let c = nodes.get(&child).ok_or(Incomplete)?;
        let child_scale = c.scale;
        if c.product != Some(id(u[4])?)
            || !seen_occ.insert(usage)
            || !seen_tf.insert(t)
            || !c.axes.contains(&src)
        {
            return Err(Invalid);
        }
        sources.entry(child).or_default().insert(src);
        let p = nodes.get_mut(&parent).ok_or(Incomplete)?;
        let parent_scale = p.scale;
        if p.product != Some(id(u[3])?) || !p.axes.remove(&dst) {
            return Err(Invalid);
        }
        let pose = file
            .transform(dst)?
            .scaled_origin(parent_scale)
            .compose(file.transform(src)?.scaled_origin(child_scale).inverse()?);
        let link_fills = occ_colors.remove(&link).unwrap_or_default();
        p.children.push((child, pose, link_fills));
        nauo_pairs.insert((parent, child));
        roots.remove(&child);
    }

    let mut geom_mapped_items = BTreeSet::new();
    let mut mapped_dsts = BTreeMap::<Id, BTreeSet<Id>>::new();
    let node_keys: Vec<Id> = nodes.keys().copied().collect();
    for parent in node_keys {
        let parent_scale = nodes[&parent].scale;
        let mis = nodes[&parent].mapped_items.clone();
        for mi in mis {
            geom_mapped_items.insert(mi);
            let a = file.args(mi, "MAPPED_ITEM", 3)?;
            let map = file.args(id(a[1])?, "REPRESENTATION_MAP", 2)?;
            let (src, child, dst) = (id(map[0])?, id(map[1])?, id(a[2])?);
            let Some(child_node) = nodes.get(&child) else {
                return Err(Incomplete);
            };
            let child_scale = child_node.scale;
            if nauo_pairs.contains(&(parent, child)) {
                return Err(Unsupported);
            }
            let pose = file
                .transform(dst)?
                .scaled_origin(parent_scale)
                .compose(file.transform(src)?.scaled_origin(child_scale).inverse()?);
            mapped_dsts.entry(parent).or_default().insert(dst);
            nodes
                .get_mut(&parent)
                .unwrap()
                .children
                .push((child, pose, Vec::new()));
            roots.remove(&child);
        }
    }
    let pre_mapped_axes: BTreeMap<Id, BTreeSet<Id>> = nodes
        .iter()
        .map(|(&k, node)| (k, node.axes.clone()))
        .collect();
    for (parent, dsts) in mapped_dsts {
        if let Some(node) = nodes.get_mut(&parent) {
            let keep = sources.get(&parent);
            for dst in dsts {
                if !keep.is_some_and(|s| s.contains(&dst)) {
                    node.axes.remove(&dst);
                }
            }
        }
    }

    if roots.len() != 1 || !occ_colors.is_empty() || found.is_empty() {
        return Err(Incomplete);
    }
    let root = *roots.first().ok_or(Invalid)?;

    // Validate remaining placement axes and any non-geometric MAPPED_ITEMs.
    for (&k, node) in nodes.iter() {
        if mapped_reps.contains(&k) {
            for &axis in &node.axes {
                file.transform(axis)?;
            }
            continue;
        }
        if k == root {
            if node.axes.len() > 1 {
                return Err(Invalid);
            }
            if let Some(&axis) = node.axes.first() {
                file.transform(axis)?;
            }
        } else if sources.get(&k) != Some(&node.axes) {
            return Err(Invalid);
        }
    }
    let mut drawings = BTreeSet::new();
    for view in file.ids("DRAUGHTING_MODEL") {
        for item in refs(file.args(view, "DRAUGHTING_MODEL", 3)?[1])? {
            if file.kind(item)? == "MAPPED_ITEM" {
                drawings.insert(item);
            }
        }
    }
    for i in file.ids("MAPPED_ITEM") {
        if geom_mapped_items.contains(&i) {
            continue;
        }
        let a = file.args(i, "MAPPED_ITEM", 3)?;
        let map = file.args(id(a[1])?, "REPRESENTATION_MAP", 2)?;
        let mapped = id(map[1])?;
        if mapped == root && map[0] == a[2] {
            continue;
        }
        let source = id(map[0])?;
        if !drawings.contains(&i)
            || !pre_mapped_axes
                .get(&mapped)
                .is_some_and(|axes| axes.contains(&source))
        {
            return Err(Unsupported);
        }
        file.frame(id(a[2])?)?;
    }

    // Full auxiliary/coverage check so no tessellated/faceted body is silently dropped.
    let auxiliary = collect_auxiliary(file)?;
    if !found.is_disjoint(&auxiliary) || !covered_faces.is_disjoint(&auxiliary) {
        return Err(Unsupported);
    }
    for name in ["FACETED_BREP", "TESSELLATED_SOLID", "TESSELLATED_SHELL"] {
        for k in file.ids(name) {
            if !found.contains(&k) && !(name == "TESSELLATED_SHELL" && auxiliary.contains(&k)) {
                return Err(Incomplete);
            }
        }
    }
    if !faceted {
        for name in [
            "TRIANGULATED_SURFACE_SET",
            "COMPLEX_TRIANGULATED_SURFACE_SET",
            "TRIANGULATED_FACE",
            "COMPLEX_TRIANGULATED_FACE",
        ] {
            for k in file.ids(name) {
                if !covered_faces.contains(&k) && !auxiliary.contains(&k) {
                    return Err(Incomplete);
                }
            }
        }
    }

    // Build all unique tessellated/faceted prototypes into `proto`, then commit into `out`.
    let colors = file.colours()?;
    let has_transparency = colors.values().any(|a| a.opacity < 1.);
    let has_materials = colors.values().any(|a| a.has_custom_material());
    let mut proto = Mesh::default();
    let mut visited = BTreeSet::new();
    let mut pools = BTreeMap::new();
    let mut budget = Budget(16_000_000);
    let mut proto_ranges = BTreeMap::new();
    let mut proto_open = BTreeMap::new();
    let mut body_scales = BTreeMap::new();
    for node in nodes.values() {
        for &p in &node.parts {
            body_scales.insert(p, node.scale);
        }
    }
    for &body in &found {
        let body_scale = *body_scales.get(&body).ok_or(Incomplete)?;
        let (range, open) = mesh_body_into(
            file,
            body,
            body_scale,
            &colors,
            has_transparency,
            has_materials,
            &mut pools,
            &mut visited,
            &mut budget,
            3_000_000,
            &mut proto,
        )?;
        proto_ranges.insert(body, range);
        proto_open.insert(body, open);
    }
    let mut part_faces: BTreeMap<Id, BTreeSet<Id>> = BTreeMap::new();
    for (&pid, &[_, _, pi, pm]) in &proto_ranges {
        let fset = proto
            .face_ranges
            .iter()
            .filter(|r| {
                let fi = r[2] as usize;
                fi >= pi && fi < pi + pm
            })
            .map(|r| r[0])
            .collect();
        part_faces.insert(pid, fset);
    }

    let mut out = Mesh::default();
    let mut shared_ranges = BTreeMap::new();
    let mut stack = vec![(
        root,
        Transform::identity(),
        Vec::<OccurrenceFill>::new(),
        0usize,
    )];
    let mut fills: Vec<Vec<OccurrenceFill>> = Vec::new();
    let mut active_path: Vec<Id> = Vec::new();
    let mut matched = BTreeSet::new();
    let mut seen_nodes = BTreeSet::new();
    let mut paths = Budget(4096);
    let mut vertices = Budget(2_000_000);
    let mut triangles = Budget(2_000_000);

    while let Some((key, pose, node_fills, depth)) = stack.pop() {
        if depth > 32 {
            return Err(Limit);
        }
        active_path.truncate(depth);
        if active_path.contains(&key) {
            return Err(Invalid);
        }
        active_path.push(key);
        fills.truncate(depth);
        fills.push(node_fills);
        let node = &nodes[&key];
        seen_nodes.insert(key);
        for &p in &node.parts {
            let pr = proto_ranges[&p];
            vertices.spend(pr[1])?;
            triangles.spend(pr[3] / 3)?;
            let surface = proto_open[&p];
            let mut whole_override: Option<Appearance> = None;
            let mut face_overrides: BTreeMap<Id, Appearance> = BTreeMap::new();
            let pf = &part_faces[&p];
            for level in &fills {
                for fill in level {
                    match fill.target {
                        OverrideTarget::Whole => {
                            matched.insert(fill.override_id);
                            whole_override = Some(fill.appearance);
                            face_overrides.clear();
                        }
                        OverrideTarget::Part(target) if target == p => {
                            matched.insert(fill.override_id);
                            whole_override = Some(fill.appearance);
                            face_overrides.clear();
                        }
                        OverrideTarget::Face(fid) if pf.contains(&fid) => {
                            matched.insert(fill.override_id);
                            face_overrides.insert(fid, fill.appearance);
                        }
                        _ => {}
                    }
                }
            }
            out.commit_proto_instance(
                &proto,
                p,
                pr,
                surface,
                pose,
                whole_override,
                &face_overrides,
                &mut shared_ranges,
            )?;
        }
        paths.spend(node.children.len())?;
        for (c, t, c_fills) in node.children.iter().rev() {
            stack.push((*c, pose.compose(*t), c_fills.clone(), depth + 1));
        }
    }
    if matched.len() != file.ids(OVERRIDE).count()
        || seen_nodes.len() != nodes.len()
        || out.instances.is_empty()
    {
        return Err(Incomplete);
    }
    Ok(out)
}

pub fn build(file: &File) -> Result<Mesh> {
    if has_tess_assembly(file)? {
        return build_assembly(file);
    }
    let (bodies, scale) = select(file)?;
    let colors = file.colours()?;
    let has_transparency = colors.values().any(|a| a.opacity < 1.);
    let has_materials = colors.values().any(|a| a.has_custom_material());
    let mut out = Mesh::default();
    let mut visited = BTreeSet::new();
    let mut pools = BTreeMap::new();
    let mut budget = Budget(8_000_000);
    for body in bodies {
        let ([_, _, start, len], open) = mesh_body_into(
            file,
            body,
            scale,
            &colors,
            has_transparency,
            has_materials,
            &mut pools,
            &mut visited,
            &mut budget,
            MAX_INDICES,
            &mut out,
        )?;
        out.record_body(body, start, len, open);
    }
    Ok(out)
}
