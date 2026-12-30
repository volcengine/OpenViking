//! Clamped polynomial and rational B-splines. Both parameter domains are
//! normalised to [0,1] so the inverse solver is independent of export units.
use crate::{geometry::V, part21::*, Error::*, Result};

type Basis = (usize, [f64; 6]);
struct Axis {
    degree: usize,
    knots: Vec<f64>,
}
fn numbers(s: &str) -> Result<Vec<f64>> {
    list(s)?.into_iter().map(number).collect()
}

impl Axis {
    fn new(degree: &str, mult: &str, values: &str, n: usize) -> Result<Self> {
        let degree = degree.parse::<usize>().map_err(|_| Invalid)?;
        let mult = list(mult)?;
        let values = numbers(values)?;
        if !(1..=5).contains(&degree)
            || n <= degree
            || mult.len() != values.len()
            || values.len() < 2
            || n > 2048
        {
            return Err(Unsupported);
        }
        let mut knots = vec![];
        let start = values[0];
        let span = values[values.len() - 1] - start;
        for (i, m) in mult.iter().enumerate() {
            let count = m.parse::<usize>().map_err(|_| Invalid)?;
            if (i > 0 && values[i] <= values[i - 1])
                || count == 0
                || count > degree + 1
                || knots.len() + count > n + degree + 1
            {
                return Err(Invalid);
            }
            if (i == 0 || i == mult.len() - 1) != (count == degree + 1) {
                return Err(Unsupported);
            }
            knots.extend(std::iter::repeat_n((values[i] - start) / span, count));
        }
        if knots.len() != n + degree + 1 || span <= 0. {
            return Err(Invalid);
        }
        Ok(Self { degree, knots })
    }
    fn basis(&self, t: f64) -> Basis {
        let p = self.degree;
        let k = &self.knots;
        let t = t.clamp(0., 1.);
        let span = (k.partition_point(|&v| v <= t).saturating_sub(1)).clamp(p, k.len() - p - 2);
        let mut b = [0.; 6];
        b[0] = 1.;
        for j in 1..=p {
            let mut last = 0.;
            for r in 0..j {
                let right = k[span + r + 1] - t;
                let left = t - k[span + 1 + r - j];
                let w = b[r] / (left + right);
                b[r] = last + right * w;
                last = left * w;
            }
            b[j] = last;
        }
        (span - p, b)
    }
}

fn component<'a>(raw: &'a str, name: &str, n: usize) -> Result<Vec<&'a str>> {
    let (_, tail) = raw.split_once(name).ok_or(Unsupported)?;
    let mut depth = 0;
    for (i, c) in tail.bytes().enumerate() {
        if c == b'(' {
            depth += 1
        }
        if c == b')' {
            depth -= 1
        }
        if depth == 0 {
            let parts = list(&tail[..=i])?;
            if parts.len() != n {
                return Err(Invalid);
            }
            return Ok(parts);
        }
    }
    Err(Invalid)
}
type Control = (V, f64);
fn controls(file: &File, ids: Vec<Id>, weights: Option<Vec<f64>>) -> Result<Vec<Control>> {
    let weights = weights.unwrap_or_else(|| vec![1.; ids.len()]);
    if ids.len() != weights.len() {
        return Err(Invalid);
    }
    ids.into_iter()
        .zip(weights)
        .map(|(i, w)| {
            if w <= 0. {
                return Err(Unsupported);
            }
            Ok((file.vector(i, "CARTESIAN_POINT")? * w, w))
        })
        .collect()
}

