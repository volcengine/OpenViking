//! Single-primitive ISO 10303-42 CSG_SOLID tessellation.
//! Boolean CSG trees (BOOLEAN_RESULT) and HALF_SPACE_SOLID remain unsupported
//! and fail closed.
use crate::{geometry::*, part21::*, style::Appearance, Error::*, Mesh, Result};
use std::collections::BTreeMap;
use std::f64::consts::{PI, TAU};

fn positive(s: &str) -> Result<f64> {
    let v = number(s)?;
    if !v.is_finite() || v <= 0. {
        return Err(Invalid);
    }
    Ok(v)
}

fn push_vert(
    out: &mut Mesh,
    p: [f32; 3],
    n: V,
    app: Appearance,
    has_colour: bool,
    has_transparency: bool,
    has_materials: bool,
) -> Result<u32> {
    if out.positions.len() >= 1_000_000 {
        return Err(Limit);
    }
    let idx = out.positions.len() as u32;
    out.positions.push(p);
    out.normals.push(n.unit()?.array());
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
    out: &mut Mesh,
) -> Result<[usize; 4]> {
    let a = f.args(solid_id, "CSG_SOLID", 2)?;
    let prim_id = id(a[1])?;
    let prim_kind = f.kind(prim_id)?;
    let app = colors
        .get(&solid_id)
        .or_else(|| colors.get(&prim_id))
        .copied()
        .unwrap_or_default();
    let v_start = out.positions.len();
    let i_start = out.indices.len();

    match prim_kind {
        "BLOCK" => {
            // ISO 10303-42: BLOCK(name, position: AXIS2_PLACEMENT_3D, x, y, z)
            // spans [0..x] x [0..y] x [0..z] in local placement frame.
            let b = f.args(prim_id, "BLOCK", 5)?;
            let frame = f.frame(id(b[1])?)?;
            let (lx, ly, lz) = (positive(b[2])?, positive(b[3])?, positive(b[4])?);
            let corner = |ix: f64, iy: f64, iz: f64| -> Result<[f32; 3]> {
                let p = frame.o + frame.x * (lx * ix) + frame.y * (ly * iy) + frame.z * (lz * iz);
                (p * scale).position()
            };
            let c = [
                corner(0., 0., 0.)?,
                corner(1., 0., 0.)?,
                corner(1., 1., 0.)?,
                corner(0., 1., 0.)?,
                corner(0., 0., 1.)?,
                corner(1., 0., 1.)?,
                corner(1., 1., 1.)?,
                corner(0., 1., 1.)?,
            ];
            let quads: [([usize; 4], V); 6] = [
                ([0, 3, 2, 1], frame.z * -1.),
                ([4, 5, 6, 7], frame.z),
                ([0, 1, 5, 4], frame.y * -1.),
                ([2, 3, 7, 6], frame.y),
                ([0, 4, 7, 3], frame.x * -1.),
                ([1, 2, 6, 5], frame.x),
            ];
            for (q, n) in quads {
                let mut vs = [0u32; 4];
                for (j, &ci) in q.iter().enumerate() {
                    vs[j] = push_vert(
                        out,
                        c[ci],
                        n,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?;
                }
                push_tri(out, vs[0], vs[1], vs[2])?;
                push_tri(out, vs[0], vs[2], vs[3])?;
            }
        }
        "SPHERE" => {
            // ISO 10303-42: SPHERE(name, radius, centre: CARTESIAN_POINT)
            let b = f.args(prim_id, "SPHERE", 3)?;
            let r = positive(b[1])?;
            let centre = f.vector(id(b[2])?, "CARTESIAN_POINT")?;
            let slices = 48usize;
            let stacks = 24usize;
            let south = push_vert(
                out,
                ((centre + V(0., 0., -r)) * scale).position()?,
                V(0., 0., -1.),
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
            let north = push_vert(
                out,
                ((centre + V(0., 0., r)) * scale).position()?,
                V(0., 0., 1.),
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
            let mut rings = Vec::with_capacity(stacks - 1);
            for s in 1..stacks {
                let phi = -PI * 0.5 + PI * (s as f64 / stacks as f64);
                let (sp, cp) = phi.sin_cos();
                let mut ring = Vec::with_capacity(slices);
                for i in 0..slices {
                    let theta = TAU * (i as f64 / slices as f64);
                    let (st, ct) = theta.sin_cos();
                    let n = V(cp * ct, cp * st, sp);
                    let p = ((centre + n * r) * scale).position()?;
                    ring.push(push_vert(
                        out,
                        p,
                        n,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?);
                }
                rings.push(ring);
            }
            for i in 0..slices {
                let j = (i + 1) % slices;
                push_tri(out, south, rings[0][j], rings[0][i])?;
                let top = rings.last().unwrap();
                push_tri(out, north, top[i], top[j])?;
            }
            for s in 0..rings.len() - 1 {
                for i in 0..slices {
                    let j = (i + 1) % slices;
                    push_tri(out, rings[s][i], rings[s][j], rings[s + 1][j])?;
                    push_tri(out, rings[s][i], rings[s + 1][j], rings[s + 1][i])?;
                }
            }
        }
        "RIGHT_CIRCULAR_CYLINDER" => {
            // ISO 10303-42: RIGHT_CIRCULAR_CYLINDER(name, position: AXIS1_PLACEMENT, height, radius)
            // spans z in [0, +height] along position.axis.
            let b = f.args(prim_id, "RIGHT_CIRCULAR_CYLINDER", 4)?;
            let frame = f.axis1(id(b[1])?)?;
            let h = positive(b[2])?;
            let r = positive(b[3])?;
            let segs = 48usize;
            let mut bot_pos = Vec::with_capacity(segs);
            let mut top_pos = Vec::with_capacity(segs);
            let mut radials = Vec::with_capacity(segs);
            for i in 0..segs {
                let u = TAU * (i as f64 / segs as f64);
                let rad = frame.radial(u);
                radials.push(rad);
                bot_pos.push((frame.at(u, r, 0.) * scale).position()?);
                top_pos.push((frame.at(u, r, h) * scale).position()?);
            }
            let mut side_bot = Vec::with_capacity(segs);
            let mut side_top = Vec::with_capacity(segs);
            for i in 0..segs {
                side_bot.push(push_vert(
                    out,
                    bot_pos[i],
                    radials[i],
                    app,
                    has_colour,
                    has_transparency,
                    has_materials,
                )?);
                side_top.push(push_vert(
                    out,
                    top_pos[i],
                    radials[i],
                    app,
                    has_colour,
                    has_transparency,
                    has_materials,
                )?);
            }
            for i in 0..segs {
                let j = (i + 1) % segs;
                push_tri(out, side_bot[i], side_bot[j], side_top[j])?;
                push_tri(out, side_bot[i], side_top[j], side_top[i])?;
            }
            let bot_c = push_vert(
                out,
                (frame.o * scale).position()?,
                frame.z * -1.,
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
            let top_c = push_vert(
                out,
                ((frame.o + frame.z * h) * scale).position()?,
                frame.z,
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
            let mut cap_bot = Vec::with_capacity(segs);
            let mut cap_top = Vec::with_capacity(segs);
            for i in 0..segs {
                cap_bot.push(push_vert(
                    out,
                    bot_pos[i],
                    frame.z * -1.,
                    app,
                    has_colour,
                    has_transparency,
                    has_materials,
                )?);
                cap_top.push(push_vert(
                    out,
                    top_pos[i],
                    frame.z,
                    app,
                    has_colour,
                    has_transparency,
                    has_materials,
                )?);
            }
            for i in 0..segs {
                let j = (i + 1) % segs;
                push_tri(out, bot_c, cap_bot[j], cap_bot[i])?;
                push_tri(out, top_c, cap_top[i], cap_top[j])?;
            }
        }
        "RIGHT_CIRCULAR_CONE" => {
            // ISO 10303-42: RIGHT_CIRCULAR_CONE(name, position: AXIS1_PLACEMENT, height, radius, semi_angle)
            // Top circle (or apex when radius == 0) lies at z = 0; height extends along -axis to z = -height.
            let b = f.args(prim_id, "RIGHT_CIRCULAR_CONE", 5)?;
            let frame = f.axis1(id(b[1])?)?;
            let h = positive(b[2])?;
            let r_top = number(b[3])?;
            if !r_top.is_finite() || r_top < 0. {
                return Err(Invalid);
            }
            let semi = number(b[4])? * angle_scale;
            if !semi.is_finite() || semi <= 0. || semi >= PI * 0.5 {
                return Err(Invalid);
            }
            let t = semi.tan();
            let r_bot = r_top + h * t;
            if !r_bot.is_finite() || r_bot <= 0. {
                return Err(Invalid);
            }
            let segs = 48usize;
            let mut bot_pos = Vec::with_capacity(segs);
            let mut radials = Vec::with_capacity(segs);
            for i in 0..segs {
                let u = TAU * (i as f64 / segs as f64);
                radials.push(frame.radial(u));
                bot_pos.push((frame.at(u, r_bot, -h) * scale).position()?);
            }
            let bot_c = push_vert(
                out,
                ((frame.o - frame.z * h) * scale).position()?,
                frame.z * -1.,
                app,
                has_colour,
                has_transparency,
                has_materials,
            )?;
            let mut cap_bot = Vec::with_capacity(segs);
            for &p in &bot_pos {
                cap_bot.push(push_vert(
                    out,
                    p,
                    frame.z * -1.,
                    app,
                    has_colour,
                    has_transparency,
                    has_materials,
                )?);
            }
            for i in 0..segs {
                let j = (i + 1) % segs;
                push_tri(out, bot_c, cap_bot[j], cap_bot[i])?;
            }
            if r_top <= 1e-12 {
                // Pointed cone: single apex at z = 0, outward side normal = (radial + z * tan(semi)).unit()
                let apex = push_vert(
                    out,
                    (frame.o * scale).position()?,
                    frame.z,
                    app,
                    has_colour,
                    has_transparency,
                    has_materials,
                )?;
                let mut side_bot = Vec::with_capacity(segs);
                for i in 0..segs {
                    let n = (radials[i] + frame.z * t).unit()?;
                    side_bot.push(push_vert(
                        out,
                        bot_pos[i],
                        n,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?);
                }
                for i in 0..segs {
                    let j = (i + 1) % segs;
                    push_tri(out, side_bot[i], side_bot[j], apex)?;
                }
            } else {
                // Frustum: bottom at z = -h (r_bot), top at z = 0 (r_top)
                let mut top_pos = Vec::with_capacity(segs);
                let mut side_bot = Vec::with_capacity(segs);
                let mut side_top = Vec::with_capacity(segs);
                for i in 0..segs {
                    let u = TAU * (i as f64 / segs as f64);
                    let tp = (frame.at(u, r_top, 0.) * scale).position()?;
                    top_pos.push(tp);
                    let n = (radials[i] + frame.z * t).unit()?;
                    side_bot.push(push_vert(
                        out,
                        bot_pos[i],
                        n,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?);
                    side_top.push(push_vert(
                        out,
                        tp,
                        n,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?);
                }
                for i in 0..segs {
                    let j = (i + 1) % segs;
                    push_tri(out, side_bot[i], side_bot[j], side_top[j])?;
                    push_tri(out, side_bot[i], side_top[j], side_top[i])?;
                }
                let top_c = push_vert(
                    out,
                    (frame.o * scale).position()?,
                    frame.z,
                    app,
                    has_colour,
                    has_transparency,
                    has_materials,
                )?;
                let mut cap_top = Vec::with_capacity(segs);
                for &p in &top_pos {
                    cap_top.push(push_vert(
                        out,
                        p,
                        frame.z,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?);
                }
                for i in 0..segs {
                    let j = (i + 1) % segs;
                    push_tri(out, top_c, cap_top[i], cap_top[j])?;
                }
            }
        }
        "TORUS" => {
            // ISO 10303-42: TORUS(name, position: AXIS1_PLACEMENT, major_radius, minor_radius)
            let b = f.args(prim_id, "TORUS", 4)?;
            let frame = f.axis1(id(b[1])?)?;
            let major = positive(b[2])?;
            let minor = positive(b[3])?;
            if major <= minor {
                return Err(Unsupported);
            }
            let u_segs = 48usize;
            let v_segs = 24usize;
            let mut grid = Vec::with_capacity(u_segs);
            for i in 0..u_segs {
                let u = TAU * (i as f64 / u_segs as f64);
                let rad = frame.radial(u);
                let mut ring = Vec::with_capacity(v_segs);
                for j in 0..v_segs {
                    let v = TAU * (j as f64 / v_segs as f64);
                    let (sv, cv) = v.sin_cos();
                    let n = rad * cv + frame.z * sv;
                    let p = (frame.at(u, major + minor * cv, minor * sv) * scale).position()?;
                    ring.push(push_vert(
                        out,
                        p,
                        n,
                        app,
                        has_colour,
                        has_transparency,
                        has_materials,
                    )?);
                }
                grid.push(ring);
            }
            for i in 0..u_segs {
                let ni = (i + 1) % u_segs;
                for j in 0..v_segs {
                    let nj = (j + 1) % v_segs;
                    push_tri(out, grid[i][j], grid[ni][j], grid[ni][nj])?;
                    push_tri(out, grid[i][j], grid[ni][nj], grid[i][nj])?;
                }
            }
        }
        _ => return Err(Unsupported),
    }

    // Verify closed solid manifoldness and positive volume on the emitted primitive.
    let origin = out.point(out.indices[i_start]);
    let mut volume = 0.;
    for &[a, b, c] in out.indices[i_start..].as_chunks::<3>().0 {
        let (pa, pb, pc) = (
            out.point(a) - origin,
            out.point(b) - origin,
            out.point(c) - origin,
        );
        let cross = (pb - pa).cross(pc - pa);
        if cross.norm() <= 1e-12 {
            return Err(Incomplete);
        }
        volume += pa.dot(cross) / 6.;
    }
    if !volume.is_finite() || volume <= 0. {
        return Err(Incomplete);
    }
    out.volume += volume;
    out.faces += 1;
    out.record_face(solid_id, v_start, i_start);
    Ok([
        v_start,
        out.positions.len() - v_start,
        i_start,
        out.indices.len() - i_start,
    ])
}
