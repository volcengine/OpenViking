//! Procedural swept solids (ISO 10303-42 / AP203 / AP214 / AP242):
//! - `EXTRUDED_AREA_SOLID`, `EXTRUDED_FACE_SOLID`
//! - `REVOLVED_AREA_SOLID`, `REVOLVED_FACE_SOLID`
//!
//! All swept profiles are validated as planar rings, triangulated once in 2D
//! via `trim::indices`, and emitted as watertight closed meshes with shared
//! quantized `[f32; 3]` boundary positions, outward vertex normals, collinear
//! ear repair, closed manifold edge pairing `(degree == 2, balance == 0)`, and
//! positive volume verification.
use crate::{
    curve,
    geometry::*,
    part21::*,
    style::Appearance,
    trim::{self, Budget},
    Error::*,
    Mesh, Result,
};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::f64::consts::{PI, TAU};

fn push_vertex(
    out: &mut Mesh,
    pos: [f32; 3],
    normal: [f32; 3],
    app: Appearance,
    has_colour: bool,
    has_transparency: bool,
    has_materials: bool,
) -> Result<u32> {
    if out.positions.len() >= 1_000_000 {
        return Err(Limit);
    }
    let idx = out.positions.len() as u32;
    out.positions.push(pos);
    out.normals.push(normal);
    if has_colour {
        out.colours.push(app.rgb);
    }
    if has_transparency {
        out.opacities.push(app.opacity);
    }
    if has_materials {
        out.materials.push([app.roughness, app.metalness]);
    }
    Ok(idx)
}

fn push_tri(out: &mut Mesh, a: u32, b: u32, c: u32) -> Result<()> {
    if out.indices.len() + 3 > 3_000_000 {
        return Err(Limit);
    }
    out.indices.extend([a, b, c]);
    Ok(())
}

fn signed_area_2d(pts: &[(f64, f64)]) -> f64 {
    let mut s = 0.;
    for i in 0..pts.len() {
        let a = pts[i];
        let b = pts[(i + 1) % pts.len()];
        s += a.0 * b.1 - a.1 * b.0;
    }
    s * 0.5
}

fn point_in_poly_2d(p: (f64, f64), poly: &[(f64, f64)]) -> bool {
    let mut inside = false;
    for i in 0..poly.len() {
        let a = poly[i];
        let b = poly[(i + 1) % poly.len()];
        if (a.1 > p.1) != (b.1 > p.1) {
            let x_int = a.0 + (p.1 - a.1) * (b.0 - a.0) / (b.1 - a.1);
            if p.0 < x_int {
                inside = !inside;
            }
        }
    }
    inside
}

fn seg_cross_2d(
    a: (f64, f64),
    b: (f64, f64),
    c: (f64, f64),
    d: (f64, f64),
    allow_shared_endpoints: bool,
) -> bool {
    let dist = |p: (f64, f64), q: (f64, f64)| (p.0 - q.0).hypot(p.1 - q.1);
    let touches = dist(a, c) < 1e-9 || dist(a, d) < 1e-9 || dist(b, c) < 1e-9 || dist(b, d) < 1e-9;
    if touches {
        return !allow_shared_endpoints;
    }
    if a.0.max(b.0) < c.0.min(d.0)
        || c.0.max(d.0) < a.0.min(b.0)
        || a.1.max(b.1) < c.1.min(d.1)
        || c.1.max(d.1) < a.1.min(b.1)
    {
        return false;
    }
    let cross = |o: (f64, f64), p: (f64, f64), q: (f64, f64)| {
        (p.0 - o.0) * (q.1 - o.1) - (p.1 - o.1) * (q.0 - o.0)
    };
    cross(a, b, c) * cross(a, b, d) <= 0. && cross(c, d, a) * cross(c, d, b) <= 0.
}

fn aabb_2d(pts: &[(f64, f64)]) -> (f64, f64, f64, f64) {
    let (mut min_x, mut min_y, mut max_x, mut max_y) = (
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    );
    for &(x, y) in pts {
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }
    (min_x, min_y, max_x, max_y)
}

