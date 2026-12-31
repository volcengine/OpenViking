//! Direct EDGE_CURVE boundaries used by explicit solid and surface models.
use crate::{
    geometry::*, part21::*, patch, spline, style::Appearance, trim::Budget, Error::*, Mesh, Result,
};
use std::collections::{BTreeMap, BTreeSet};
use std::f64::consts::{PI, TAU};
struct Edge {
    a: Id,
    b: Id,
    points: Vec<V>,
    uses: i8,
    count: u8,
    owner: Id,
}
#[allow(clippy::too_many_arguments)]
pub(crate) fn sample_curve_for_edge(
    f: &File,
    k: Id,
    a: Id,
    b: Id,
    p: V,
    q: V,
    same: bool,
    scale: f64,
    angle: f64,
) -> Result<Vec<V>> {
    let tol = 0.025 / scale;
    match f.kind(k)? {
        "B_SPLINE_CURVE_WITH_KNOTS"
        | "QUASI_UNIFORM_CURVE"
        | "UNIFORM_CURVE"
        | "BEZIER_CURVE"
        | "" => spline::sample(f, k, p, q, same, tol),
        "CIRCLE" | "ELLIPSE" => {
            let circle = f.kind(k)? == "CIRCLE";
            let c = f.args(k, f.kind(k)?, if circle { 3 } else { 4 })?;
            let frame = f.frame(id(c[1])?)?;
            let r = number(c[2])?;
            let s = if circle { r } else { number(c[3])? };
            if r <= 0. || s <= 0. {
                return Err(Invalid);
            }
            let angle_at = |v: V| {
                let l = frame.local(v);
                (l.1 / s).atan2(l.0 / r)
            };
            let at = |t: f64| frame.o + frame.x * (r * t.cos()) + frame.y * (s * t.sin());
            let sign = if same { 1. } else { -1. };
            let start = angle_at(p);
            let end = angle_at(q);
            if (p - at(start)).norm() > tol || (q - at(end)).norm() > tol {
                return Err(Invalid);
            }
            let span = if a == b {
                TAU
            } else {
                ((end - start) * sign).rem_euclid(TAU)
            };
            let delta = (2. * (1. - 0.48 * tol / r.max(s)).clamp(-1., 1.).acos()).min(PI / 16.);
            let n = (span / delta).ceil() as usize;
            if !(1..=2048).contains(&n) {
                return Err(Limit);
            }
            let mut v = vec![p];
            for j in 1..n {
                v.push(at(start + sign * span * (j as f64 / n as f64)))
            }
            v.push(q);
            Ok(v)
        }
        "OFFSET_CURVE_3D" => patch::sample_offset_curve_3d(f, k, p, q, same, tol),
        "POLYLINE"
        | "TRIMMED_CURVE"
        | "COMPOSITE_CURVE"
        | "COMPOSITE_CURVE_ON_SURFACE"
        | "BOUNDARY_CURVE"
        | "OUTER_BOUNDARY_CURVE" => {
            crate::curve::sample_edge_curve(f, k, p, q, same, scale, angle, tol)
        }
        _ => f.sample(k, p, q, same, scale),
    }
}
fn edge(f: &File, key: Id, scale: f64, angle: f64) -> Result<Edge> {
    let args = f.args(key, "EDGE_CURVE", 5)?;
    let (a, b, k, same) = (
        id(args[1])?,
        id(args[2])?,
        f.curve(id(args[3])?)?.0,
        flag(args[4])?,
    );
    let (p, q) = (f.vertex(a)?, f.vertex(b)?);
    let points = sample_curve_for_edge(f, k, a, b, p, q, same, scale, angle)?;
    Ok(Edge {
        a,
        b,
        points,
        uses: 0,
        count: 0,
        owner: 0,
    })
}
struct Body<'a> {
    adjacent: BTreeMap<Id, Vec<Id>>,
    samples: Budget,
    f: &'a File,
    scale: f64,
    angle: f64,
    mesh: &'a mut Mesh,
    budget: Budget,
    colors: BTreeMap<Id, Appearance>,
    has_transparency: bool,
    has_materials: bool,
    faces: BTreeSet<Id>,
    shells: BTreeSet<Id>,
}
impl Body<'_> {
    fn face(
        &mut self,
        k: Id,
        edges: &mut BTreeMap<Id, Edge>,
        appearance: Appearance,
        rev: bool,
    ) -> Result<()> {
        if !self.faces.insert(k) {
            return Err(Incomplete);
        }
        let a = self.f.args(k, "ADVANCED_FACE", 4)?;
        let surface = id(a[2])?;
        let sense = if flag(a[3])? != rev { 1. } else { -1. };
        let mut rings = vec![];
        let mut poles = vec![];
        let mut outer_count = 0usize;
        let bounds = refs(a[1])?;
        if bounds.len() > 64 {
            return Err(Limit);
        }
        let mut samples = Budget(16384);
        for key in bounds {
            let kind = self.f.kind(key)?;
            if !matches!(kind, "FACE_OUTER_BOUND" | "FACE_BOUND") {
                return Err(Unsupported);
            }
            let b = self.f.args(key, kind, 3)?;
            let loop_id = id(b[1])?;
            if self.f.kind(loop_id)? == "VERTEX_LOOP" {
                let vl = self.f.args(loop_id, "VERTEX_LOOP", 2)?;
                let apex = self.f.vertex(id(vl[1])?)?;
                poles.push(apex);
                if kind == "FACE_OUTER_BOUND" {
                    outer_count += 1;
                }
                continue;
            }
            let links = refs(self.f.args(loop_id, "EDGE_LOOP", 2)?[1])?;
            let positive = flag(b[2])?;
            let mut ring = Vec::<(V, [Id; 2])>::new();
            let mut previous = 0;
            let (mut first, mut prev) = (None, None);
            for link in links {
                let l = self.f.args(link, "ORIENTED_EDGE", 5)?;
                let index = id(l[3])?;
                let forward = flag(l[4])?;
                let e = match edges.entry(index) {
                    std::collections::btree_map::Entry::Occupied(i) => i.into_mut(),
                    std::collections::btree_map::Entry::Vacant(i) => {
                        i.insert(edge(self.f, index, self.scale, self.angle)?)
                    }
                };
                if e.count >= 2 {
                    return Err(Invalid);
                }
                if e.count == 0 {
                    self.samples.spend(e.points.len())?;
                    e.owner = k;
                } else {
                    self.adjacent.entry(k).or_default().push(e.owner);
                    self.adjacent.entry(e.owner).or_default().push(k);
                }
                e.count += 1;
                e.uses += if forward == positive { 1 } else { -1 };
                let (p, q) = if forward { (e.a, e.b) } else { (e.b, e.a) };
                if prev.is_some_and(|k| k != p) {
                    return Err(Incomplete);
                }
                first.get_or_insert(p);
                prev = Some(q);
                samples.spend(e.points.len())?;
                self.budget.spend(e.points.len())?;
                if ring.len() + e.points.len() > 8192 {
                    return Err(Limit);
                }
                // Retain both incident curve IDs at a trim corner. Reversing a
                // ring preserves membership, even across the closing edge.
                for i in 0..e.points.len() - 1 {
                    let j = if forward { i } else { e.points.len() - 1 - i };
                    ring.push((e.points[j], [previous, index]));
                    previous = index;
                }
            }
            if first != prev {
                return Err(Incomplete);
            }
            ring.first_mut().ok_or(Incomplete)?.1[0] = previous;
            if !positive {
                ring.reverse()
            }
            // Merge tangent-continuous adjacent edges into one logical trim
            // chain so multi-segment arcs and intersection curves receive the
            // same diagonal-flip and interior-subdivision protection as single
            // edges without altering sharp-corner faces.
            let n = ring.len();
            if n >= 3 {
                let mut parent = BTreeMap::<Id, Id>::new();
                let find = |parent: &BTreeMap<Id, Id>, mut x: Id| {
                    while let Some(&p) = parent.get(&x) {
                        if p == x {
                            break;
                        }
                        x = p;
                    }
                    x
                };
                for i in 0..n {
                    let [e0, e1] = ring[i].1;
                    if e0 == e1 || e0 == 0 || e1 == 0 {
                        continue;
                    }
                    let a = ring[(i + n - 1) % n].0;
                    let b = ring[i].0;
                    let c = ring[(i + 1) % n].0;
                    if let (Ok(d0), Ok(d1)) = ((b - a).unit(), (c - b).unit()) {
                        if d0.dot(d1) > 0.98 {
                            let r0 = find(&parent, e0);
                            let r1 = find(&parent, e1);
                            if r0 != r1 {
                                parent.insert(r0.max(r1), r0.min(r1));
                            }
                        }
                    }
                }
                if !parent.is_empty() {
                    for (_, inc) in &mut ring {
                        inc[0] = find(&parent, inc[0]);
                        inc[1] = find(&parent, inc[1]);
                    }
                }
            }
            if kind == "FACE_OUTER_BOUND" {
                outer_count += 1;
                if outer_count == 1 {
                    rings.insert(0, ring);
                } else {
                    rings.push(ring);
                }
            } else {
                rings.push(ring);
            }
        }
        let outer = outer_count == 1 && poles.is_empty();
        if rings.is_empty() || rings.len() > 64 {
            return Err(Unsupported);
        }
        let mut boundary = std::collections::HashMap::new();
        let mut mark = |p: [f32; 3], q: [f32; 3], sign: i32| {
            let (a, b) = (crate::key(p), crate::key(q));
            if a != b {
                *boundary.entry((a.min(b), a.max(b))).or_insert(0) +=
                    if a < b { sign } else { -sign };
            }
        };
        for ring in &rings {
            for (&(a, _), &(b, _)) in ring.iter().zip(ring.iter().cycle().skip(1)) {
                mark(
                    (a * self.scale).position()?,
                    (b * self.scale).position()?,
                    -1,
                );
            }
        }
        let mut m = patch::mesh(
            self.f,
            surface,
            patch::Bounds {
                rings,
                poles,
                has_outer: outer,
                outward: sense * (if rev { -1. } else { 1. }) > 0.,
            },
            self.scale,
            &mut self.budget,
            self.angle,
        )?;
        let out = &mut self.mesh;
        let base = out.positions.len();
        if base + m.vertices.len() > 1_000_000
            || out.indices.len() + m.triangles.len() * 3 > 3_000_000
        {
            return Err(Limit);
        }
        let app = self.colors.get(&k).copied().unwrap_or(appearance);
        for v in &m.vertices {
            out.positions.push((v.p * self.scale).position()?);
            out.normals.push((v.normal * sense).array());
            out.colours.push(app.rgb);
            if self.has_transparency {
                out.opacities.push(app.opacity);
            }
            if self.has_materials {
                out.materials.push([app.roughness, app.metalness]);
            }
        }
        repair_collinear(out, base, &mut m.triangles)?;
        let mut signed = 0.;
        let mut emitted = 0;
        for [x, y, z] in m.triangles {
            let (a, b, c) = (m.vertices[x], m.vertices[y], m.vertices[z]);
            let cross = (b.p - a.p).cross(c.p - a.p);
            signed += cross.dot(a.normal + b.normal + c.normal);
            let t = if rev { [x, z, y] } else { [x, y, z] };
            let t = t.map(|j| (j + base) as u32);
            let [i, j, k] = t.map(|q| out.point(q));
            if (j - i).cross(k - i).norm() < 1e-15 {
                continue;
            }
            for (a, b) in [(x, y), (y, z), (z, x)] {
                mark(out.positions[base + a], out.positions[base + b], 1)
            }
            out.indices.extend(t);
            emitted += 1;
        }
        if emitted == 0 || signed * sense * (if rev { -1. } else { 1. }) <= 0. {
            return Err(Incomplete);
        }
        if boundary.values().any(|&n| n != 0) {
            return Err(Incomplete);
        }
        out.faces += 1;
        Ok(())
    }
    fn shell(&mut self, key: Id, open: bool, rev: bool, appearance: Appearance) -> Result<()> {
        if !self.shells.insert(key) {
            return Err(Incomplete);
        }
        let name = match self.f.kind(key)? {
            "OPEN_SHELL" if open => "OPEN_SHELL",
            "CONNECTED_FACE_SET" if open => "CONNECTED_FACE_SET",
            "CLOSED_SHELL" => "CLOSED_SHELL",
            _ => return Err(Unsupported),
        };
        let faces = refs(self.f.args(key, name, 2)?[1])?;
        if faces.is_empty() {
            return Err(Incomplete);
        }
        let mut edges = BTreeMap::new();
        let start = self.mesh.indices.len();
        let first = self.mesh.positions.len();
        let first_face = self.mesh.face_ranges.len();
        self.adjacent.clear();
        for &face in &faces {
            let vertex = self.mesh.positions.len();
            let index = self.mesh.indices.len();
            self.face(face, &mut edges, appearance, rev)?;
            self.mesh.record_face(face, vertex, index);
        }
        let mut reached = BTreeSet::new();
        let mut stack = vec![faces[0]];
        while let Some(face) = stack.pop() {
            if reached.insert(face) {
                if let Some(next) = self.adjacent.get(&face) {
                    stack.extend(next.iter().copied())
                }
            }
        }
        if reached.len() != faces.len() {
            return Err(Incomplete);
        }
        // Resolve coincident ears after the entire shell is known. This
        // keeps the choice independent of the order of faces in the file.
        let mut ranges = BTreeMap::new();
        for &row in &self.mesh.face_ranges[first_face..] {
            ranges.insert(row[0], row);
        }
        for (&face, &[_, _, index, count]) in &ranges {
            if count != 6 {
                continue;
            }
            let Some(adjacent) = self.adjacent.get(&face) else {
                continue;
            };
            if adjacent.len() != 4 {
                continue;
            }
            let repeated = adjacent
                .iter()
                .copied()
                .filter(|id| adjacent.iter().filter(|v| *v == id).count() == 2)
                .collect::<BTreeSet<_>>();
            if repeated.is_empty() {
                continue;
            }
            let surface = id(self.f.args(face, "ADVANCED_FACE", 4)?[2])?;
            if self.f.kind(surface)? != "PLANE" {
                continue;
            }
            let neighbours = repeated
                .iter()
                .filter_map(|key| ranges.get(key).copied())
                .collect::<Vec<_>>();
            separate_quad(self.mesh, index as usize, &neighbours, &mut self.budget)?;
        }
        if !open {
            let origin = self.mesh.point(self.mesh.indices[start]);
            let mut volume = 0.;
            for &[a, b, c] in self.mesh.indices[start..].as_chunks::<3>().0 {
                let p = |i| self.mesh.point(i) - origin;
                volume += p(a).dot(p(b).cross(p(c))) / 6.;
            }
            if !volume.is_finite() || volume == 0. || (!rev && volume < 0.) {
                return Err(Incomplete);
            }
            // Some exporters already orient the underlying shell towards
            // the void. Use the signed volume to avoid reversing it twice.
            if rev && volume > 0. {
                for t in self.mesh.indices[start..].as_chunks_mut::<3>().0 {
                    t.swap(1, 2)
                }
                for n in &mut self.mesh.normals[first..] {
                    *n = n.map(|x| -x)
                }
                volume = -volume;
            }
            self.mesh.volume += volume;
        }
        if edges
            .values()
            .any(|e| !(open && e.count == 1) && e.uses != 0)
        {
            return Err(Incomplete);
        }
        Ok(())
    }
    fn bounded_surface(&mut self, surf_id: Id, default_app: Appearance) -> Result<()> {
        let app = self.colors.get(&surf_id).copied().unwrap_or(default_app);
        let tol = 0.025 / self.scale;
        let (basis_id, rings, has_outer) = match self.f.kind(surf_id)? {
            "CURVE_BOUNDED_SURFACE" => {
                let a = self.f.args(surf_id, "CURVE_BOUNDED_SURFACE", 4)?;
                let basis = id(a[1])?;
                let implicit_outer = flag(a[3])?;
                let bounds = if a[2] == "()" {
                    Vec::new()
                } else {
                    refs(a[2])?
                };
                if bounds.len() > 64 || (!implicit_outer && bounds.is_empty()) {
                    return Err(Unsupported);
                }
                let mut rings = Vec::new();
                let mut outer_count = 0usize;
                let mut implicit_is_band = false;
                if implicit_outer {
                    let outer_rings = patch::sample_bounded_surface_outer(
                        self.f, basis, self.scale, self.angle, true,
                    )?;
                    implicit_is_band = outer_rings.len() > 1;
                    rings.extend(outer_rings);
                }
                for b_id in bounds {
                    let bk = self.f.kind(b_id)?;
                    if !matches!(bk, "BOUNDARY_CURVE" | "OUTER_BOUNDARY_CURVE") {
                        return Err(Unsupported);
                    }
                    if bk == "OUTER_BOUNDARY_CURVE" {
                        if implicit_outer {
                            return Err(Invalid);
                        }
                        outer_count += 1;
                        if outer_count > 1 {
                            return Err(Invalid);
                        }
                    }
                    let ring = crate::curve::sample_closed_loop(
                        self.f, b_id, self.scale, self.angle, tol,
                    )?;
                    if bk == "OUTER_BOUNDARY_CURVE" {
                        rings.insert(0, ring);
                    } else {
                        rings.push(ring);
                    }
                }
                (
                    basis,
                    rings,
                    (implicit_outer && !implicit_is_band) || outer_count == 1,
                )
            }
            "RECTANGULAR_TRIMMED_SURFACE" | "OFFSET_SURFACE" => {
                let rings = patch::sample_bounded_surface_outer(
                    self.f, surf_id, self.scale, self.angle, false,
                )?;
                let has_outer = rings.len() == 1;
                (surf_id, rings, has_outer)
            }
            _ => return Err(Unsupported),
        };
        let mut m = patch::mesh_unoriented(
            self.f,
            basis_id,
            rings,
            has_outer,
            self.scale,
            &mut self.budget,
            self.angle,
        )?;
        let out = &mut self.mesh;
        let v_start = out.positions.len();
        let i_start = out.indices.len();
        if v_start + m.vertices.len() > 1_000_000 || i_start + m.triangles.len() * 3 > 3_000_000 {
            return Err(Limit);
        }
        for v in &m.vertices {
            out.positions.push((v.p * self.scale).position()?);
            out.normals.push(v.normal.array());
            out.colours.push(app.rgb);
            if self.has_transparency {
                out.opacities.push(app.opacity);
            }
            if self.has_materials {
                out.materials.push([app.roughness, app.metalness]);
            }
        }
        repair_collinear(out, v_start, &mut m.triangles)?;
        let mut emitted = 0usize;
        for [x, y, z] in m.triangles {
            let t = [x, y, z].map(|j| (j + v_start) as u32);
            let [i, j, k] = t.map(|q| out.point(q));
            if (j - i).cross(k - i).norm() < 1e-15 {
                continue;
            }
            out.indices.extend(t);
            emitted += 1;
        }
        if emitted == 0 {
            return Err(Incomplete);
        }
        out.faces += 1;
        out.record_face(surf_id, v_start, i_start);
        Ok(())
    }
    fn part(&mut self, k: Id) -> Result<()> {
        let appearance = self.colors.get(&k).copied().unwrap_or_default();
        match self.f.kind(k)? {
            "MANIFOLD_SOLID_BREP" => self.shell(
                id(self.f.args(k, "MANIFOLD_SOLID_BREP", 2)?[1])?,
                false,
                false,
                appearance,
            ),
            "BREP_WITH_VOIDS" => {
                let a = self.f.args(k, "BREP_WITH_VOIDS", 3)?;
                self.shell(id(a[1])?, false, false, appearance)?;
                for inner in refs(a[2])? {
                    let b = self.f.args(inner, "ORIENTED_CLOSED_SHELL", 4)?;
                    if flag(b[3])? {
                        return Err(Unsupported);
                    }
                    self.shell(id(b[2])?, false, true, appearance)?;
                }
                Ok(())
            }
            "SHELL_BASED_SURFACE_MODEL" => {
                for shell in refs(self.f.args(k, "SHELL_BASED_SURFACE_MODEL", 2)?[1])? {
                    self.shell(shell, true, false, appearance)?
                }
                Ok(())
            }
            "FACE_BASED_SURFACE_MODEL" => {
                for shell in refs(self.f.args(k, "FACE_BASED_SURFACE_MODEL", 2)?[1])? {
                    self.shell(shell, true, false, appearance)?
                }
                Ok(())
            }
            "CSG_SOLID" => {
                crate::csg::build_solid(
                    self.f,
                    k,
                    self.scale,
                    self.angle,
                    &self.colors,
                    true,
                    self.has_transparency,
                    self.has_materials,
                    self.mesh,
                )?;
                Ok(())
            }
            "EXTRUDED_AREA_SOLID"
            | "REVOLVED_AREA_SOLID"
            | "EXTRUDED_FACE_SOLID"
            | "REVOLVED_FACE_SOLID" => {
                crate::swept::build_solid(
                    self.f,
                    k,
                    self.scale,
                    self.angle,
                    &self.colors,
                    true,
                    self.has_transparency,
                    self.has_materials,
                    &mut self.faces,
                    &mut self.budget,
                    self.mesh,
                )?;
                Ok(())
            }
            "CURVE_BOUNDED_SURFACE" | "RECTANGULAR_TRIMMED_SURFACE" | "OFFSET_SURFACE" => {
                self.bounded_surface(k, appearance)
            }
            "GEOMETRIC_SET" => {
                let surfaces = crate::representation::geometric_set_surfaces(self.f, k)?;
                if surfaces.is_empty() {
                    return Err(Incomplete);
                }
                for surf in surfaces {
                    self.bounded_surface(surf, appearance)?;
                }
                Ok(())
            }
            _ => Err(Unsupported),
        }
    }
}
pub fn build(
    f: &File,
    parts: BTreeSet<Id>,
    scale: f64,
    angle: f64,
    mesh: &mut Mesh,
) -> Result<BTreeMap<Id, [usize; 4]>> {
    let part_units = parts.into_iter().map(|id| (id, (scale, angle))).collect();
    build_with_units(f, part_units, mesh)
}

