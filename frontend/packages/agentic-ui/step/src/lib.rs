//! Bounded preview of STEP solids and assemblies. No file or network access.
mod assembly;
mod band;
mod csg;
mod curve;
mod diagonal;
mod geometry;
mod part21;
mod patch;
mod representation;
mod scene;
mod seam;
mod shell;
mod spline;
mod style;
mod swept;
mod tessellated;
mod trim;
mod units;
#[cfg(target_arch = "wasm32")]
mod wasm;

use geometry::*;
use part21::*;
use std::collections::BTreeMap;
use trim::{Budget, Triangle};
#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Error {
    Invalid,
    Unsupported,
    Limit,
    Incomplete,
}
use Error::*;
type Result<T> = std::result::Result<T, Error>;

#[derive(Default)]
pub struct Mesh {
    pub positions: Vec<[f32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub indices: Vec<u32>,
    pub faces: usize,
    pub colours: Vec<[f32; 3]>,
    /// Optional per-vertex opacity in [0, 1]; empty when every vertex is opaque.
    pub opacities: Vec<f32>,
    /// Optional per-vertex [roughness, metalness]; empty when all vertices use defaults.
    pub materials: Vec<[f32; 2]>,
    pub volume: f64,
    /// Shared geometry ranges and occurrence transforms for nested models.
    pub instances: Vec<[f32; 20]>,
    /// One entry per displayed body: STEP item id, index offset, index
    /// count, and surface-only flag. Flat placements are already baked.
    pub bodies: Vec<[u32; 4]>,
    /// Stored STEP face id, first vertex, first index, index count.
    pub face_ranges: Vec<[u32; 4]>,
}
struct Edge {
    a: Id,
    b: Id,
    points: Vec<V>,
    seam: bool,
    owner: Option<(usize, bool)>,
    paired: bool,
}
impl File {
    fn edge(&self, k: Id, scale: f64, angle: f64, refine_circles: bool) -> Result<Edge> {
        let args = self.args(k, "EDGE_CURVE", 5)?;
        let (a, b) = (id(args[1])?, id(args[2])?);
        let (curve, seam) = self.curve(id(args[3])?)?;
        let (p, q) = (self.vertex(a)?, self.vertex(b)?);
        let same = flag(args[4])?;
        let points = if seam {
            vec![p, q]
        } else if matches!(
            self.kind(curve)?,
            "POLYLINE"
                | "TRIMMED_CURVE"
                | "COMPOSITE_CURVE"
                | "COMPOSITE_CURVE_ON_SURFACE"
                | "BOUNDARY_CURVE"
                | "OUTER_BOUNDARY_CURVE"
        ) {
            curve::sample_edge_curve(self, curve, p, q, same, scale, angle, 0.025 / scale)?
        } else {
            self.sample_edge(curve, p, q, same, scale, refine_circles)?
        };
        Ok(Edge {
            a,
            b,
            points,
            seam,
            owner: None,
            paired: false,
        })
    }
}
struct Builder<'a> {
    refine_circles: bool,
    scale: f64,
    angle: f64,
    mesh: Mesh,
    edges: BTreeMap<Id, Edge>,
    budget: &'a mut Budget,
    adjacent: Vec<Vec<usize>>,
}
impl Builder<'_> {
    fn boundary(&mut self, file: &File, k: Id, surface: Id) -> Result<(Vec<Vec<V>>, bool)> {
        let name = file.kind(k)?;
        if !matches!(name, "FACE_BOUND" | "FACE_OUTER_BOUND") {
            return Err(Unsupported);
        }
        let b = file.args(k, name, 3)?;
        let positive = flag(b[2])?;
        let links = refs(file.args(id(b[1])?, "EDGE_LOOP", 2)?[1])?;
        let mut first = None;
        let mut last = None;
        let mut cuts = vec![];
        let mut ring = vec![];
        for link in links {
            let oe = file.args(link, "ORIENTED_EDGE", 5)?;
            let key = id(oe[3])?;
            let forward = flag(oe[4])?;
            let edge = match self.edges.entry(key) {
                std::collections::btree_map::Entry::Occupied(v) => v.into_mut(),
                std::collections::btree_map::Entry::Vacant(v) => {
                    v.insert(file.edge(key, self.scale, self.angle, self.refine_circles)?)
                }
            };
            let current = self.mesh.faces;
            let sense = forward == positive;
            if let Some((other, orientation)) = edge.owner {
                if edge.paired || orientation == sense || (other == current) != edge.seam {
                    return Err(Invalid);
                }
                edge.paired = true;
                self.adjacent[current].push(other);
                self.adjacent[other].push(current);
            } else {
                edge.owner = Some((current, sense));
                if edge.seam {
                    let args = file.args(key, "EDGE_CURVE", 5)?;
                    let (a, b) = (file.vertex(edge.a)?, file.vertex(edge.b)?);
                    let (p, q) = if flag(args[4])? { (a, b) } else { (b, a) };
                    file.validate_seam(id(args[3])?, surface, p, q, self.scale, self.angle)?;
                }
            }
            let (a, b) = if forward {
                (edge.a, edge.b)
            } else {
                (edge.b, edge.a)
            };
            first.get_or_insert(a);
            if last.is_some() && last != Some(a) {
                return Err(Invalid);
            }
            last = Some(b);
            if edge.seam {
                cuts.push((key, forward, ring.len()));
                continue;
            }
            self.budget.spend(edge.points.len())?;
            if ring.len() + edge.points.len() > 4096 {
                return Err(Limit);
            }
            if forward {
                ring.extend_from_slice(&edge.points[1..]);
            } else {
                ring.extend(edge.points.iter().rev().skip(1).copied());
            }
        }
        if first != last || ring.len() < 3 {
            return Err(Invalid);
        }
        if cuts.is_empty() {
            return Ok((vec![ring], false));
        }
        if cuts.len() != 2 || cuts[0].0 != cuts[1].0 || cuts[0].1 == cuts[1].1 {
            return Err(Unsupported);
        }
        ring.rotate_left(cuts[0].2);
        let other = ring.split_off(cuts[1].2 - cuts[0].2);
        Ok((vec![ring, other], true))
    }
    fn face(&mut self, file: &File, k: Id) -> Result<()> {
        let a = file.args(k, "ADVANCED_FACE", 4)?;
        let surface = file.surface_in(id(a[2])?, self.angle)?;
        let sense = if flag(a[3])? { 1. } else { -1. };
        let mut rings = vec![];
        let mut band = false;
        let bounds = refs(a[1])?;
        if bounds.len() > 64 {
            return Err(Limit);
        }
        for b in bounds {
            let (loops, cut) = self.boundary(file, b, id(a[2])?)?;
            rings.extend(loops);
            band |= cut;
        }
        let tris = if band {
            band::band(&surface, rings, self.budget)?
        } else {
            trim::patch(&surface, rings, self.budget)?
        };
        if tris.is_empty() {
            return Err(Incomplete);
        }
        for t in tris {
            self.append(t, &surface, sense)?;
        }
        self.mesh.faces += 1;
        Ok(())
    }
    fn append(&mut self, t: Triangle, s: &Surface, sign: f64) -> Result<()> {
        let mesh = &mut self.mesh;
        if mesh.indices.len() >= MAX_INDICES {
            return Err(Limit);
        }
        let first = mesh.indices.len() as u32;
        for p in t {
            let normal = s.normal(p, 0.025 / self.scale)? * sign;
            mesh.positions.push((p * self.scale).position()?);
            mesh.normals.push(normal.array());
        }
        let [a, b, c] = t;
        let cross = (b - a).cross(c - a);
        let n = s.normal(a, 0.025 / self.scale)? * sign;
        if cross.norm() < 1e-14 {
            return Err(Incomplete);
        }
        if cross.dot(n) > 0. {
            mesh.indices.extend([first, first + 1, first + 2])
        } else {
            mesh.indices.extend([first, first + 2, first + 1])
        }
        Ok(())
    }
}

