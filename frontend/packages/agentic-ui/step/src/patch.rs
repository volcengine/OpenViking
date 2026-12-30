//! Tessellate trimmed patches using the shared 3D boundary curves. Solve for
//! UVs once, then split interior chords while preserving the trim samples.
use crate::{
    geometry::*,
    part21::*,
    spline::Spline,
    trim::{self, Budget},
    Error::*,
    Result,
};
use std::collections::BTreeSet;
use std::f64::consts::TAU;
enum Chart {
    Analytic(Surface),
    Sphere(Frame, f64),
    Spline(Spline),
}
#[derive(Clone, Copy)]
pub struct Vertex {
    pub p: V,
    pub normal: V,
    pub u: f64,
    pub v: f64,
}
pub struct Patch {
    pub vertices: Vec<Vertex>,
    pub triangles: Vec<[usize; 3]>,
}
impl Chart {
    fn read(f: &File, k: Id, angle: f64) -> Result<Self> {
        Ok(match f.kind(k)? {
            "SPHERICAL_SURFACE" => {
                let a = f.args(k, "SPHERICAL_SURFACE", 3)?;
                let r = number(a[2])?;
                if r <= 0. {
                    return Err(Invalid);
                }
                Self::Sphere(f.frame(id(a[1])?)?, r)
            }
            "B_SPLINE_SURFACE_WITH_KNOTS" | "" => Self::Spline(Spline::read(f, k)?),
            _ => Self::Analytic(f.surface_in(k, angle)?),
        })
    }
    fn at(&self, u: f64, v: f64) -> V {
        match self {
            Self::Sphere(f, r) => f.at(u, r * v.cos(), r * v.sin()),
            Self::Spline(s) => s.at(u, v),
            Self::Analytic(s) => match s.form {
                Form::Plane => s.f.o + s.f.x * u + s.f.y * v,
                Form::Cylinder(r) => s.f.at(u, r, v),
                Form::Cone(r, t) => s.f.at(u, r + t * v, v),
                Form::Torus(r, t) => s.f.at(u, r + t * v.cos(), t * v.sin()),
            },
        }
    }
    fn uv(&self, p: V, tol: f64) -> Result<(f64, f64)> {
        let (u, v) = match self {
            Self::Sphere(f, _) => {
                let a = f.local(p);
                (a.angle(), a.2.atan2(a.radius()))
            }
            Self::Spline(s) => return s.project(p, tol),
            Self::Analytic(s) => {
                let a = s.f.local(p);
                match s.form {
                    Form::Plane => (a.0, a.1),
                    Form::Torus(r, _) => (a.angle(), a.2.atan2(a.radius() - r)),
                    _ => (a.angle(), a.2),
                }
            }
        };
        if (self.at(u, v) - p).norm() > tol {
            return Err(Incomplete);
        }
        Ok((u, v))
    }
    fn vertex(&self, p: V, u: f64, v: f64) -> Result<Vertex> {
        let normal = match self {
            Self::Sphere(f, _) => (p - f.o).unit()?,
            Self::Spline(s) => {
                let (a, b) = s.tangent(u, v);
                a.cross(b).unit().or_else(|_| {
                    // On a collapsed boundary use the limiting interior normal.
                    let (du, dv) = s.tangent(u.clamp(1e-5, 1. - 1e-5), v.clamp(1e-5, 1. - 1e-5));
                    du.cross(dv).unit()
                })?
            }
            Self::Analytic(s) => match s.form {
                Form::Plane => s.f.z,
                Form::Cylinder(_) => s.f.radial(u),
                Form::Cone(_, t) => (s.f.radial(u) - s.f.z * t).unit()?,
                Form::Torus(..) => s.f.radial(u) * v.cos() + s.f.z * v.sin(),
            },
        };
        Ok(Vertex { p, normal, u, v })
    }
}
fn lift(a: f64, b: f64) -> f64 {
    a + ((b - a) / TAU).round() * TAU
}

