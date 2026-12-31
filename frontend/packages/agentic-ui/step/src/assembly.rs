//! One shape representation whose occurrences reference individual solids.
//! Validate the product and representation graphs together before meshing.
use crate::{geometry::*, part21::*, solid, trim::Budget, Error::*, Mesh, Result, MAX_INDICES};
use std::collections::{BTreeMap, BTreeSet};

const BREP: &str = "ADVANCED_BREP_SHAPE_REPRESENTATION";
const USAGE: &str = "NEXT_ASSEMBLY_USAGE_OCCURRENCE";
const PLACEMENT: &str = "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION";
const TRANSFORM: &str = "ITEM_DEFINED_TRANSFORMATION";

struct Part {
    body: Id,
    faces: Vec<Id>,
    scale: f64,
    angle: f64,
    axes: Vec<Id>,
}
struct Occurrence {
    part: Id,
    from: Frame,
    to: Frame,
    fill: Option<[f32; 3]>,
}

fn definitions(file: &File) -> Result<BTreeMap<Id, Part>> {
    let mut parts = BTreeMap::new();
    let mut shells = BTreeSet::new();
    let mut claimed = BTreeSet::new();
    for rep in file.ids(BREP) {
        let a = file.args(rep, BREP, 3)?;
        let mut axes = Vec::new();
        let mut body = None;
        for item in refs(a[1])? {
            match file.kind(item)? {
                "AXIS2_PLACEMENT_3D" => axes.push(item),
                "MANIFOLD_SOLID_BREP" if body.is_none() => body = Some(item),
                _ => return Err(Unsupported),
            }
        }
        let body = body.ok_or(Invalid)?;
        let shell = id(file.args(body, "MANIFOLD_SOLID_BREP", 2)?[1])?;
        if !shells.insert(shell) {
            return Err(Incomplete);
        }
        let faces = refs(file.args(shell, "CLOSED_SHELL", 2)?[1])?;
        if faces.is_empty() || faces.iter().any(|&f| !claimed.insert(f)) {
            return Err(Incomplete);
        }
        if claimed.len() > 4096 {
            return Err(Limit);
        }
        parts.insert(
            rep,
            Part {
                body,
                faces,
                axes,
                scale: file.scale(id(a[2])?)?,
                angle: file.angle_scale(id(a[2])?)?,
            },
        );
    }
    if parts.is_empty()
        || parts.len() != file.ids("CLOSED_SHELL").count()
        || parts.len() != file.ids("MANIFOLD_SOLID_BREP").count()
    {
        return Err(Unsupported);
    }
    if claimed.len() != file.ids("ADVANCED_FACE").count() {
        return Err(Incomplete);
    }
    Ok(parts)
}

// Complex entity components are contiguous after Part 21 tokenisation.
pub(crate) fn relation(file: &File, key: Id) -> Result<(Id, Id, Id)> {
    let raw = file.raw(key)?;
    let (ends, transform) = raw
        .strip_prefix("(REPRESENTATION_RELATIONSHIP(")
        .and_then(|v| {
            v.strip_prefix("~,~,")
                .or_else(|| v.strip_prefix("~,$,"))
                .or_else(|| v.strip_prefix("$,$,"))
        })
        .and_then(|x| x.strip_suffix(")SHAPE_REPRESENTATION_RELATIONSHIP())"))
        .and_then(|x| x.split_once(")REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION("))
        .ok_or(Unsupported)?;
    let (child, parent) = ends.split_once(',').ok_or(Invalid)?;
    Ok((id(child)?, id(parent)?, id(transform)?))
}

pub(crate) fn product(file: &File, key: &str) -> Result<Id> {
    id(file.args(id(key)?, "PRODUCT_DEFINITION_SHAPE", 3)?[2])
}