type Key = [u32; 3];
fn key(p: [f32; 3]) -> Key {
    p.map(|n| if n == 0. { 0 } else { n.to_bits() })
}
impl Mesh {
    fn record_face(&mut self, id: Id, vertex: usize, index: usize) {
        self.face_ranges.push([
            id,
            vertex as u32,
            index as u32,
            (self.indices.len() - index) as u32,
        ]);
    }
    fn record_body(&mut self, id: Id, start: usize, len: usize, surface: bool) {
        self.bodies
            .push([id, start as u32, len as u32, u32::from(surface)]);
    }
    fn check(&mut self) -> Result<()> {
        let mut edges = BTreeMap::new();
        let origin = self.point(0);
        for tri in self.indices.as_chunks::<3>().0 {
            let (a, b, c) = (self.point(tri[0]), self.point(tri[1]), self.point(tri[2]));
            let cross = (b - a).cross(c - a);
            if cross.norm() <= 1e-12 {
                return Err(Incomplete);
            }
            self.volume += (a - origin).dot(cross) / 6.;
            for j in 0..3 {
                let a = key(self.positions[tri[j] as usize]);
                let b = key(self.positions[tri[(j + 1) % 3] as usize]);
                let usage = edges.entry((a.min(b), a.max(b))).or_insert((0, 0));
                usage.0 += 1;
                usage.1 += if a < b { 1 } else { -1 };
                if usage.0 > 2 {
                    return Err(Incomplete);
                }
            }
        }
        if self.volume <= 0. || !self.volume.is_finite() || edges.values().any(|&x| x != (2, 0)) {
            return Err(Incomplete);
        }
        Ok(())
    }
    fn point(&self, i: u32) -> V {
        let [x, y, z] = self.positions[i as usize];
        V(x as f64, y as f64, z as f64)
    }
    /// Copy or bake one body instance from `proto` into `self` with zero orphan
    /// index segments, enforcing physical 1M-vertex / 3M-index limits and
    /// preserving `face_ranges`, `colours`, `opacities`, and `materials` invariants.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn commit_proto_instance(
        &mut self,
        proto: &Mesh,
        part_id: Id,
        proto_range: [usize; 4],
        surface: bool,
        pose: Transform,
        whole_override: Option<style::Appearance>,
        face_overrides: &BTreeMap<Id, style::Appearance>,
        shared_ranges: &mut BTreeMap<Id, [usize; 4]>,
    ) -> Result<()> {
        if self.instances.len() >= 512 {
            return Err(Limit);
        }
        let [pv, pn, pi, pm] = proto_range;
        let rigid = pose.is_rigid();
        let simple_override =
            whole_override.is_none_or(|a| a.opacity >= 1. && !a.has_custom_material());
        let can_share = rigid && face_overrides.is_empty() && simple_override;

        let push_raw_copy = |dst: &mut Mesh| -> Result<[usize; 4]> {
            if dst.positions.len() + pn > 1_000_000 || dst.indices.len() + pm > 3_000_000 {
                return Err(Limit);
            }
            let dv = dst.positions.len();
            let di = dst.indices.len();
            let prev_v = dv;
            dst.positions
                .extend_from_slice(&proto.positions[pv..pv + pn]);
            dst.normals.extend_from_slice(&proto.normals[pv..pv + pn]);
            let need_colors = !dst.colours.is_empty() || !proto.colours.is_empty();
            if need_colors {
                if dst.colours.len() < prev_v {
                    dst.colours.resize(prev_v, style::Appearance::default().rgb);
                }
                if !proto.colours.is_empty() {
                    dst.colours.extend_from_slice(&proto.colours[pv..pv + pn]);
                } else {
                    dst.colours
                        .resize(dst.positions.len(), style::Appearance::default().rgb);
                }
            }
            let need_opac = !dst.opacities.is_empty() || !proto.opacities.is_empty();
            if need_opac {
                if dst.opacities.len() < prev_v {
                    dst.opacities.resize(prev_v, 1.);
                }
                if !proto.opacities.is_empty() {
                    dst.opacities
                        .extend_from_slice(&proto.opacities[pv..pv + pn]);
                } else {
                    dst.opacities.resize(dst.positions.len(), 1.);
                }
            }
            let need_mats = !dst.materials.is_empty() || !proto.materials.is_empty();
            if need_mats {
                let def_mat = [style::DEFAULT_ROUGHNESS, style::DEFAULT_METALNESS];
                if dst.materials.len() < prev_v {
                    dst.materials.resize(prev_v, def_mat);
                }
                if !proto.materials.is_empty() {
                    dst.materials
                        .extend_from_slice(&proto.materials[pv..pv + pn]);
                } else {
                    dst.materials.resize(dst.positions.len(), def_mat);
                }
            }
            for &idx in &proto.indices[pi..pi + pm] {
                dst.indices.push((idx as usize - pv + dv) as u32);
            }
            for &[fid, fv, fi, fn_cnt] in &proto.face_ranges {
                let fi_u = fi as usize;
                if fi_u >= pi && fi_u < pi + pm {
                    dst.face_ranges.push([
                        fid,
                        (fv as usize - pv + dv) as u32,
                        (fi_u - pi + di) as u32,
                        fn_cnt,
                    ]);
                }
            }
            dst.faces += proto
                .face_ranges
                .iter()
                .filter(|r| {
                    let fi_u = r[2] as usize;
                    fi_u >= pi && fi_u < pi + pm
                })
                .count();
            Ok([dv, pn, di, pm])
        };

        // Shared rigid instances accumulate unique prototype buffer volume once;
        // baked (scaled/mirrored/overridden) instances own distinct vertex buffers
        // and each contributes its baked volume to `self.volume`.
        if can_share {
            let range = if let Some(&cached) = shared_ranges.get(&part_id) {
                cached
            } else {
                let copied = push_raw_copy(self)?;
                if !surface {
                    let [_, _, di, dm] = copied;
                    let origin = self.point(self.indices[di]);
                    let mut vol = 0.;
                    for &[a, b, c] in self.indices[di..di + dm].as_chunks::<3>().0 {
                        let (pa, pb, pc) = (
                            self.point(a) - origin,
                            self.point(b) - origin,
                            self.point(c) - origin,
                        );
                        vol += pa.dot(pb.cross(pc)) / 6.;
                    }
                    self.volume += vol;
                }
                shared_ranges.insert(part_id, copied);
                copied
            };
            let [v, n, i, m] = range;
            let mut row = [0.; 20];
            for (j, x) in [v, n, i, m].iter().enumerate() {
                row[j] = *x as f32;
            }
            for (chunk, axis) in row[4..16]
                .as_chunks_mut::<3>()
                .0
                .iter_mut()
                .zip([pose.x, pose.y, pose.z, pose.o])
            {
                chunk.copy_from_slice(&axis.position()?);
            }
            if let Some(app) = whole_override {
                row[16..19].copy_from_slice(&app.rgb);
                row[19] = 1.;
            }
            self.instances.push(row);
            self.record_body(part_id, i, m, surface);
            return Ok(());
        }

        // Bake transformed and/or overridden copy directly into `self`.
        let [dv, dn, di, dm] = push_raw_copy(self)?;
        if !rigid {
            let det = pose.det();
            let nmat = pose.normal_matrix()?;
            for k in 0..dn {
                let p = self.point((dv + k) as u32);
                self.positions[dv + k] = pose.apply(p).position()?;
                let [nx, ny, nz] = self.normals[dv + k];
                let n = nmat[0] * (nx as f64) + nmat[1] * (ny as f64) + nmat[2] * (nz as f64);
                self.normals[dv + k] = n.unit()?.array();
            }
            if det < 0. {
                for tri in self.indices[di..di + dm].as_chunks_mut::<3>().0 {
                    tri.swap(1, 2);
                }
            }
            let origin = self.point(self.indices[di]);
            let mut vol = 0.;
            for &[a, b, c] in self.indices[di..di + dm].as_chunks::<3>().0 {
                let (pa, pb, pc) = (self.point(a), self.point(b), self.point(c));
                let cross = (pb - pa).cross(pc - pa);
                if cross.norm() <= 1e-15 {
                    return Err(Incomplete);
                }
                let avg_n = [a, b, c].into_iter().fold(V::default(), |s, idx| {
                    let [nx, ny, nz] = self.normals[idx as usize];
                    s + V(nx as f64, ny as f64, nz as f64)
                });
                if cross.dot(avg_n) <= 0. {
                    return Err(Incomplete);
                }
                if !surface {
                    vol += (pa - origin).dot(cross) / 6.;
                }
            }
            if !surface && (!vol.is_finite() || vol <= 0.) {
                return Err(Incomplete);
            }
            if !surface {
                self.volume += vol;
            }
        } else if !surface {
            let origin = self.point(self.indices[di]);
            let mut vol = 0.;
            for &[a, b, c] in self.indices[di..di + dm].as_chunks::<3>().0 {
                let (pa, pb, pc) = (
                    self.point(a) - origin,
                    self.point(b) - origin,
                    self.point(c) - origin,
                );
                vol += pa.dot(pb.cross(pc)) / 6.;
            }
            self.volume += vol;
        }

        // Apply whole/part override and per-face overrides onto baked vertices.
        let need_col = whole_override.is_some() || !face_overrides.is_empty();
        let need_opac = whole_override.is_some_and(|a| a.opacity < 1.)
            || face_overrides.values().any(|a| a.opacity < 1.);
        let need_mat = whole_override.is_some_and(|a| a.has_custom_material())
            || face_overrides.values().any(|a| a.has_custom_material());
        if need_col && self.colours.len() < self.positions.len() {
            self.colours
                .resize(self.positions.len(), style::Appearance::default().rgb);
        }
        if need_opac && self.opacities.len() < self.positions.len() {
            self.opacities.resize(self.positions.len(), 1.);
        }
        if need_mat && self.materials.len() < self.positions.len() {
            self.materials.resize(
                self.positions.len(),
                [style::DEFAULT_ROUGHNESS, style::DEFAULT_METALNESS],
            );
        }
        if let Some(app) = whole_override {
            for k in dv..dv + dn {
                self.colours[k] = app.rgb;
                if !self.opacities.is_empty() {
                    self.opacities[k] = app.opacity;
                }
                if !self.materials.is_empty() {
                    self.materials[k] = [app.roughness, app.metalness];
                }
            }
        }
        if !face_overrides.is_empty() {
            // Find the slice of face_ranges we just pushed for this baked body.
            let body_end = dv + dn;
            let mut body_faces = Vec::new();
            for &[fid, fv, fi, _] in &self.face_ranges {
                if (fi as usize) >= di && (fi as usize) < di + dm {
                    body_faces.push((fid, fv as usize));
                }
            }
            for w in 0..body_faces.len() {
                let (fid, f_start) = body_faces[w];
                let f_end = if w + 1 < body_faces.len() {
                    body_faces[w + 1].1
                } else {
                    body_end
                };
                if let Some(&app) = face_overrides.get(&fid) {
                    for k in f_start..f_end {
                        self.colours[k] = app.rgb;
                        if !self.opacities.is_empty() {
                            self.opacities[k] = app.opacity;
                        }
                        if !self.materials.is_empty() {
                            self.materials[k] = [app.roughness, app.metalness];
                        }
                    }
                }
            }
        }

        let final_pose = if rigid { pose } else { Transform::identity() };
        let mut row = [0.; 20];
        for (j, x) in [dv, dn, di, dm].iter().enumerate() {
            row[j] = *x as f32;
        }
        for (chunk, axis) in row[4..16].as_chunks_mut::<3>().0.iter_mut().zip([
            final_pose.x,
            final_pose.y,
            final_pose.z,
            final_pose.o,
        ]) {
            chunk.copy_from_slice(&axis.position()?);
        }
        self.instances.push(row);
        self.record_body(part_id, di, dm, surface);
        Ok(())
    }
}

