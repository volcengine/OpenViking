use crate::{part21::*, Error::*, Result};
use std::f64::consts::{PI, TAU};
use std::ops::{Add, Mul, Sub};

#[derive(Clone, Copy, Debug, Default)]
pub struct V(pub f64, pub f64, pub f64);
impl Add for V {
    type Output = V;
    fn add(self, b: V) -> V {
        V(self.0 + b.0, self.1 + b.1, self.2 + b.2)
    }
}
impl Sub for V {
    type Output = V;
    fn sub(self, b: V) -> V {
        V(self.0 - b.0, self.1 - b.1, self.2 - b.2)
    }
}
impl Mul<f64> for V {
    type Output = V;
    fn mul(self, k: f64) -> V {
        V(self.0 * k, self.1 * k, self.2 * k)
    }
}
impl V {
    pub fn dot(self, b: V) -> f64 {
        self.0 * b.0 + self.1 * b.1 + self.2 * b.2
    }
    pub fn cross(self, b: V) -> V {
        V(
            self.1 * b.2 - self.2 * b.1,
            self.2 * b.0 - self.0 * b.2,
            self.0 * b.1 - self.1 * b.0,
        )
    }
    pub fn norm(self) -> f64 {
        self.dot(self).sqrt()
    }
    pub fn unit(self) -> Result<V> {
        let n = self.norm();
        if n > 1e-10 && n.is_finite() {
            Ok(self * (1. / n))
        } else {
            Err(Invalid)
        }
    }
    pub fn radius(self) -> f64 {
        self.0.hypot(self.1)
    }
    pub fn angle(self) -> f64 {
        self.1.atan2(self.0)
    }
    // Positions are in mm. Reserve at most 1 µm of rounding error at
    // each boundary (definition and placed instance). A non-zero triangle
    // alone does not guarantee that an offset has preserved its dimensions.
    pub fn position(self) -> Result<[f32; 3]> {
        let xyz = self.array();
        let [x, y, z] = xyz;
        let error = (self - V(x as f64, y as f64, z as f64)).norm();
        if !error.is_finite() || error > 0.001 {
            return Err(Unsupported);
        }
        Ok(xyz)
    }
    pub fn array(self) -> [f32; 3] {
        [self.0 as f32, self.1 as f32, self.2 as f32]
    }
}

#[derive(Clone, Copy)]
pub struct Frame {
    pub o: V,
    pub x: V,
    pub y: V,
    pub z: V,
}
impl Frame {
    pub fn local(&self, p: V) -> V {
        let p = p - self.o;
        V(p.dot(self.x), p.dot(self.y), p.dot(self.z))
    }
    pub fn radial(&self, a: f64) -> V {
        self.x * a.cos() + self.y * a.sin()
    }
    pub fn at(&self, u: f64, r: f64, z: f64) -> V {
        self.o + self.radial(u) * r + self.z * z
    }
}

