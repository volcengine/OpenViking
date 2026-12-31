//! Polynomial and rational B-splines (clamped, unclamped/periodic, Bezier,
//! uniform and quasi-uniform). Parameter domains are normalised to [0,1] over
//! [knots[p], knots[n]] so the inverse solver is independent of export units.
use crate::{geometry::V, part21::*, Error::*, Result};

const MAX_DEGREE: usize = 16;
type Basis = (usize, [f64; MAX_DEGREE + 1]);
struct Axis {
    degree: usize,
    knots: Vec<f64>,
    raw_start: f64,
    raw_end: f64,
}
fn numbers(s: &str) -> Result<Vec<f64>> {
    list(s)?.into_iter().map(number).collect()
}

impl Axis {
    fn from_knots(degree: usize, mult: &[usize], values: &[f64], n: usize) -> Result<Self> {
        if !(1..=MAX_DEGREE).contains(&degree)
            || n <= degree
            || mult.len() != values.len()
            || values.len() < 2
            || n > 2048
        {
            return Err(Unsupported);
        }
        let mut raw = vec![];
        for (i, &count) in mult.iter().enumerate() {
            if (i > 0 && values[i] <= values[i - 1])
                || count == 0
                || count > degree + 1
                || raw.len() + count > n + degree + 1
            {
                return Err(Invalid);
            }
            raw.extend(std::iter::repeat_n(values[i], count));
        }
        if raw.len() != n + degree + 1 {
            return Err(Invalid);
        }
        let start = raw[degree];
        let end = raw[n];
        let span = end - start;
        if span <= 0. || !span.is_finite() {
            return Err(Invalid);
        }
        let knots = raw.into_iter().map(|v| (v - start) / span).collect();
        Ok(Self {
            degree,
            knots,
            raw_start: start,
            raw_end: end,
        })
    }
    fn new(degree: &str, mult: &str, values: &str, n: usize) -> Result<Self> {
        let degree = degree.parse::<usize>().map_err(|_| Invalid)?;
        let mult = list(mult)?
            .into_iter()
            .map(|m| m.parse::<usize>().map_err(|_| Invalid))
            .collect::<Result<Vec<_>>>()?;
        let values = numbers(values)?;
        Self::from_knots(degree, &mult, &values, n)
    }
    fn quasi_uniform(degree: usize, n: usize) -> Result<Self> {
        if !(1..=MAX_DEGREE).contains(&degree) || n <= degree || n > 2048 {
            return Err(Unsupported);
        }
        // ISO 10303-42 quasi_uniform_knots: distinct knot values 0, 1, ..., n - degree.
        let spans = n - degree;
        let mut mult = vec![degree + 1];
        let mut values = vec![0.];
        for i in 1..spans {
            mult.push(1);
            values.push(i as f64);
        }
        mult.push(degree + 1);
        values.push(spans as f64);
        Self::from_knots(degree, &mult, &values, n)
    }
    fn uniform(degree: usize, n: usize) -> Result<Self> {
        if !(1..=MAX_DEGREE).contains(&degree) || n <= degree || n > 2048 {
            return Err(Unsupported);
        }
        // ISO 10303-42 §4.4.49: uniform knot sequence starts at -degree so the
        // active domain [knots[degree], knots[n]] is [0, n - degree].
        let total = n + degree + 1;
        let mult = vec![1; total];
        let values: Vec<f64> = (0..total)
            .map(|i| (i as isize - degree as isize) as f64)
            .collect();
        Self::from_knots(degree, &mult, &values, n)
    }
    fn bezier(degree: usize, n: usize) -> Result<Self> {
        if n != degree + 1 {
            return Err(Unsupported);
        }
        Self::from_knots(degree, &[degree + 1, degree + 1], &[0., 1.], n)
    }
    fn raw_to_unit(&self, raw_t: f64) -> Result<f64> {
        if !raw_t.is_finite() {
            return Err(Invalid);
        }
        let span = self.raw_end - self.raw_start;
        let tol = 1e-6 * span.max(1.);
        if raw_t < self.raw_start - tol || raw_t > self.raw_end + tol {
            return Err(Invalid);
        }
        Ok(((raw_t - self.raw_start) / span).clamp(0., 1.))
    }
    fn domain_knots(&self) -> &[f64] {
        let n = self.knots.len() - self.degree - 1;
        &self.knots[self.degree..=n]
    }
    fn basis(&self, t: f64) -> Basis {
        let p = self.degree;
        let k = &self.knots;
        let n = k.len() - p - 1;
        let t = t.clamp(0., 1.);
        let span = if t >= 1. {
            (k[p..=n].partition_point(|&v| v < 1.) + p)
                .saturating_sub(1)
                .clamp(p, n - 1)
        } else {
            (k[p..=n].partition_point(|&v| v <= t) + p)
                .saturating_sub(1)
                .clamp(p, n - 1)
        };
        let mut b = [0.; MAX_DEGREE + 1];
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
    let bytes = raw.as_bytes();
    let needle = name.as_bytes();
    let mut pos = 0;
    let tail = loop {
        let rel = raw[pos..].find(name).ok_or(Unsupported)?;
        let idx = pos + rel;
        let before_ok =
            idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric() && bytes[idx - 1] != b'_';
        let after = idx + needle.len();
        let after_ok = bytes.get(after) == Some(&b'(');
        if before_ok && after_ok {
            break &raw[after..];
        }
        pos = idx + 1;
    };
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

pub struct Curve {
    axis: Axis,
    controls: Vec<Control>,
    pub closed: bool,
}

impl Curve {
    pub fn read(f: &File, k: Id) -> Result<Self> {
        let kind = f.kind(k)?;
        let (a, knots_spec, weights) = if kind.is_empty() {
            let raw = f.raw(k)?;
            let base = component(raw, "B_SPLINE_CURVE", 5)?;
            let w = if raw.contains("RATIONAL_B_SPLINE_CURVE(") {
                Some(numbers(component(raw, "RATIONAL_B_SPLINE_CURVE", 1)?[0])?)
            } else {
                None
            };
            let ks = if raw.contains("B_SPLINE_CURVE_WITH_KNOTS(") {
                Some(component(raw, "B_SPLINE_CURVE_WITH_KNOTS", 3)?)
            } else {
                None
            };
            (base, ks, w)
        } else if kind == "B_SPLINE_CURVE_WITH_KNOTS" {
            let a = f.args(k, "B_SPLINE_CURVE_WITH_KNOTS", 9)?;
            (a[1..6].to_vec(), Some(a[6..].to_vec()), None)
        } else if matches!(
            kind,
            "QUASI_UNIFORM_CURVE" | "UNIFORM_CURVE" | "BEZIER_CURVE"
        ) {
            let a = f.args(k, kind, 6)?;
            (a[1..6].to_vec(), None, None)
        } else {
            return Err(Unsupported);
        };
        if logical(a[4])? == Some(true) {
            return Err(Unsupported);
        }
        let closed_flag = logical(a[3])?;
        let ids = refs(a[1])?;
        let degree = a[0].parse::<usize>().map_err(|_| Invalid)?;
        let axis = if let Some(b) = knots_spec {
            Axis::new(a[0], b[0], b[1], ids.len())?
        } else {
            let raw = f.raw(k)?;
            if kind == "QUASI_UNIFORM_CURVE" || raw.contains("QUASI_UNIFORM_CURVE()") {
                Axis::quasi_uniform(degree, ids.len())?
            } else if kind == "BEZIER_CURVE" || raw.contains("BEZIER_CURVE()") {
                Axis::bezier(degree, ids.len())?
            } else if kind == "UNIFORM_CURVE" || raw.contains("UNIFORM_CURVE()") {
                Axis::uniform(degree, ids.len())?
            } else {
                return Err(Unsupported);
            }
        };
        let controls = controls(f, ids, weights)?;
        let mut curve = Self {
            axis,
            controls,
            closed: false,
        };
        if closed_flag == Some(true) && (curve.at(0.) - curve.at(1.)).norm() < 1e-5 {
            curve.closed = true;
        }
        Ok(curve)
    }
    pub fn domain_knots(&self) -> &[f64] {
        self.axis.domain_knots()
    }
    pub fn raw_to_unit(&self, raw_t: f64) -> Result<f64> {
        self.axis.raw_to_unit(raw_t)
    }
    pub fn raw_to_unit_unbounded(&self, raw_t: f64) -> Result<f64> {
        if !raw_t.is_finite() {
            return Err(Invalid);
        }
        let span = self.axis.raw_end - self.axis.raw_start;
        Ok((raw_t - self.axis.raw_start) / span)
    }
    pub fn raw_span(&self) -> f64 {
        self.axis.raw_end - self.axis.raw_start
    }
    /// Sample directly over an internal parameter interval `[t0, t1]` (supports
    /// reverse direction `t1 < t0`, seam-crossing intervals and full periodic wraps
    /// when `self.closed` is true).
    pub fn sample_param_range(&self, t0: f64, t1: f64, tol: f64) -> Result<Vec<V>> {
        if (t1 - t0).abs() < 1e-12 {
            return Err(Invalid);
        }
        let reverse = t1 < t0;
        let (a, b) = if reverse { (t1, t0) } else { (t0, t1) };
        let mut spans = vec![a];
        if self.closed {
            // Seed uniform pieces AND periodic copies of domain_knots so closed curves
            // never miss smooth mid-chords, sharp C^0 corners, or narrow local features.
            let n = ((b - a) * 8.).ceil().max(4.) as usize;
            for i in 1..n {
                spans.push(a + (b - a) * (i as f64 / n as f64));
            }
            let k_lo = a.floor() as i64;
            let k_hi = b.ceil() as i64;
            for k in k_lo..=k_hi {
                for &kv in self.axis.domain_knots() {
                    let t = k as f64 + kv;
                    if t > a + 1e-12 && t < b - 1e-12 {
                        spans.push(t);
                    }
                }
            }
            spans.sort_by(f64::total_cmp);
            spans.dedup_by(|x, y| (*x - *y).abs() <= 1e-12);
        } else {
            for &kv in self.axis.domain_knots() {
                if kv > a + 1e-12 && kv < b - 1e-12 {
                    spans.push(kv);
                }
            }
        }
        spans.push(b);
        let mut points = vec![self.at(a)];
        for pair in spans.windows(2) {
            if pair[0] == pair[1] {
                continue;
            }
            let mut stack = vec![(pair[0], pair[1], self.at(pair[0]), self.at(pair[1]), 0u8)];
            while let Some((l, r, x, y, depth)) = stack.pop() {
                if depth > 14 || points.len() > 4096 {
                    return Err(Limit);
                }
                if [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]
                    .iter()
                    .any(|&t| {
                        (self.at(l + (r - l) * t) - (x * (1. - t) + y * t)).norm() > tol * 0.45
                    })
                {
                    let m = (l + r) * 0.5;
                    let z = self.at(m);
                    stack.push((m, r, z, y, depth + 1));
                    stack.push((l, m, x, z, depth + 1));
                } else {
                    points.push(y);
                }
            }
        }
        if reverse {
            points.reverse();
        }
        Ok(points)
    }
    fn wrap_t(&self, t: f64) -> f64 {
        if self.closed {
            t.rem_euclid(1.)
        } else {
            t.clamp(0., 1.)
        }
    }
    pub fn at(&self, t: f64) -> V {
        let t = self.wrap_t(t);
        let (i, b) = self.axis.basis(t);
        let (mut v, mut w) = (V::default(), 0.);
        for j in 0..=self.axis.degree {
            v = v + self.controls[i + j].0 * b[j];
            w += self.controls[i + j].1 * b[j];
        }
        v * (1. / w)
    }
    pub fn tangent(&self, t: f64) -> V {
        let h = 1e-6;
        if self.closed {
            (self.at(t + h) - self.at(t - h)) * (0.5 / h)
        } else {
            let a = (t - h).max(0.);
            let b = (t + h).min(1.);
            (self.at(b) - self.at(a)) * (1. / (b - a))
        }
    }
    pub fn project(&self, p: V, tol: f64) -> Option<f64> {
        let mut best = (f64::INFINITY, 0.);
        let knots = self.axis.domain_knots();
        let mut samples = Vec::new();
        for pair in knots.windows(2) {
            if pair[0] == pair[1] {
                continue;
            }
            for s in 0..=8 {
                let t = pair[0] + (pair[1] - pair[0]) * (s as f64 / 8.);
                samples.push(((self.at(t) - p).dot(self.at(t) - p), t));
            }
        }
        samples.sort_by(|a, b| a.0.total_cmp(&b.0));
        for &(_, mut t) in samples.iter().take(6) {
            for _ in 0..20 {
                let r = self.at(t) - p;
                let d = self.tangent(t);
                let dd = d.dot(d);
                if dd < 1e-24 {
                    break;
                }
                let step = r.dot(d) / dd;
                let nt = (t - step).clamp(0., 1.);
                if (nt - t).abs() < 1e-12 {
                    t = nt;
                    break;
                }
                t = nt;
            }
            let d2 = (self.at(t) - p).dot(self.at(t) - p);
            if d2 < best.0 {
                best = (d2, t);
            }
            if best.0 < 1e-16 {
                break;
            }
        }
        (best.0 <= tol * tol).then_some(best.1)
    }
}

pub fn sample(f: &File, k: Id, p: V, q: V, same: bool, tol: f64) -> Result<Vec<V>> {
    let curve = Curve::read(f, k)?;
    let (p_start, p_end) = if same { (p, q) } else { (q, p) };
    let full_match = (curve.at(0.) - p_start).norm() <= tol && (curve.at(1.) - p_end).norm() <= tol;
    let (t0, t1) = if full_match {
        (0., 1.)
    } else {
        let a = if (curve.at(0.) - p_start).norm() <= tol {
            0.
        } else {
            curve.project(p_start, tol).ok_or(Unsupported)?
        };
        let b = if (curve.at(1.) - p_end).norm() <= tol {
            1.
        } else {
            curve.project(p_end, tol).ok_or(Unsupported)?
        };
        if b <= a + 1e-12 {
            return Err(Unsupported);
        }
        (a, b)
    };
    let mut spans = vec![t0];
    for &kv in curve.axis.domain_knots() {
        if kv > t0 + 1e-12 && kv < t1 - 1e-12 {
            spans.push(kv);
        }
    }
    spans.push(t1);
    let mut points = vec![curve.at(t0)];
    for pair in spans.windows(2) {
        if pair[0] == pair[1] {
            continue;
        }
        let mut stack = vec![(pair[0], pair[1], curve.at(pair[0]), curve.at(pair[1]), 0)];
        while let Some((l, r, x, y, depth)) = stack.pop() {
            if depth > 14 || points.len() > 4096 {
                return Err(Limit);
            }
            if [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]
                .iter()
                .any(|&t| (curve.at(l + (r - l) * t) - (x * (1. - t) + y * t)).norm() > tol * 0.45)
            {
                let m = (l + r) * 0.5;
                let z = curve.at(m);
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
    pub u_closed: bool,
    pub v_closed: bool,
    pub u0_collapsed: bool,
    pub u1_collapsed: bool,
    pub v0_collapsed: bool,
    pub v1_collapsed: bool,
}

impl Spline {
    pub fn read(file: &File, k: Id) -> Result<Self> {
        let kind = file.kind(k)?;
        let (a, knots_spec, weights) = if kind.is_empty() {
            let raw = file.raw(k)?;
            let base = component(raw, "B_SPLINE_SURFACE", 7)?;
            let w = if raw.contains("RATIONAL_B_SPLINE_SURFACE(") {
                Some(list(component(raw, "RATIONAL_B_SPLINE_SURFACE", 1)?[0])?)
            } else {
                None
            };
            let ks = if raw.contains("B_SPLINE_SURFACE_WITH_KNOTS(") {
                Some(component(raw, "B_SPLINE_SURFACE_WITH_KNOTS", 5)?)
            } else {
                None
            };
            (base, ks, w)
        } else if kind == "B_SPLINE_SURFACE_WITH_KNOTS" {
            let a = file.args(k, "B_SPLINE_SURFACE_WITH_KNOTS", 13)?;
            (a[1..8].to_vec(), Some(a[8..].to_vec()), None)
        } else if matches!(
            kind,
            "QUASI_UNIFORM_SURFACE" | "UNIFORM_SURFACE" | "BEZIER_SURFACE"
        ) {
            let a = file.args(k, kind, 8)?;
            (a[1..8].to_vec(), None, None)
        } else {
            return Err(Unsupported);
        };
        if logical(a[6])? == Some(true) {
            return Err(Unsupported);
        }
        let u_flag = logical(a[4])?;
        let v_flag = logical(a[5])?;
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
        let u_deg = a[0].parse::<usize>().map_err(|_| Invalid)?;
        let v_deg = a[1].parse::<usize>().map_err(|_| Invalid)?;
        let (u, v) = if let Some(b) = knots_spec {
            (
                Axis::new(a[0], b[0], b[2], n)?,
                Axis::new(a[1], b[1], b[3], m)?,
            )
        } else {
            let raw = file.raw(k)?;
            if kind == "QUASI_UNIFORM_SURFACE" || raw.contains("QUASI_UNIFORM_SURFACE()") {
                (
                    Axis::quasi_uniform(u_deg, n)?,
                    Axis::quasi_uniform(v_deg, m)?,
                )
            } else if kind == "BEZIER_SURFACE" || raw.contains("BEZIER_SURFACE()") {
                (Axis::bezier(u_deg, n)?, Axis::bezier(v_deg, m)?)
            } else if kind == "UNIFORM_SURFACE" || raw.contains("UNIFORM_SURFACE()") {
                (Axis::uniform(u_deg, n)?, Axis::uniform(v_deg, m)?)
            } else {
                return Err(Unsupported);
            }
        };
        let mut s = Self {
            u,
            v,
            rows,
            seeds: vec![],
            u_closed: false,
            v_closed: false,
            u0_collapsed: false,
            u1_collapsed: false,
            v0_collapsed: false,
            v1_collapsed: false,
        };
        let closed_u = (0..=4).all(|k| {
            let t = k as f64 / 4.;
            (s.at(0., t) - s.at(1., t)).norm() < 1e-5
        });
        let closed_v = (0..=4).all(|k| {
            let t = k as f64 / 4.;
            (s.at(t, 0.) - s.at(t, 1.)).norm() < 1e-5
        });
        s.u_closed = u_flag == Some(true) && closed_u;
        s.v_closed = v_flag == Some(true) && closed_v;
        fn is_collapsed_iter(mut it: impl Iterator<Item = V>) -> bool {
            let Some(first) = it.next() else {
                return false;
            };
            it.all(|p| (p - first).norm() < 1e-6)
        }
        let samples = 16usize;
        s.u0_collapsed =
            is_collapsed_iter((0..=samples).map(|i| s.at(0., i as f64 / samples as f64)))
                && is_collapsed_iter(s.rows[0].iter().map(|&(p, w)| p * (1. / w)));
        s.u1_collapsed =
            is_collapsed_iter((0..=samples).map(|i| s.at(1., i as f64 / samples as f64)))
                && is_collapsed_iter(s.rows.last().unwrap().iter().map(|&(p, w)| p * (1. / w)));
        s.v0_collapsed =
            is_collapsed_iter((0..=samples).map(|i| s.at(i as f64 / samples as f64, 0.)))
                && is_collapsed_iter(s.rows.iter().map(|row| row[0].0 * (1. / row[0].1)));
        s.v1_collapsed =
            is_collapsed_iter((0..=samples).map(|i| s.at(i as f64 / samples as f64, 1.)))
                && is_collapsed_iter(s.rows.iter().map(|row| {
                    let (p, w) = *row.last().unwrap();
                    p * (1. / w)
                }));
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
    pub fn u_raw_to_unit(&self, raw_u: f64) -> Result<f64> {
        self.u.raw_to_unit(raw_u)
    }
    pub fn v_raw_to_unit(&self, raw_v: f64) -> Result<f64> {
        self.v.raw_to_unit(raw_v)
    }
    pub fn u_raw_to_unit_unbounded(&self, raw_u: f64) -> Result<f64> {
        if !raw_u.is_finite() {
            return Err(Invalid);
        }
        Ok((raw_u - self.u.raw_start) / (self.u.raw_end - self.u.raw_start))
    }
    pub fn v_raw_to_unit_unbounded(&self, raw_v: f64) -> Result<f64> {
        if !raw_v.is_finite() {
            return Err(Invalid);
        }
        Ok((raw_v - self.v.raw_start) / (self.v.raw_end - self.v.raw_start))
    }
    pub fn u_raw_span(&self) -> f64 {
        self.u.raw_end - self.u.raw_start
    }
    pub fn v_raw_span(&self) -> f64 {
        self.v.raw_end - self.v.raw_start
    }
    // Direct fan from a collapsed pole boundary of a single-span ruled (degree-1)
    // B-spline surface (such as a conical B-spline patch whose apex row is constant).
    pub fn ruled_apex(&self) -> Option<V> {
        if self.u.degree == 1 && self.rows.len() == 2 && self.u0_collapsed {
            return Some(self.at(0., 0.));
        }
        if self.u.degree == 1 && self.rows.len() == 2 && self.u1_collapsed {
            return Some(self.at(1., 0.));
        }
        if self.v.degree == 1 && self.rows[0].len() == 2 && self.v0_collapsed {
            return Some(self.at(0., 0.));
        }
        if self.v.degree == 1 && self.rows[0].len() == 2 && self.v1_collapsed {
            return Some(self.at(0., 1.));
        }
        None
    }
    pub fn along_v(&self) -> bool {
        self.rows[0].len() > self.rows.len()
    }
    fn wrap_u(&self, u: f64) -> f64 {
        if self.u_closed {
            u.rem_euclid(1.)
        } else {
            u.clamp(0., 1.)
        }
    }
    fn wrap_v(&self, v: f64) -> f64 {
        if self.v_closed {
            v.rem_euclid(1.)
        } else {
            v.clamp(0., 1.)
        }
    }
    pub fn at(&self, u: f64, v: f64) -> V {
        let (u, v) = (self.wrap_u(u), self.wrap_v(v));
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
        let (u, v) = (self.wrap_u(u), self.wrap_v(v));
        self.derivatives(u, v, &self.u.basis(u), &self.v.basis(v))
    }
    // Each finite difference and axis-aligned search keeps one basis fixed.
    fn derivatives(&self, u: f64, v: f64, a: &Basis, b: &Basis) -> (V, V) {
        let h = 1e-6;
        let du = if self.u_closed {
            (self.evaluate(&self.u.basis(self.wrap_u(u + h)), b)
                - self.evaluate(&self.u.basis(self.wrap_u(u - h)), b))
                * (0.5 / h)
        } else {
            let span = (u + h).min(1.) - (u - h).max(0.);
            (self.evaluate(&self.u.basis(u + h), b) - self.evaluate(&self.u.basis(u - h), b))
                * (1. / span)
        };
        let dv = if self.v_closed {
            (self.evaluate(a, &self.v.basis(self.wrap_v(v + h)))
                - self.evaluate(a, &self.v.basis(self.wrap_v(v - h))))
                * (0.5 / h)
        } else {
            let span = (v + h).min(1.) - (v - h).max(0.);
            (self.evaluate(a, &self.v.basis(v + h)) - self.evaluate(a, &self.v.basis(v - h)))
                * (1. / span)
        };
        (du, dv)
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
                    let (s, t) = (self.wrap_u(u + step * dx), self.wrap_v(v + step * dy));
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
                raw_start: 0.,
                raw_end: 1.,
            },
            v: Axis {
                degree: 2,
                knots: vec![0., 0., 0., 1., 1., 1.],
                raw_start: 0.,
                raw_end: 1.,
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
            u_closed: false,
            v_closed: false,
            u0_collapsed: false,
            u1_collapsed: false,
            v0_collapsed: false,
            v1_collapsed: false,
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
            raw_start: 0.,
            raw_end: 1.,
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
            u_closed: false,
            v_closed: false,
            u0_collapsed: false,
            u1_collapsed: false,
            v0_collapsed: false,
            v1_collapsed: false,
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