// Tiny projection errors along a natural boundary can make an entire
// row of nearly collinear ears. Constrain the UV change in physical units.
fn snap_trim(chart: &Chart, x: Vertex, scale: f64) -> (f64, f64) {
    let (u, v) = (x.u, x.v);
    match chart {
        Chart::Spline(_) => {
            let near = |t: f64| {
                if t < 1e-5 {
                    0.
                } else if 1. - t < 1e-5 {
                    1.
                } else {
                    t
                }
            };
            let ab = (near(u), near(v));
            if ab != (u, v) && (chart.at(ab.0, ab.1) - x.p).norm() * scale < 0.005 {
                return ab;
            }
        }
        Chart::Analytic(Surface {
            form: Form::Cylinder(_),
            ..
        }) => return (u, (v * scale * 1e9).round() * 1e-9 / scale),
        _ => {}
    }
    (u, v)
}
pub fn mesh(
    file: &File,
    key: Id,
    rings: Vec<Vec<(V, [Id; 2])>>,
    scale: f64,
    budget: &mut Budget,
    angle: f64,
) -> Result<Patch> {
    let mut chart = Chart::read(file, key, angle)?;
    if rings.len() == 1 {
        if let Some(fan) = polar_cap(&chart, &rings[0], scale)? {
            return Ok(fan);
        }
    }
    // Centre a spherical cap on the equator to avoid the pole singularity.
    if let Chart::Sphere(f, r) = &mut chart {
        let centre = rings[0]
            .iter()
            .fold(V::default(), |v, &(p, _)| v + (p - f.o))
            .unit()?;
        if rings[0]
            .iter()
            .all(|&(p, _)| (p - f.o).dot(centre) > *r * 0.01)
        {
            let axis = if centre.2.abs() > 0.8 {
                V(1., 0., 0.)
            } else {
                V(0., 0., 1.)
            };
            f.x = centre;
            f.y = axis.cross(centre).unit()?;
            f.z = centre.cross(f.y)
        }
    }
    let plane = matches!(
        &chart,
        Chart::Analytic(Surface {
            form: Form::Plane,
            ..
        })
    );
    let periodic = !plane && !matches!(chart, Chart::Spline(_));
    let torus = matches!(
        &chart,
        Chart::Analytic(Surface {
            form: Form::Torus(..),
            ..
        })
    );
    let swap_uv = matches!(&chart, Chart::Spline(s) if s.along_v());
    let mut vertices = Vec::<Vertex>::new();
    let mut trims = Vec::new();
    let mut loops = vec![];
    let mut boundary = BTreeSet::new();
    let single_loop = rings.len() == 1;
    for points in rings {
        let start = vertices.len();
        let mut ring = vec![];
        if points.len() < 3 {
            return Err(Incomplete);
        }
        for (p, incident) in points {
            trims.push(incident);
            let (mut u, mut v) = chart.uv(p, 0.03 / scale)?;
            if periodic && !vertices.is_empty() {
                let prev = if start == vertices.len() {
                    vertices[0]
                } else {
                    *vertices.last().ok_or(Invalid)?
                };
                u = lift(u, prev.u);
                if torus {
                    v = lift(v, prev.v)
                }
            }
            if matches!(chart, Chart::Spline(_)) {
                u = (u * 1e9).round() * 1e-9;
                v = (v * 1e9).round() * 1e-9;
            }
            let i = vertices.len();
            vertices.push(chart.vertex(p, u, v)?);
            ring.push(if swap_uv { (v, u, i) } else { (u, v, i) });
            if i > start {
                boundary.insert((i - 1, i));
            }
        }
        boundary.insert((start, vertices.len() - 1));
        loops.push(ring);
    }
    // Only the parameterisation changes. Keep every original XYZ trim
    // sample. A narrow cut or a hole must not disappear after snapping.
    let signed_area = |ring: &[(f64, f64, usize)]| {
        ring.windows(2)
            .map(|q| {
                (q[0].0 - ring[0].0) * (q[1].1 - ring[0].1)
                    - (q[0].1 - ring[0].1) * (q[1].0 - ring[0].0)
            })
            .sum::<f64>()
    };
    let winding = signed_area(&loops[0]);
    let mut adjusted = None;
    if single_loop
        && matches!(
            chart,
            Chart::Spline(_)
                | Chart::Analytic(Surface {
                    form: Form::Cylinder(_),
                    ..
                })
        )
    {
        let mut candidate = loops[0].clone();
        let mut changed = false;
        for (u, v, i) in &mut candidate {
            let x = vertices[*i];
            let (a, b) = snap_trim(&chart, x, scale);
            changed |= (a, b) != (x.u, x.v);
            (*u, *v) = if swap_uv { (b, a) } else { (a, b) };
        }
        if changed && signed_area(&candidate) * winding > 0. {
            let distinct = candidate
                .iter()
                .map(|(u, v, _)| (u.to_bits(), v.to_bits()))
                .collect::<BTreeSet<_>>();
            if distinct.len() == candidate.len() {
                adjusted = Some(candidate);
            }
        }
    }
    let mut triangles = if let Some(candidate) = adjusted {
        match trim::indices(vec![candidate.clone()], plane, budget) {
            Ok(t) => {
                for (a, b, i) in candidate {
                    let (u, v) = if swap_uv { (b, a) } else { (a, b) };
                    vertices[i] = chart.vertex(vertices[i].p, u, v)?;
                }
                t
            }
            Err(Invalid) => trim::indices(loops, plane, budget)?,
            Err(e) => return Err(e),
        }
    } else {
        trim::indices(loops, plane, budget)?
    };
    if winding < 0. {
        for tri in &mut triangles {
            tri.swap(1, 2)
        }
    }
    crate::diagonal::improve(&vertices, &mut triangles, &trims, budget)?;

    if !plane {
        // All neighbours split the same chord in one pass. Splitting just one
        // triangle at a time can create arbitrarily long sliver chains.
        // Subdivision never introduces a new chord between two old vertices.
        // Every surviving old chord was already tested in the preceding pass.
        let mut fresh = 0;
        let mut trim_points = None;
        for round in 0..12 {
            let previous_len = vertices.len();
            if triangles.len() > 60000 {
                return Err(Limit);
            }
            budget.spend(triangles.len() * 3)?;
            let mut mid = std::collections::BTreeMap::new();
            for t in &triangles {
                for j in 0..3 {
                    let (a, b) = (t[j], t[(j + 1) % 3]);
                    if a > b || b < fresh || boundary.contains(&(a, b)) {
                        continue;
                    }
                    let (l, r) = (vertices[a], vertices[b]);
                    let (u, v) = ((l.u + r.u) * 0.5, (l.v + r.v) * 0.5);
                    let p = chart.at(u, v);
                    let d = r.p - l.p;
                    let t = ((p - l.p).dot(d) / d.dot(d).max(1e-20)).clamp(0., 1.);
                    let deviation = (p - l.p - d * t).norm();
                    // A diagonal between two samples of the same trim can
                    // also appear on the adjacent face. Only add a point
                    // if it is distinct from the trim in rendered space.
                    let same_trim =
                        b < trims.len() && trims[a].iter().any(|id| trims[b].contains(id));
                    let mut split_trim = false;
                    if same_trim && deviation > 1e-5 / scale {
                        let points = trim_points.get_or_insert_with(|| {
                            vertices[..trims.len()]
                                .iter()
                                .map(|v| crate::key((v.p * scale).array()))
                                .collect::<std::collections::HashSet<_>>()
                        });
                        split_trim = points.insert(crate::key((p * scale).array()));
                    }
                    if !split_trim {
                        if deviation <= 0.032 / scale {
                            continue;
                        }
                        // A straight trim may have a curved preimage in UV.
                        // Check the actual chord against the surface before
                        // splitting a sliver next to such a boundary.
                        if let Chart::Spline(s) = &chart {
                            let chord = (l.p + r.p) * 0.5;
                            if s.chord_within(chord, u, v, 0.025 / scale) {
                                continue;
                            }
                        }
                    }
                    mid.insert((a, b), vertices.len());
                    vertices.push(chart.vertex(p, u, v)?);
                }
            }
            fresh = previous_len;
            // A saddle may be flat along all three edges and at the
            // centroid. Check interior points away from the centroid too.
            if round == 0 && matches!(chart, Chart::Spline(_)) {
                let mut interior = vec![];
                for &[a, b, c] in &triangles {
                    if [(a, b), (b, c), (c, a)]
                        .iter()
                        .any(|&(x, y)| mid.contains_key(&(x.min(y), x.max(y))))
                    {
                        interior.push([a, b, c]);
                        continue;
                    }
                    let t = [vertices[a], vertices[b], vertices[c]];
                    let n = (t[1].p - t[0].p).cross(t[2].p - t[0].p);
                    if n.norm() < 1e-12 {
                        continue;
                    }
                    let normal = n.unit()?;
                    let mut best = None;
                    let mut error = 0.032 / scale;
                    for w in [
                        [0.5, 0.25, 0.25],
                        [0.25, 0.5, 0.25],
                        [0.25, 0.25, 0.5],
                        [1. / 3.; 3],
                    ] {
                        let sum = |x: [f64; 3]| x[0] * w[0] + x[1] * w[1] + x[2] * w[2];
                        let u = sum(t.map(|q| q.u));
                        let v = sum(t.map(|q| q.v));
                        let p = chart.at(u, v);
                        let d = (p - t[0].p).dot(normal).abs();
                        if d > error {
                            error = d;
                            best = Some((p, u, v))
                        }
                    }
                    if let Some((p, u, v)) = best {
                        let index = vertices.len();
                        vertices.push(chart.vertex(p, u, v)?);
                        interior.extend([[a, b, index], [b, c, index], [c, a, index]]);
                    } else {
                        interior.push([a, b, c])
                    }
                }
                if interior.len() != triangles.len() {
                    triangles = interior;
                    if mid.is_empty() {
                        continue;
                    }
                }
            }
            if mid.is_empty() {
                break;
            }
            if round == 11 {
                return Err(Limit);
            }
            let mut next = Vec::with_capacity(triangles.len() + 2 * mid.len());
            for mut t in triangles {
                let mut m = [0, 1, 2].map(|j| {
                    let (a, b) = (t[j], t[(j + 1) % 3]);
                    mid.get(&(a.min(b), a.max(b))).copied()
                });
                for _ in 0..2 {
                    if m[0].is_some() && m[2].is_none() {
                        break;
                    }
                    t.rotate_left(1);
                    m.rotate_left(1);
                }
                let [a, b, c] = t;
                match m {
                    [None, None, None] => next.push(t),
                    [Some(x), None, None] => next.extend([[a, x, c], [x, b, c]]),
                    [Some(x), Some(y), None] => {
                        next.push([x, b, y]);
                        if (vertices[x].p - vertices[c].p).norm()
                            < (vertices[y].p - vertices[a].p).norm()
                        {
                            next.extend([[a, x, c], [x, y, c]])
                        } else {
                            next.extend([[a, x, y], [a, y, c]])
                        }
                    }
                    [Some(x), Some(y), Some(z)] => {
                        next.extend([[a, x, z], [x, b, y], [z, y, c], [x, y, z]])
                    }
                    _ => return Err(Invalid),
                }
            }
            triangles = next;
        }
        let fits = |a: Vertex, b: Vertex| {
            let u = (a.u + b.u) * 0.5;
            let v = (a.v + b.v) * 0.5;
            let mid = chart.at(u, v);
            let chord = (a.p + b.p) * 0.5;
            (mid - chord).norm() <= 0.032 / scale
                || matches!(&chart,Chart::Spline(s)if s.chord_within(chord,u,v,0.025/scale))
        };
        let sign = if swap_uv {
            -winding.signum()
        } else {
            winding.signum()
        };
        crate::diagonal::repair(&vertices, &mut triangles, budget, scale, sign, fits)?;
        crate::diagonal::collapse_folds(
            &mut vertices,
            &mut triangles,
            trims.len(),
            scale,
            sign,
            budget,
            fits,
        )?;
    }
    Ok(Patch {
        vertices,
        triangles,
    })
}

