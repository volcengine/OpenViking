//! Tessellate trimmed patches using the shared 3D boundary curves. Solve for
//! UVs once, then split interior chords while preserving the trim samples.
use crate::{
    geometry::*,
    part21::*,
    spline::{self, Spline},
    trim::{self, Budget},
    Error::*,
    Result,
};
use std::collections::BTreeSet;
use std::f64::consts::{PI, TAU};

enum ProfileCurve {
    Line { origin: V, dir: V },
    Circle { frame: Frame, r: f64 },
    Ellipse { frame: Frame, rx: f64, ry: f64 },
    Spline(spline::Curve),
}
impl ProfileCurve {
    fn read(f: &File, k: Id) -> Result<Self> {
        let k = f.curve(k)?.0;
        match f.kind(k)? {
            "LINE" => {
                let a = f.args(k, "LINE", 3)?;
                let origin = f.vector(id(a[1])?, "CARTESIAN_POINT")?;
                let vec = f.args(id(a[2])?, "VECTOR", 3)?;
                let dir = f.vector(id(vec[1])?, "DIRECTION")?.unit()?;
                Ok(Self::Line { origin, dir })
            }
            "CIRCLE" => {
                let a = f.args(k, "CIRCLE", 3)?;
                let r = number(a[2])?;
                if r <= 0. {
                    return Err(Invalid);
                }
                Ok(Self::Circle {
                    frame: f.frame(id(a[1])?)?,
                    r,
                })
            }
            "ELLIPSE" => {
                let a = f.args(k, "ELLIPSE", 4)?;
                let (rx, ry) = (number(a[2])?, number(a[3])?);
                if rx <= 0. || ry <= 0. {
                    return Err(Invalid);
                }
                Ok(Self::Ellipse {
                    frame: f.frame(id(a[1])?)?,
                    rx,
                    ry,
                })
            }
            "B_SPLINE_CURVE_WITH_KNOTS"
            | "QUASI_UNIFORM_CURVE"
            | "UNIFORM_CURVE"
            | "BEZIER_CURVE"
            | "" => Ok(Self::Spline(spline::Curve::read(f, k)?)),
            _ => Err(Unsupported),
        }
    }
    fn at(&self, v: f64) -> V {
        match self {
            Self::Line { origin, dir } => *origin + *dir * v,
            Self::Circle { frame, r } => frame.at(v, *r, 0.),
            Self::Ellipse { frame, rx, ry } => {
                frame.o + frame.x * (*rx * v.cos()) + frame.y * (*ry * v.sin())
            }
            Self::Spline(c) => c.at(v),
        }
    }
    fn tangent(&self, v: f64) -> V {
        match self {
            Self::Line { dir, .. } => *dir,
            Self::Circle { frame, r } => (frame.y * v.cos() - frame.x * v.sin()) * *r,
            Self::Ellipse { frame, rx, ry } => {
                frame.y * (*ry * v.cos()) - frame.x * (*rx * v.sin())
            }
            Self::Spline(c) => c.tangent(v),
        }
    }
    fn is_periodic_v(&self) -> bool {
        matches!(self, Self::Circle { .. } | Self::Ellipse { .. })
    }
}