fn placements(
    file: &File,
    root: Id,
    parts: &BTreeMap<Id, Part>,
    count: usize,
) -> Result<Vec<Occurrence>> {
    let a = file.args(root, "SHAPE_REPRESENTATION", 3)?;
    let scale = file.scale(id(a[2])?)?;
    let angle = file.angle_scale(id(a[2])?)?;
    let frames = refs(a[1])?;
    let mut targets: BTreeSet<_> = frames.iter().copied().collect();
    if frames.len() != count + 1 || targets.len() != frames.len() {
        return Err(Incomplete);
    }
    let mut products = BTreeMap::new();
    let mut ids = BTreeSet::new();
    for key in file.ids("SHAPE_DEFINITION_REPRESENTATION") {
        let link = file.args(key, "SHAPE_DEFINITION_REPRESENTATION", 2)?;
        let pd = product(file, link[0])?;
        file.args(pd, "PRODUCT_DEFINITION", 4)?;
        let rep = id(link[1])?;
        if (rep != root && !parts.contains_key(&rep))
            || !ids.insert(pd)
            || products.insert(rep, pd).is_some()
        {
            return Err(Unsupported);
        }
    }
    if products.len() != parts.len() + 1 || ids.len() != file.ids("PRODUCT_DEFINITION").count() {
        return Err(Incomplete);
    }
    let mut fills = file.occurrence_fills()?;
    let mut usages = BTreeSet::new();
    let mut transforms = BTreeSet::new();
    let mut used = BTreeSet::new();
    let mut result = vec![];
    for key in file.ids(PLACEMENT) {
        let link = file.args(key, PLACEMENT, 2)?;
        let (child, parent, tid) = relation(file, id(link[0])?)?;
        let part = parts.get(&child).ok_or(Unsupported)?;
        let usage = product(file, link[1])?;
        let u = file.args(usage, USAGE, 6)?;
        if parent != root
            || part.scale != scale
            || part.angle != angle
            || products[&root] != id(u[3])?
            || products[&child] != id(u[4])?
            || !usages.insert(usage)
            || !transforms.insert(tid)
        {
            return Err(Unsupported);
        }
        let t = file.args(tid, TRANSFORM, 4)?;
        let (from, to) = (id(t[2])?, id(t[3])?);
        if part.axes != [from] || !targets.remove(&to) {
            return Err(Incomplete);
        }
        let fill = match fills.remove(&id(link[0])?) {
            Some(list) if list.len() == 1 => {
                let f = list[0];
                if f.target == crate::style::OverrideTarget::Part(part.body)
                    && f.appearance.opacity >= 1.
                    && !f.appearance.has_custom_material()
                {
                    Some(f.appearance.rgb)
                } else {
                    return Err(Unsupported);
                }
            }
            Some(_) => return Err(Unsupported),
            None => None,
        };
        used.insert(child);
        result.push(Occurrence {
            part: child,
            fill,
            from: file.frame(from)?,
            to: file.frame(to)?,
        });
    }
    if !fills.is_empty() || result.len() != count || used.len() != parts.len() || targets.len() != 1
    {
        return Err(Incomplete);
    }
    // One placement describes the root's own frame, not an instance.
    file.frame(*targets.first().ok_or(Invalid)?)?;
    Ok(result)
}

impl Occurrence {
    fn rotate(&self, v: V) -> V {
        self.to.x * v.dot(self.from.x)
            + self.to.y * v.dot(self.from.y)
            + self.to.z * v.dot(self.from.z)
    }
    fn append(&self, out: &mut Mesh, part: &Mesh, scale: f64) -> Result<()> {
        let offset = out.positions.len() as u32;
        for i in 0..part.positions.len() {
            let p = part.point(i as u32);
            let world = self.rotate(p - self.from.o * scale) + self.to.o * scale;
            let [x, y, z] = part.normals[i];
            let n = self.rotate(V(x as f64, y as f64, z as f64));
            out.positions.push(world.position()?);
            out.normals.push(n.array());
        }
        // Check for collapse or inversion after rounding to the renderer's f32.
        // Mating parts may share edges, so closure is checked per solid only.
        for &[a, b, c] in part.indices.as_chunks::<3>().0 {
            let cross = |m: &Mesh, i: u32| {
                (m.point(i + b) - m.point(i + a)).cross(m.point(i + c) - m.point(i + a))
            };
            if cross(out, offset).dot(self.rotate(cross(part, 0))) <= 0. {
                return Err(Incomplete);
            }
            out.indices.extend([offset + a, offset + b, offset + c]);
        }
        let start = (out.indices.len() - part.indices.len()) as u32;
        out.face_ranges.extend(
            part.face_ranges
                .iter()
                .map(|&[id, v, i, n]| [id, v + offset, i + start, n]),
        );
        if let Some(fill) = self.fill {
            if out.colours.len() < offset as usize {
                out.colours
                    .resize(offset as usize, crate::style::Appearance::default().rgb);
            }
            out.colours.resize(out.positions.len(), fill);
            if !out.opacities.is_empty() || !part.opacities.is_empty() {
                if out.opacities.len() < offset as usize {
                    out.opacities.resize(offset as usize, 1.);
                }
                out.opacities.resize(out.positions.len(), 1.);
            }
            if !out.materials.is_empty() || !part.materials.is_empty() {
                if out.materials.len() < offset as usize {
                    out.materials.resize(
                        offset as usize,
                        [
                            crate::style::DEFAULT_ROUGHNESS,
                            crate::style::DEFAULT_METALNESS,
                        ],
                    );
                }
                out.materials.resize(
                    out.positions.len(),
                    [
                        crate::style::DEFAULT_ROUGHNESS,
                        crate::style::DEFAULT_METALNESS,
                    ],
                );
            }
        } else {
            if !part.colours.is_empty() {
                if out.colours.len() < offset as usize {
                    out.colours
                        .resize(offset as usize, crate::style::Appearance::default().rgb);
                }
                out.colours.extend_from_slice(&part.colours);
            } else if !out.colours.is_empty() {
                out.colours
                    .resize(out.positions.len(), crate::style::Appearance::default().rgb);
            }
            if !part.opacities.is_empty() {
                if out.opacities.len() < offset as usize {
                    out.opacities.resize(offset as usize, 1.);
                }
                out.opacities.extend_from_slice(&part.opacities);
            } else if !out.opacities.is_empty() {
                out.opacities.resize(out.positions.len(), 1.);
            }
            if !part.materials.is_empty() {
                if out.materials.len() < offset as usize {
                    out.materials.resize(
                        offset as usize,
                        [
                            crate::style::DEFAULT_ROUGHNESS,
                            crate::style::DEFAULT_METALNESS,
                        ],
                    );
                }
                out.materials.extend_from_slice(&part.materials);
            } else if !out.materials.is_empty() {
                out.materials.resize(
                    out.positions.len(),
                    [
                        crate::style::DEFAULT_ROUGHNESS,
                        crate::style::DEFAULT_METALNESS,
                    ],
                );
            }
        }
        out.volume += part.volume;
        out.faces += part.faces;
        Ok(())
    }
}

