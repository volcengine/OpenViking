//! A seam is an artificial cut on a closed band, not a trim to connect
//! across the solid. Validate both p-curves and the meridian before
//! discarding the cut. Only single-span, clamped Bezier splines are accepted.
use crate::{geometry::*, part21::*, Error::*, Result};
use std::f64::consts::PI;

fn component<'a>(s: &'a str, name: &str) -> Result<Vec<&'a str>> {
    let start = s.split_once(name).ok_or(Unsupported)?.1;
    let mut depth = 0;
    for (i, c) in start.bytes().enumerate() {
        if c == b'(' {
            depth += 1;
        }
        if c == b')' {
            depth -= 1;
            if depth == 0 {
                return list(&start[..=i]);
            }
        }
    }
    Err(Invalid)
}
impl File {
    fn bezier(&self, curve: Id) -> Result<Vec<(V, f64)>> {
        let body = self.raw(curve)?;
        if body.len() > 4096 {
            return Err(Limit);
        }
        let (degree, points, knots, weights) = match self.kind(curve)? {
            "B_SPLINE_CURVE_WITH_KNOTS" => {
                let a = self.args(curve, "B_SPLINE_CURVE_WITH_KNOTS", 9)?;
                (a[1], a[2], a[6], None)
            }
            "" => {
                let a = component(body, "B_SPLINE_CURVE")?;
                let knots = component(body, "B_SPLINE_CURVE_WITH_KNOTS")?;
                let w = component(body, "RATIONAL_B_SPLINE_CURVE")?;
                if a.len() != 5 || knots.len() != 3 || w.len() != 1 {
                    return Err(Unsupported);
                }
                (a[0], a[1], knots[0], Some(list(w[0])?))
            }
            _ => return Err(Unsupported),
        };
        let n = degree.parse::<usize>().map_err(|_| Invalid)?;
        let ids = refs(points)?;
        if !(1..=16).contains(&n)
            || ids.len() != n + 1
            || weights.as_ref().is_some_and(|w| w.len() != n + 1)
        {
            return Err(Unsupported);
        }
        let m = list(knots)?;
        if m.len() != 2 || m.iter().any(|v| v.parse::<usize>() != Ok(n + 1)) {
            return Err(Unsupported);
        }
        ids.iter()
            .enumerate()
            .map(|(i, id)| {
                let w = match &weights {
                    Some(a) => number(a[i])?,
                    None => 1.,
                };
                if w <= 0. {
                    return Err(Invalid);
                }
                Ok((self.vector(*id, "CARTESIAN_POINT")? * w, w))
            })
            .collect()
    }
    pub fn validate_seam(
        &self,
        wrapper: Id,
        surface: Id,
        p: V,
        q: V,
        scale: f64,
        angle: f64,
    ) -> Result<()> {
        let a = self.args(wrapper, "SEAM_CURVE", 4)?;
        let c = id(a[1])?;
        let entries = refs(a[2])?;
        if entries.len() != 2 || entries[0] == entries[1] {
            return Err(Invalid);
        }
        let mut lines = Vec::new();
        for e in entries {
            let pc = self.args(e, "PCURVE", 3)?;
            if id(pc[1])? != surface {
                return Err(Invalid);
            }
            let rep = self.args(id(pc[2])?, "DEFINITIONAL_REPRESENTATION", 3)?;
            let curves = refs(rep[1])?;
            if curves.len() != 1 {
                return Err(Unsupported);
            }
            let pair = |key, kind| {
                let coords = list(self.args(key, kind, 2)?[1])?;
                if coords.len() != 2 {
                    return Err(Invalid);
                }
                Ok((number(coords[0])?, number(coords[1])?))
            };
            let line = self.args(curves[0], "LINE", 3)?;
            let vector = self.args(id(line[2])?, "VECTOR", 3)?;
            let (u, v) = pair(id(line[1])?, "CARTESIAN_POINT")?;
            let (du, dv) = pair(id(vector[1])?, "DIRECTION")?;
            if dv.abs() < 1e-10 || number(vector[2])? <= 0.0 {
                return Err(Unsupported);
            }
            // Compare both images at the same axial coordinate, even if
            // the parameter origins on the two sides of the seam differ.
            let slope = du / dv;
            lines.push((u - slope * v, slope));
        }
        if (lines[0].1 - lines[1].1).abs() > 1e-8
            || ((lines[0].0 - lines[1].0).abs() - 2. * PI).abs() > 1e-7
        {
            return Err(Invalid);
        }
        let s = self.surface_in(surface, angle)?;
        if self.kind(c)? == "LINE" {
            if matches!(s.form, Form::Torus(..)) {
                return Err(Unsupported);
            }
            self.sample(c, p, q, true, scale)?;
            s.normal((p + q) * 0.5, 0.025 / scale)?;
            return Ok(());
        }
        let control = self.bezier(c)?;
        let mut prev = None;
        let mut span = 0.;
        for i in 0..=32 {
            let t = i as f64 / 32.;
            let mut levels = control.clone();
            for n in (1..levels.len()).rev() {
                for j in 0..n {
                    let (a, w) = levels[j];
                    let (b, v) = levels[j + 1];
                    levels[j] = (a * (1. - t) + b * t, w * (1. - t) + v * t);
                }
            }
            let point = levels[0].0 * (1. / levels[0].1);
            if (i == 0 && (point - p).norm() > 0.025 / scale)
                || (i == 32 && (point - q).norm() > 0.025 / scale)
            {
                return Err(Invalid);
            }
            s.normal(point, 0.025 / scale)?;
            if let Form::Torus(r, _) = s.form {
                let v = s.f.local(point);
                let a = v.2.atan2(v.radius() - r);
                if let Some(last) = prev {
                    let diff: f64 = a - last;
                    span += diff.sin().atan2(diff.cos()).abs();
                }
                prev = Some(a);
            }
        }
        if span > PI / 2. + 1e-5 {
            return Err(Unsupported);
        }
        Ok(())
    }
}