fn aabb_overlap(a: (f64, f64, f64, f64), b: (f64, f64, f64, f64)) -> bool {
    a.2 + 1e-9 >= b.0 && b.2 + 1e-9 >= a.0 && a.3 + 1e-9 >= b.1 && b.3 + 1e-9 >= a.1
}

struct Profile {
    plane: Frame,
    rings: Vec<Vec<V>>,
    has_explicit_outer: bool,
    inner_id: Id,
}

fn read_area_profile(f: &File, area_id: Id, scale: f64, angle: f64) -> Result<Profile> {
    let a = f.args(area_id, "CURVE_BOUNDED_SURFACE", 4)?;
    let surf_id = id(a[1])?;
    if f.kind(surf_id)? != "PLANE" {
        return Err(Unsupported);
    }
    let plane = f.frame(id(f.args(surf_id, "PLANE", 2)?[1])?)?;
    if flag(a[3])? {
        // Infinite plane cannot have an implicit outer boundary.
        return Err(Unsupported);
    }
    let bounds = refs(a[2])?;
    if bounds.is_empty() || bounds.len() > 64 {
        return Err(Unsupported);
    }
    let tol = 0.025 / scale;
    let mut rings = Vec::with_capacity(bounds.len());
    let mut outer_count = 0usize;
    for b_id in bounds {
        let bk = f.kind(b_id)?;
        if !matches!(bk, "BOUNDARY_CURVE" | "OUTER_BOUNDARY_CURVE") {
            return Err(Unsupported);
        }
        let ring = curve::sample_closed_loop(f, b_id, scale, angle, tol)?;
        for &p in &ring {
            if plane.local(p).2.abs() > tol {
                return Err(Invalid);
            }
        }
        if bk == "OUTER_BOUNDARY_CURVE" {
            outer_count += 1;
            if outer_count > 1 {
                return Err(Invalid);
            }
            rings.insert(0, ring);
        } else {
            rings.push(ring);
        }
    }
    Ok(Profile {
        plane,
        rings,
        has_explicit_outer: outer_count == 1,
        inner_id: area_id,
    })
}