pub fn build(file: &File) -> Result<Mesh> {
    let count = file.ids(USAGE).count();
    if count > 256 || file.ids(BREP).count() > 256 {
        return Err(Limit);
    }
    if file.check_forms(count > 0)? != count
        || file.ids(PLACEMENT).count() != count
        || file.ids(TRANSFORM).count() != count
        || file.ids("SHAPE_REPRESENTATION").count() != usize::from(count > 0)
    {
        return Err(Unsupported);
    }
    let parts = definitions(file)?;
    let mut colours = file.colours()?;
    for part in parts.values() {
        if let Some(base) = colours.get(&part.body).copied() {
            for &face in &part.faces {
                colours.entry(face).or_insert(base);
            }
        }
    }
    let mut budget = Budget(8_000_000);
    let mut build_part = |part: &Part, refine| {
        solid(
            file,
            &part.faces,
            part.scale,
            &colours,
            &mut budget,
            refine,
            part.angle,
        )
    };
    if count == 0 {
        if parts.len() != 1 || !file.occurrence_fills()?.is_empty() {
            return Err(Unsupported);
        }
        let part = parts.values().next().ok_or(Invalid)?;
        let mut mesh = build_part(part, true)?;
        mesh.record_body(part.body, 0, mesh.indices.len(), false);
        return Ok(mesh);
    }
    let root = file.ids("SHAPE_REPRESENTATION").next().ok_or(Invalid)?;
    let instances = placements(file, root, &parts, count)?;
    // Size the complete expansion before copying anything. If finer circles
    // would overflow the scene, retry at the original resolution once. Both
    // attempts share the same work budget. Geometry errors propagate directly.
    let mut tessellate = |refine| -> Result<Option<BTreeMap<Id, Mesh>>> {
        let mut meshes = BTreeMap::new();
        let mut remaining = Budget(MAX_INDICES);
        for (&key, part) in &parts {
            let mesh = build_part(part, refine)?;
            let copies = instances.iter().filter(|x| x.part == key).count();
            let indices = copies.checked_mul(mesh.indices.len()).ok_or(Limit)?;
            if remaining.spend(indices).is_err() {
                return Ok(None);
            }
            meshes.insert(key, mesh);
        }
        Ok(Some(meshes))
    };
    let meshes = match tessellate(true)? {
        Some(meshes) => meshes,
        None => tessellate(false)?.ok_or(Limit)?,
    };
    let mut out = Mesh::default();
    for inst in instances {
        let part = &parts[&inst.part];
        let start = out.indices.len();
        inst.append(&mut out, &meshes[&inst.part], part.scale)?;
        out.record_body(part.body, start, out.indices.len() - start, false);
    }
    Ok(out)
}