struct Revolution {
    frame: Frame,
    curve: ProfileCurve,
    seeds: Vec<(f64, f64, f64)>,
}
impl Revolution {
    fn read(f: &File, k: Id) -> Result<Self> {
        let a = f.args(k, "SURFACE_OF_REVOLUTION", 3)?;
        let curve = ProfileCurve::read(f, id(a[1])?)?;
        let ax = f.args(id(a[2])?, "AXIS1_PLACEMENT", 3)?;
        let o = f.vector(id(ax[1])?, "CARTESIAN_POINT")?;
        let z = if ax[2] == "$" {
            V(0., 0., 1.)
        } else {
            f.vector(id(ax[2])?, "DIRECTION")?.unit()?
        };
        let guide = if z.0.abs() > 1. - 1e-12 {
            V(0., 1., 0.)
        } else {
            V(1., 0., 0.)
        };
        let y = z.cross(guide).unit()?;
        let frame = Frame {
            o,
            x: y.cross(z),
            y,
            z,
        };
        let mut seeds = Vec::new();
        match &curve {
            ProfileCurve::Line { .. } => {}
            ProfileCurve::Circle { .. } | ProfileCurve::Ellipse { .. } => {
                for i in 0..64 {
                    let v = TAU * (i as f64 / 64.);
                    let l = frame.local(curve.at(v));
                    seeds.push((l.radius(), l.2, v));
                }
            }
            ProfileCurve::Spline(_) => {
                for i in 0..=64 {
                    let v = i as f64 / 64.;
                    let l = frame.local(curve.at(v));
                    seeds.push((l.radius(), l.2, v));
                }
            }
        }
        Ok(Self {
            frame,
            curve,
            seeds,
        })
    }
    fn at(&self, u: f64, v: f64) -> V {
        let l = self.frame.local(self.curve.at(v));
        let (s, c) = u.sin_cos();
        self.frame.o
            + self.frame.x * (l.0 * c - l.1 * s)
            + self.frame.y * (l.0 * s + l.1 * c)
            + self.frame.z * l.2
    }
    fn normal(&self, u: f64, v: f64) -> Result<V> {
        let p = self.at(u, v);
        let du = self.frame.z.cross(p - self.frame.o);
        let lt = self.frame.local(self.frame.o + self.curve.tangent(v));
        let (s, c) = u.sin_cos();
        let dv = self.frame.x * (lt.0 * c - lt.1 * s)
            + self.frame.y * (lt.0 * s + lt.1 * c)
            + self.frame.z * lt.2;
        du.cross(dv).unit()
    }
    fn rz(&self, v: f64) -> (f64, f64) {
        let l = self.frame.local(self.curve.at(v));
        (l.radius(), l.2)
    }
    fn project(&self, p: V, tol: f64) -> Result<(f64, f64)> {
        let lp = self.frame.local(p);
        let (pr, pz) = (lp.radius(), lp.2);
        let v = match &self.curve {
            ProfileCurve::Line { origin, dir } => {
                // Parameterise line in local frame: l(v) = o0 + d0 * v.
                let o0 = self.frame.local(*origin);
                let d0 = self.frame.local(self.frame.o + *dir);
                if d0.2.abs() <= 1e-9 {
                    let dr = d0.0 * d0.0 + d0.1 * d0.1;
                    if dr > 1e-18 {
                        let v0 = -(o0.0 * d0.0 + o0.1 * d0.1) / dr;
                        let q0 = o0 + d0 * v0;
                        let r_min_sq = q0.0 * q0.0 + q0.1 * q0.1;
                        let delta = (pr * pr - r_min_sq).max(0.).sqrt() / dr.sqrt();
                        let va = v0 + delta;
                        let vb = v0 - delta;
                        let ea = ((o0 + d0 * va).radius() - pr).abs();
                        let eb = ((o0 + d0 * vb).radius() - pr).abs();
                        if ea <= eb {
                            va
                        } else {
                            vb
                        }
                    } else {
                        0.
                    }
                } else {
                    let mut best_v = (pz - o0.2) / d0.2;
                    for _ in 0..16 {
                        let q = o0 + d0 * best_v;
                        let r = q.radius();
                        let (dr_dv, dz_dv) = if r > 1e-12 {
                            ((q.0 * d0.0 + q.1 * d0.1) / r, d0.2)
                        } else {
                            (d0.radius(), d0.2)
                        };
                        let err_r = r - pr;
                        let err_z = q.2 - pz;
                        let grad = err_r * dr_dv + err_z * dz_dv;
                        let hess = dr_dv * dr_dv + dz_dv * dz_dv;
                        if hess < 1e-24 {
                            break;
                        }
                        let step = grad / hess;
                        best_v -= step;
                        if step.abs() < 1e-12 {
                            break;
                        }
                    }
                    best_v
                }
            }
            _ => {
                let clamp_v = |t: f64| match self.curve {
                    ProfileCurve::Spline(_) => t.clamp(0., 1.),
                    _ => t,
                };
                let mut best = (f64::INFINITY, 0.);
                let mut ranked: Vec<_> = self
                    .seeds
                    .iter()
                    .map(|&(r, z, v)| ((r - pr).powi(2) + (z - pz).powi(2), v))
                    .collect();
                ranked.sort_by(|a, b| a.0.total_cmp(&b.0));
                for &(_, mut v) in ranked.iter().take(6) {
                    for _ in 0..16 {
                        let (r, z) = self.rz(v);
                        let h = 1e-6;
                        let (v0, v1) = (clamp_v(v - h), clamp_v(v + h));
                        let span = v1 - v0;
                        if span <= 0. {
                            break;
                        }
                        let (r0, z0) = self.rz(v0);
                        let (r1, z1) = self.rz(v1);
                        let (dr, dz) = ((r1 - r0) / span, (z1 - z0) / span);
                        let hess = dr * dr + dz * dz;
                        if hess < 1e-24 {
                            break;
                        }
                        let step = ((r - pr) * dr + (z - pz) * dz) / hess;
                        let nv = clamp_v(v - step);
                        if (nv - v).abs() < 1e-12 {
                            v = nv;
                            break;
                        }
                        v = nv;
                    }
                    let (r, z) = self.rz(v);
                    let d2 = (r - pr).powi(2) + (z - pz).powi(2);
                    if d2 < best.0 {
                        best = (d2, v);
                    }
                    if best.0 < 1e-16 {
                        break;
                    }
                }
                best.1
            }
        };
        let lc = self.frame.local(self.curve.at(v));
        let u = if pr > 1e-10 && lc.radius() > 1e-10 {
            (lp.angle() - lc.angle() + PI).rem_euclid(TAU) - PI
        } else {
            0.
        };
        if (self.at(u, v) - p).norm() > tol {
            return Err(Incomplete);
        }
        Ok((u, v))
    }
}

