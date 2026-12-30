//! Faceted B-reps and explicitly selected AP242 tessellations.
//! Coordinates, normals and strip indices have separate one-based domains.
use crate::{
    geometry::*,
    part21::*,
    trim::{self, Budget},
    Error::*,
    Mesh, Result, MAX_INDICES,
};
use std::collections::{BTreeMap, BTreeSet};

const TESS: &str = "TESSELLATED_SHAPE_REPRESENTATION";
const FACETED: &str = "FACETED_BREP_SHAPE_REPRESENTATION";
type Color = [f32; 3];

pub fn applies(file: &File) -> bool {
    file.ids("FACETED_BREP").next().is_some()
        || ([TESS, "TESSELLATED_SOLID"]
            .iter()
            .any(|name| file.ids(name).next().is_some())
            && [
                "ADVANCED_BREP_SHAPE_REPRESENTATION",
                "MANIFOLD_SOLID_BREP",
                "BREP_WITH_VOIDS",
                "SHELL_BASED_SURFACE_MODEL",
            ]
            .iter()
            .all(|name| file.ids(name).next().is_none()))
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
    color: Option<Color>,
) -> Result<()> {
    if mesh.indices.len() >= MAX_INDICES {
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
        if let Some(rgb) = color {
            mesh.colours.push(rgb)
        }
    }
    Ok(())
}

fn tessellate(
    file: &File,
    k: Id,
    mesh: &mut Mesh,
    scale: f64,
    pools: &mut BTreeMap<Id, Vec<V>>,
    color: Option<Color>,
    budget: &mut Budget,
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
    if let std::collections::btree_map::Entry::Vacant(slot) = pools.entry(coord) {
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
    let points = &pools[&coord];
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
        emit(mesh, [points[i], points[j], points[k]], normals, color)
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
    color: Option<Color>,
    budget: &mut Budget,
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
        emit(mesh, triangle.map(|p| p * scale), None, color)?
    }
    Ok(())
}

fn select(file: &File) -> Result<(Vec<Id>, f64)> {
    let faceted = file.ids("FACETED_BREP").next().is_some();
    let dedicated = if faceted { FACETED } else { TESS };
    let rep = if file.ids(dedicated).next().is_none() {
        "SHAPE_REPRESENTATION"
    } else {
        dedicated
    };
    let mut roots = file.ids(rep);
    let root = roots.next().ok_or(Unsupported)?;
    if roots.next().is_some()
        || [
            "NEXT_ASSEMBLY_USAGE_OCCURRENCE",
            "MANIFOLD_SOLID_BREP",
            "BREP_WITH_VOIDS",
            "SHELL_BASED_SURFACE_MODEL",
            "CSG_SOLID",
            "ADVANCED_BREP_SHAPE_REPRESENTATION",
            "MANIFOLD_SURFACE_SHAPE_REPRESENTATION",
            "CSG_SHAPE_REPRESENTATION",
            "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION",
        ]
        .iter()
        .any(|name| file.ids(name).next().is_some())
        || (faceted && file.ids(TESS).next().is_some())
    {
        return Err(Unsupported);
    }
    let shape = fields(file, root, rep, 3)?;
    let scale = file.scale(id(shape[2])?)?;
    let mut bodies = Vec::new();
    let mut found = BTreeSet::new();
    for item in refs(shape[1])? {
        match file.kind(item)? {
            "AXIS2_PLACEMENT_3D" => {
                file.frame(item)?;
                continue;
            }
            "FACETED_BREP" if faceted => {}
            "TESSELLATED_SOLID"
            | "TESSELLATED_SHELL"
            | "TRIANGULATED_SURFACE_SET"
            | "COMPLEX_TRIANGULATED_SURFACE_SET"
            | "TRIANGULATED_FACE"
            | "COMPLEX_TRIANGULATED_FACE"
                if !faceted => {}
            _ => return Err(Unsupported),
        }
        if !found.insert(item) {
            return Err(Invalid);
        }
        bodies.push(item);
    }
    if bodies.is_empty() {
        return Err(Incomplete);
    }
    if bodies.len() > 256 {
        return Err(Limit);
    }
    // PMI and constructive geometry may carry an independent tessellated
    // shell. Only an explicitly designated auxiliary shell can be omitted.
    let mut auxiliary = BTreeSet::new();
    for rep in file.ids("CONSTRUCTIVE_GEOMETRY_REPRESENTATION") {
        let args = fields(file, rep, "CONSTRUCTIVE_GEOMETRY_REPRESENTATION", 3)?;
        auxiliary.extend(refs(args[1])?);
    }
    if !found.is_disjoint(&auxiliary) {
        return Err(Unsupported);
    }
    for name in ["FACETED_BREP", "TESSELLATED_SOLID", "TESSELLATED_SHELL"] {
        for k in file.ids(name) {
            if !found.contains(&k) && !(name == "TESSELLATED_SHELL" && auxiliary.contains(&k)) {
                return Err(Incomplete);
            }
        }
    }
    Ok((bodies, scale))
}

pub fn build(file: &File) -> Result<Mesh> {
    let (bodies, scale) = select(file)?;
    let colors = file.colours()?;
    let mut out = Mesh::default();
    let mut visited = BTreeSet::new();
    let mut pools = BTreeMap::new();
    let mut budget = Budget(8_000_000);
    for body in bodies {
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
        if faces.len() + visited.len() > 4096 {
            return Err(Limit);
        }
        let mut mesh = Mesh::default();
        for face in faces {
            if !visited.insert(face) {
                return Err(Invalid);
            }
            let first = mesh.positions.len();
            let start = mesh.indices.len();
            let color = (!colors.is_empty()).then(|| {
                colors
                    .get(&face)
                    .or_else(|| colors.get(&body))
                    .copied()
                    .unwrap_or([0.078, 0.275, 0.491])
            });
            if facets {
                facet(file, face, &mut mesh, scale, color, &mut budget)?
            } else {
                tessellate(file, face, &mut mesh, scale, &mut pools, color, &mut budget)?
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
        let start = out.indices.len();
        if start + mesh.indices.len() > MAX_INDICES {
            return Err(Limit);
        }
        if !open {
            mesh.check()?;
        }
        let offset = out.positions.len() as u32;
        out.record_body(body, start, mesh.indices.len(), open);
        out.indices
            .extend(mesh.indices.into_iter().map(|v| v + offset));
        out.face_ranges.extend(
            mesh.face_ranges
                .into_iter()
                .map(|[k, v, i, n]| [k, v + offset, i + start as u32, n]),
        );
        out.positions.append(&mut mesh.positions);
        out.normals.append(&mut mesh.normals);
        out.colours.append(&mut mesh.colours);
        out.faces += mesh.faces;
        out.volume += mesh.volume;
    }
    Ok(out)
}