pub fn build_with_units(
    f: &File,
    part_units: BTreeMap<Id, (f64, f64)>,
    mesh: &mut Mesh,
) -> Result<BTreeMap<Id, [usize; 4]>> {
    let colors = f.colours()?;
    let has_transparency = colors.values().any(|a| a.opacity < 1.);
    let has_materials = colors.values().any(|a| a.has_custom_material());
    let mut body = Body {
        adjacent: BTreeMap::new(),
        samples: Budget(1000000),
        f,
        scale: 1.,
        angle: 1.,
        mesh,
        colors,
        has_transparency,
        has_materials,
        budget: Budget(160_000_000),
        faces: BTreeSet::new(),
        shells: BTreeSet::new(),
    };
    let mut ranges = BTreeMap::new();
    for (k, (scale, angle)) in part_units {
        body.scale = scale;
        body.angle = angle;
        let v = body.mesh.positions.len();
        let i = body.mesh.indices.len();
        body.part(k)?;
        let (n, m) = (body.mesh.positions.len() - v, body.mesh.indices.len() - i);
        if n == 0 || m == 0 {
            return Err(Incomplete);
        }
        ranges.insert(k, [v, n, i, m]);
    }
    let mut aux_parts = BTreeSet::new();
    let mut aux_shells = BTreeSet::new();
    let mut aux_faces = BTreeSet::new();
    let mut mark_aux_item = |item: Id| -> Result<()> {
        let mark_shell =
            |sh: Id, aux_shells: &mut BTreeSet<Id>, aux_faces: &mut BTreeSet<Id>| -> Result<()> {
                if !body.shells.contains(&sh) && aux_shells.insert(sh) {
                    let sh_kind = f.kind(sh)?;
                    if matches!(
                        sh_kind,
                        "OPEN_SHELL" | "CLOSED_SHELL" | "CONNECTED_FACE_SET"
                    ) {
                        for face in refs(f.args(sh, sh_kind, 2)?[1])? {
                            if !body.faces.contains(&face) {
                                aux_faces.insert(face);
                            }
                        }
                    }
                }
                Ok(())
            };
        match f.kind(item)? {
            "MANIFOLD_SOLID_BREP" if !ranges.contains_key(&item) => {
                aux_parts.insert(item);
                let sh = id(f.args(item, "MANIFOLD_SOLID_BREP", 2)?[1])?;
                mark_shell(sh, &mut aux_shells, &mut aux_faces)?;
            }
            "BREP_WITH_VOIDS" if !ranges.contains_key(&item) => {
                aux_parts.insert(item);
                let a = f.args(item, "BREP_WITH_VOIDS", 3)?;
                mark_shell(id(a[1])?, &mut aux_shells, &mut aux_faces)?;
                for inner in refs(a[2])? {
                    let sh = id(f.args(inner, "ORIENTED_CLOSED_SHELL", 4)?[2])?;
                    mark_shell(sh, &mut aux_shells, &mut aux_faces)?;
                }
            }
            "SHELL_BASED_SURFACE_MODEL" if !ranges.contains_key(&item) => {
                aux_parts.insert(item);
                for sh in refs(f.args(item, "SHELL_BASED_SURFACE_MODEL", 2)?[1])? {
                    mark_shell(sh, &mut aux_shells, &mut aux_faces)?;
                }
            }
            "FACE_BASED_SURFACE_MODEL" if !ranges.contains_key(&item) => {
                aux_parts.insert(item);
                for sh in refs(f.args(item, "FACE_BASED_SURFACE_MODEL", 2)?[1])? {
                    mark_shell(sh, &mut aux_shells, &mut aux_faces)?;
                }
            }
            "CSG_SOLID"
            | "EXTRUDED_AREA_SOLID"
            | "REVOLVED_AREA_SOLID"
            | "EXTRUDED_FACE_SOLID"
            | "REVOLVED_FACE_SOLID"
                if !ranges.contains_key(&item) =>
            {
                aux_parts.insert(item);
                if matches!(f.kind(item)?, "EXTRUDED_FACE_SOLID" | "REVOLVED_FACE_SOLID") {
                    let face_id = id(f.args(item, f.kind(item)?, 4)?[1])?;
                    if f.kind(face_id)? == "ADVANCED_FACE" && !body.faces.contains(&face_id) {
                        aux_faces.insert(face_id);
                    }
                }
            }
            "OPEN_SHELL" | "CLOSED_SHELL" | "CONNECTED_FACE_SET" => {
                mark_shell(item, &mut aux_shells, &mut aux_faces)?;
            }
            "ADVANCED_FACE" if !body.faces.contains(&item) => {
                aux_faces.insert(item);
            }
            _ => {}
        }
        Ok(())
    };
    for rep in f.ids("CONSTRUCTIVE_GEOMETRY_REPRESENTATION") {
        for item in refs(f.args(rep, "CONSTRUCTIVE_GEOMETRY_REPRESENTATION", 3)?[1])? {
            mark_aux_item(item)?;
        }
    }
    let is_feature_aspect = |k: Id| -> Result<bool> {
        let kind = f.kind(k)?;
        if matches!(
            kind,
            "SHAPE_ASPECT" | "COMPOSITE_SHAPE_ASPECT" | "FEATURE_DEFINITION"
        ) {
            return Ok(true);
        }
        if kind.is_empty() {
            let raw = f.raw(k)?;
            return Ok(raw.contains("SHAPE_ASPECT(") || raw.contains("FEATURE_DEFINITION("));
        }
        Ok(false)
    };
    for sdr in f.ids("SHAPE_DEFINITION_REPRESENTATION") {
        let a = f.args(sdr, "SHAPE_DEFINITION_REPRESENTATION", 2)?;
        let def = id(a[0])?;
        let def_kind = f.kind(def)?;
        let is_aux_feature = is_feature_aspect(def)?
            || (matches!(def_kind, "PRODUCT_DEFINITION_SHAPE" | "PROPERTY_DEFINITION")
                && is_feature_aspect(id(f.args(def, def_kind, 3)?[2])?)?);
        if is_aux_feature {
            let rep = id(a[1])?;
            let rk = f.kind(rep)?;
            if matches!(
                rk,
                "SHAPE_REPRESENTATION"
                    | "ADVANCED_BREP_SHAPE_REPRESENTATION"
                    | "MANIFOLD_SURFACE_SHAPE_REPRESENTATION"
                    | "CSG_SHAPE_REPRESENTATION"
                    | "CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION"
                    | "GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION"
            ) {
                for item in refs(f.args(rep, rk, 3)?[1])? {
                    mark_aux_item(item)?;
                }
            }
        }
    }
    const COUNTED_PARTS: [&str; 9] = [
        "MANIFOLD_SOLID_BREP",
        "BREP_WITH_VOIDS",
        "SHELL_BASED_SURFACE_MODEL",
        "FACE_BASED_SURFACE_MODEL",
        "CSG_SOLID",
        "EXTRUDED_AREA_SOLID",
        "REVOLVED_AREA_SOLID",
        "EXTRUDED_FACE_SOLID",
        "REVOLVED_FACE_SOLID",
    ];
    let counted_rendered = ranges
        .keys()
        .filter(|&&k| f.kind(k).is_ok_and(|kind| COUNTED_PARTS.contains(&kind)))
        .count();
    if body.faces.len() + aux_faces.len() != f.ids("ADVANCED_FACE").count()
        || body.shells.len() + aux_shells.len()
            != f.ids("CLOSED_SHELL").count()
                + f.ids("OPEN_SHELL").count()
                + f.ids("CONNECTED_FACE_SET").count()
        || counted_rendered + aux_parts.len()
            != COUNTED_PARTS
                .iter()
                .map(|k| f.ids(k).count())
                .sum::<usize>()
    {
        return Err(Incomplete);
    }
    Ok(ranges)
}