fn read_face_profile(
    f: &File,
    face_id: Id,
    scale: f64,
    angle: f64,
    consumed_adv_faces: &mut BTreeSet<Id>,
) -> Result<Profile> {
    let kind = f.kind(face_id)?;
    if !matches!(kind, "ADVANCED_FACE" | "FACE_SURFACE") {
        return Err(Unsupported);
    }
    let a = f.args(face_id, kind, 4)?;
    let _same_sense = flag(a[3])?;
    let surf_id = id(a[2])?;
    if f.kind(surf_id)? != "PLANE" {
        return Err(Unsupported);
    }
    let plane = f.frame(id(f.args(surf_id, "PLANE", 2)?[1])?)?;
    if kind == "ADVANCED_FACE" {
        consumed_adv_faces.insert(face_id);
    }
    let bounds = refs(a[1])?;
    if bounds.is_empty() || bounds.len() > 64 {
        return Err(Unsupported);
    }
    let tol = 0.025 / scale;
    let mut rings = Vec::with_capacity(bounds.len());
    let mut outer_count = 0usize;
    for key in bounds {
        let bk = f.kind(key)?;
        if !matches!(bk, "FACE_OUTER_BOUND" | "FACE_BOUND") {
            return Err(Unsupported);
        }
        let ba = f.args(key, bk, 3)?;
        let loop_id = id(ba[1])?;
        let loop_orient = flag(ba[2])?;
        let mut ring = Vec::new();
        match f.kind(loop_id)? {
            "POLY_LOOP" => {
                let pts = refs(f.args(loop_id, "POLY_LOOP", 2)?[1])?;
                if pts.len() < 3 || pts.len() > 4096 {
                    return Err(Unsupported);
                }
                for pid in pts {
                    let p = f.vector(pid, "CARTESIAN_POINT")?;
                    if ring.last().is_none_or(|&prev: &V| (prev - p).norm() > 1e-9) {
                        ring.push(p);
                    }
                }
                while ring.len() > 1 && (ring[0] - *ring.last().unwrap()).norm() <= 1e-9 {
                    ring.pop();
                }
                if !loop_orient {
                    ring.reverse();
                }
            }
            "EDGE_LOOP" => {
                let edges = refs(f.args(loop_id, "EDGE_LOOP", 2)?[1])?;
                if edges.is_empty() || edges.len() > 1024 {
                    return Err(Unsupported);
                }
                let mut first = None;
                let mut last = None;
                for oe_id in edges {
                    let oe = f.args(oe_id, "ORIENTED_EDGE", 5)?;
                    let ec_id = id(oe[3])?;
                    let forward = flag(oe[4])?;
                    let ec = f.args(ec_id, "EDGE_CURVE", 5)?;
                    let (va, vb, c_id, edge_same) =
                        (id(ec[1])?, id(ec[2])?, f.curve(id(ec[3])?)?.0, flag(ec[4])?);
                    let (pa, pb) = (f.vertex(va)?, f.vertex(vb)?);
                    let pts = crate::shell::sample_curve_for_edge(
                        f, c_id, va, vb, pa, pb, edge_same, scale, angle,
                    )?;
                    let (a_id, b_id) = if forward { (va, vb) } else { (vb, va) };
                    first.get_or_insert(a_id);
                    if last.is_some() && last != Some(a_id) {
                        return Err(Invalid);
                    }
                    last = Some(b_id);
                    if forward {
                        for &p in &pts[..pts.len() - 1] {
                            if ring.last().is_none_or(|&prev: &V| (prev - p).norm() > 1e-9) {
                                ring.push(p);
                                if ring.len() > 4096 {
                                    return Err(Limit);
                                }
                            }
                        }
                    } else {
                        for &p in pts[1..].iter().rev() {
                            if ring.last().is_none_or(|&prev: &V| (prev - p).norm() > 1e-9) {
                                ring.push(p);
                                if ring.len() > 4096 {
                                    return Err(Limit);
                                }
                            }
                        }
                    }
                }
                if first != last {
                    return Err(Invalid);
                }
                while ring.len() > 1 && (ring[0] - *ring.last().unwrap()).norm() <= 1e-9 {
                    ring.pop();
                }
                if !loop_orient {
                    ring.reverse();
                }
            }
            _ => return Err(Unsupported),
        }
        if ring.len() < 3 {
            return Err(Invalid);
        }
        for &p in &ring {
            if plane.local(p).2.abs() > tol {
                return Err(Invalid);
            }
        }
        if bk == "FACE_OUTER_BOUND" {
            outer_count += 1;
            if outer_count > 1 {
                return Err(Invalid);
            }
            rings.insert(0, ring);
        } else {
            rings.push(ring);
        }
    }
    Ok(Profile {
        plane,
        rings,
        has_explicit_outer: outer_count == 1,
        inner_id: face_id,
    })
}

struct NormalizedProfile {
    /// Ordered rings: index 0 is outer ring (CCW in `(u_axis, v_axis)`), 1.. are holes (CW).
    rings: Vec<Vec<V>>,
    /// Flattened 3D ring vertices referenced by `cap_tris`.
    flat: Vec<V>,
    /// Shared 2D cap triangulation (CCW in `(u_axis, v_axis)`).
    cap_tris: Vec<[usize; 3]>,
}

