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
    pub fn curve(&self, k: Id) -> Result<(Id, bool)> {
        match self.kind(k)? {
            name @ ("SURFACE_CURVE" | "SEAM_CURVE") => {
                let a = self.args(k, name, 4)?;
                Ok((id(a[1])?, name == "SEAM_CURVE"))
            }
            _ => Ok((k, false)),
        }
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
                if (at(t0) - p).norm() > tol || (at(t1) - q).norm() > tol {
                    return Err(Invalid);
                }
                let n = ((t1 - t0).abs() / 0.04).ceil().max(4.) as usize;
                if n > 1024 {
                    return Err(Limit);
                }
                for i in 0..n {
                    let t = t0 + (t1 - t0) * (i as f64) / (n as f64);
                    let dt = (t1 - t0) / n as f64;
                    if (at(t + dt * 0.5) - (at(t) + at(t + dt)) * 0.5).norm() > tol {
                        return Err(Limit);
                    }
                    if i > 0 {
                        out.push(at(t))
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