// A closed latitude and a doubled meridian to a pole do not enclose
// a simple UV polygon. Use concentric rings and a single pole vertex.
fn polar_cap(chart: &Chart, ring: &[(V, [Id; 2])], scale: f64) -> Result<Option<Patch>> {
    let f = match chart {
        Chart::Sphere(f, _) => f,
        Chart::Analytic(Surface {
            form: Form::Cone(..),
            f,
        }) => f,
        _ => return Ok(None),
    };
    if ring.len() < 5 {
        return Ok(None);
    }
    let Some(pole) = ring.iter().position(|&(x, _)| f.local(x).radius() < 1e-8) else {
        return Ok(None);
    };
    let mut q: Vec<_> = ring.iter().map(|&(x, _)| x).collect();
    q.rotate_left(pole);
    let n = q.len();
    let axis = (1..n / 2)
        .take_while(|&i| (q[i] - q[n - i]).norm() < 1e-9)
        .count();
    if axis == 0 {
        return Ok(None);
    }
    let base = &q[axis..n - axis];
    let h = f.local(q[axis]).2;
    if base.len() < 3 || base.iter().any(|&p| (f.local(p).2 - h).abs() > 1e-7) {
        return Ok(None);
    }
    let mut vertices = vec![chart.vertex(q[0], 0., chart.uv(q[0], 0.03 / scale)?.1)?];
    let mut triangles = vec![];
    if base.len() * axis > 20000 {
        return Err(Limit);
    }
    for (i, &sample) in q.iter().enumerate().take(axis + 1).skip(1) {
        let start = vertices.len();
        let v = chart.uv(sample, 0.03 / scale)?.1;
        for (j, &p) in base.iter().enumerate() {
            let u = chart.uv(p, 0.03 / scale)?.0;
            let x = if i == axis { p } else { chart.at(u, v) };
            vertices.push(chart.vertex(x, u, v)?);
            let (a, b) = (start + j, start + (j + 1) % base.len());
            if i == 1 {
                triangles.push([0, a, b])
            } else {
                triangles.extend([[a - base.len(), a, b], [a - base.len(), b, b - base.len()]]);
            }
        }
    }
    Ok(Some(Patch {
        vertices,
        triangles,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_interior_chord_across_one_curved_trim_splits_without_changing_its_boundary() {
        let file = File::read(
            b"ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;
             #1=CYLINDRICAL_SURFACE('',#2,1.);
             #2=AXIS2_PLACEMENT_3D('',#3,#4,#5);
             #3=CARTESIAN_POINT('',(0.,0.,0.));
             #4=DIRECTION('',(0.,0.,1.));#5=DIRECTION('',(1.,0.,0.));
             ENDSEC;END-ISO-10303-21;",
        )
        .unwrap();
        let at = |u: f64, z| V(u.cos(), u.sin(), z);
        let corners = [at(-0.1, 0.), at(0.1, 0.), at(0.1, 0.2), at(-0.1, 0.2)];
        let trimmed = corners.map(|p| (p, [11, 11])).to_vec();
        let result = mesh(&file, 1, vec![trimmed], 1., &mut Budget(1000), 1.).unwrap();
        assert_eq!(result.vertices.len(), 5);
        assert_eq!(result.triangles.len(), 4);
        assert!((result.vertices[4].p - at(0., 0.1)).norm() < 1e-12);
        for i in 0..4 {
            assert_eq!(
                result
                    .triangles
                    .iter()
                    .filter(|tri| tri.contains(&i) && tri.contains(&((i + 1) % 4)))
                    .count(),
                1
            );
        }
        // Four unrelated trims need no extra point for this chord height.
        let separate = corners
            .into_iter()
            .enumerate()
            .map(|(i, p)| (p, [i as Id, (i as Id + 1) % 4]))
            .collect();
        let simple = mesh(&file, 1, vec![separate], 1., &mut Budget(1000), 1.).unwrap();
        assert_eq!(simple.triangles.len(), 2);
    }

    #[test]
    fn samples_inside_a_saddle_with_flat_edges_and_centre() {
        let mut data = String::from("ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;");
        let mut rows = vec![];
        for i in 0..4 {
            let mut points = vec![];
            for j in 0..4 {
                let z = match (i, j) {
                    (1, 1) => 1,
                    (2, 2) => -1,
                    _ => 0,
                };
                let key = i * 4 + j + 1;
                data.push_str(&format!(
                    "#{key}=CARTESIAN_POINT('',({},{},{z}));",
                    i as f64 / 3.,
                    j as f64 / 3.
                ));
                points.push(format!("#{key}"));
            }
            rows.push(format!("({})", points.join(",")));
        }
        data.push_str(&format!("#20=B_SPLINE_SURFACE_WITH_KNOTS('',3,3,({}),.UNSPECIFIED.,.F.,.F.,.F.,(4,4),(4,4),(0.,1.),(0.,1.),.UNSPECIFIED.);ENDSEC;END-ISO-10303-21;",rows.join(",")));
        let f = File::read(data.as_bytes()).unwrap();
        let corners = vec![V(0., 0., 0.), V(1., 0., 0.), V(1., 1., 0.), V(0., 1., 0.)];
        let p = mesh(
            &f,
            20,
            vec![corners
                .into_iter()
                .enumerate()
                .map(|(i, p)| (p, [i as Id, (i + 1) as Id % 4]))
                .collect()],
            1.,
            &mut Budget(100_000),
            1.,
        )
        .unwrap();
        assert!(p.vertices.iter().any(|v| v.p.2 > 0.1));
        assert!(p.vertices.iter().any(|v| v.p.2 < -0.1));
    }

    #[test]
    fn axial_noise_does_not_turn_a_cylinder_rim_into_a_cap() {
        let file=File::read(b"ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;#1=CYLINDRICAL_SURFACE('',#2,0.35);#2=AXIS2_PLACEMENT_3D('',#3,#4,#5);#3=CARTESIAN_POINT('',(0.,0.,0.));#4=DIRECTION('',(0.,0.,1.));#5=DIRECTION('',(1.,0.,0.));ENDSEC;END-ISO-10303-21;").unwrap();
        let at = |u: f64, h| V(0.35 * u.cos(), 0.35 * u.sin(), h);
        let points = [
            at(0., 8.6 + 7e-14),
            at(-0.19, 8.6),
            at(-0.19, 5.45),
            at(0., 5.45),
            at(0.19, 5.45),
            at(0.19, 8.6),
        ];
        let ring = points
            .into_iter()
            .enumerate()
            .map(|(i, x)| (x, [i as Id, (i + 1) as Id]))
            .collect();
        let m = mesh(&file, 1, vec![ring], 1., &mut Budget(10000), 1.).unwrap();
        for (v, q) in m.vertices.iter().zip(points) {
            assert_eq!(v.p.array(), q.array());
        }
        for tri in m.triangles {
            let [a, b, c] = tri.map(|i| m.vertices[i]);
            assert!(
                (b.p - a.p)
                    .cross(c.p - a.p)
                    .dot(a.normal + b.normal + c.normal)
                    > 0.
            );
        }
    }
}