fn normalize_and_triangulate(
    origin: V,
    u_axis: V,
    v_axis: V,
    raw_rings: Vec<Vec<V>>,
    has_explicit_outer: bool,
    budget: &mut Budget,
) -> Result<NormalizedProfile> {
    let project = |p: V| {
        let d = p - origin;
        (d.dot(u_axis), d.dot(v_axis))
    };
    type Ring2d = (Vec<V>, Vec<(f64, f64)>, f64, (f64, f64, f64, f64));
    let mut rings_2d: Vec<Ring2d> = Vec::with_capacity(raw_rings.len());
    for ring in raw_rings {
        if ring.len() < 3 {
            return Err(Invalid);
        }
        let uv: Vec<(f64, f64)> = ring.iter().copied().map(project).collect();
        let a = signed_area_2d(&uv);
        if a.abs() < 1e-12 {
            return Err(Invalid);
        }
        budget.spend(uv.len().saturating_mul(uv.len()))?;
        for i in 0..uv.len() {
            let (a0, a1) = (uv[i], uv[(i + 1) % uv.len()]);
            for j in (i + 2)..uv.len() {
                if i == 0 && j + 1 == uv.len() {
                    continue;
                }
                let (b0, b1) = (uv[j], uv[(j + 1) % uv.len()]);
                if seg_cross_2d(a0, a1, b0, b1, false) {
                    return Err(Unsupported);
                }
            }
        }
        let bb = aabb_2d(&uv);
        rings_2d.push((ring, uv, a, bb));
    }
    // Largest |area| ring must be the unique outer boundary containing all holes.
    let outer_idx = rings_2d
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| a.2.abs().total_cmp(&b.2.abs()))
        .map(|(i, _)| i)
        .ok_or(Invalid)?;
    if has_explicit_outer && outer_idx != 0 {
        return Err(Invalid);
    }
    let (mut outer_3d, mut outer_uv, outer_area, outer_bb) = rings_2d.swap_remove(outer_idx);
    if outer_area < 0. {
        outer_3d.reverse();
        outer_uv.reverse();
    }
    let mut rings = vec![outer_3d];
    let mut all_uv = vec![outer_uv];
    let mut all_bb = vec![outer_bb];
    for (mut h3, mut huv, ha, hbb) in rings_2d {
        // Verify hole lies strictly inside outer ring and neither crosses nor touches outer ring.
        if !point_in_poly_2d(huv[0], &all_uv[0]) {
            return Err(Unsupported);
        }
        budget.spend(huv.len().saturating_mul(all_uv[0].len()))?;
        for i in 0..huv.len() {
            let (a0, a1) = (huv[i], huv[(i + 1) % huv.len()]);
            for j in 0..all_uv[0].len() {
                let (b0, b1) = (all_uv[0][j], all_uv[0][(j + 1) % all_uv[0].len()]);
                if seg_cross_2d(a0, a1, b0, b1, false) {
                    return Err(Unsupported);
                }
            }
        }
        if ha > 0. {
            h3.reverse();
            huv.reverse();
        }
        rings.push(h3);
        all_uv.push(huv);
        all_bb.push(hbb);
    }
    // Reject intersecting, touching, or nested holes (with AABB culling + budget accounting).
    for a in 1..all_uv.len() {
        for b in (a + 1)..all_uv.len() {
            if !aabb_overlap(all_bb[a], all_bb[b]) {
                continue;
            }
            if point_in_poly_2d(all_uv[a][0], &all_uv[b])
                || point_in_poly_2d(all_uv[b][0], &all_uv[a])
            {
                return Err(Unsupported);
            }
            budget.spend(all_uv[a].len().saturating_mul(all_uv[b].len()))?;
            for i in 0..all_uv[a].len() {
                let (p0, p1) = (all_uv[a][i], all_uv[a][(i + 1) % all_uv[a].len()]);
                for j in 0..all_uv[b].len() {
                    let (q0, q1) = (all_uv[b][j], all_uv[b][(j + 1) % all_uv[b].len()]);
                    if seg_cross_2d(p0, p1, q0, q1, false) {
                        return Err(Unsupported);
                    }
                }
            }
        }
    }

    let mut flat = Vec::new();
    let mut loops = Vec::with_capacity(rings.len());
    for (r3, ruv) in rings.iter().zip(all_uv.iter()) {
        let mut lp = Vec::with_capacity(r3.len());
        for (&p3, &(u, v)) in r3.iter().zip(ruv.iter()) {
            let idx = flat.len();
            flat.push(p3);
            lp.push((u, v, idx));
        }
        loops.push(lp);
    }
    let cap_tris = trim::indices(loops, true, budget)?;
    Ok(NormalizedProfile {
        rings,
        flat,
        cap_tris,
    })
}

fn emit_cap(out: &mut Mesh, base: usize, cap_tris: &[[usize; 3]], reverse: bool) -> Result<()> {
    let mut tris: Vec<[usize; 3]> = cap_tris
        .iter()
        .map(|&[i, j, k]| if reverse { [i, k, j] } else { [i, j, k] })
        .collect();
    crate::shell::repair_collinear(out, base, &mut tris)?;
    for [i, j, k] in tris {
        push_tri(out, (base + i) as u32, (base + j) as u32, (base + k) as u32)?;
    }
    Ok(())
}