enum Chart {
    Analytic(Surface),
    Sphere(Frame, f64),
    Spline(Spline),
    Revolution(Box<Revolution>),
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
            "SURFACE_OF_REVOLUTION" => Self::Revolution(Box::new(Revolution::read(f, k)?)),
            "B_SPLINE_SURFACE_WITH_KNOTS"
            | "QUASI_UNIFORM_SURFACE"
            | "UNIFORM_SURFACE"
            | "BEZIER_SURFACE"
            | "" => Self::Spline(Spline::read(f, k)?),
            _ => Self::Analytic(f.surface_in(k, angle)?),
        })
    }
    fn at(&self, u: f64, v: f64) -> V {
        match self {
            Self::Sphere(f, r) => f.at(u, r * v.cos(), r * v.sin()),
            Self::Spline(s) => s.at(u, v),
            Self::Revolution(r) => r.at(u, v),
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
            Self::Revolution(r) => return r.project(p, tol),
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
            Self::Revolution(r) => r.normal(u, v)?,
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
                Form::Cone(_, t) => {
                    if s.f.local(p).radius() < 1e-7 && t.abs() > 1e-12 {
                        s.f.z * (-t.signum())
                    } else {
                        (s.f.radial(u) - s.f.z * t).unit()?
                    }
                }
                Form::Torus(..) => s.f.radial(u) * v.cos() + s.f.z * v.sin(),
            },
        };
        Ok(Vertex { p, normal, u, v })
    }
}
fn lift(a: f64, b: f64) -> f64 {
    lift_period(a, b, TAU)
}
fn lift_period(a: f64, b: f64, period: f64) -> f64 {
    a + ((b - a) / period).round() * period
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
fn uv_segments_cross(a: (f64, f64), b: (f64, f64), c: (f64, f64), d: (f64, f64)) -> bool {
    let dist = |p: (f64, f64), q: (f64, f64)| (p.0 - q.0).hypot(p.1 - q.1);
    if dist(a, c) < 1e-9 || dist(a, d) < 1e-9 || dist(b, c) < 1e-9 || dist(b, d) < 1e-9 {
        return false;
    }
    if a.0.max(b.0) < c.0.min(d.0) - 1e-12
        || c.0.max(d.0) < a.0.min(b.0) - 1e-12
        || a.1.max(b.1) < c.1.min(d.1) - 1e-12
        || c.1.max(d.1) < a.1.min(b.1) - 1e-12
    {
        return false;
    }
    let side = |p: (f64, f64), q: (f64, f64), r: (f64, f64)| {
        (q.0 - p.0) * (r.1 - p.1) - (q.1 - p.1) * (r.0 - p.0)
    };
    side(a, b, c) * side(a, b, d) <= 0. && side(c, d, a) * side(c, d, b) <= 0.
}

fn chart_midpoint(chart: &Chart, l: Vertex, r: Vertex) -> (f64, f64) {
    // At a spherical pole (|v| == pi/2) or conical apex, azimuth u is singular.
    // Travel along the non-singular endpoint's meridian so the midpoint lies on
    // the exact geodesic / generatrix instead of drifting 90 degrees off-axis.
    if let Chart::Sphere(_, _) = chart {
        let l_pole = l.v.abs() > PI * 0.5 - 1e-4;
        let r_pole = r.v.abs() > PI * 0.5 - 1e-4;
        if l_pole && !r_pole {
            return (r.u, (l.v + r.v) * 0.5);
        }
        if r_pole && !l_pole {
            return (l.u, (l.v + r.v) * 0.5);
        }
    } else if let Chart::Analytic(Surface {
        form: Form::Cone(r0, t),
        ..
    }) = chart
    {
        let l_apex = (r0 + t * l.v).abs() < 1e-6;
        let r_apex = (r0 + t * r.v).abs() < 1e-6;
        if l_apex && !r_apex {
            return (r.u, (l.v + r.v) * 0.5);
        }
        if r_apex && !l_apex {
            return (l.u, (l.v + r.v) * 0.5);
        }
    }
    ((l.u + r.u) * 0.5, (l.v + r.v) * 0.5)
}

fn point_in_uv_ring(u: f64, v: f64, ring: &[(f64, f64, usize)]) -> bool {
    let mut inside = false;
    let n = ring.len();
    for i in 0..n {
        let (ax, ay, _) = ring[i];
        let (bx, by, _) = ring[(i + 1) % n];
        if (ay > v) != (by > v) {
            let side = (bx - ax) * (v - ay) - (by - ay) * (u - ax);
            if (side > 0.) == (by > ay) {
                inside = !inside;
            }
        }
    }
    inside
}

fn signed_area_uv(ring: &[(f64, f64, usize)]) -> f64 {
    ring.windows(2)
        .map(|q| {
            (q[0].0 - ring[0].0) * (q[1].1 - ring[0].1)
                - (q[0].1 - ring[0].1) * (q[1].0 - ring[0].0)
        })
        .sum::<f64>()
}

fn sample_seam_chord(
    chart: &Chart,
    a: (f64, f64, V),
    b: (f64, f64, V),
    tol: f64,
    budget: &mut Budget,
) -> Result<Vec<(f64, f64, V)>> {
    let mut out = Vec::new();
    let mut stack = vec![(a, b, 0u8)];
    while let Some((l, r, depth)) = stack.pop() {
        budget.spend(1)?;
        if depth > 12 || out.len() > 2048 {
            return Err(Limit);
        }
        let (um, vm) = ((l.0 + r.0) * 0.5, (l.1 + r.1) * 0.5);
        let pm = chart.at(um, vm);
        let chord = (l.2 + r.2) * 0.5;
        let d = r.2 - l.2;
        let t = ((pm - l.2).dot(d) / d.dot(d).max(1e-20)).clamp(0., 1.);
        let dev = (pm - l.2 - d * t).norm();
        if dev > tol || (pm - chord).norm() > tol * 2. {
            let m = (um, vm, pm);
            stack.push((m, r, depth + 1));
            stack.push((l, m, depth + 1));
        } else if (l.2 - a.2).norm() > 1e-12 {
            out.push(l);
        }
    }
    Ok(out)
}

fn vertex_pole_patch(
    chart: &Chart,
    rings: &[Vec<(V, [Id; 2])>],
    poles: &[V],
    scale: f64,
    budget: &mut Budget,
) -> Result<Option<Patch>> {
    if poles.len() != 1 || rings.len() != 1 {
        return Ok(None);
    }
    let apex = poles[0];
    let ring = &rings[0];
    if ring.len() < 3 {
        return Err(Incomplete);
    }
    budget.spend(ring.len())?;
    let tol = 0.03 / scale;
    match chart {
        Chart::Analytic(Surface {
            form: Form::Cone(r0, t),
            f,
        }) => {
            let la = f.local(apex);
            if la.radius() > tol || (r0 + t * la.2).abs() > tol {
                return Err(Incomplete);
            }
            let mut vertices = vec![chart.vertex(apex, 0., la.2)?];
            let mut prev_u = None;
            let mut first_u = 0.;
            let mut sign = 0.0f64;
            for &(p, _) in ring {
                let (mut u, v) = chart.uv(p, tol)?;
                if let Some(pu) = prev_u {
                    u = lift(u, pu);
                    let du = u - pu;
                    if du.abs() < 1e-9 {
                        return Err(Unsupported);
                    }
                    if sign == 0. {
                        sign = du.signum();
                    } else if du * sign <= 0. {
                        return Err(Unsupported);
                    }
                } else {
                    first_u = u;
                }
                prev_u = Some(u);
                vertices.push(chart.vertex(p, u, v)?);
            }
            let end_u = lift(first_u, prev_u.unwrap());
            let close_du = end_u - prev_u.unwrap();
            let sweep = end_u - first_u;
            if close_du.abs() < 1e-9 || close_du * sign <= 0. || (sweep.abs() - TAU).abs() > 0.1 {
                return Err(Unsupported);
            }
            let n = ring.len();
            let mut triangles = Vec::with_capacity(n);
            for i in 0..n {
                triangles.push([0, 1 + i, 1 + (i + 1) % n]);
            }
            Ok(Some(Patch {
                vertices,
                triangles,
            }))
        }
        Chart::Sphere(f, r) => {
            let la = f.local(apex);
            if la.radius() > tol || ((apex - f.o).norm() - *r).abs() > tol {
                return Err(Incomplete);
            }
            let v_apex = if la.2 >= 0. { PI * 0.5 } else { -PI * 0.5 };
            let mut base_uv = Vec::with_capacity(ring.len());
            let mut prev_u = None;
            let mut first_u = 0.;
            let mut sign = 0.0f64;
            for &(p, _) in ring {
                let (mut u, v) = chart.uv(p, tol)?;
                if let Some(pu) = prev_u {
                    u = lift(u, pu);
                    let du = u - pu;
                    if du.abs() < 1e-9 {
                        return Err(Unsupported);
                    }
                    if sign == 0. {
                        sign = du.signum();
                    } else if du * sign <= 0. {
                        return Err(Unsupported);
                    }
                } else {
                    first_u = u;
                }
                prev_u = Some(u);
                base_uv.push((p, u, v));
            }
            let end_u = lift(first_u, prev_u.unwrap());
            let close_du = end_u - prev_u.unwrap();
            let sweep = end_u - first_u;
            if close_du.abs() < 1e-9 || close_du * sign <= 0. || (sweep.abs() - TAU).abs() > 0.1 {
                return Err(Unsupported);
            }
            let v_base = base_uv[0].2;
            if base_uv.iter().any(|&(_, _, v)| (v - v_base).abs() > 1e-4) {
                return Err(Unsupported);
            }
            let steps = (((v_base - v_apex).abs() / (PI / 18.)).ceil() as usize).max(1);
            if ring.len() * steps > 20000 {
                return Err(Limit);
            }
            budget.spend(ring.len() * steps)?;
            let mut vertices = vec![chart.vertex(apex, 0., v_apex)?];
            let mut triangles = Vec::new();
            let n = ring.len();
            for s in 1..=steps {
                let start = vertices.len();
                let frac = s as f64 / steps as f64;
                let v = v_apex + (v_base - v_apex) * frac;
                for &(p, u, _) in &base_uv {
                    let x = if s == steps { p } else { chart.at(u, v) };
                    vertices.push(chart.vertex(x, u, v)?);
                }
                for j in 0..n {
                    let a = start + j;
                    let b = start + (j + 1) % n;
                    if s == 1 {
                        triangles.push([0, a, b]);
                    } else {
                        let pa = a - n;
                        let pb = b - n;
                        triangles.extend([[pa, a, b], [pa, b, pb]]);
                    }
                }
            }
            Ok(Some(Patch {
                vertices,
                triangles,
            }))
        }
        _ => Err(Unsupported),
    }
}

// A conical face bounded by a single loop that passes through the cone apex
// has a UV singularity at the apex. When the remaining boundary chain is
// monotone in azimuth around the axis, direct generatrix triangles from the
// apex are exact (zero chord deviation) and preserve every boundary edge.
fn cone_apex_patch(
    chart: &Chart,
    rings: &[Vec<(V, [Id; 2])>],
    scale: f64,
    budget: &mut Budget,
) -> Result<Option<Patch>> {
    let Chart::Analytic(Surface {
        form: Form::Cone(r0, t),
        f,
    }) = chart
    else {
        return Ok(None);
    };
    if rings.len() != 1 || rings[0].len() < 3 {
        return Ok(None);
    }
    budget.spend(rings[0].len())?;
    let tol = 0.03 / scale;
    let ring = &rings[0];
    let apex_indices: Vec<usize> = ring
        .iter()
        .enumerate()
        .filter(|&(_, &(p, _))| {
            let l = f.local(p);
            l.radius() < 1e-5 / scale && (r0 + t * l.2).abs() <= tol
        })
        .map(|(i, _)| i)
        .collect();
    if apex_indices.len() != 1 {
        return Ok(None);
    }
    let apex_idx = apex_indices[0];
    let n = ring.len();
    let apex = ring[apex_idx].0;
    let mut chain = Vec::with_capacity(n - 1);
    let mut prev_u = None;
    let mut sign = 0.0f64;
    for k in 1..n {
        let p = ring[(apex_idx + k) % n].0;
        if f.local(p).radius() < 1e-5 / scale {
            return Ok(None);
        }
        let (mut u, v) = chart.uv(p, tol)?;
        if let Some(pu) = prev_u {
            u = lift(u, pu);
            let du = u - pu;
            if du.abs() < 1e-9 {
                return Ok(None);
            }
            if sign == 0. {
                sign = du.signum();
            } else if du * sign <= 0. {
                return Ok(None);
            }
        }
        prev_u = Some(u);
        chain.push((p, u, v));
    }
    if chain.len() < 2 {
        return Ok(None);
    }
    let span = (chain.last().unwrap().1 - chain[0].1).abs();
    if span >= TAU - 1e-4 {
        return Ok(None);
    }
    let mut vertices = Vec::with_capacity(n);
    vertices.push(chart.vertex(apex, 0., f.local(apex).2)?);
    for (p, u, v) in chain {
        vertices.push(chart.vertex(p, u, v)?);
    }
    let mut triangles = Vec::with_capacity(n - 2);
    for i in 0..n - 2 {
        triangles.push([0, 1 + i, 2 + i]);
    }
    Ok(Some(Patch {
        vertices,
        triangles,
    }))
}

fn sphere_cap_patch(
    f: Frame,
    r: f64,
    ring: &[(V, [Id; 2])],
    outward: bool,
    scale: f64,
    budget: &mut Budget,
) -> Result<Option<Patch>> {
    if ring.len() < 3 {
        return Ok(None);
    }
    let tol = (r * 1e-4).min(1e-3 / scale).max(1e-7);
    let mean = ring.iter().fold(V::default(), |s, &(p, _)| s + p) * (1. / ring.len() as f64);
    let mut area_vec = V::default();
    for (&(a, _), &(b, _)) in ring.iter().zip(ring.iter().cycle().skip(1)) {
        area_vec = area_vec + (a - mean).cross(b - mean);
    }
    let Ok(axis) = area_vec.unit() else {
        return Ok(None);
    };
    // Verify the ring lies on a single plane perpendicular to the axis through the sphere centre.
    let h = (mean - f.o).dot(axis);
    if ring
        .iter()
        .any(|&(p, _)| ((p - f.o).dot(axis) - h).abs() > tol)
    {
        return Ok(None);
    }
    let centre_on_axis = f.o + axis * h;
    let r_ring = (r * r - h * h).max(0.).sqrt();
    if r_ring < tol * 10.
        || ring
            .iter()
            .any(|&(p, _)| ((p - centre_on_axis).norm() - r_ring).abs() > tol)
    {
        return Ok(None);
    }
    // Check that the ring wraps 2*pi around axis.
    let guide = if axis.0.abs() > 0.9 {
        V(0., 1., 0.)
    } else {
        V(1., 0., 0.)
    };
    let y = axis.cross(guide).unit()?;
    let x = y.cross(axis);
    let cap_frame = Frame {
        o: f.o,
        x,
        y,
        z: axis,
    };
    let angle = |p: V| cap_frame.local(p).angle();
    let mut prev = angle(ring[0].0);
    let first = prev;
    for &(p, _) in &ring[1..] {
        prev = lift(angle(p), prev);
    }
    let sweep = lift(first, prev) - first;
    if (sweep.abs() - TAU).abs() > 0.1 {
        return Ok(None);
    }
    // By right-hand rule, a fan from pole `f.o + pole_dir * r` around `ring`
    // has outward geometric normal matching `pole_dir` iff sweep(pole_dir) > 0.
    // Match the required outward/inward orientation uniquely.
    let want_pos = if outward { 1. } else { -1. };
    let pole_dir = if sweep * want_pos > 0. {
        axis
    } else {
        axis * -1.
    };
    let apex = f.o + pole_dir * r;
    let oriented_frame = if sweep * want_pos > 0. {
        cap_frame
    } else {
        Frame {
            o: f.o,
            x: cap_frame.x,
            y: cap_frame.y * -1.,
            z: pole_dir,
        }
    };
    let oriented_chart = Chart::Sphere(oriented_frame, r);
    match vertex_pole_patch(&oriented_chart, &[ring.to_vec()], &[apex], scale, budget) {
        Ok(res) => Ok(res),
        Err(Unsupported) => Ok(None),
        Err(e) => Err(e),
    }
}

fn spline_apex_patch(
    chart: &Chart,
    rings: &[Vec<(V, [Id; 2])>],
    scale: f64,
    budget: &mut Budget,
) -> Result<Option<Patch>> {
    let Chart::Spline(s) = chart else {
        return Ok(None);
    };
    let Some(apex) = s.ruled_apex() else {
        return Ok(None);
    };
    if rings.len() != 1 || rings[0].len() < 3 {
        return Ok(None);
    }
    budget.spend(rings[0].len())?;
    let tol = 1e-4 / scale;
    let ring = &rings[0];
    let apex_indices: Vec<usize> = ring
        .iter()
        .enumerate()
        .filter(|&(_, &(p, _))| (p - apex).norm() < tol)
        .map(|(i, _)| i)
        .collect();
    if apex_indices.len() != 1 {
        return Ok(None);
    }
    let apex_idx = apex_indices[0];
    let n = ring.len();
    let mut vertices = Vec::with_capacity(n);
    // Compute apex normal from the average of interior surface normals along the
    // non-collapsed rim so every fan triangle agrees with the mean vertex normal.
    let mut chain = Vec::with_capacity(n - 1);
    let mut normal_sum = V::default();
    for k in 1..n {
        let p = ring[(apex_idx + k) % n].0;
        let (u, v) = chart.uv(p, 0.03 / scale)?;
        let vert = chart.vertex(p, u, v)?;
        normal_sum = normal_sum + vert.normal;
        chain.push(vert);
    }
    let Ok(apex_normal) = normal_sum.unit() else {
        return Ok(None);
    };
    vertices.push(Vertex {
        p: ring[apex_idx].0,
        normal: apex_normal,
        u: 0.,
        v: 0.,
    });
    vertices.extend(chain);
    let mut triangles = Vec::with_capacity(n - 2);
    for i in 0..n - 2 {
        let (a, b, c) = (vertices[0], vertices[1 + i], vertices[2 + i]);
        let cross = (b.p - a.p).cross(c.p - a.p);
        if cross.norm() < 1e-14 {
            return Ok(None);
        }
        triangles.push([0, 1 + i, 2 + i]);
    }
    // Check that all fan triangles have consistent non-zero winding sign relative to normals.
    let mut pos = 0usize;
    let mut neg = 0usize;
    for &[i, j, k] in &triangles {
        let (a, b, c) = (vertices[i], vertices[j], vertices[k]);
        let d = (b.p - a.p)
            .cross(c.p - a.p)
            .dot(a.normal + b.normal + c.normal);
        if d > 0. {
            pos += 1;
        } else if d < 0. {
            neg += 1;
        }
    }
    if (pos == 0) == (neg == 0) {
        return Ok(None);
    }
    Ok(Some(Patch {
        vertices,
        triangles,
    }))
}

pub struct Bounds {
    pub rings: Vec<Vec<(V, [Id; 2])>>,
    pub poles: Vec<V>,
    pub has_outer: bool,
    pub outward: bool,
}
type UvSample = (V, [Id; 2], f64, f64);

pub fn mesh(
    file: &File,
    key: Id,
    bounds: Bounds,
    scale: f64,
    budget: &mut Budget,
    angle: f64,
) -> Result<Patch> {
    let Bounds {
        rings,
        poles,
        has_outer,
        outward,
    } = bounds;
    let mut chart = Chart::read(file, key, angle)?;
    if !poles.is_empty() {
        return vertex_pole_patch(&chart, &rings, &poles, scale, budget)?.ok_or(Unsupported);
    }
    if rings.len() == 1 {
        if let Some(fan) = polar_cap(&chart, &rings[0], scale)? {
            budget.spend(fan.vertices.len())?;
            return Ok(fan);
        }
        if let Some(fan) = cone_apex_patch(&chart, &rings, scale, budget)? {
            return Ok(fan);
        }
        if let Some(fan) = spline_apex_patch(&chart, &rings, scale, budget)? {
            return Ok(fan);
        }
        if let Chart::Sphere(f, r) = chart {
            if let Some(fan) = sphere_cap_patch(f, r, &rings[0], outward, scale, budget)? {
                return Ok(fan);
            }
        }
        // A full-revolution conical face bounded by a single circular loop
        // closes implicitly at the unique cone apex where r0 + t * z == 0.
        if let Chart::Analytic(Surface {
            form: Form::Cone(r0, t),
            f,
        }) = &chart
        {
            if t.abs() > 1e-12 {
                let apex = f.at(0., 0., -r0 / t);
                if let Ok(Some(fan)) = vertex_pole_patch(&chart, &rings, &[apex], scale, budget) {
                    return Ok(fan);
                }
            }
        }
    }
    // Centre a spherical cap on the equator to avoid the pole singularity.
    if let Chart::Sphere(f, r) = &mut chart {
        let sum = rings[0]
            .iter()
            .fold(V::default(), |v, &(p, _)| v + (p - f.o));
        if let Ok(centre) = sum.unit() {
            let max_polar_for = |z: V| {
                rings
                    .iter()
                    .flatten()
                    .map(|&(p, _)| ((p - f.o).dot(z) / *r).abs())
                    .fold(0.0f64, f64::max)
            };
            let mut applied = false;
            if rings[0]
                .iter()
                .all(|&(p, _)| (p - f.o).dot(centre) > *r * 0.01)
            {
                let axis = if centre.2.abs() > 0.8 {
                    V(1., 0., 0.)
                } else {
                    V(0., 0., 1.)
                };
                let y = axis.cross(centre).unit()?;
                let z = centre.cross(y);
                if max_polar_for(z) < 0.75 {
                    f.x = centre;
                    f.y = y;
                    f.z = z;
                    applied = true;
                }
            }
            if !applied {
                // Fallback when the default axis puts a boundary corner near a
                // pole or when the spherical rim crosses the equator: pick a
                // pole axis with minimum polar latitude across all rim points.
                let candidates = [
                    V(1., 0., 0.),
                    V(0., 1., 0.),
                    V(0., 0., 1.),
                    V(1., 1., 0.),
                    V(1., -1., 0.),
                    V(0., 1., 1.),
                    V(1., 0., 1.),
                ];
                let mut best = None;
                let mut best_max = 1.0f64;
                for axis in candidates {
                    let Ok(y) = axis.cross(centre).unit() else {
                        continue;
                    };
                    let z = centre.cross(y);
                    let max_polar = max_polar_for(z);
                    if max_polar < best_max {
                        best_max = max_polar;
                        best = Some((y, z));
                    }
                }
                if best_max < 0.985 {
                    if let Some((y, z)) = best {
                        let min_front = rings
                            .iter()
                            .flatten()
                            .map(|&(p, _)| (p - f.o).dot(centre) / *r)
                            .fold(f64::INFINITY, f64::min);
                        if min_front > -0.95 {
                            f.x = centre;
                            f.y = y;
                            f.z = z;
                        }
                    }
                }
            }
        }
    }
    let plane = matches!(
        &chart,
        Chart::Analytic(Surface {
            form: Form::Plane,
            ..
        })
    );
    let (period_u, period_v) = match &chart {
        Chart::Analytic(Surface {
            form: Form::Plane, ..
        }) => (None, None),
        Chart::Analytic(Surface {
            form: Form::Torus(..),
            ..
        }) => (Some(TAU), Some(TAU)),
        Chart::Analytic(_) | Chart::Sphere(..) => (Some(TAU), None),
        Chart::Revolution(r) => (Some(TAU), r.curve.is_periodic_v().then_some(TAU)),
        Chart::Spline(s) => (s.u_closed.then_some(1.), s.v_closed.then_some(1.)),
    };
    let periodic = period_u.is_some() || period_v.is_some();
    let swap_uv = matches!(&chart, Chart::Spline(s) if s.along_v());

    // First project each ring independently in UV so we can detect full-revolution
    // periodic bands (two closed rings without a SEAM_CURVE) and select the outer
    // loop when the STEP face uses only FACE_BOUND entries.
    let mut raw_rings: Vec<Vec<UvSample>> = Vec::with_capacity(rings.len());
    let mut sweeps_u: Vec<f64> = Vec::with_capacity(rings.len());
    let mut sweeps_v: Vec<f64> = Vec::with_capacity(rings.len());
    for points in rings {
        if points.len() < 3 {
            return Err(Incomplete);
        }
        let mut r = Vec::with_capacity(points.len());
        for (p, incident) in points {
            let (mut u, mut v) = match chart.uv(p, 0.03 / scale) {
                Ok(uv) => uv,
                Err(_) if !matches!(chart, Chart::Spline(_)) => chart.uv(p, 0.15 / scale)?,
                Err(e) => return Err(e),
            };
            if let Some(&(_, _, pu, pv)) = r.last() {
                if let Some(per) = period_u {
                    u = lift_period(u, pu, per);
                }
                if let Some(per) = period_v {
                    v = lift_period(v, pv, per);
                }
            }
            if matches!(chart, Chart::Spline(_)) && period_u.is_none() && period_v.is_none() {
                u = (u * 1e9).round() * 1e-9;
                v = (v * 1e9).round() * 1e-9;
            }
            r.push((p, incident, u, v));
        }
        let sweep_u = if let Some(per) = period_u {
            lift_period(r[0].2, r.last().unwrap().2, per) - r[0].2
        } else {
            0.
        };
        let sweep_v = if let Some(per) = period_v {
            lift_period(r[0].3, r.last().unwrap().3, per) - r[0].3
        } else {
            0.
        };
        sweeps_u.push(sweep_u);
        sweeps_v.push(sweep_v);
        raw_rings.push(r);
    }

    let mut vertices = Vec::<Vertex>::new();
    let mut trims = Vec::new();
    let mut loops = vec![];
    let mut boundary = BTreeSet::new();

    // Detect a full-revolution band along either periodic U or periodic V.
    let band_axis = if let Some(per) = period_u {
        let full: Vec<usize> = sweeps_u
            .iter()
            .enumerate()
            .filter(|&(_, &s)| (s.abs() - per).abs() < per * 0.05)
            .map(|(i, _)| i)
            .collect();
        let other_ok =
            period_v.is_none_or(|pv| full.iter().all(|&i| sweeps_v[i].abs() < pv * 0.05));
        if full.len() == 2
            && other_ok
            && sweeps_u[full[0]] * sweeps_u[full[1]] < 0.
            && !sweeps_u
                .iter()
                .enumerate()
                .any(|(i, &s)| !full.contains(&i) && s.abs() > per * 0.05)
        {
            Some((false, per, full[0], full[1]))
        } else {
            None
        }
    } else {
        None
    }
    .or_else(|| {
        let per = period_v?;
        let full: Vec<usize> = sweeps_v
            .iter()
            .enumerate()
            .filter(|&(_, &s)| (s.abs() - per).abs() < per * 0.05)
            .map(|(i, _)| i)
            .collect();
        let other_ok =
            period_u.is_none_or(|pu| full.iter().all(|&i| sweeps_u[i].abs() < pu * 0.05));
        if full.len() == 2
            && other_ok
            && sweeps_v[full[0]] * sweeps_v[full[1]] < 0.
            && !sweeps_v
                .iter()
                .enumerate()
                .any(|(i, &s)| !full.contains(&i) && s.abs() > per * 0.05)
        {
            Some((true, per, full[0], full[1]))
        } else {
            None
        }
    });

    let mut is_periodic_band = false;
    if let Some((along_v, per, idx0, idx1)) = band_axis {
        is_periodic_band = true;
        let sweeps = if along_v { &sweeps_v } else { &sweeps_u };
        let (pos_idx, neg_idx) = if sweeps[idx0] > 0. {
            (idx0, idx1)
        } else {
            (idx1, idx0)
        };
        let get_p = |s: UvSample| if along_v { s.3 } else { s.2 };
        let get_o = |s: UvSample| if along_v { s.2 } else { s.3 };
        let other_per = if along_v { period_u } else { period_v };
        let to_uv = |p_coord: f64, o_coord: f64| {
            if along_v {
                (o_coord, p_coord)
            } else {
                (p_coord, o_coord)
            }
        };
        let pos = &raw_rings[pos_idx];
        let neg = &raw_rings[neg_idx];
        budget.spend(pos.len() + neg.len())?;
        // Build O(N) nearest-neighbour seam candidates via sorted periodic phase
        // instead of an O(N^2) Cartesian product.
        let mut neg_sorted: Vec<(f64, usize)> = neg
            .iter()
            .enumerate()
            .map(|(j, &q)| (get_p(q).rem_euclid(per), j))
            .collect();
        neg_sorted.sort_by(|a, b| a.0.total_cmp(&b.0));
        let m = neg_sorted.len();
        let mut candidates: Vec<(usize, usize, f64)> = Vec::with_capacity(pos.len() * 2);
        for (i, &p) in pos.iter().enumerate() {
            let phase = get_p(p).rem_euclid(per);
            let k = neg_sorted.partition_point(|&(q, _)| q < phase);
            let mut add = |slot: usize| {
                let (q_phase, j) = neg_sorted[slot];
                let dp = ((q_phase - phase + per * 0.5).rem_euclid(per) - per * 0.5).abs();
                candidates.push((i, j, dp));
            };
            add(k % m);
            if m > 1 {
                add((k + m - 1) % m);
            }
        }
        candidates.sort_by(|a, b| a.2.total_cmp(&b.2));
        let build_seqs = |i_pos: usize, i_neg: usize| {
            let mut pos_seq = Vec::with_capacity(pos.len() + 1);
            let mut p_cur = get_p(pos[i_pos]);
            let mut o_cur = get_o(pos[i_pos]);
            pos_seq.push((pos[i_pos].0, pos[i_pos].1, p_cur, o_cur));
            for k in 1..=pos.len() {
                let item = pos[(i_pos + k) % pos.len()];
                p_cur = lift_period(get_p(item), p_cur, per);
                o_cur = if let Some(op) = other_per {
                    lift_period(get_o(item), o_cur, op)
                } else {
                    get_o(item)
                };
                pos_seq.push((item.0, item.1, p_cur, o_cur));
            }
            let p_a = pos_seq[0].2;
            let o_a = pos_seq[0].3;

            let mut neg_seq = Vec::with_capacity(neg.len() + 1);
            let mut np = lift_period(get_p(neg[i_neg]), p_a, per) + per;
            let mut no = if let Some(op) = other_per {
                lift_period(get_o(neg[i_neg]), o_a, op)
            } else {
                get_o(neg[i_neg])
            };
            neg_seq.push((neg[i_neg].0, neg[i_neg].1, np, no));
            for k in 1..=neg.len() {
                let item = neg[(i_neg + k) % neg.len()];
                np = lift_period(get_p(item), np, per);
                no = if let Some(op) = other_per {
                    lift_period(get_o(item), no, op)
                } else {
                    get_o(item)
                };
                neg_seq.push((item.0, item.1, np, no));
            }
            (pos_seq, neg_seq)
        };
        let mut chosen = None;
        for &(i_pos, i_neg, _) in candidates.iter().take(128) {
            budget.spend(pos.len() + neg.len())?;
            let (pos_seq, neg_seq) = build_seqs(i_pos, i_neg);
            let a0 = (pos_seq[0].2, pos_seq[0].3);
            let b0 = (neg_seq.last().unwrap().2, neg_seq.last().unwrap().3);
            let a1 = (pos_seq.last().unwrap().2, pos_seq.last().unwrap().3);
            let b1 = (neg_seq[0].2, neg_seq[0].3);
            let p_mid = a0.0 + per * 0.5;
            let o_mid = (a0.1 + b0.1) * 0.5;
            let crosses_any = |s: (f64, f64), e: (f64, f64)| {
                if pos_seq
                    .windows(2)
                    .any(|w| uv_segments_cross(s, e, (w[0].2, w[0].3), (w[1].2, w[1].3)))
                    || neg_seq
                        .windows(2)
                        .any(|w| uv_segments_cross(s, e, (w[0].2, w[0].3), (w[1].2, w[1].3)))
                {
                    return true;
                }
                for (hidx, hr) in raw_rings.iter().enumerate() {
                    if hidx == pos_idx || hidx == neg_idx {
                        continue;
                    }
                    let avg_p = hr.iter().map(|&x| get_p(x)).sum::<f64>() / hr.len() as f64;
                    let sp = ((p_mid - avg_p) / per).round() * per;
                    let so = if let Some(op) = other_per {
                        let avg_o = hr.iter().map(|&x| get_o(x)).sum::<f64>() / hr.len() as f64;
                        ((o_mid - avg_o) / op).round() * op
                    } else {
                        0.
                    };
                    for k in 0..hr.len() {
                        let u0 = hr[k];
                        let u1 = hr[(k + 1) % hr.len()];
                        let c0 = (get_p(u0) + sp, get_o(u0) + so);
                        let c1 = (get_p(u1) + sp, get_o(u1) + so);
                        if uv_segments_cross(s, e, c0, c1) {
                            return true;
                        }
                    }
                }
                false
            };
            if !crosses_any(a0, b0) && !crosses_any(a1, b1) {
                chosen = Some((pos_seq, neg_seq));
                break;
            }
        }
        let (pos_seq, neg_seq) = chosen.unwrap_or_else(|| {
            let (i_pos, i_neg, _) = candidates[0];
            build_seqs(i_pos, i_neg)
        });
        let p_a = pos_seq[0].2;
        let o_a = pos_seq[0].3;
        let p_b = neg_seq.last().unwrap().2;
        let o_b = neg_seq.last().unwrap().3;

        let (ua, va) = to_uv(p_a, o_a);
        let (ub, vb) = to_uv(p_b, o_b);
        let seam_pts = sample_seam_chord(
            &chart,
            (ua, va, pos_seq[0].0),
            (ub, vb, neg_seq.last().unwrap().0),
            0.025 / scale,
            budget,
        )?;

        let start = vertices.len();
        let mut stitched = Vec::new();
        let mut push_vert = |p: V, inc: [Id; 2], u: f64, v: f64| -> Result<()> {
            let i = vertices.len();
            trims.push(inc);
            vertices.push(chart.vertex(p, u, v)?);
            stitched.push(if swap_uv { (v, u, i) } else { (u, v, i) });
            if i > start {
                boundary.insert((i - 1, i));
            }
            Ok(())
        };
        for &(p, inc, pc, oc) in &pos_seq {
            let (u, v) = to_uv(pc, oc);
            push_vert(p, inc, u, v)?;
        }
        for &(su, sv, sp) in &seam_pts {
            let (u, v) = if along_v {
                (su, sv + per)
            } else {
                (su + per, sv)
            };
            push_vert(sp, [0, 0], u, v)?;
        }
        for &(p, inc, pc, oc) in &neg_seq {
            let (u, v) = to_uv(pc, oc);
            push_vert(p, inc, u, v)?;
        }
        for &(su, sv, sp) in seam_pts.iter().rev() {
            push_vert(sp, [0, 0], su, sv)?;
        }
        boundary.insert((start, vertices.len() - 1));
        loops.push(stitched);

        let p_mid = p_a + per * 0.5;
        let o_mid = (o_a + o_b) * 0.5;
        for (idx, r) in raw_rings.iter().enumerate() {
            if idx == pos_idx || idx == neg_idx {
                continue;
            }
            let avg_p = r.iter().map(|&x| get_p(x)).sum::<f64>() / r.len() as f64;
            let shift_p = ((p_mid - avg_p) / per).round() * per;
            let shift_o = if let Some(op) = other_per {
                let avg_o = r.iter().map(|&x| get_o(x)).sum::<f64>() / r.len() as f64;
                ((o_mid - avg_o) / op).round() * op
            } else {
                0.
            };
            let r_start = vertices.len();
            let mut hloop = Vec::with_capacity(r.len());
            for &item in r {
                let i = vertices.len();
                let (u, v) = to_uv(get_p(item) + shift_p, get_o(item) + shift_o);
                trims.push(item.1);
                vertices.push(chart.vertex(item.0, u, v)?);
                hloop.push(if swap_uv { (v, u, i) } else { (u, v, i) });
                if i > r_start {
                    boundary.insert((i - 1, i));
                }
            }
            boundary.insert((r_start, vertices.len() - 1));
            loops.push(hloop);
        }
    }

    if !is_periodic_band {
        // Align multiple periodic rings to the primary ring's UV centre so holes
        // never land a full period away from their enclosing outer loop.
        let primary_idx = if has_outer || raw_rings.len() == 1 {
            0
        } else {
            raw_rings
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| {
                    let area_of = |r: &[UvSample]| {
                        let tmp: Vec<_> = r.iter().map(|x| (x.2, x.3, 0)).collect();
                        signed_area_uv(&tmp).abs()
                    };
                    area_of(a).total_cmp(&area_of(b))
                })
                .map(|(i, _)| i)
                .unwrap_or(0)
        };
        let ring_mid = |r: &[UvSample]| {
            let (mut min_u, mut max_u) = (f64::INFINITY, f64::NEG_INFINITY);
            let (mut min_v, mut max_v) = (f64::INFINITY, f64::NEG_INFINITY);
            for &(_, _, u, v) in r {
                min_u = min_u.min(u);
                max_u = max_u.max(u);
                min_v = min_v.min(v);
                max_v = max_v.max(v);
            }
            ((min_u + max_u) * 0.5, (min_v + max_v) * 0.5)
        };
        let (ref_u, ref_v) = if periodic && !raw_rings.is_empty() {
            ring_mid(&raw_rings[primary_idx])
        } else {
            (0., 0.)
        };

        for (idx, r) in raw_rings.into_iter().enumerate() {
            let (mid_u, mid_v) = if periodic && idx != primary_idx {
                ring_mid(&r)
            } else {
                (0., 0.)
            };
            let shift_u = if let Some(per) = period_u {
                if idx != primary_idx {
                    ((ref_u - mid_u) / per).round() * per
                } else {
                    0.
                }
            } else {
                0.
            };
            let shift_v = if let Some(per) = period_v {
                if idx != primary_idx {
                    ((ref_v - mid_v) / per).round() * per
                } else {
                    0.
                }
            } else {
                0.
            };
            let start = vertices.len();
            let mut ring = Vec::with_capacity(r.len());
            for (p, incident, u, v) in r {
                let (u, v) = (u + shift_u, v + shift_v);
                trims.push(incident);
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

        if loops.len() > 1 {
            let need_pick = !has_outer
                || loops[1..].iter().any(|hole| {
                    !hole
                        .iter()
                        .any(|&(u, v, _)| point_in_uv_ring(u, v, &loops[0]))
                });
            if need_pick {
                let outer_idx = loops
                    .iter()
                    .enumerate()
                    .max_by(|(_, a), (_, b)| {
                        signed_area_uv(a).abs().total_cmp(&signed_area_uv(b).abs())
                    })
                    .map(|(i, _)| i)
                    .ok_or(Invalid)?;
                let outer_ring = &loops[outer_idx];
                for (i, hole) in loops.iter().enumerate() {
                    if i == outer_idx {
                        continue;
                    }
                    if !hole
                        .iter()
                        .any(|&(u, v, _)| point_in_uv_ring(u, v, outer_ring))
                    {
                        return Err(Unsupported);
                    }
                }
                if outer_idx != 0 {
                    loops.swap(0, outer_idx);
                }
            }
        }
    }

    let single_loop = loops.len() == 1 && !is_periodic_band;
    // Only the parameterisation changes. Keep every original XYZ trim
    // sample. A narrow cut or a hole must not disappear after snapping.
    let signed_area = signed_area_uv;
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
                    let (u, v) = chart_midpoint(&chart, l, r);
                    let p = chart.at(u, v);
                    let d = r.p - l.p;
                    let t = ((p - l.p).dot(d) / d.dot(d).max(1e-20)).clamp(0., 1.);
                    let deviation = (p - l.p - d * t).norm();
                    // A diagonal between two samples of the same trim can
                    // also appear on the adjacent face. Only add a point
                    // if it is distinct from the trim in rendered space.
                    let same_trim = b < trims.len()
                        && trims[a].iter().any(|&id| id != 0 && trims[b].contains(&id));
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
            let (u, v) = chart_midpoint(&chart, a, b);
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
        let result = mesh(
            &file,
            1,
            Bounds {
                rings: vec![trimmed],
                poles: vec![],
                has_outer: true,
                outward: true,
            },
            1.,
            &mut Budget(1000),
            1.,
        )
        .unwrap();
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
        let simple = mesh(
            &file,
            1,
            Bounds {
                rings: vec![separate],
                poles: vec![],
                has_outer: true,
                outward: true,
            },
            1.,
            &mut Budget(1000),
            1.,
        )
        .unwrap();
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
            Bounds {
                rings: vec![corners
                    .into_iter()
                    .enumerate()
                    .map(|(i, p)| (p, [i as Id, (i + 1) as Id % 4]))
                    .collect()],
                poles: vec![],
                has_outer: true,
                outward: true,
            },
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
        let m = mesh(
            &file,
            1,
            Bounds {
                rings: vec![ring],
                poles: vec![],
                has_outer: true,
                outward: true,
            },
            1.,
            &mut Budget(10000),
            1.,
        )
        .unwrap();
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