#[derive(Clone, Copy)]
pub struct Transform {
    pub o: V,
    pub x: V,
    pub y: V,
    pub z: V,
}
impl Transform {
    pub fn identity() -> Self {
        Self {
            o: V::default(),
            x: V(1., 0., 0.),
            y: V(0., 1., 0.),
            z: V(0., 0., 1.),
        }
    }
    pub fn from_frame(f: Frame) -> Self {
        Self {
            o: f.o,
            x: f.x,
            y: f.y,
            z: f.z,
        }
    }
    pub fn det(&self) -> f64 {
        self.x.dot(self.y.cross(self.z))
    }
    pub fn is_rigid(&self) -> bool {
        [self.x, self.y, self.z]
            .iter()
            .all(|a| (a.dot(*a) - 1.).abs() < 1e-6)
            && [self.x.dot(self.y), self.y.dot(self.z), self.z.dot(self.x)]
                .iter()
                .all(|d| d.abs() < 1e-6)
            && (self.det() - 1.).abs() < 1e-6
    }
    pub fn apply(&self, p: V) -> V {
        self.o + self.x * p.0 + self.y * p.1 + self.z * p.2
    }
    pub fn apply_linear(&self, v: V) -> V {
        self.x * v.0 + self.y * v.1 + self.z * v.2
    }
    pub fn compose(&self, rhs: Transform) -> Self {
        Self {
            o: self.apply(rhs.o),
            x: self.apply_linear(rhs.x),
            y: self.apply_linear(rhs.y),
            z: self.apply_linear(rhs.z),
        }
    }
    pub fn inverse(&self) -> Result<Self> {
        let (sx, sy, sz) = (self.x.norm(), self.y.norm(), self.z.norm());
        if !sx.is_finite()
            || !sy.is_finite()
            || !sz.is_finite()
            || sx <= 1e-12
            || sy <= 1e-12
            || sz <= 1e-12
        {
            return Err(Invalid);
        }
        let c0 = self.y.cross(self.z);
        let c1 = self.z.cross(self.x);
        let c2 = self.x.cross(self.y);
        let d = self.x.dot(c0);
        if !d.is_finite() || d.abs() <= 1e-12 * sx * sy * sz {
            return Err(Invalid);
        }
        let r0 = c0 * (1. / d);
        let r1 = c1 * (1. / d);
        let r2 = c2 * (1. / d);
        let x = V(r0.0, r1.0, r2.0);
        let y = V(r0.1, r1.1, r2.1);
        let z = V(r0.2, r1.2, r2.2);
        let o = V(-r0.dot(self.o), -r1.dot(self.o), -r2.dot(self.o));
        Ok(Self { o, x, y, z })
    }
    pub fn normal_matrix(&self) -> Result<[V; 3]> {
        let (sx, sy, sz) = (self.x.norm(), self.y.norm(), self.z.norm());
        if !sx.is_finite()
            || !sy.is_finite()
            || !sz.is_finite()
            || sx <= 1e-12
            || sy <= 1e-12
            || sz <= 1e-12
        {
            return Err(Invalid);
        }
        let c0 = self.y.cross(self.z);
        let c1 = self.z.cross(self.x);
        let c2 = self.x.cross(self.y);
        let d = self.x.dot(c0);
        if !d.is_finite() || d.abs() <= 1e-12 * sx * sy * sz {
            return Err(Invalid);
        }
        // Normalized cofactor matrix * sign(det) stays O(1) even under very small
        // uniform scaling (e.g. 1e-5) so callers' `.unit()` never underflows.
        let m = sx.max(sy).max(sz);
        let s = d.signum() / (m * m);
        Ok([c0 * s, c1 * s, c2 * s])
    }
    pub fn scaled_origin(mut self, unit_scale: f64) -> Self {
        self.o = self.o * unit_scale;
        self
    }
}