fn verify_closed_solid(out: &Mesh, i_start: usize) -> Result<f64> {
    let tris = out.indices[i_start..].as_chunks::<3>().0;
    if tris.is_empty() {
        return Err(Incomplete);
    }
    let origin = out.point(tris[0][0]);
    let mut edges: HashMap<([u32; 3], [u32; 3]), (u8, i32)> =
        HashMap::with_capacity(tris.len() * 3);
    let mut vol = 0.;
    for &[a, b, c] in tris {
        let (pa, pb, pc) = (out.point(a), out.point(b), out.point(c));
        let cross = (pb - pa).cross(pc - pa);
        if cross.norm() <= 1e-15 {
            return Err(Incomplete);
        }
        let avg_n = [a, b, c].into_iter().fold(V::default(), |s, idx| {
            let [nx, ny, nz] = out.normals[idx as usize];
            s + V(nx as f64, ny as f64, nz as f64)
        });
        if cross.dot(avg_n) <= 0. {
            return Err(Incomplete);
        }
        vol += (pa - origin).dot(cross) / 6.;
        for (u, v) in [(a, b), (b, c), (c, a)] {
            let ku = crate::key(out.positions[u as usize]);
            let kv = crate::key(out.positions[v as usize]);
            if ku == kv {
                return Err(Incomplete);
            }
            let (lo, hi, sign) = if ku < kv { (ku, kv, 1) } else { (kv, ku, -1) };
            let entry = edges.entry((lo, hi)).or_insert((0, 0));
            entry.0 = entry.0.saturating_add(1);
            entry.1 += sign;
        }
    }
    if edges.values().any(|&(deg, bal)| deg != 2 || bal != 0) || !vol.is_finite() || vol <= 0. {
        return Err(Incomplete);
    }
    Ok(vol)
}