// If f32 rounding puts a middle vertex on a neighbouring diagonal,
// split the adjacent triangle there. Never drop a nonzero boundary.
pub(crate) fn repair_collinear(mesh: &Mesh, base: usize, tris: &mut [[usize; 3]]) -> Result<()> {
    let point = |i: usize| mesh.point((base + i) as u32);
    let mut attempts = 0;
    for i in 0..tris.len() {
        let t = tris[i];
        let [x, y, z] = t.map(point);
        if (y - x).cross(z - x).norm() >= 1e-15 {
            continue;
        }
        if (y - x).norm() == 0. || (z - x).norm() == 0. || (y - z).norm() == 0. {
            continue;
        }
        attempts += 1;
        if attempts > 32 {
            return Err(Limit);
        }
        let mut fixed = false;
        for j in 0..3 {
            let (a, b, c) = (t[j], t[(j + 1) % 3], t[(j + 2) % 3]);
            if (point(c) - point(a)).dot(point(c) - point(b)) >= 0. {
                continue;
            }
            if let Some((k, d)) = tris.iter().enumerate().find_map(|(k, q)| {
                (0..3)
                    .find(|&l| q[l] == b && q[(l + 1) % 3] == a)
                    .map(|l| (k, q[(l + 2) % 3]))
            }) {
                tris[i] = [b, c, d];
                tris[k] = [c, a, d];
                fixed = true;
                break;
            }
        }
        if !fixed {
            return Err(Incomplete);
        }
    }
    Ok(())
}