fn positive(s: &str) -> Result<f64> {
    let r = number(s)?;
    if r <= 0.0 {
        return Err(Invalid);
    }
    Ok(r)
}
impl File {
    pub fn vector(&self, k: Id, kind: &str) -> Result<V> {
        let v = list(self.args(k, kind, 2)?[1])?;
        if v.len() != 3 {
            return Err(Unsupported);
        }
        Ok(V(number(v[0])?, number(v[1])?, number(v[2])?))
    }
    pub fn vertex(&self, k: Id) -> Result<V> {
        self.vector(id(self.args(k, "VERTEX_POINT", 2)?[1])?, "CARTESIAN_POINT")
    }
    pub fn axis1(&self, k: Id) -> Result<Frame> {
        let a = self.args(k, "AXIS1_PLACEMENT", 3)?;
        let o = self.vector(id(a[1])?, "CARTESIAN_POINT")?;
        let z = if a[2] == "$" {
            V(0., 0., 1.)
        } else {
            self.vector(id(a[2])?, "DIRECTION")?.unit()?
        };
        let guide = if z.0.abs() > 1. - 1e-12 {
            V(0., 1., 0.)
        } else {
            V(1., 0., 0.)
        };
        let y = z.cross(guide).unit()?;
        Ok(Frame {
            o,
            x: y.cross(z),
            y,
            z,
        })
    }
    pub fn frame(&self, k: Id) -> Result<Frame> {
        let a = self.args(k, "AXIS2_PLACEMENT_3D", 4)?;
        let o = self.vector(id(a[1])?, "CARTESIAN_POINT")?;
        let z = if a[2] == "$" {
            V(0., 0., 1.)
        } else {
            self.vector(id(a[2])?, "DIRECTION")?.unit()?
        };
        let guide = match a[3] {
            "$" if z.0.abs() > 1. - 1e-12 => V(0., 1., 0.),
            "$" => V(1., 0., 0.),
            _ => self.vector(id(a[3])?, "DIRECTION")?,
        };
        let y = z.cross(guide).unit()?;
        Ok(Frame {
            o,
            x: y.cross(z),
            y,
            z,
        })
    }
    pub fn is_transform_operator_3d(&self, k: Id) -> Result<bool> {
        let kind = self.kind(k)?;
        if kind == "CARTESIAN_TRANSFORMATION_OPERATOR_3D" {
            return Ok(true);
        }
        if !kind.is_empty() {
            return Ok(false);
        }
        let raw = self.raw(k)?;
        if !raw.contains("CARTESIAN_TRANSFORMATION_OPERATOR_3D(") {
            return Ok(false);
        }
        let parts = complex_parts(raw)?;
        let (mut has_base, mut has_3d, mut has_fdt, mut has_gri, mut has_ri) =
            (false, false, false, false, false);
        for (name, args_raw) in parts {
            match name {
                "CARTESIAN_TRANSFORMATION_OPERATOR" => {
                    if has_base || list(args_raw)?.len() != 4 {
                        return Err(Invalid);
                    }
                    has_base = true;
                }
                "CARTESIAN_TRANSFORMATION_OPERATOR_3D" => {
                    if has_3d || list(args_raw)?.len() != 1 {
                        return Err(Invalid);
                    }
                    has_3d = true;
                }
                "FUNCTIONALLY_DEFINED_TRANSFORMATION" => {
                    if has_fdt || list(args_raw)?.len() != 2 {
                        return Err(Invalid);
                    }
                    has_fdt = true;
                }
                "GEOMETRIC_REPRESENTATION_ITEM" => {
                    if has_gri || args_raw != "()" {
                        return Err(Invalid);
                    }
                    has_gri = true;
                }
                "REPRESENTATION_ITEM" => {
                    if has_ri || list(args_raw)?.len() != 1 {
                        return Err(Invalid);
                    }
                    has_ri = true;
                }
                _ => return Err(Unsupported),
            }
        }
        if !(has_base && has_3d) {
            return Err(Invalid);
        }
        Ok(true)
    }
    pub fn has_transform_operator_3d(&self) -> Result<bool> {
        if self
            .ids("CARTESIAN_TRANSFORMATION_OPERATOR_3D")
            .next()
            .is_some()
        {
            return Ok(true);
        }
        for k in self.ids("") {
            if self.is_transform_operator_3d(k)? {
                return Ok(true);
            }
        }
        Ok(false)
    }
    fn build_cto3d(
        &self,
        axis1: &str,
        axis2: &str,
        origin: &str,
        scale_arg: &str,
        axis3: &str,
    ) -> Result<Transform> {
        let o = self.vector(id(origin)?, "CARTESIAN_POINT")?;
        let s = if scale_arg == "$" {
            1.
        } else {
            positive(scale_arg)?
        };
        // Follow ISO 10303-42 base_axis(3, axis1, axis2, axis3) derivation order:
        // when axis3 is omitted ($), derive u3 from axis1/axis2 if axis1 is parallel to +Z.
        let a1_opt = if axis1 == "$" {
            None
        } else {
            Some(self.vector(id(axis1)?, "DIRECTION")?.unit()?)
        };
        let a2_opt = if axis2 == "$" {
            None
        } else {
            Some(self.vector(id(axis2)?, "DIRECTION")?.unit()?)
        };
        let u3 = if axis3 != "$" {
            self.vector(id(axis3)?, "DIRECTION")?.unit()?
        } else if let (Some(d1), Some(d2)) = (a1_opt, a2_opt) {
            d1.cross(d2).unit()?
        } else if let Some(d1) = a1_opt {
            let guide = if d1.2.abs() > 1. - 1e-12 {
                V(1., 0., 0.)
            } else {
                V(0., 0., 1.)
            };
            (guide - d1 * guide.dot(d1)).unit()?
        } else if let Some(d2) = a2_opt {
            let guide = if d2.2.abs() > 1. - 1e-12 {
                V(1., 0., 0.)
            } else {
                V(0., 0., 1.)
            };
            (guide - d2 * guide.dot(d2)).unit()?
        } else {
            V(0., 0., 1.)
        };
        // Derive orthonormal (u1, u2) orthogonal to u3 per ISO 10303-42 base_axis:
        // when axis1 is omitted ($) and axis2 is given, derive u2 first then u1 = u2 x u3
        // so axis2 parallel to default +X/+Y does not falsely collide.
        let (u1, u2) = match (a1_opt, a2_opt) {
            (None, Some(d2)) => {
                let u2 = (d2 - u3 * d2.dot(u3)).unit()?;
                let u1 = u2.cross(u3).unit()?;
                (u1, u2)
            }
            (Some(d1), a2) => {
                let u1 = (d1 - u3 * d1.dot(u3)).unit()?;
                let u2 = match a2 {
                    Some(d2) => (d2 - u3 * d2.dot(u3) - u1 * d2.dot(u1)).unit()?,
                    None => u3.cross(u1).unit()?,
                };
                (u1, u2)
            }
            (None, None) => {
                let d1 = if u3.0.abs() > 1. - 1e-12 {
                    V(0., 1., 0.)
                } else {
                    V(1., 0., 0.)
                };
                let u1 = (d1 - u3 * d1.dot(u3)).unit()?;
                let u2 = u3.cross(u1).unit()?;
                (u1, u2)
            }
        };
        Ok(Transform {
            o,
            x: u1 * s,
            y: u2 * s,
            z: u3 * s,
        })
    }
    pub fn transform(&self, k: Id) -> Result<Transform> {
        match self.kind(k)? {
            "AXIS2_PLACEMENT_3D" => Ok(Transform::from_frame(self.frame(k)?)),
            "CARTESIAN_TRANSFORMATION_OPERATOR_3D" => {
                // ISO 10303-42: (name, description, axis1, axis2, local_origin, scale, axis3)
                let a = self.args(k, "CARTESIAN_TRANSFORMATION_OPERATOR_3D", 7)?;
                self.build_cto3d(a[2], a[3], a[4], a[5], a[6])
            }
            "" if self.is_transform_operator_3d(k)? => {
                let parts = complex_parts(self.raw(k)?)?;
                let mut base = None;
                let mut axis3 = None;
                for (name, args_raw) in parts {
                    match name {
                        "CARTESIAN_TRANSFORMATION_OPERATOR" => base = Some(list(args_raw)?),
                        "CARTESIAN_TRANSFORMATION_OPERATOR_3D" => {
                            axis3 = Some(list(args_raw)?[0]);
                        }
                        _ => {}
                    }
                }
                let b = base.ok_or(Invalid)?;
                let a3 = axis3.ok_or(Invalid)?;
                self.build_cto3d(b[0], b[1], b[2], b[3], a3)
            }
            _ => Err(Unsupported),
        }
    }
    pub fn surface(&self, k: Id) -> Result<Surface> {
        self.surface_in(k, 1.)
    }
    pub fn surface_in(&self, k: Id, radians: f64) -> Result<Surface> {
        let kind = self.kind(k)?;
        let n = match kind {
            "PLANE" => 2,
            "CYLINDRICAL_SURFACE" => 3,
            "CONICAL_SURFACE" | "TOROIDAL_SURFACE" => 4,
            _ => return Err(Unsupported),
        };
        let a = self.args(k, kind, n)?;
        let f = self.frame(id(a[1])?)?;
        let form = match kind {
            "PLANE" => Form::Plane,
            "CYLINDRICAL_SURFACE" => Form::Cylinder(positive(a[2])?),
            "CONICAL_SURFACE" => {
                let angle = number(a[3])? * radians;
                if angle.abs() >= PI / 2.0 {
                    return Err(Unsupported);
                }
                Form::Cone(number(a[2])?, angle.tan())
            }
            _ => {
                let (big, small) = (positive(a[2])?, positive(a[3])?);
                if big <= small {
                    return Err(Unsupported);
                }
                Form::Torus(big, small)
            }
        };
        Ok(Surface { f, form })
    }
    // A cut on a periodic surface has no free boundary. The two uses of
    // that same edge are paired in topology before a full band is meshed.
    pub fn curve(&self, mut k: Id) -> Result<(Id, bool)> {
        let mut seam = false;
        for _ in 0..4 {
            match self.kind(k)? {
                name @ ("SURFACE_CURVE" | "SEAM_CURVE" | "INTERSECTION_CURVE") => {
                    let a = self.args(k, name, 4)?;
                    if name == "INTERSECTION_CURVE" && list(a[2])?.len() != 2 {
                        return Err(Invalid);
                    }
                    seam |= name == "SEAM_CURVE";
                    k = id(a[1])?;
                }
                _ => return Ok((k, seam)),
            }
        }
        Err(Unsupported)
    }
    pub fn sample(&self, k: Id, p: V, q: V, same: bool, scale: f64) -> Result<Vec<V>> {
        self.sample_edge(k, p, q, same, scale, false)
    }