pub fn sample(f: &File, k: Id, p: V, q: V, same: bool, tol: f64) -> Result<Vec<V>> {
    let (a, b, weights) = if f.kind(k)?.is_empty() {
        let raw = f.raw(k)?;
        (
            component(raw, "B_SPLINE_CURVE", 5)?,
            component(raw, "B_SPLINE_CURVE_WITH_KNOTS", 3)?,
            Some(numbers(component(raw, "RATIONAL_B_SPLINE_CURVE", 1)?[0])?),
        )
    } else {
        let a = f.args(k, "B_SPLINE_CURVE_WITH_KNOTS", 9)?;
        (a[1..6].to_vec(), a[6..].to_vec(), None)
    };
    if flag(a[3])? || flag(a[4])? {
        return Err(Unsupported);
    }
    let ids = refs(a[1])?;
    let axis = Axis::new(a[0], b[0], b[1], ids.len())?;
    let c = controls(f, ids, weights)?;
    let eval = |t: f64| {
        let (i, b) = axis.basis(t);
        let (mut v, mut w) = (V::default(), 0.);
        for j in 0..=axis.degree {
            v = v + c[i + j].0 * b[j];
            w += c[i + j].1 * b[j]
        }
        v * (1. / w)
    };
    let mut points = vec![eval(0.)];
    for pair in axis.knots.windows(2) {
        if pair[0] == pair[1] {
            continue;
        }
        let mut stack = vec![(pair[0], pair[1], eval(pair[0]), eval(pair[1]), 0)];
        while let Some((l, r, x, y, depth)) = stack.pop() {
            if depth > 14 || points.len() > 4096 {
                return Err(Limit);
            }
            if [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]
                .iter()
                .any(|&t| (eval(l + (r - l) * t) - (x * (1. - t) + y * t)).norm() > tol * 0.45)
            {
                let m = (l + r) * 0.5;
                let z = eval(m);
                stack.push((m, r, z, y, depth + 1));
                stack.push((l, m, x, z, depth + 1))
            } else {
                points.push(y)
            }
        }
    }
    if !same {
        points.reverse()
    }
    let last = points.len() - 1;
    if (points[0] - p).norm() > tol || (points[last] - q).norm() > tol {
        return Err(Unsupported);
    }
    points[0] = p;
    points[last] = q;
    Ok(points)
}

pub struct Spline {
    u: Axis,
    v: Axis,
    rows: Vec<Vec<Control>>,
    seeds: Vec<(V, f64, f64)>,
}