const MAX_INDICES: usize = 300_000;
pub fn parse(bytes: &[u8]) -> Result<Mesh> {
    let file = File::read(bytes)?;
    let use_scene = file
        .ids("SHAPE_REPRESENTATION_RELATIONSHIP")
        .next()
        .is_some()
        || file.ids("SHAPE_REPRESENTATION").nth(1).is_some()
        || representation::has_geometry_mapped_item(&file)?
        || file.has_transform_operator_3d()?;
    let mut mesh = if tessellated::applies(&file) {
        tessellated::build(&file)?
    } else if let Some(mesh) = representation::standalone(&file)? {
        mesh
    } else if use_scene {
        scene::build(&file)?
    } else {
        match assembly::build(&file) {
            Ok(mesh) => mesh,
            Err(Unsupported)
                if file.ids("NEXT_ASSEMBLY_USAGE_OCCURRENCE").next().is_some()
                    && file.ids("SHAPE_DEFINITION_REPRESENTATION").next().is_some() =>
            {
                scene::build(&file)?
            }
            Err(Unsupported)
                if file.ids("NEXT_ASSEMBLY_USAGE_OCCURRENCE").next().is_none()
                    && file.ids("SHAPE_DEFINITION_REPRESENTATION").next().is_some() =>
            {
                representation::standalone_forced(&file)?
            }
            Err(e) => return Err(e),
        }
    };
    if !mesh.opacities.iter().any(|&a| a < 1.) {
        mesh.opacities.clear();
    }
    if !mesh.materials.iter().any(|&[r, m]| {
        (r - style::DEFAULT_ROUGHNESS).abs() > 1e-4 || (m - style::DEFAULT_METALNESS).abs() > 1e-4
    }) {
        mesh.materials.clear();
    }
    Ok(mesh)
}