    pub fn sample_edge(
        &self,
        k: Id,
        p: V,
        q: V,
        same: bool,
        scale: f64,
        refine_circles: bool,
    ) -> Result<Vec<V>> {
        let mut out = vec![p];
        let tol = 0.025 / scale;
        match self.kind(k)? {
            "LINE" => {
                let a = self.args(k, "LINE", 3)?;
                let origin = self.vector(id(a[1])?, "CARTESIAN_POINT")?;
                let vector = self.args(id(a[2])?, "VECTOR", 3)?;
                let dir = self.vector(id(vector[1])?, "DIRECTION")?.unit()?;
                if (p - origin).cross(dir).norm() > tol
                    || (q - origin).cross(dir).norm() > tol
                    || (p - q).norm() < 1e-10
                {
                    return Err(Invalid);
                }
            }
            "CIRCLE" => {
                let a = self.args(k, "CIRCLE", 3)?;
                let f = self.frame(id(a[1])?)?;
                let r = positive(a[2])?;
                let (s, e) = (f.local(p), f.local(q));
                if [s, e]
                    .iter()
                    .any(|v| (v.radius() - r).abs() > tol || v.2.abs() > tol)
                {
                    return Err(Invalid);
                }
                let sign = if same { 1. } else { -1. };
                let span = if (p - q).norm() < 1e-9 {
                    TAU
                } else {
                    ((e.angle() - s.angle()) * sign).rem_euclid(TAU)
                };
                // Keep input validation independent of display resolution. Reuse
                // this polyline on both faces, including the cylinder's caps.
                let segments = |sagitta: f64| {
                    let angle = (2. * (1. - sagitta / r).clamp(-1., 1.).acos()).min(PI / 36.);
                    (span / angle).ceil() as usize
                };
                let coarse = segments(tol);
                if !(1..=1024).contains(&coarse) {
                    return Err(Limit);
                }
                // Very large radii may only fit at the original resolution.
                let fine = if refine_circles {
                    segments(0.01 / scale)
                } else {
                    coarse
                };
                let steps = if fine <= 1024 { fine } else { coarse };
                for i in 1..steps {
                    out.push(f.at(s.angle() + sign * span * (i as f64) / (steps as f64), r, 0.))
                }
            }
            "HYPERBOLA" => {
                let a = self.args(k, "HYPERBOLA", 4)?;
                let f = self.frame(id(a[1])?)?;
                let (r, b) = (positive(a[2])?, positive(a[3])?);
                let at = |t: f64| f.o + f.x * (r * t.cosh()) + f.y * (b * t.sinh());
                let t0 = (f.local(p).1 / b).asinh();
                let t1 = (f.local(q).1 / b).asinh();
                let d0 = (at(t0) - p).norm();
                let d1 = (at(t1) - q).norm();
                if !d0.is_finite()
                    || !d1.is_finite()
                    || d0 > tol
                    || d1 > tol
                    || (t1 - t0).abs() < 1e-12
                {
                    return Err(Invalid);
                }
                let n0 = ((t1 - t0).abs() / 0.25).ceil().clamp(4., 64.) as usize;
                let mut stack = Vec::with_capacity(n0);
                for i in (0..n0).rev() {
                    let l = t0 + (t1 - t0) * (i as f64) / (n0 as f64);
                    let r_t = t0 + (t1 - t0) * ((i + 1) as f64) / (n0 as f64);
                    let x = if i == 0 { p } else { at(l) };
                    let y = if i + 1 == n0 { q } else { at(r_t) };
                    stack.push((l, r_t, x, y, 0u8));
                }
                while let Some((l, r_t, x, y, depth)) = stack.pop() {
                    if depth > 14 || out.len() > 1024 {
                        return Err(Limit);
                    }
                    let m = (l + r_t) * 0.5;
                    let z = at(m);
                    let dev = (z - (x + y) * 0.5).norm();
                    if !dev.is_finite() {
                        return Err(Limit);
                    }
                    if dev > tol * 0.45 {
                        stack.push((m, r_t, z, y, depth + 1));
                        stack.push((l, m, x, z, depth + 1));
                    } else if (x - *out.last().unwrap()).norm() > 1e-12 {
                        out.push(x);
                    }
                }
            }
            "PARABOLA" => {
                let a = self.args(k, "PARABOLA", 3)?;
                let f = self.frame(id(a[1])?)?;
                let focal = number(a[2])?;
                if !focal.is_finite() || focal == 0. {
                    return Err(Invalid);
                }
                let at = |t: f64| f.o + f.x * (focal * t * t) + f.y * (2. * focal * t);
                let t0 = f.local(p).1 / (2. * focal);
                let t1 = f.local(q).1 / (2. * focal);
                if (at(t0) - p).norm() > tol || (at(t1) - q).norm() > tol || (t1 - t0).abs() < 1e-12
                {
                    return Err(Invalid);
                }
                let mut stack = vec![(t0, t1, p, q, 0u8)];
                while let Some((l, r, x, y, depth)) = stack.pop() {
                    if depth > 14 || out.len() > 1024 {
                        return Err(Limit);
                    }
                    let m = (l + r) * 0.5;
                    let z = at(m);
                    if (z - (x + y) * 0.5).norm() > tol * 0.45 {
                        stack.push((m, r, z, y, depth + 1));
                        stack.push((l, m, x, z, depth + 1));
                    } else if (x - p).norm() > 1e-12 {
                        out.push(x);
                    }
                }
            }
            _ => return Err(Unsupported),
        }
        out.push(q);
        Ok(out)
    }
}

pub enum Form {
    Plane,
    Cylinder(f64),
    Cone(f64, f64),
    Torus(f64, f64),
}
pub struct Surface {
    pub f: Frame,
    pub form: Form,
}
impl Surface {
    pub fn normal(&self, p: V, tol: f64) -> Result<V> {
        let v = self.f.local(p);
        let radial = self.f.radial(v.angle());
        let (n, err) = match self.form {
            Form::Plane => (self.f.z, v.2),
            Form::Cylinder(r) => (radial, v.radius() - r),
            Form::Cone(r, t) => ((radial - self.f.z * t).unit()?, v.radius() - r - v.2 * t),
            Form::Torus(r, s) => {
                let w = p - self.f.o - radial * r;
                (w.unit()?, w.norm() - s)
            }
        };
        if err.abs() > tol {
            return Err(Invalid);
        }
        Ok(n)
    }
}