// A separating face plane is sufficient. Reject an inconclusive pair
// rather than replacing a contact by a crossing. Only matching endpoints
// (and hence a common boundary segment) may lie on the separating plane.
fn separated(mesh: &Mesh, face: [u32; 3], other: [u32; 3]) -> bool {
    let key = |i: u32| crate::key(mesh.positions[i as usize]);
    let keys = face.map(key);
    let [a, b, c] = face.map(|i| mesh.point(i));
    let normal = (b - a).cross(c - a);
    let mut side = 0.;
    for index in other {
        if keys.contains(&key(index)) {
            continue;
        }
        let delta = mesh.point(index) - a;
        let distance = normal.dot(delta);
        let roundoff = 32. * f64::EPSILON * (b - a).norm() * (c - a).norm() * delta.norm();
        if distance.abs() <= roundoff || side * distance < 0. {
            return false;
        }
        side = distance;
    }
    side != 0.
}

// At the tip of a narrow slot two faces can share two consecutive
// boundary segments. Cutting the same ear on each face seals the slot
// with two coincident triangles. Keep all four edges of the planar face.
fn separate_quad(
    mesh: &mut Mesh,
    start: usize,
    neighbours: &[[u32; 4]],
    budget: &mut Budget,
) -> Result<()> {
    let tris = &mesh.indices[start..start + 6];
    let (left, right) = tris.split_at(3);
    let Some(i) = (0..3).find(|&i| right.contains(&left[i]) && right.contains(&left[(i + 1) % 3]))
    else {
        return Ok(());
    };
    let (a, b, c) = (left[i], left[(i + 1) % 3], left[(i + 2) % 3]);
    let d = *right.iter().find(|v| !left.contains(v)).ok_or(Incomplete)?;
    let normal = |x, y, z| (mesh.point(y) - mesh.point(x)).cross(mesh.point(z) - mesh.point(x));
    let [nx, ny, nz] = mesh.normals[a as usize];
    let outward = V(nx.into(), ny.into(), nz.into());
    let n = normal(a, b, c);
    if n.dot(outward) <= 0.
        || [normal(b, a, d), normal(c, d, b), normal(d, c, a)]
            .iter()
            .any(|&m| n.dot(m) <= 0.0 || outward.dot(m) <= 0. || m.norm() < 1e-15)
    {
        return Ok(());
    }
    let key = |i: u32| crate::key(mesh.positions[i as usize]);
    let [x, y, z, w] = [a, b, c, d].map(key);
    let mut conflict = false;
    for &[_, _, first, count] in neighbours {
        budget.spend(count as usize)?;
        for tri in mesh.indices[first as usize..(first + count) as usize]
            .as_chunks::<3>()
            .0
        {
            let keys = tri.map(key);
            if [[c, d, b], [d, c, a]]
                .iter()
                .any(|&new| !separated(mesh, new, *tri) && !separated(mesh, *tri, new))
            {
                return Ok(());
            }
            if keys.contains(&z) && keys.contains(&w) {
                return Ok(());
            }
            // Only resolve exact opposite winding across a shared corner.
            for j in 0..3 {
                let [u, v, r] = [keys[j], keys[(j + 1) % 3], keys[(j + 2) % 3]];
                if [u, v, r] == [y, x, z] || [u, v, r] == [x, y, w] {
                    conflict = true;
                }
            }
        }
    }
    if conflict {
        mesh.indices[start..start + 6].copy_from_slice(&[c, d, b, d, c, a]);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opposite_ear_on_a_slot_is_resolved_in_either_face_order() {
        // The tip of a slot touches along two successive edges. The
        // opposite diagonal must remain on the exterior side of the slit.
        let quad = [0, 1, 2, 1, 0, 3];
        let adjacent = [1, 0, 2, 0, 1, 4];
        for first in [false, true] {
            let mut mesh = Mesh {
                positions: vec![
                    [0., 0., 0.],
                    [1., 1., 0.00001],
                    [0., 1., 0.],
                    [1., 0., 0.],
                    [1., 0., 0.001],
                ],
                normals: vec![[0., 0., 1.]; 5],
                indices: if first {
                    [quad, adjacent].concat()
                } else {
                    [adjacent, quad].concat()
                },
                ..Mesh::default()
            };
            let start = if first { 0 } else { 6 };
            let neighbour = 6 - start;
            separate_quad(
                &mut mesh,
                start,
                &[[1, 0, neighbour as u32, 6]],
                &mut Budget(100),
            )
            .unwrap();
            assert_eq!(mesh.indices[start..start + 6], [2, 3, 1, 3, 2, 0]);
            assert_eq!(mesh.indices[neighbour..neighbour + 6], adjacent);
            assert!(mesh.point(1).2 > mesh.point(3).2);

            // The same connectivity with a reversed gap would pierce the
            // neighbouring face. Leave the original fault visible to audit.
            mesh.indices[start..start + 6].copy_from_slice(&quad);
            mesh.positions[1][2] *= -1.;
            separate_quad(
                &mut mesh,
                start,
                &[[1, 0, neighbour as u32, 6]],
                &mut Budget(100),
            )
            .unwrap();
            assert_eq!(mesh.indices[start..start + 6], quad);
        }
    }
    #[test]
    fn matching_direction_or_concave_quads_do_not_trigger_a_swap() {
        let mut mesh = Mesh {
            positions: vec![[0., 0., 0.], [1., 1., 0.], [0., 1., 0.], [1., 0., 0.]],
            normals: vec![[0., 0., 1.]; 4],
            indices: vec![0, 1, 2, 1, 0, 3, 0, 1, 2],
            ..Mesh::default()
        };
        let adjacent = [[1, 0, 6, 3]];
        separate_quad(&mut mesh, 0, &adjacent, &mut Budget(32)).unwrap();
        assert_eq!(mesh.indices[..6], [0, 1, 2, 1, 0, 3]);
        mesh.indices.swap(6, 7);
        mesh.positions[3] = [0.25, 0., 0.];
        mesh.positions[0] = [0.2, 0.2, 0.];
        separate_quad(&mut mesh, 0, &adjacent, &mut Budget(32)).unwrap();
        assert_eq!(mesh.indices[..6], [0, 1, 2, 1, 0, 3]);
    }
}