fn solid(
    file: &File,
    faces: &[Id],
    scale: f64,
    colours: &BTreeMap<Id, style::Appearance>,
    budget: &mut Budget,
    refine_circles: bool,
    angle: f64,
) -> Result<Mesh> {
    let mut b = Builder {
        refine_circles,
        scale,
        angle,
        mesh: Mesh::default(),
        edges: BTreeMap::new(),
        budget,
        adjacent: vec![vec![]; faces.len()],
    };
    let has_transparency = colours.values().any(|a| a.opacity < 1.);
    let has_materials = colours.values().any(|a| a.has_custom_material());
    for &f in faces {
        let vertex = b.mesh.positions.len();
        let index = b.mesh.indices.len();
        b.face(file, f)?;
        b.mesh.record_face(f, vertex, index);
        if !colours.is_empty() {
            let app = colours.get(&f).copied().unwrap_or_default();
            b.mesh.colours.resize(b.mesh.positions.len(), app.rgb);
            if has_transparency {
                b.mesh.opacities.resize(b.mesh.positions.len(), app.opacity);
            }
            if has_materials {
                b.mesh
                    .materials
                    .resize(b.mesh.positions.len(), [app.roughness, app.metalness]);
            }
        }
    }
    if b.edges.values().any(|e| !e.paired) || b.mesh.positions.is_empty() {
        return Err(Incomplete);
    }
    let mut visited = vec![false; b.adjacent.len()];
    let mut stack = vec![0];
    while let Some(i) = stack.pop() {
        if !visited[i] {
            visited[i] = true;
            stack.extend_from_slice(&b.adjacent[i])
        }
    }
    if visited.contains(&false) {
        return Err(Incomplete);
    }
    b.mesh.check()?;
    Ok(b.mesh)
}