#[allow(clippy::too_many_arguments)]
fn build_extruded(
    profile: Profile,
    dir: V,
    depth: f64,
    solid_id: Id,
    scale: f64,
    app: Appearance,
    has_colour: bool,
    has_transparency: bool,
    has_materials: bool,
    budget: &mut Budget,
    out: &mut Mesh,
) -> Result<[usize; 4]> {
    let dot = profile.plane.z.dot(dir);
    if !depth.is_finite() || depth <= 0. || dot.abs() <= 1e-6 {
        return Err(Invalid);
    }
    let n_top = if dot > 0. {
        profile.plane.z
    } else {
        profile.plane.z * -1.
    };
    let u_axis = profile.plane.x;
    let v_axis = n_top.cross(u_axis).unit()?;
    let norm_prof = normalize_and_triangulate(
        profile.plane.o,
        u_axis,
        v_axis,
        profile.rings,
        profile.has_explicit_outer,
        budget,
    )?;
    let delta = dir * depth;

    let v_start = out.positions.len();
    let i_start = out.indices.len();

    // Quantize all bottom and top positions once so caps and side walls weld identically in f32.
    let mut bot_pos = Vec::with_capacity(norm_prof.flat.len());
    let mut top_pos = Vec::with_capacity(norm_prof.flat.len());
    for &p in &norm_prof.flat {
        bot_pos.push((p * scale).position()?);
        top_pos.push(((p + delta) * scale).position()?);
    }

    // Bottom cap: normal = -n_top, reversed winding [i, k, j].
    let n_bot_arr = (n_top * -1.).array();
    let bot_base = out.positions.len();
    for &pos in &bot_pos {
        push_vertex(
            out,
            pos,
            n_bot_arr,
            app,
            has_colour,
            has_transparency,
            has_materials,
        )?;
    }
    emit_cap(out, bot_base, &norm_prof.cap_tris, true)?;

    // Top cap: normal = +n_top, positive winding [i, j, k].
    let n_top_arr = n_top.array();
    let top_base = out.positions.len();
    for &pos in &top_pos {
        push_vertex(
            out,
            pos,
            n_top_arr,
            app,
            has_colour,
            has_transparency,
            has_materials,
        )?;
    }
    emit_cap(out, top_base, &norm_prof.cap_tris, false)?;

    // Side walls: outer ring CCW and hole rings CW relative to +n_top -> unit(b - a) x dir points outward.
    let mut cursor = 0usize;
    for ring in &norm_prof.rings {
        let m = ring.len();
        for e in 0..m {
            let idx_a = cursor + e;
            let idx_b = cursor + (e + 1) % m;
            let pa = norm_prof.flat[idx_a];
            let pb = norm_prof.flat[idx_b];
            let n_side = (pb - pa).unit()?.cross(dir).unit()?.array();
            let a0 = push_vertex(
                out,
                bot_pos[idx_a],
                n_side,
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
            let b0 = push_vertex(
                out,
                bot_pos[idx_b],
                n_side,
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
            let b1 = push_vertex(
                out,
                top_pos[idx_b],
                n_side,
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
            let a1 = push_vertex(
                out,
                top_pos[idx_a],
                n_side,
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
            push_tri(out, a0, b0, b1)?;
            push_tri(out, a0, b1, a1)?;
        }
        cursor += m;
    }

    let vol = verify_closed_solid(out, i_start)?;
    out.volume += vol;
    out.faces += 1;
    out.record_face(solid_id, v_start, i_start);
    Ok([
        v_start,
        out.positions.len() - v_start,
        i_start,
        out.indices.len() - i_start,
    ])
}

#[allow(clippy::too_many_arguments)]
fn build_revolved(
    profile: Profile,
    axis: Frame,
    raw_angle: f64,
    solid_id: Id,
    scale: f64,
    app: Appearance,
    has_colour: bool,
    has_transparency: bool,
    has_materials: bool,
    budget: &mut Budget,
    out: &mut Mesh,
) -> Result<[usize; 4]> {
    if !raw_angle.is_finite() || raw_angle.abs() <= 1e-6 || raw_angle.abs() > TAU + 1e-6 {
        return Err(Invalid);
    }
    let tol = 0.025 / scale;
    // Normalize negative angles by flipping the axis: rot(-a, +theta) == rot(+a, -theta).
    let (axis_eff, angle_eff) = if raw_angle < 0. {
        (axis.z * -1., -raw_angle)
    } else {
        (axis.z, raw_angle)
    };
    // Axis line must lie in the profile plane.
    if (axis.o - profile.plane.o).dot(profile.plane.z).abs() > tol
        || axis_eff.dot(profile.plane.z).abs() > 1e-5
    {
        return Err(Unsupported);
    }
    let mut rad = profile.plane.z.cross(axis_eff).unit()?;
    let (mut min_r, mut max_r) = (f64::INFINITY, f64::NEG_INFINITY);
    for ring in &profile.rings {
        for &p in ring {
            let r = (p - axis.o).dot(rad);
            min_r = min_r.min(r);
            max_r = max_r.max(r);
        }
    }
    if min_r < -tol && max_r > tol {
        // Profile crosses axis of revolution -> self-intersecting.
        return Err(Unsupported);
    }
    if max_r <= tol {
        rad = rad * -1.;
        let tmp = -min_r;
        min_r = -max_r;
        max_r = tmp;
    }
    if max_r <= tol || min_r < -tol {
        return Err(Invalid);
    }

    // Clamp only true numerical on-axis points (micro-tolerance on positive side
    // so genuine sub-tol bore holes are preserved, while allowing modest negative
    // roundoff noise on axis-touching vertices without false rejection).
    let axis_eps = (1e-6 / scale).min(1e-7 * max_r.max(1.));
    let neg_eps = (1e-4 / scale).min(tol);
    let mut snapped_rings = Vec::with_capacity(profile.rings.len());
    for ring in profile.rings {
        let mut clean = Vec::with_capacity(ring.len());
        for p in ring {
            let d = p - axis.o;
            let r_raw = d.dot(rad);
            if r_raw < -neg_eps {
                return Err(Unsupported);
            }
            let z = d.dot(axis_eff);
            let q = if r_raw <= axis_eps {
                axis.o + axis_eff * z
            } else {
                p
            };
            if clean
                .last()
                .is_none_or(|&prev: &V| (prev - q).norm() > 1e-9)
            {
                clean.push(q);
            }
        }
        while clean.len() > 1 && (clean[0] - *clean.last().unwrap()).norm() <= 1e-9 {
            clean.pop();
        }
        if clean.len() < 3 {
            return Err(Invalid);
        }
        snapped_rings.push(clean);
    }

    let t0 = axis_eff.cross(rad).unit()?;
    // In 2D frame (u = rad, v = axis_eff), right-hand normal is rad x axis_eff = -t0.
    let norm_prof = normalize_and_triangulate(
        axis.o,
        rad,
        axis_eff,
        snapped_rings,
        profile.has_explicit_outer,
        budget,
    )?;

    // Extract (r, z) coordinates matching the pre-snapped profile.
    let mut rz: Vec<(f64, f64)> = Vec::with_capacity(norm_prof.flat.len());
    for &p in &norm_prof.flat {
        let d = p - axis.o;
        let r_raw = d.dot(rad);
        let r = if r_raw.abs() <= axis_eps { 0. } else { r_raw };
        let z = d.dot(axis_eff);
        rz.push((r, z));
    }

    let full = (angle_eff - TAU).abs() < 1e-5;
    let chord_tol = 0.025 / scale;
    let max_step_ang = (2. * (1. - 0.5 * chord_tol / max_r).clamp(-1., 1.).acos()).min(PI / 36.);
    let raw_steps = (angle_eff / max_step_ang).ceil() as usize;
    let min_steps = if full {
        16
    } else {
        ((angle_eff / (PI / 6.)).ceil() as usize).max(1)
    };
    let steps = raw_steps.clamp(min_steps, 256);
    budget.spend(steps * norm_prof.flat.len() * 2)?;

    let v_start = out.positions.len();
    let i_start = out.indices.len();

    // Precompute quantized [f32; 3] grid: grid[step][flat_idx].
    // Full revolutions reuse step 0 for step `steps`; axis points share exact axis position.
    let mut axis_pos: Vec<Option<[f32; 3]>> = vec![None; rz.len()];
    for (idx, &(r, z)) in rz.iter().enumerate() {
        if r == 0. {
            axis_pos[idx] = Some(((axis.o + axis_eff * z) * scale).position()?);
        }
    }
    let mut grid: Vec<Vec<[f32; 3]>> = Vec::with_capacity(steps + 1);
    for s in 0..=steps {
        if full && s == steps {
            grid.push(grid[0].clone());
            continue;
        }
        let th = angle_eff * (s as f64 / steps as f64);
        let dir_r = rad * th.cos() + t0 * th.sin();
        let mut row = Vec::with_capacity(rz.len());
        for (idx, &(r, z)) in rz.iter().enumerate() {
            if let Some(ap) = axis_pos[idx] {
                row.push(ap);
            } else {
                let p = axis.o + dir_r * r + axis_eff * z;
                row.push((p * scale).position()?);
            }
        }
        grid.push(row);
    }

    // Non-full revolution: emit start cap (theta = 0, normal = -t0) and end cap (theta = angle_eff, normal = +t_end).
    if !full {
        let n_start = (t0 * -1.).array();
        let s_base = out.positions.len();
        for &pos in &grid[0] {
            push_vertex(
                out,
                pos,
                n_start,
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
        }
        emit_cap(out, s_base, &norm_prof.cap_tris, false)?;

        let t_end = (t0 * angle_eff.cos() - rad * angle_eff.sin()).unit()?;
        let n_end = t_end.array();
        let e_base = out.positions.len();
        for &pos in &grid[steps] {
            push_vertex(
                out,
                pos,
                n_end,
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
        }
        emit_cap(out, e_base, &norm_prof.cap_tris, true)?;
    }

    // Revolved side walls.
    let mut cursor = 0usize;
    for ring in &norm_prof.rings {
        let m = ring.len();
        for e in 0..m {
            let ia = cursor + e;
            let ib = cursor + (e + 1) % m;
            let (ra, za) = rz[ia];
            let (rb, zb) = rz[ib];
            if ra == 0. && rb == 0. {
                // Co-axial edge lies entirely on the revolution axis; no side surface.
                continue;
            }
            for s in 0..steps {
                let th_mid = angle_eff * ((s as f64 + 0.5) / steps as f64);
                let r_mid = rad * th_mid.cos() + t0 * th_mid.sin();
                let t_mid = (t0 * th_mid.cos() - rad * th_mid.sin()).unit()?;
                let edge_mid = r_mid * (rb - ra) + axis_eff * (zb - za);
                let n_face = t_mid.cross(edge_mid).unit()?.array();

                if ra == 0. {
                    let va = push_vertex(
                        out,
                        grid[s][ia],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    let vb1 = push_vertex(
                        out,
                        grid[s + 1][ib],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    let vb0 = push_vertex(
                        out,
                        grid[s][ib],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    push_tri(out, va, vb1, vb0)?;
                } else if rb == 0. {
                    let va0 = push_vertex(
                        out,
                        grid[s][ia],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    let va1 = push_vertex(
                        out,
                        grid[s + 1][ia],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    let vb = push_vertex(
                        out,
                        grid[s][ib],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    push_tri(out, va0, va1, vb)?;
                } else {
                    let a0 = push_vertex(
                        out,
                        grid[s][ia],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    let a1 = push_vertex(
                        out,
                        grid[s + 1][ia],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    let b1 = push_vertex(
                        out,
                        grid[s + 1][ib],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    let b0 = push_vertex(
                        out,
                        grid[s][ib],
                        n_face,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                    push_tri(out, a0, a1, b1)?;
                    push_tri(out, a0, b1, b0)?;
                }
            }
        }
        cursor += m;
    }

    let vol = verify_closed_solid(out, i_start)?;
    out.volume += vol;
    out.faces += 1;
    out.record_face(solid_id, v_start, i_start);
    Ok([
        v_start,
        out.positions.len() - v_start,
        i_start,
        out.indices.len() - i_start,
    ])
}

#[allow(clippy::too_many_arguments)]
pub fn build_solid(
    f: &File,
    solid_id: Id,
    scale: f64,
    angle_scale: f64,
    colors: &BTreeMap<Id, Appearance>,
    has_colour: bool,
    has_transparency: bool,
    has_materials: bool,
    consumed_adv_faces: &mut BTreeSet<Id>,
    budget: &mut Budget,
    out: &mut Mesh,
) -> Result<[usize; 4]> {
    let kind = f.kind(solid_id)?;
    let a = f.args(solid_id, kind, 4)?;
    let profile_id = id(a[1])?;
    let profile = match kind {
        "EXTRUDED_AREA_SOLID" | "REVOLVED_AREA_SOLID" => {
            read_area_profile(f, profile_id, scale, angle_scale)?
        }
        "EXTRUDED_FACE_SOLID" | "REVOLVED_FACE_SOLID" => {
            read_face_profile(f, profile_id, scale, angle_scale, consumed_adv_faces)?
        }
        _ => return Err(Unsupported),
    };
    let app = colors
        .get(&solid_id)
        .or_else(|| colors.get(&profile.inner_id))
        .copied()
        .unwrap_or_default();
    match kind {
        "EXTRUDED_AREA_SOLID" | "EXTRUDED_FACE_SOLID" => {
            let dir = f.vector(id(a[2])?, "DIRECTION")?.unit()?;
            let depth = number(a[3])?;
            build_extruded(
                profile,
                dir,
                depth,
                solid_id,
                scale,
                app,
                has_colour,
                has_transparency,
                has_materials,
                budget,
                out,
            )
        }
        "REVOLVED_AREA_SOLID" | "REVOLVED_FACE_SOLID" => {
            let axis = f.axis1(id(a[2])?)?;
            let raw_angle = number(a[3])? * angle_scale;
            build_revolved(
                profile,
                axis,
                raw_angle,
                solid_id,
                scale,
                app,
                has_colour,
                has_transparency,
                has_materials,
                budget,
                out,
            )
        }
        _ => Err(Unsupported),
    }
}