impl Spline {
    pub fn read(file: &File, k: Id) -> Result<Self> {
        let (a, b, weights) = if file.kind(k)?.is_empty() {
            let raw = file.raw(k)?;
            (
                component(raw, "B_SPLINE_SURFACE", 7)?,
                component(raw, "B_SPLINE_SURFACE_WITH_KNOTS", 5)?,
                Some(list(component(raw, "RATIONAL_B_SPLINE_SURFACE", 1)?[0])?),
            )
        } else {
            let a = file.args(k, "B_SPLINE_SURFACE_WITH_KNOTS", 13)?;
            (a[1..8].to_vec(), a[8..].to_vec(), None)
        };
        if flag(a[4])? || flag(a[5])? || flag(a[6])? {
            return Err(Unsupported);
        }
        let ids = list(a[2])?;
        if weights.as_ref().is_some_and(|w| w.len() != ids.len()) {
            return Err(Invalid);
        }
        let mut rows = vec![];
        for (i, r) in ids.into_iter().enumerate() {
            let weights = weights.as_ref().map(|w| numbers(w[i])).transpose()?;
            rows.push(controls(file, refs(r)?, weights)?)
        }
        let n = rows.len();
        let m = rows.first().ok_or(Invalid)?.len();
        if n * m > 4096 || rows.iter().any(|r| r.len() != m) {
            return Err(Unsupported);
        }
        let mut s = Self {
            u: Axis::new(a[0], b[0], b[2], n)?,
            v: Axis::new(a[1], b[1], b[3], m)?,
            rows,
            seeds: vec![],
        };
        let (n, m) = if n > m {
            ((n * 3).clamp(6, 224), m.clamp(5, 16))
        } else {
            (n.clamp(5, 16), (m * 3).clamp(6, 224))
        };
        for i in 0..=n {
            for j in 0..=m {
                let (u, v) = (i as f64 / n as f64, j as f64 / m as f64);
                s.seeds.push((s.at(u, v), u, v));
            }
        }
        Ok(s)
    }
    pub fn along_v(&self) -> bool {
        self.rows[0].len() > self.rows.len()
    }
    pub fn at(&self, u: f64, v: f64) -> V {
        self.evaluate(&self.u.basis(u), &self.v.basis(v))
    }
    fn evaluate(&self, &(i, ref a): &Basis, &(j, ref b): &Basis) -> V {
        let (mut p, mut w) = (V::default(), 0.);
        for (row, &au) in self.rows[i..=i + self.u.degree].iter().zip(a) {
            for (&(x, k), &bv) in row[j..=j + self.v.degree].iter().zip(b) {
                let f = au * bv;
                p = p + x * f;
                w += k * f
            }
        }
        p * (1. / w)
    }
    pub fn tangent(&self, u: f64, v: f64) -> (V, V) {
        self.derivatives(u, v, &self.u.basis(u), &self.v.basis(v))
    }
    // Each finite difference and axis-aligned search keeps one basis fixed.
    fn derivatives(&self, u: f64, v: f64, a: &Basis, b: &Basis) -> (V, V) {
        let h = 1e-6;
        let diff = |t: f64| 1. / ((t + h).min(1.) - (t - h).max(0.));
        (
            (self.evaluate(&self.u.basis(u + h), b) - self.evaluate(&self.u.basis(u - h), b))
                * diff(u),
            (self.evaluate(a, &self.v.basis(v + h)) - self.evaluate(a, &self.v.basis(v - h)))
                * diff(v),
        )
    }
    pub fn project(&self, p: V, tol: f64) -> Result<(f64, f64)> {
        let dist = |x: V| (x - p).dot(x - p);
        let (_, mut u, mut v) = self
            .seeds
            .iter()
            .map(|&(q, u, v)| (dist(q), u, v))
            .min_by(|a, b| a.0.total_cmp(&b.0))
            .ok_or(Invalid)?;
        (u, v) = self.closest(p, u, v);
        let mut best = dist(self.at(u, v));
        if best > tol * tol {
            // Thin swept sections can have several local minima. Try
            // additional seed stations before rejecting the entire face.
            let mut seeds: Vec<_> = self
                .seeds
                .iter()
                .map(|&(q, a, b)| (dist(q), a, b))
                .collect();
            seeds.sort_by(|a, b| a.0.total_cmp(&b.0));
            for &(_, a, b) in seeds.iter().take(24) {
                let next = self.closest(p, a, b);
                let d = dist(self.at(next.0, next.1));
                if d < best {
                    best = d;
                    (u, v) = next
                }
                if best < 1e-14 {
                    break;
                }
            }
        }
        if best > tol * tol {
            return Err(Incomplete);
        }
        fn snap(x: f64) -> f64 {
            if x < 1e-9 {
                0.
            } else if x > 1. - 1e-9 {
                1.
            } else {
                x
            }
        }
        Ok((snap(u), snap(v)))
    }
    fn closest(&self, p: V, u: f64, v: f64) -> (f64, f64) {
        let (u, v, _) = self.solve(p, u, v, 24, 1e-9);
        (u, v)
    }
    pub fn chord_within(&self, p: V, u: f64, v: f64, tol: f64) -> bool {
        // The residual only decreases. Once the current point satisfies the
        // chord test, additional line searches cannot change the decision.
        let (_, _, distance) = self.solve(p, u, v, 3, tol);
        distance < tol
    }
    fn solve(&self, p: V, mut u: f64, mut v: f64, steps: usize, tol: f64) -> (f64, f64, f64) {
        let mut r = p - self.at(u, v);
        for _ in 0..steps {
            if r.norm() < tol {
                break;
            }
            let (bu, bv) = (self.u.basis(u), self.v.basis(v));
            let (x, y) = self.derivatives(u, v, &bu, &bv);
            let (a, b, c) = (x.dot(x), x.dot(y), y.dot(y));
            let det = a * c - b * b;
            if det <= 1e-24 {
                break;
            }
            let du = (c * x.dot(r) - b * y.dot(r)) / det;
            let dv = (a * y.dot(r) - b * x.dot(r)) / det;
            let mut old = r.dot(r);
            let mut best = (u, v, r);
            for (dx, dy) in [(du, dv), (x.dot(r) / a, 0.), (0., y.dot(r) / c)] {
                let mut step = 1.;
                for _ in 0..8 {
                    let (s, t) = ((u + step * dx).clamp(0., 1.), (v + step * dy).clamp(0., 1.));
                    if s == u && t == v {
                        break;
                    }
                    let residual = p - if s == u {
                        self.evaluate(&bu, &self.v.basis(t))
                    } else if t == v {
                        self.evaluate(&self.u.basis(s), &bv)
                    } else {
                        self.at(s, t)
                    };
                    let d = residual.dot(residual);
                    if d < old {
                        old = d;
                        best = (s, t, residual);
                        break;
                    }
                    step *= 0.5;
                }
                if old < r.dot(r) * 0.99 {
                    break;
                }
            }
            if old >= r.dot(r) * (1. - 1e-9) || (u - best.0).abs() + (v - best.1).abs() < 1e-11 {
                break;
            }
            (u, v, r) = best;
        }
        (u, v, r.norm())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reused_bases_match_independent_samples_across_knots_and_boundaries() {
        let s = Spline {
            u: Axis {
                degree: 1,
                knots: vec![0., 0., 0.35, 1., 1.],
            },
            v: Axis {
                degree: 2,
                knots: vec![0., 0., 0., 1., 1., 1.],
            },
            rows: (0..3)
                .map(|i| {
                    (0..3)
                        .map(|j| {
                            let weight = 1. + (i + j) as f64;
                            (V(i as f64, j as f64, (i * j) as f64) * weight, weight)
                        })
                        .collect()
                })
                .collect(),
            seeds: vec![],
        };
        let h = 1e-6;
        for (u, v) in [(0., 1.), (0.35, 0.8), (0.9, 0.2), (1., 0.)] {
            let (x, y) = s.tangent(u, v);
            let scale = |t: f64| 1. / ((t + h).min(1.) - (t - h).max(0.));
            assert_eq!(
                (x - (s.at(u + h, v) - s.at(u - h, v)) * scale(u)).norm(),
                0.
            );
            assert_eq!(
                (y - (s.at(u, v + h) - s.at(u, v - h)) * scale(v)).norm(),
                0.
            );
        }
    }

    #[test]
    fn chord_shortcut_matches_the_full_three_step_projection() {
        let axis = || Axis {
            degree: 2,
            knots: vec![0., 0., 0., 1., 1., 1.],
        };
        let mut rows = Vec::new();
        for i in 0..3 {
            let mut row = Vec::new();
            for j in 0..3 {
                let z = if i == 1 && j == 1 { 1. } else { 0. };
                row.push((V(i as f64, j as f64, z), 1.));
            }
            rows.push(row);
        }
        let s = Spline {
            u: axis(),
            v: axis(),
            rows,
            seeds: vec![],
        };
        let mut accepted = 0;
        for (u, v) in [(0., 0.), (0.12, 0.82), (0.5, 0.5), (1., 1.)] {
            for offset in [-0.05, -0.025, 0., 0.015, 0.025, 0.07] {
                let point = s.at(u, v) + V(0., 0., offset);
                let (a, b, _) = s.solve(point, 0.5, 0.5, 3, 1e-9);
                let ok = s.chord_within(point, 0.5, 0.5, 0.025);
                assert_eq!(ok, (point - s.at(a, b)).norm() < 0.025);
                accepted += usize::from(ok);
            }
        }
        assert!((1..24).contains(&accepted));
    }
}
