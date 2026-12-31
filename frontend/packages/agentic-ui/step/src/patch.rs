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
    Line {
        origin: V,
        dir: V,
        mag: f64,
    },
    Circle {
        frame: Frame,
        r: f64,
    },
    Ellipse {
        frame: Frame,
        rx: f64,
        ry: f64,
    },
    Parabola {
        frame: Frame,
        focal: f64,
    },
    Hyperbola {
        frame: Frame,
        r: f64,
        b: f64,
    },
    Spline(spline::Curve),
    Offset {
        base: Box<ProfileCurve>,
        dist: f64,
        ref_dir: V,
    },
}
impl ProfileCurve {
    fn read(f: &File, k: Id) -> Result<Self> {
        Self::read_depth(f, k, 0)
    }
    fn read_depth(f: &File, k: Id, depth: u8) -> Result<Self> {
        if depth > 2 {
            return Err(Unsupported);
        }
        let k = f.curve(k)?.0;
        match f.kind(k)? {
            "LINE" => {
                let a = f.args(k, "LINE", 3)?;
                let origin = f.vector(id(a[1])?, "CARTESIAN_POINT")?;
                let vec = f.args(id(a[2])?, "VECTOR", 3)?;
                let dir = f.vector(id(vec[1])?, "DIRECTION")?.unit()?;
                let mag = number(vec[2])?;
                if !mag.is_finite() || mag <= 0. {
                    return Err(Invalid);
                }
                Ok(Self::Line { origin, dir, mag })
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
            "PARABOLA" => {
                let a = f.args(k, "PARABOLA", 3)?;
                let focal = number(a[2])?;
                if !focal.is_finite() || focal == 0. {
                    return Err(Invalid);
                }
                Ok(Self::Parabola {
                    frame: f.frame(id(a[1])?)?,
                    focal,
                })
            }
            "HYPERBOLA" => {
                let a = f.args(k, "HYPERBOLA", 4)?;
                let (r, b) = (number(a[2])?, number(a[3])?);
                if !r.is_finite() || !b.is_finite() || r <= 0. || b <= 0. {
                    return Err(Invalid);
                }
                Ok(Self::Hyperbola {
                    frame: f.frame(id(a[1])?)?,
                    r,
                    b,
                })
            }
            "OFFSET_CURVE_3D" => {
                // ISO 10303-42: OFFSET_CURVE_3D(name, basis_curve, distance, self_intersect, ref_direction)
                let a = f.args(k, "OFFSET_CURVE_3D", 5)?;
                if logical(a[3])? == Some(true) {
                    return Err(Unsupported);
                }
                let dist = number(a[2])?;
                if !dist.is_finite() {
                    return Err(Invalid);
                }
                let ref_dir = f.vector(id(a[4])?, "DIRECTION")?.unit()?;
                let base = Self::read_depth(f, id(a[1])?, depth + 1)?;
                Ok(Self::Offset {
                    base: Box::new(base),
                    dist,
                    ref_dir,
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
    fn at_checked(&self, v: f64) -> Result<V> {
        match self {
            Self::Line { origin, dir, mag } => Ok(*origin + *dir * (*mag * v)),
            Self::Circle { frame, r } => Ok(frame.at(v, *r, 0.)),
            Self::Ellipse { frame, rx, ry } => {
                Ok(frame.o + frame.x * (*rx * v.cos()) + frame.y * (*ry * v.sin()))
            }
            Self::Parabola { frame, focal } => {
                Ok(frame.o + frame.x * (*focal * v * v) + frame.y * (2. * *focal * v))
            }
            Self::Hyperbola { frame, r, b } => {
                Ok(frame.o + frame.x * (*r * v.cosh()) + frame.y * (*b * v.sinh()))
            }
            Self::Spline(c) => Ok(c.at(v)),
            Self::Offset {
                base,
                dist,
                ref_dir,
            } => {
                let p = base.at_checked(v)?;
                let t = base.tangent_checked(v)?.unit()?;
                // ISO 10303-42: offset direction is ref_direction x tangent.
                let off = ref_dir.cross(t).unit().map_err(|_| Unsupported)?;
                Ok(p + off * *dist)
            }
        }
    }
    fn at(&self, v: f64) -> V {
        self.at_checked(v).unwrap_or_default()
    }
    fn tangent_checked(&self, v: f64) -> Result<V> {
        match self {
            Self::Line { dir, mag, .. } => Ok(*dir * *mag),
            Self::Circle { frame, r } => Ok((frame.y * v.cos() - frame.x * v.sin()) * *r),
            Self::Ellipse { frame, rx, ry } => {
                Ok(frame.y * (*ry * v.cos()) - frame.x * (*rx * v.sin()))
            }
            Self::Parabola { frame, focal } => {
                Ok(frame.x * (2. * *focal * v) + frame.y * (2. * *focal))
            }
            Self::Hyperbola { frame, r, b } => {
                Ok(frame.x * (*r * v.sinh()) + frame.y * (*b * v.cosh()))
            }
            Self::Spline(c) => Ok(c.tangent(v)),
            Self::Offset { base, .. } => {
                let h = 1e-5;
                let (a, b) = if self.is_bounded_unit() {
                    ((v - h).max(0.), (v + h).min(1.))
                } else {
                    (v - h, v + h)
                };
                if b <= a {
                    return Err(Invalid);
                }
                let dt = (self.at_checked(b)? - self.at_checked(a)?) * (1. / (b - a));
                let bt = base.tangent_checked(v)?;
                if dt.dot(bt) <= 0. {
                    return Err(Unsupported);
                }
                Ok(dt)
            }
        }
    }
    fn tangent(&self, v: f64) -> V {
        self.tangent_checked(v).unwrap_or_default()
    }
    fn period(&self) -> Option<f64> {
        match self {
            Self::Circle { .. } | Self::Ellipse { .. } => Some(TAU),
            Self::Spline(c) if c.closed => Some(1.),
            Self::Offset { base, .. } => base.period(),
            _ => None,
        }
    }
    fn is_bounded_unit(&self) -> bool {
        match self {
            Self::Spline(c) => !c.closed,
            Self::Offset { base, .. } => base.is_bounded_unit(),
            _ => false,
        }
    }
    fn clamp_param(&self, v: f64) -> f64 {
        if let Some(per) = self.period() {
            v.rem_euclid(per)
        } else if self.is_bounded_unit() {
            v.clamp(0., 1.)
        } else {
            v
        }
    }
    fn seed_param(&self, p: V) -> Result<Vec<f64>> {
        match self {
            Self::Line { origin, dir, mag } => Ok(vec![(p - *origin).dot(*dir) / *mag]),
            Self::Circle { frame, .. } => Ok(vec![frame.local(p).angle()]),
            Self::Ellipse { frame, rx, ry } => {
                let l = frame.local(p);
                Ok(vec![(l.1 / *ry).atan2(l.0 / *rx)])
            }
            Self::Parabola { frame, focal } => Ok(vec![frame.local(p).1 / (2. * *focal)]),
            Self::Hyperbola { frame, b, .. } => Ok(vec![(frame.local(p).1 / *b).asinh()]),
            Self::Spline(c) => {
                let mut cand = Vec::new();
                for pair in c.domain_knots().windows(2) {
                    if pair[0] == pair[1] {
                        continue;
                    }
                    for s in 0..=8 {
                        cand.push(pair[0] + (pair[1] - pair[0]) * (s as f64 / 8.));
                    }
                }
                Ok(cand)
            }
            Self::Offset { base, .. } => {
                let mut cand = base.seed_param(p)?;
                if let Some(per) = self.period() {
                    for i in 0..16 {
                        cand.push(per * (i as f64 / 16.));
                    }
                }
                Ok(cand)
            }
        }
    }
    fn project_param(&self, p: V, tol: f64) -> Result<f64> {
        let seeds = self.seed_param(p)?;
        let mut ranked: Vec<(f64, f64)> = seeds
            .into_iter()
            .filter_map(|t| {
                let q = self.at_checked(t).ok()?;
                Some(((q - p).dot(q - p), t))
            })
            .collect();
        ranked.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut best = (f64::INFINITY, 0.);
        for &(_, mut t) in ranked.iter().take(6) {
            for _ in 0..20 {
                let Ok(q) = self.at_checked(t) else {
                    break;
                };
                let Ok(d) = self.tangent_checked(t) else {
                    break;
                };
                let dd = d.dot(d);
                if dd < 1e-24 {
                    break;
                }
                let step = (q - p).dot(d) / dd;
                let nt = self.clamp_param(t - step);
                t = nt;
                if step.abs() < 1e-12 {
                    break;
                }
            }
            if let Ok(q) = self.at_checked(t) {
                let d2 = (q - p).dot(q - p);
                if d2 < best.0 {
                    best = (d2, t);
                }
                if best.0 < 1e-18 {
                    break;
                }
            }
        }
        if best.0 <= tol * tol {
            Ok(best.1)
        } else {
            Err(Invalid)
        }
    }
    fn raw_param_to_internal(&self, raw_t: f64, angle: f64) -> Result<f64> {
        match self {
            Self::Circle { .. } | Self::Ellipse { .. } => Ok(raw_t * angle),
            Self::Spline(c) if c.closed => c.raw_to_unit_unbounded(raw_t),
            Self::Spline(c) => c.raw_to_unit(raw_t),
            Self::Offset { base, .. } => base.raw_param_to_internal(raw_t, angle),
            _ => Ok(raw_t),
        }
    }
    fn raw_period(&self, angle: f64) -> Option<f64> {
        match self {
            Self::Circle { .. } | Self::Ellipse { .. } => Some(TAU / angle),
            Self::Spline(c) if c.closed => Some(c.raw_span()),
            Self::Offset { base, .. } => base.raw_period(angle),
            _ => None,
        }
    }
}

pub fn eval_offset_curve_3d_param(f: &File, k: Id, raw_t: f64, angle: f64) -> Result<V> {
    let c = ProfileCurve::read(f, k)?;
    let t = c.raw_param_to_internal(raw_t, angle)?;
    c.at_checked(t)
}

pub fn sample_offset_curve_3d(f: &File, k: Id, p: V, q: V, same: bool, tol: f64) -> Result<Vec<V>> {
    sample_offset_curve_3d_trimmed(f, k, p, q, None, None, same, tol, 1., false)
}

#[allow(clippy::too_many_arguments)]
pub fn sample_offset_curve_3d_trimmed(
    f: &File,
    k: Id,
    p: V,
    q: V,
    par1: Option<f64>,
    par2: Option<f64>,
    same: bool,
    tol: f64,
    angle: f64,
    enforce_nonperiodic_sense: bool,
) -> Result<Vec<V>> {
    let curve = ProfileCurve::read(f, k)?;
    let t0 = if let Some(r1) = par1 {
        curve.raw_param_to_internal(r1, angle)?
    } else {
        curve.project_param(p, tol)?
    };
    let t1_raw = if let Some(r2) = par2 {
        curve.raw_param_to_internal(r2, angle)?
    } else {
        curve.project_param(q, tol)?
    };
    // Verify non-degenerate offset tangent at endpoints (self-intersection guard).
    curve.tangent_checked(t0)?;
    curve.tangent_checked(t1_raw)?;
    let (a, b) = if let Some(per) = curve.period() {
        let sign = if same { 1. } else { -1. };
        let span = if let (Some(r1), Some(r2), Some(rper)) = (par1, par2, curve.raw_period(angle)) {
            resolve_periodic_span((r1, r2), (t0, t1_raw), same, rper, per, || {
                (p - q).norm() <= tol
            })?
            .0
        } else if (p - q).norm() <= tol * 0.25 {
            per
        } else {
            let s = ((t1_raw - t0) * sign).rem_euclid(per);
            if s < 1e-12 * per {
                return Err(Invalid);
            }
            s
        };
        (t0, t0 + sign * span)
    } else if curve.is_bounded_unit()
        && (p - q).norm() <= tol
        && ((par1.is_none() && par2.is_none())
            || (same && t0 <= 1e-6 && t1_raw >= 1. - 1e-6)
            || (!same && t1_raw <= 1e-6 && t0 >= 1. - 1e-6))
    {
        // Non-periodic closed B-spline offset (e.g. closed_curve = .U./.F.) with coincident endpoints.
        let p0 = curve.at_checked(0.)?;
        let p1 = curve.at_checked(1.)?;
        if (p0 - p).norm() <= tol && (p1 - q).norm() <= tol {
            curve.tangent_checked(0.)?;
            curve.tangent_checked(1.)?;
            if same {
                (0., 1.)
            } else {
                (1., 0.)
            }
        } else {
            return Err(Invalid);
        }
    } else {
        if enforce_nonperiodic_sense {
            if (same && t1_raw <= t0 + 1e-12) || (!same && t0 <= t1_raw + 1e-12) {
                return Err(Invalid);
            }
        } else if (t1_raw - t0).abs() < 1e-12 {
            return Err(Invalid);
        }
        (t0, t1_raw)
    };

    // Build initial segments so closed circles/ellipses, closed B-splines and S-curves never miss mid-chords.
    let mut knots = vec![a];
    if curve.period().is_some() || (p - q).norm() < 1e-9 {
        let segs = 12usize;
        for i in 1..segs {
            knots.push(a + (b - a) * (i as f64 / segs as f64));
        }
    } else if let ProfileCurve::Offset { base, .. } = &curve {
        if let ProfileCurve::Spline(sc) = base.as_ref() {
            let (lo, hi) = (a.min(b), a.max(b));
            let mut inner: Vec<f64> = sc
                .domain_knots()
                .iter()
                .copied()
                .filter(|&kv| kv > lo + 1e-12 && kv < hi - 1e-12)
                .collect();
            if b < a {
                inner.reverse();
            }
            knots.extend(inner);
        } else {
            for i in 1..8 {
                knots.push(a + (b - a) * (i as f64 / 8.));
            }
        }
    }
    knots.push(b);

    let mut out = vec![p];
    for pair in knots.windows(2) {
        let (l0, r0) = (pair[0], pair[1]);
        let p0 = if (l0 - a).abs() < 1e-14 {
            p
        } else {
            curve.at_checked(l0)?
        };
        let p1 = if (r0 - b).abs() < 1e-14 {
            q
        } else {
            curve.at_checked(r0)?
        };
        let mut stack = vec![(l0, r0, p0, p1, 0u8)];
        while let Some((l, r, x, y, depth)) = stack.pop() {
            if depth > 14 || out.len() > 1024 {
                return Err(Limit);
            }
            let m = (l + r) * 0.5;
            let z = curve.at_checked(m)?;
            curve.tangent_checked(m)?;
            if (z - (x + y) * 0.5).norm() > tol * 0.45 {
                stack.push((m, r, z, y, depth + 1));
                stack.push((l, m, x, z, depth + 1));
            } else {
                out.push(y);
            }
        }
    }
    if let Some(last) = out.last_mut() {
        *last = q;
    }
    Ok(out)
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
            _ => return Err(Unsupported),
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
            ProfileCurve::Line { origin, dir, mag } => {
                // Parameterise line in local frame: l(v) = o0 + d0 * v.
                let o0 = self.frame.local(*origin);
                let d0 = self.frame.local(self.frame.o + *dir * *mag);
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

struct Extrusion {
    curve: ProfileCurve,
    axis_dir: V,
    axis_mag: f64,
    seeds: Vec<f64>,
}
impl Extrusion {
    fn read(f: &File, k: Id) -> Result<Self> {
        // ISO 10303-42: SURFACE_OF_LINEAR_EXTRUSION(name, swept_curve, extrusion_axis: VECTOR)
        let a = f.args(k, "SURFACE_OF_LINEAR_EXTRUSION", 3)?;
        let curve = ProfileCurve::read(f, id(a[1])?)?;
        let vec = f.args(id(a[2])?, "VECTOR", 3)?;
        let axis_dir = f.vector(id(vec[1])?, "DIRECTION")?.unit()?;
        let axis_mag = number(vec[2])?;
        if !axis_mag.is_finite() || axis_mag <= 0. {
            return Err(Invalid);
        }
        // Reject parallel line extrusion.
        if let ProfileCurve::Line { dir, .. } = &curve {
            if dir.cross(axis_dir).norm() < 1e-9 {
                return Err(Invalid);
            }
        }
        let mut seeds = Vec::new();
        match &curve {
            ProfileCurve::Spline(c) => {
                for pair in c.domain_knots().windows(2) {
                    if pair[0] == pair[1] {
                        continue;
                    }
                    for s in 0..=8 {
                        seeds.push(pair[0] + (pair[1] - pair[0]) * (s as f64 / 8.));
                    }
                }
            }
            ProfileCurve::Offset { .. } => {
                if let Some(per) = curve.period() {
                    for i in 0..64 {
                        seeds.push(per * (i as f64 / 64.));
                    }
                } else if curve.is_bounded_unit() {
                    for i in 0..=64 {
                        seeds.push(i as f64 / 64.);
                    }
                } else {
                    return Err(Unsupported);
                }
            }
            _ => {}
        }
        Ok(Self {
            curve,
            axis_dir,
            axis_mag,
            seeds,
        })
    }
    fn at(&self, u: f64, v: f64) -> V {
        self.curve.at(u) + self.axis_dir * (v * self.axis_mag)
    }
    fn normal(&self, u: f64) -> Result<V> {
        self.curve.tangent_checked(u)?.cross(self.axis_dir).unit()
    }
    fn project_raw(&self, p: V) -> Result<(f64, f64)> {
        let d = self.axis_dir;
        let u = match &self.curve {
            ProfileCurve::Line { origin, dir, mag } => {
                // Solve min ||origin + (dir * mag) * u + d * w - p||^2 via 2x2 normal equations.
                let r = p - *origin;
                let a = dir.dot(*dir);
                let b = dir.dot(d);
                let c = 1.0;
                let det = a * c - b * b;
                if det.abs() < 1e-18 {
                    return Err(Invalid);
                }
                ((c * r.dot(*dir) - b * r.dot(d)) / det) / *mag
            }
            ProfileCurve::Circle { frame, .. }
            | ProfileCurve::Ellipse { frame, .. }
            | ProfileCurve::Parabola { frame, .. }
            | ProfileCurve::Hyperbola { frame, .. } => {
                let denom = d.dot(frame.z);
                if denom.abs() < 1e-9 {
                    return Err(Unsupported);
                }
                // Intersect ray p + t * d with the curve's plane.
                let t = (frame.o - p).dot(frame.z) / denom;
                let q = p + d * t;
                let l = frame.local(q);
                match &self.curve {
                    ProfileCurve::Circle { .. } => l.angle(),
                    ProfileCurve::Ellipse { rx, ry, .. } => (l.1 / *ry).atan2(l.0 / *rx),
                    ProfileCurve::Parabola { focal, .. } => l.1 / (2. * *focal),
                    ProfileCurve::Hyperbola { b, .. } => (l.1 / *b).asinh(),
                    _ => unreachable!(),
                }
            }
            ProfileCurve::Spline(_) | ProfileCurve::Offset { .. } => {
                let perp_err = |u: f64| -> Option<f64> {
                    let diff = self.curve.at_checked(u).ok()? - p;
                    let proj = diff - d * diff.dot(d);
                    Some(proj.dot(proj))
                };
                let mut ranked: Vec<(f64, f64)> = self
                    .seeds
                    .iter()
                    .filter_map(|&u| Some((perp_err(u)?, u)))
                    .collect();
                ranked.sort_by(|a, b| a.0.total_cmp(&b.0));
                let mut best = (f64::INFINITY, 0.);
                for &(_, mut u) in ranked.iter().take(6) {
                    for _ in 0..20 {
                        let Ok(q) = self.curve.at_checked(u) else {
                            break;
                        };
                        let Ok(t) = self.curve.tangent_checked(u) else {
                            break;
                        };
                        let r = q - p;
                        let r_perp = r - d * r.dot(d);
                        let t_perp = t - d * t.dot(d);
                        let denom = t_perp.dot(t_perp);
                        if denom < 1e-24 {
                            break;
                        }
                        let step = r_perp.dot(t_perp) / denom;
                        u = self.curve.clamp_param(u - step);
                        if step.abs() < 1e-12 {
                            break;
                        }
                    }
                    if let Some(e2) = perp_err(u) {
                        if e2 < best.0 {
                            best = (e2, u);
                        }
                        if best.0 < 1e-18 {
                            break;
                        }
                    }
                }
                best.1
            }
        };
        let c = self.curve.at_checked(u)?;
        let v = (p - c).dot(d) / self.axis_mag;
        Ok((u, v))
    }
    fn project(&self, p: V, tol: f64) -> Result<(f64, f64)> {
        let (u, v) = self.project_raw(p)?;
        if (self.at(u, v) - p).norm() > tol {
            return Err(Incomplete);
        }
        Ok((u, v))
    }
}

struct OffsetSurface {
    base: Box<Chart>,
    dist: f64,
}
impl OffsetSurface {
    fn at_checked(&self, u: f64, v: f64) -> Result<V> {
        let bp = self.base.at(u, v);
        let n = self.base.normal_at(bp, u, v)?;
        Ok(bp + n * self.dist)
    }
    fn at(&self, u: f64, v: f64) -> V {
        self.at_checked(u, v).unwrap_or_else(|_| self.base.at(u, v))
    }
    fn normal(&self, u: f64, v: f64) -> Result<V> {
        let bp = self.base.at(u, v);
        let n_b = self.base.normal_at(bp, u, v)?;
        let (pu, pv) = self.base.periods();
        let (bu, bv) = self.base.bounded_uv();
        let step_u = |t: f64, h: f64| -> (f64, f64) {
            if pu.is_some() || !bu {
                (t - h, t + h)
            } else {
                ((t - h).max(0.), (t + h).min(1.))
            }
        };
        let step_v = |t: f64, h: f64| -> (f64, f64) {
            if pv.is_some() || !bv {
                (t - h, t + h)
            } else {
                ((t - h).max(0.), (t + h).min(1.))
            }
        };
        let h = 1e-5;
        let (u0, u1) = step_u(u, h);
        let (v0, v1) = step_v(v, h);
        if u1 <= u0 || v1 <= v0 {
            return Ok(n_b);
        }
        let du_b = (self.base.at(u1, v) - self.base.at(u0, v)) * (1. / (u1 - u0));
        let dv_b = (self.base.at(u, v1) - self.base.at(u, v0)) * (1. / (v1 - v0));
        let base_cross = du_b.cross(dv_b);
        if base_cross.norm() < 1e-12 {
            // Base surface itself is degenerate at a pole; retain limiting base normal.
            return Ok(n_b);
        }
        let du = (self.at_checked(u1, v)? - self.at_checked(u0, v)?) * (1. / (u1 - u0));
        let dv = (self.at_checked(u, v1)? - self.at_checked(u, v0)?) * (1. / (v1 - v0));
        let cross = du.cross(dv);
        // Reject ridge/cusp singularities (1 - k*d = 0), single-curvature inversions
        // (cross . n_b <= 0), and double-curvature inversions (both tangents reversed).
        if cross.norm() < 1e-12 || cross.dot(n_b) <= 0. || du.dot(du_b) + dv.dot(dv_b) <= 0. {
            return Err(Unsupported);
        }
        cross.unit()
    }
    fn project_raw(&self, p: V) -> Result<(f64, f64)> {
        let (pu, pv) = self.base.periods();
        let (bu, bv) = self.base.bounded_uv();
        let clamp_u = |t: f64| {
            if let Some(per) = pu {
                t.rem_euclid(per)
            } else if bu {
                t.clamp(0., 1.)
            } else {
                t
            }
        };
        let clamp_v = |t: f64| {
            if let Some(per) = pv {
                t.rem_euclid(per)
            } else if bv {
                t.clamp(0., 1.)
            } else {
                t
            }
        };
        // Two-round base-normal back-projection for initial seed.
        let (mut u, mut v) = self.base.uv_seed(p)?;
        for _ in 0..2 {
            let bp = self.base.at(u, v);
            if let Ok(n) = self.base.normal_at(bp, u, v) {
                if let Ok(next) = self.base.uv_seed(p - n * self.dist) {
                    u = next.0;
                    v = next.1;
                }
            }
        }
        let h = 1e-5;
        for _ in 0..24 {
            let q = self.at_checked(u, v)?;
            let r = q - p;
            if r.dot(r) < 1e-18 {
                break;
            }
            let (u0, u1) = if pu.is_some() || !bu {
                (u - h, u + h)
            } else {
                ((u - h).max(0.), (u + h).min(1.))
            };
            let (v0, v1) = if pv.is_some() || !bv {
                (v - h, v + h)
            } else {
                ((v - h).max(0.), (v + h).min(1.))
            };
            if u1 <= u0 || v1 <= v0 {
                break;
            }
            let (Ok(qu1), Ok(qu0), Ok(qv1), Ok(qv0)) = (
                self.at_checked(u1, v),
                self.at_checked(u0, v),
                self.at_checked(u, v1),
                self.at_checked(u, v0),
            ) else {
                break;
            };
            let du = (qu1 - qu0) * (1. / (u1 - u0));
            let dv = (qv1 - qv0) * (1. / (v1 - v0));
            let a = du.dot(du) + 1e-12;
            let b = du.dot(dv);
            let c = dv.dot(dv) + 1e-12;
            let det = a * c - b * b;
            if det.abs() < 1e-24 {
                break;
            }
            let gu = r.dot(du);
            let gv = r.dot(dv);
            let su = (c * gu - b * gv) / det;
            let sv = (a * gv - b * gu) / det;
            let mut damp = 1.0;
            let err0 = r.dot(r);
            let mut improved = false;
            for _ in 0..6 {
                let nu = clamp_u(u - su * damp);
                let nv = clamp_v(v - sv * damp);
                if let Ok(nq) = self.at_checked(nu, nv) {
                    let nr = nq - p;
                    if nr.dot(nr) <= err0 {
                        u = nu;
                        v = nv;
                        improved = true;
                        break;
                    }
                }
                damp *= 0.5;
            }
            if !improved || (su.abs() + sv.abs()) * damp < 1e-11 {
                break;
            }
        }
        Ok((u, v))
    }
    fn project(&self, p: V, tol: f64) -> Result<(f64, f64)> {
        let (u, v) = self.project_raw(p)?;
        if (self.at_checked(u, v)? - p).norm() > tol {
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
    Extrusion(Box<Extrusion>),
    Offset(Box<OffsetSurface>),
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
    fn read(f: &File, k: Id, angle: f64) -> Result<(Self, bool)> {
        Self::read_depth(f, k, angle, 0, 0)
    }
    fn read_depth(
        f: &File,
        k: Id,
        angle: f64,
        trim_depth: u8,
        offset_depth: u8,
    ) -> Result<(Self, bool)> {
        if trim_depth > 4 || offset_depth > 2 {
            return Err(Unsupported);
        }
        Ok(match f.kind(k)? {
            "SPHERICAL_SURFACE" => {
                let a = f.args(k, "SPHERICAL_SURFACE", 3)?;
                let r = number(a[2])?;
                if r <= 0. {
                    return Err(Invalid);
                }
                (Self::Sphere(f.frame(id(a[1])?)?, r), false)
            }
            "SURFACE_OF_REVOLUTION" => (Self::Revolution(Box::new(Revolution::read(f, k)?)), false),
            "SURFACE_OF_LINEAR_EXTRUSION" => {
                (Self::Extrusion(Box::new(Extrusion::read(f, k)?)), false)
            }
            "RECTANGULAR_TRIMMED_SURFACE" => {
                // ISO 10303-42: (name, basis_surface, u1, u2, v1, v2, usense, vsense)
                let a = f.args(k, "RECTANGULAR_TRIMMED_SURFACE", 8)?;
                let (u1, u2, v1, v2) = (number(a[2])?, number(a[3])?, number(a[4])?, number(a[5])?);
                if !u1.is_finite()
                    || !u2.is_finite()
                    || !v1.is_finite()
                    || !v2.is_finite()
                    || u1 == u2
                    || v1 == v2
                {
                    return Err(Invalid);
                }
                let usense = flag(a[6])?;
                let vsense = flag(a[7])?;
                let (inner, inner_flip) =
                    Self::read_depth(f, id(a[1])?, angle, trim_depth + 1, offset_depth)?;
                (inner, inner_flip ^ (usense != vsense))
            }
            "OFFSET_SURFACE" => {
                // ISO 10303-42: OFFSET_SURFACE(name, basis_surface, distance, self_intersect)
                let a = f.args(k, "OFFSET_SURFACE", 4)?;
                if logical(a[3])? == Some(true) {
                    return Err(Unsupported);
                }
                let d = number(a[2])?;
                if !d.is_finite() {
                    return Err(Invalid);
                }
                let (base, flip) =
                    Self::read_depth(f, id(a[1])?, angle, trim_depth, offset_depth + 1)?;
                let eff_d = if flip { -d } else { d };
                // Analytically reduce standard quadrics/planes to preserve exactness & fast paths.
                let reduced = match base {
                    Self::Analytic(Surface {
                        f: mut fr,
                        form: Form::Plane,
                    }) => {
                        fr.o = fr.o + fr.z * eff_d;
                        Self::Analytic(Surface {
                            f: fr,
                            form: Form::Plane,
                        })
                    }
                    Self::Analytic(Surface {
                        f: fr,
                        form: Form::Cylinder(r),
                    }) => {
                        let nr = r + eff_d;
                        if nr <= 1e-9 {
                            return Err(Unsupported);
                        }
                        Self::Analytic(Surface {
                            f: fr,
                            form: Form::Cylinder(nr),
                        })
                    }
                    Self::Analytic(Surface {
                        f: fr,
                        form: Form::Cone(r, t),
                    }) => {
                        let cos_a = 1. / (1. + t * t).sqrt();
                        let nr = r + eff_d / cos_a;
                        Self::Analytic(Surface {
                            f: fr,
                            form: Form::Cone(nr, t),
                        })
                    }
                    Self::Analytic(Surface {
                        f: fr,
                        form: Form::Torus(big, small),
                    }) => {
                        let ns = small + eff_d;
                        if ns <= 1e-9 || ns >= big {
                            return Err(Unsupported);
                        }
                        Self::Analytic(Surface {
                            f: fr,
                            form: Form::Torus(big, ns),
                        })
                    }
                    Self::Sphere(fr, r) => {
                        let nr = r + eff_d;
                        if nr <= 1e-9 {
                            return Err(Unsupported);
                        }
                        Self::Sphere(fr, nr)
                    }
                    other => Self::Offset(Box::new(OffsetSurface {
                        base: Box::new(other),
                        dist: eff_d,
                    })),
                };
                (reduced, flip)
            }
            "B_SPLINE_SURFACE_WITH_KNOTS"
            | "QUASI_UNIFORM_SURFACE"
            | "UNIFORM_SURFACE"
            | "BEZIER_SURFACE"
            | "" => (Self::Spline(Spline::read(f, k)?), false),
            _ => (Self::Analytic(f.surface_in(k, angle)?), false),
        })
    }
    fn periods(&self) -> (Option<f64>, Option<f64>) {
        match self {
            Self::Analytic(Surface {
                form: Form::Plane, ..
            }) => (None, None),
            Self::Analytic(Surface {
                form: Form::Torus(..),
                ..
            }) => (Some(TAU), Some(TAU)),
            Self::Analytic(_) | Self::Sphere(..) => (Some(TAU), None),
            Self::Revolution(r) => (Some(TAU), r.curve.period()),
            Self::Extrusion(e) => (e.curve.period(), None),
            Self::Spline(s) => (s.u_closed.then_some(1.), s.v_closed.then_some(1.)),
            Self::Offset(o) => o.base.periods(),
        }
    }
    fn at(&self, u: f64, v: f64) -> V {
        match self {
            Self::Sphere(f, r) => f.at(u, r * v.cos(), r * v.sin()),
            Self::Spline(s) => s.at(u, v),
            Self::Revolution(r) => r.at(u, v),
            Self::Extrusion(e) => e.at(u, v),
            Self::Offset(o) => o.at(u, v),
            Self::Analytic(s) => match s.form {
                Form::Plane => s.f.o + s.f.x * u + s.f.y * v,
                Form::Cylinder(r) => s.f.at(u, r, v),
                Form::Cone(r, t) => s.f.at(u, r + t * v, v),
                Form::Torus(r, t) => s.f.at(u, r + t * v.cos(), t * v.sin()),
            },
        }
    }
    fn uv_seed(&self, p: V) -> Result<(f64, f64)> {
        match self {
            Self::Sphere(f, _) => {
                let a = f.local(p);
                Ok((a.angle(), a.2.atan2(a.radius())))
            }
            Self::Spline(s) => s.project(p, 1e9),
            Self::Revolution(r) => r.project(p, 1e9),
            Self::Extrusion(e) => e.project_raw(p),
            Self::Offset(o) => o.project_raw(p),
            Self::Analytic(s) => {
                let a = s.f.local(p);
                Ok(match s.form {
                    Form::Plane => (a.0, a.1),
                    Form::Torus(r, _) => (a.angle(), a.2.atan2(a.radius() - r)),
                    _ => (a.angle(), a.2),
                })
            }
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
            Self::Extrusion(e) => return e.project(p, tol),
            Self::Offset(o) => return o.project(p, tol),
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
    fn normal_at(&self, p: V, u: f64, v: f64) -> Result<V> {
        match self {
            Self::Sphere(f, _) => (p - f.o).unit(),
            Self::Revolution(r) => r.normal(u, v),
            Self::Extrusion(e) => e.normal(u),
            Self::Offset(o) => o.normal(u, v),
            Self::Spline(s) => {
                let (a, b) = s.tangent(u, v);
                a.cross(b).unit().or_else(|_| {
                    // On a collapsed boundary use the limiting interior normal.
                    let (du, dv) = s.tangent(u.clamp(1e-5, 1. - 1e-5), v.clamp(1e-5, 1. - 1e-5));
                    du.cross(dv).unit()
                })
            }
            Self::Analytic(s) => match s.form {
                Form::Plane => Ok(s.f.z),
                Form::Cylinder(_) => Ok(s.f.radial(u)),
                Form::Cone(_, t) => {
                    if s.f.local(p).radius() < 1e-7 && t.abs() > 1e-12 {
                        Ok(s.f.z * (-t.signum()))
                    } else {
                        (s.f.radial(u) - s.f.z * t).unit()
                    }
                }
                Form::Torus(..) => Ok(s.f.radial(u) * v.cos() + s.f.z * v.sin()),
            },
        }
    }
    fn bounded_uv(&self) -> (bool, bool) {
        match self {
            Self::Spline(s) => (!s.u_closed, !s.v_closed),
            Self::Extrusion(e) => (e.curve.is_bounded_unit(), false),
            Self::Revolution(r) => (false, r.curve.is_bounded_unit()),
            Self::Offset(o) => o.base.bounded_uv(),
            _ => (false, false),
        }
    }
    fn vertex(&self, p: V, u: f64, v: f64) -> Result<Vertex> {
        let normal = self.normal_at(p, u, v)?;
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

/// Resolve a periodic parameter pair `(raw1, raw2)` (already mapped to `(a, b)` in
/// internal period `per`) with direction `sense` and raw period `rper`.
/// Returns `(directed_span, is_full_period)`.
pub(crate) fn resolve_periodic_span(
    raw: (f64, f64),
    mapped: (f64, f64),
    sense: bool,
    rper: f64,
    per: f64,
    endpoints_coincident: impl FnOnce() -> bool,
) -> Result<(f64, bool)> {
    let (raw1, raw2) = raw;
    let (a, b) = mapped;
    if !raw1.is_finite()
        || !raw2.is_finite()
        || !a.is_finite()
        || !b.is_finite()
        || !rper.is_finite()
        || rper <= 0.
        || !per.is_finite()
        || per <= 0.
    {
        return Err(Invalid);
    }
    let sign = if sense { 1. } else { -1. };
    let signed_norm = ((raw2 - raw1) * sign) / rper;
    let abs_norm = signed_norm.abs();
    if !abs_norm.is_finite() || abs_norm < 1e-12 {
        return Err(Invalid);
    }
    if abs_norm > 1.0 + 1e-4 {
        return Err(Unsupported);
    }
    let span = ((b - a) * sign).rem_euclid(per);
    if !span.is_finite() {
        return Err(Invalid);
    }
    if signed_norm > 0. {
        if (signed_norm - 1.0).abs() <= 1e-4 {
            if endpoints_coincident() {
                return Ok((per, true));
            }
            if signed_norm > 1.0 {
                return Err(Unsupported);
            }
            if span < 1e-9 * per {
                return Err(Invalid);
            }
            return Ok((span, false));
        }
    } else {
        if signed_norm < -1.0 - 1e-9 {
            return Err(Unsupported);
        }
        if (signed_norm + 1.0).abs() <= 1e-9 && span.min(per - span) <= 1e-9 * per {
            if endpoints_coincident() {
                return Ok((per, true));
            }
            return Err(Invalid);
        }
        if per - span <= 1e-4 * per {
            if endpoints_coincident() {
                return Ok((per, true));
            }
            if per - span <= 1e-9 * per {
                return Err(Invalid);
            }
            return Ok((span, false));
        }
    }
    if span < 1e-9 * per {
        return Err(Invalid);
    }
    Ok((span, false))
}

fn convert_domain_pair(
    raw: (f64, f64),
    mapped: (f64, f64),
    sense: bool,
    period: Option<f64>,
    raw_period: Option<f64>,
    endpoints_coincident: impl FnOnce() -> bool,
) -> Result<(f64, f64, bool)> {
    let (raw1, raw2) = raw;
    let (a, b) = mapped;
    if let Some(per) = period {
        let sign = if sense { 1. } else { -1. };
        let rper = raw_period.ok_or(Invalid)?;
        let (span, is_full) =
            resolve_periodic_span(raw, mapped, sense, rper, per, endpoints_coincident)?;
        Ok((a, a + sign * span, is_full))
    } else {
        // Non-periodic parameter: ISO 10303-42 WR1/WR2 requires sense == (raw1 < raw2).
        if sense != (raw1 < raw2) || (b - a).abs() < 1e-12 {
            return Err(Invalid);
        }
        Ok((a, b, false))
    }
}

fn domain_probes(
    raw: (f64, f64),
    mapped: (f64, f64),
    sense: bool,
    period: Option<f64>,
    raw_period: Option<f64>,
) -> Vec<f64> {
    let (a, b) = mapped;
    if let Some(per) = period {
        let sign = if sense { 1. } else { -1. };
        let is_near_full = raw_period.is_some_and(|rper| {
            rper.is_finite()
                && rper > 0.
                && ((((raw.1 - raw.0) * sign) / rper - 1.0).abs() <= 1e-4
                    || (((raw.1 - raw.0) * sign) / rper + 1.0).abs() <= 1e-9)
        });
        let span = if is_near_full {
            per
        } else {
            let s = ((b - a) * sign).rem_euclid(per);
            if s < 1e-9 * per {
                per
            } else {
                s
            }
        };
        [0., 0.25, 0.5, 0.75, 1.0]
            .into_iter()
            .map(|k| a + sign * k * span)
            .collect()
    } else {
        vec![a, 0.5 * (a + b), b]
    }
}

fn sample_iso_edge(
    chart: &Chart,
    p0: (f64, f64),
    p1: (f64, f64),
    min_segs: usize,
    tol: f64,
    out: &mut Vec<V>,
) -> Result<()> {
    let n = min_segs.max(2);
    let mut stack = Vec::new();
    for i in (0..n).rev() {
        let t0 = i as f64 / n as f64;
        let t1 = (i + 1) as f64 / n as f64;
        let uv0 = (p0.0 + (p1.0 - p0.0) * t0, p0.1 + (p1.1 - p0.1) * t0);
        let uv1 = (p0.0 + (p1.0 - p0.0) * t1, p0.1 + (p1.1 - p0.1) * t1);
        stack.push((
            uv0,
            uv1,
            chart.at(uv0.0, uv0.1),
            chart.at(uv1.0, uv1.1),
            0u8,
        ));
    }
    while let Some((uv0, uv1, a, b, depth)) = stack.pop() {
        if depth > 12 || out.len() > 2048 {
            return Err(Limit);
        }
        let uvm = ((uv0.0 + uv1.0) * 0.5, (uv0.1 + uv1.1) * 0.5);
        let m = chart.at(uvm.0, uvm.1);
        if (m - (a + b) * 0.5).norm() > tol * 0.5 {
            stack.push((uvm, uv1, m, b, depth + 1));
            stack.push((uv0, uvm, a, m, depth + 1));
        } else if out.last().is_none_or(|&prev| (prev - a).norm() > 1e-9) {
            out.push(a);
        }
    }
    Ok(())
}

/// Unwrap nested `OFFSET_SURFACE` / `RECTANGULAR_TRIMMED_SURFACE` around a
/// `CONICAL_SURFACE`, returning `(orig_r0, tan_semi_angle, total_eff_offset, flip)`.
fn cone_effective_offset(
    file: &File,
    key: Id,
    angle: f64,
    depth: u8,
) -> Result<Option<(f64, f64, f64, bool)>> {
    if depth > 8 {
        return Err(Unsupported);
    }
    match file.kind(key)? {
        "CONICAL_SURFACE" => {
            let a = file.args(key, "CONICAL_SURFACE", 4)?;
            let r0 = number(a[2])?;
            let semi = number(a[3])? * angle;
            if !r0.is_finite() || r0 < 0. || !semi.is_finite() || semi.abs() >= PI * 0.5 {
                return Err(Invalid);
            }
            Ok(Some((r0, semi.tan(), 0., false)))
        }
        "RECTANGULAR_TRIMMED_SURFACE" => {
            let a = file.args(key, "RECTANGULAR_TRIMMED_SURFACE", 8)?;
            let inner = cone_effective_offset(file, id(a[1])?, angle, depth + 1)?;
            let usense = flag(a[6])?;
            let vsense = flag(a[7])?;
            Ok(inner.map(|(r0, t, d, flip)| (r0, t, d, flip ^ (usense != vsense))))
        }
        "OFFSET_SURFACE" => {
            let a = file.args(key, "OFFSET_SURFACE", 4)?;
            let inner = cone_effective_offset(file, id(a[1])?, angle, depth + 1)?;
            let dist = number(a[2])?;
            if !dist.is_finite() {
                return Err(Invalid);
            }
            Ok(inner.map(|(r0, t, d, flip)| {
                let eff = if flip { -dist } else { dist };
                (r0, t, d + eff, flip)
            }))
        }
        _ => Ok(None),
    }
}

/// Sample the closed outer boundary ring(s) of a bounded surface:
/// - `RECTANGULAR_TRIMMED_SURFACE` (single level, non-nested)
/// - `OFFSET_SURFACE` wrapping a `RECTANGULAR_TRIMMED_SURFACE`
/// - Non-periodic `B_SPLINE_SURFACE_*` natural `[0,1]x[0,1]` domain (when `allow_natural_spline`)
///
/// Full-period bands (full U with non-full V, or full V with non-full U) emit two
/// independent boundary loops so `patch::mesh` uses its seamless periodic-band path
/// rather than a zero-width doubled seam.
pub fn sample_bounded_surface_outer(
    file: &File,
    key: Id,
    scale: f64,
    angle: f64,
    allow_natural_spline: bool,
) -> Result<Vec<Vec<V>>> {
    let tol = 0.025 / scale;
    let (chart, _) = Chart::read(file, key, angle)?;
    let (u_range, v_range, full_u, full_v) = match file.kind(key)? {
        "RECTANGULAR_TRIMMED_SURFACE" | "OFFSET_SURFACE" => {
            let rts_id = if file.kind(key)? == "OFFSET_SURFACE" {
                let oa = file.args(key, "OFFSET_SURFACE", 4)?;
                let inner = id(oa[1])?;
                if file.kind(inner)? != "RECTANGULAR_TRIMMED_SURFACE" {
                    return Err(Unsupported);
                }
                inner
            } else {
                key
            };
            let a = file.args(rts_id, "RECTANGULAR_TRIMMED_SURFACE", 8)?;
            let basis_id = id(a[1])?;
            if file.kind(basis_id)? == "RECTANGULAR_TRIMMED_SURFACE" {
                return Err(Unsupported);
            }
            let (u1, u2, v1, v2) = (number(a[2])?, number(a[3])?, number(a[4])?, number(a[5])?);
            let usense = flag(a[6])?;
            let vsense = flag(a[7])?;
            let (base_chart, _) = Chart::read(file, basis_id, angle)?;
            let cone_info = cone_effective_offset(file, key, angle, 0)?;
            let (pu, pv) = base_chart.periods();
            let (au, bu, rper_u) = match &base_chart {
                Chart::Analytic(Surface {
                    form: Form::Plane, ..
                }) => (u1, u2, None),
                Chart::Analytic(_) | Chart::Sphere(..) | Chart::Revolution(_) => {
                    (u1 * angle, u2 * angle, Some(TAU / angle))
                }
                Chart::Spline(s) => {
                    let map_u = |t| {
                        if s.u_closed {
                            s.u_raw_to_unit_unbounded(t)
                        } else {
                            s.u_raw_to_unit(t)
                        }
                    };
                    (map_u(u1)?, map_u(u2)?, pu.map(|_| s.u_raw_span()))
                }
                Chart::Extrusion(e) => (
                    e.curve.raw_param_to_internal(u1, angle)?,
                    e.curve.raw_param_to_internal(u2, angle)?,
                    e.curve.raw_period(angle),
                ),
                Chart::Offset(_) => return Err(Unsupported),
            };
            let (av, bv, rper_v, cone_v_shift) = match &base_chart {
                Chart::Analytic(Surface {
                    form: Form::Torus(..),
                    ..
                })
                | Chart::Sphere(..) => (v1 * angle, v2 * angle, pv.map(|_| TAU / angle), 0.),
                Chart::Analytic(Surface {
                    form: Form::Cone(..),
                    ..
                }) => {
                    // ISO 10303-42 §4.4.87: CONICAL_SURFACE v is slant distance along generator;
                    // axial height z = v * cos(semi_angle). When offset by eff_d along outward
                    // normal (cos_a * r_hat - sin_a * z_hat), z' = z - eff_d * sin_a and
                    // r' = orig_r0 + t * z + eff_d * cos_a.
                    let (orig_r0, t, total_eff_d, _) = cone_info.ok_or(Invalid)?;
                    let cos_a = 1. / (1. + t * t).sqrt();
                    let sin_a = t * cos_a;
                    let (z0, z1) = (v1 * cos_a, v2 * cos_a);
                    // Reject domains whose base or offset cone reaches or crosses the apex (r <= 0).
                    if orig_r0 + t * z0 <= 1e-6
                        || orig_r0 + t * z1 <= 1e-6
                        || orig_r0 + t * z0 + total_eff_d * cos_a <= 1e-6
                        || orig_r0 + t * z1 + total_eff_d * cos_a <= 1e-6
                    {
                        return Err(Unsupported);
                    }
                    (z0, z1, None, -total_eff_d * sin_a)
                }
                Chart::Analytic(_) | Chart::Extrusion(_) => (v1, v2, None, 0.),
                Chart::Spline(s) => {
                    let map_v = |t| {
                        if s.v_closed {
                            s.v_raw_to_unit_unbounded(t)
                        } else {
                            s.v_raw_to_unit(t)
                        }
                    };
                    (map_v(v1)?, map_v(v2)?, pv.map(|_| s.v_raw_span()), 0.)
                }
                Chart::Revolution(r) => (
                    r.curve.raw_param_to_internal(v1, angle)?,
                    r.curve.raw_param_to_internal(v2, angle)?,
                    r.curve.raw_period(angle),
                    0.,
                ),
                Chart::Offset(_) => return Err(Unsupported),
            };
            let v_probes = domain_probes((v1, v2), (av, bv), vsense, pv, rper_v);
            let (u0, u1_out, u_is_full) =
                convert_domain_pair((u1, u2), (au, bu), usense, pu, rper_u, || {
                    v_probes.iter().all(|&vp| {
                        (chart.at(au, vp + cone_v_shift) - chart.at(bu, vp + cone_v_shift)).norm()
                            <= tol
                    })
                })?;
            let u_probes = domain_probes((u1, u2), (au, bu), usense, pu, rper_u);
            let (v0_base, v1_base, v_is_full) =
                convert_domain_pair((v1, v2), (av, bv), vsense, pv, rper_v, || {
                    u_probes.iter().all(|&up| {
                        (chart.at(up, av + cone_v_shift) - chart.at(up, bv + cone_v_shift)).norm()
                            <= tol
                    })
                })?;
            let vr = (v0_base + cone_v_shift, v1_base + cone_v_shift);
            if let Chart::Sphere(..) = &base_chart {
                if vr.0.abs() >= PI * 0.5 - 1e-4 || vr.1.abs() >= PI * 0.5 - 1e-4 {
                    return Err(Unsupported);
                }
            }
            ((u0, u1_out), vr, u_is_full, v_is_full)
        }
        _ if allow_natural_spline => match &chart {
            Chart::Spline(s) if !s.u_closed && !s.v_closed => ((0., 1.), (0., 1.), false, false),
            _ => return Err(Unsupported),
        },
        _ => return Err(Unsupported),
    };
    let (pu, pv) = chart.periods();
    let u_min = if pu.is_some() { 16 } else { 4 };
    let v_min = if pv.is_some() { 16 } else { 4 };
    if full_u && full_v {
        return Err(Unsupported);
    }
    let finish_ring = |mut r: Vec<V>| -> Result<Vec<V>> {
        if r.len() > 1 && (r[0] - *r.last().unwrap()).norm() < 1e-9 {
            r.pop();
        }
        if r.len() < 3 {
            return Err(Invalid);
        }
        Ok(r)
    };
    if full_u {
        let mut r0 = Vec::new();
        sample_iso_edge(
            &chart,
            (u_range.0, v_range.0),
            (u_range.1, v_range.0),
            u_min,
            tol,
            &mut r0,
        )?;
        let mut r1 = Vec::new();
        sample_iso_edge(
            &chart,
            (u_range.1, v_range.1),
            (u_range.0, v_range.1),
            u_min,
            tol,
            &mut r1,
        )?;
        return Ok(vec![finish_ring(r0)?, finish_ring(r1)?]);
    }
    if full_v {
        let mut r0 = Vec::new();
        sample_iso_edge(
            &chart,
            (u_range.0, v_range.0),
            (u_range.0, v_range.1),
            v_min,
            tol,
            &mut r0,
        )?;
        let mut r1 = Vec::new();
        sample_iso_edge(
            &chart,
            (u_range.1, v_range.1),
            (u_range.1, v_range.0),
            v_min,
            tol,
            &mut r1,
        )?;
        return Ok(vec![finish_ring(r0)?, finish_ring(r1)?]);
    }
    let mut ring = Vec::new();
    sample_iso_edge(
        &chart,
        (u_range.0, v_range.0),
        (u_range.1, v_range.0),
        u_min,
        tol,
        &mut ring,
    )?;
    sample_iso_edge(
        &chart,
        (u_range.1, v_range.0),
        (u_range.1, v_range.1),
        v_min,
        tol,
        &mut ring,
    )?;
    sample_iso_edge(
        &chart,
        (u_range.1, v_range.1),
        (u_range.0, v_range.1),
        u_min,
        tol,
        &mut ring,
    )?;
    sample_iso_edge(
        &chart,
        (u_range.0, v_range.1),
        (u_range.0, v_range.0),
        v_min,
        tol,
        &mut ring,
    )?;
    Ok(vec![finish_ring(ring)?])
}

/// Mesh an unoriented bounded surface (`CURVE_BOUNDED_SURFACE` or standalone
/// `RECTANGULAR_TRIMMED_SURFACE`), normalizing triangle winding to match the
/// surface's effective normal (including `RECTANGULAR_TRIMMED_SURFACE` sense flip).
pub fn mesh_unoriented(
    file: &File,
    key: Id,
    raw_rings: Vec<Vec<V>>,
    has_outer: bool,
    scale: f64,
    budget: &mut Budget,
    angle: f64,
) -> Result<Patch> {
    let (chart, flip) = Chart::read(file, key, angle)?;
    let mut outward = true;
    if raw_rings.len() == 1 {
        if let Chart::Sphere(f, _r) = chart {
            // Pick the smaller spherical cap automatically when boundary has no orientation flag.
            let ring = &raw_rings[0];
            let mut mean = V::default();
            for &p in ring {
                mean = mean + (p - f.o);
            }
            if let Ok(axis) = mean.unit() {
                let mut area_sign = 0.;
                for i in 0..ring.len() {
                    let a = ring[i] - f.o;
                    let b = ring[(i + 1) % ring.len()] - f.o;
                    area_sign += a.cross(b).dot(axis);
                }
                outward = (area_sign >= 0.) ^ flip;
            }
        }
    }
    let rings: Vec<Vec<(V, [Id; 2])>> = raw_rings
        .into_iter()
        .enumerate()
        .map(|(ri, r)| {
            let n = r.len();
            r.into_iter()
                .enumerate()
                .map(|(ei, p)| {
                    let prev = ((ei + n - 1) % n) as Id;
                    let next = ei as Id;
                    let base = (ri as Id + 1) * 10_000;
                    (p, [base + prev, base + next])
                })
                .collect()
        })
        .collect();
    let mut patch = mesh(
        file,
        key,
        Bounds {
            rings,
            poles: Vec::new(),
            has_outer,
            outward,
        },
        scale,
        budget,
        angle,
    )?;
    let mut signed = 0.;
    for &[a, b, c] in &patch.triangles {
        let (pa, pb, pc) = (patch.vertices[a], patch.vertices[b], patch.vertices[c]);
        signed += (pb.p - pa.p)
            .cross(pc.p - pa.p)
            .dot(pa.normal + pb.normal + pc.normal);
    }
    if signed.abs() <= 1e-15 {
        return Err(Invalid);
    }
    if signed < 0. {
        for tri in &mut patch.triangles {
            tri.swap(1, 2);
        }
    }
    for &[a, b, c] in &patch.triangles {
        let (pa, pb, pc) = (patch.vertices[a], patch.vertices[b], patch.vertices[c]);
        let cross = (pb.p - pa.p).cross(pc.p - pa.p);
        if cross.norm() > 1e-15 && cross.dot(pa.normal + pb.normal + pc.normal) <= 0. {
            return Err(Invalid);
        }
    }
    Ok(patch)
}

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
    let finish = |mut p: Patch, flip: bool| -> Patch {
        if flip {
            for v in &mut p.vertices {
                v.normal = v.normal * -1.;
            }
        }
        p
    };
    let (mut chart, flip) = Chart::read(file, key, angle)?;
    if !poles.is_empty() {
        return vertex_pole_patch(&chart, &rings, &poles, scale, budget)?
            .map(|p| finish(p, flip))
            .ok_or(Unsupported);
    }
    if rings.len() == 1 {
        if let Some(fan) = polar_cap(&chart, &rings[0], scale)? {
            budget.spend(fan.vertices.len())?;
            return Ok(finish(fan, flip));
        }
        if let Some(fan) = cone_apex_patch(&chart, &rings, scale, budget)? {
            return Ok(finish(fan, flip));
        }
        if let Some(fan) = spline_apex_patch(&chart, &rings, scale, budget)? {
            return Ok(finish(fan, flip));
        }
        if let Chart::Sphere(f, r) = chart {
            if let Some(fan) = sphere_cap_patch(f, r, &rings[0], outward ^ flip, scale, budget)? {
                return Ok(finish(fan, flip));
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
                    return Ok(finish(fan, flip));
                }
            }
        }
    }
    // Centre a spherical cap on the equator to avoid the pole singularity,
    // except when the boundary already forms a full-revolution band around the
    // original polar axis (which meshes directly via the seamless periodic-band path).
    if let Chart::Sphere(f, r) = &mut chart {
        let max_polar_for = |z: V| {
            rings
                .iter()
                .flatten()
                .map(|&(p, _)| ((p - f.o).dot(z) / *r).abs())
                .fold(0.0f64, f64::max)
        };
        let is_polar_band = rings.len() >= 2 && max_polar_for(f.z) < 0.9995 && {
            let (mut pos, mut neg) = (0usize, 0usize);
            for ring in &rings {
                if ring.len() < 3 {
                    continue;
                }
                let mut prev = f.local(ring[0].0).angle();
                let first = prev;
                for &(p, _) in &ring[1..] {
                    prev = lift_period(f.local(p).angle(), prev, TAU);
                }
                let total = lift_period(first, prev, TAU) - first;
                if (total.abs() - TAU).abs() < 0.2 {
                    if total > 0. {
                        pos += 1;
                    } else {
                        neg += 1;
                    }
                }
            }
            pos == 1 && neg == 1
        };
        let sum = rings[0]
            .iter()
            .fold(V::default(), |v, &(p, _)| v + (p - f.o));
        if !is_polar_band {
            if let Ok(centre) = sum.unit() {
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
    }
    let plane = matches!(
        &chart,
        Chart::Analytic(Surface {
            form: Form::Plane,
            ..
        })
    );
    let (period_u, period_v) = chart.periods();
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
    Ok(finish(
        Patch {
            vertices,
            triangles,
        },
        flip,
    ))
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
