//! Bounded, trimmed, polyline, and composite 3D curves (ISO 10303-42).
//!
//! Strictly separates two output contracts:
//! - `sample_bounded` / `sample_closed_loop`: standalone bounded curve sampling
//!   used by `COMPOSITE_CURVE_SEGMENT`, `BOUNDARY_CURVE`, and swept profiles.
//! - `sample_edge_curve`: B-rep `EDGE_CURVE` sampling for `POLYLINE`,
//!   `TRIMMED_CURVE`, and `COMPOSITE_CURVE*` (returns `[p, ..., p]` with `N+1`
//!   points for closed edges to preserve `shell.rs` and `lib.rs` loop stitching).
use crate::{geometry::*, part21::*, patch, spline, Error::*, Result};
use std::f64::consts::{PI, TAU};

const MAX_CURVE_DEPTH: u8 = 4;

fn parse_trim_select(f: &File, raw: &str) -> Result<(Option<V>, Option<f64>)> {
    let items = list(raw)?;
    if items.is_empty() || items.len() > 2 {
        return Err(Invalid);
    }
    let mut pt = None;
    let mut param = None;
    for item in items {
        if item.starts_with('#') {
            if pt.is_some() {
                return Err(Invalid);
            }
            pt = Some(f.vector(id(item)?, "CARTESIAN_POINT")?);
        } else if let Some(inner) = item
            .strip_prefix("PARAMETER_VALUE(")
            .and_then(|s| s.strip_suffix(')'))
        {
            if param.is_some() {
                return Err(Invalid);
            }
            param = Some(number(inner)?);
        } else {
            return Err(Unsupported);
        }
    }
    Ok((pt, param))
}

fn read_polyline_raw(f: &File, k: Id) -> Result<Vec<V>> {
    let a = f.args(k, "POLYLINE", 2)?;
    let ids = refs(a[1])?;
    if ids.len() < 2 {
        return Err(Invalid);
    }
    if ids.len() > 4096 {
        return Err(Limit);
    }
    let mut pts = Vec::with_capacity(ids.len());
    for pid in ids {
        pts.push(f.vector(pid, "CARTESIAN_POINT")?);
    }
    Ok(pts)
}

fn read_polyline(f: &File, k: Id) -> Result<Vec<V>> {
    let raw = read_polyline_raw(f, k)?;
    let mut pts = Vec::with_capacity(raw.len());
    for p in raw {
        if pts.last().is_none_or(|&prev: &V| (prev - p).norm() > 1e-12) {
            pts.push(p);
        }
    }
    if pts.len() < 2 {
        return Err(Invalid);
    }
    Ok(pts)
}

fn eval_curve_param(f: &File, k: Id, raw_t: f64, angle: f64) -> Result<V> {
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
            Ok(origin + dir * (mag * raw_t))
        }
        "CIRCLE" => {
            let a = f.args(k, "CIRCLE", 3)?;
            let frame = f.frame(id(a[1])?)?;
            let r = number(a[2])?;
            if !r.is_finite() || r <= 0. {
                return Err(Invalid);
            }
            Ok(frame.at(raw_t * angle, r, 0.))
        }
        "ELLIPSE" => {
            let a = f.args(k, "ELLIPSE", 4)?;
            let frame = f.frame(id(a[1])?)?;
            let (rx, ry) = (number(a[2])?, number(a[3])?);
            if !rx.is_finite() || !ry.is_finite() || rx <= 0. || ry <= 0. {
                return Err(Invalid);
            }
            let th = raw_t * angle;
            Ok(frame.o + frame.x * (rx * th.cos()) + frame.y * (ry * th.sin()))
        }
        "PARABOLA" => {
            let a = f.args(k, "PARABOLA", 3)?;
            let frame = f.frame(id(a[1])?)?;
            let focal = number(a[2])?;
            if !focal.is_finite() || focal == 0. {
                return Err(Invalid);
            }
            Ok(frame.o + frame.x * (focal * raw_t * raw_t) + frame.y * (2. * focal * raw_t))
        }
        "HYPERBOLA" => {
            let a = f.args(k, "HYPERBOLA", 4)?;
            let frame = f.frame(id(a[1])?)?;
            let (r, b) = (number(a[2])?, number(a[3])?);
            if !r.is_finite() || !b.is_finite() || r <= 0. || b <= 0. {
                return Err(Invalid);
            }
            Ok(frame.o + frame.x * (r * raw_t.cosh()) + frame.y * (b * raw_t.sinh()))
        }
        "B_SPLINE_CURVE_WITH_KNOTS"
        | "QUASI_UNIFORM_CURVE"
        | "UNIFORM_CURVE"
        | "BEZIER_CURVE"
        | "" => {
            let c = spline::Curve::read(f, k)?;
            let u = if c.closed {
                c.raw_to_unit_unbounded(raw_t)?
            } else {
                c.raw_to_unit(raw_t)?
            };
            Ok(c.at(u))
        }
        "POLYLINE" => {
            let pts = read_polyline_raw(f, k)?;
            let max_t = (pts.len() - 1) as f64;
            if raw_t < -1e-6 || raw_t > max_t + 1e-6 {
                return Err(Invalid);
            }
            let t = raw_t.clamp(0., max_t);
            let idx = (t.floor() as usize).min(pts.len() - 2);
            let frac = t - idx as f64;
            Ok(pts[idx] + (pts[idx + 1] - pts[idx]) * frac)
        }
        "OFFSET_CURVE_3D" => patch::eval_offset_curve_3d_param(f, k, raw_t, angle),
        _ => Err(Unsupported),
    }
}

fn sample_conic_arc(
    frame: Frame,
    rx: f64,
    ry: f64,
    a0: f64,
    span: f64,
    sign: f64,
    tol: f64,
) -> Result<Vec<V>> {
    let r = rx.max(ry);
    let delta = (2. * (1. - 0.48 * tol / r).clamp(-1., 1.).acos()).min(PI / 16.);
    let n = (span / delta).ceil().max(if span > PI { 8. } else { 2. }) as usize;
    if !(1..=2048).contains(&n) {
        return Err(Limit);
    }
    let at = |t: f64| frame.o + frame.x * (rx * t.cos()) + frame.y * (ry * t.sin());
    let mut out = Vec::with_capacity(n + 1);
    for i in 0..=n {
        out.push(at(a0 + sign * span * (i as f64 / n as f64)));
    }
    Ok(out)
}

fn sample_trimmed_curve(
    f: &File,
    k: Id,
    scale: f64,
    angle: f64,
    tol: f64,
    depth: u8,
) -> Result<Vec<V>> {
    if depth > MAX_CURVE_DEPTH {
        return Err(Unsupported);
    }
    // ISO 10303-42: TRIMMED_CURVE(name, basis_curve, trim_1, trim_2, sense_agreement, master_representation)
    let a = f.args(k, "TRIMMED_CURVE", 6)?;
    let basis = f.curve(id(a[1])?)?.0;
    let (pt1, par1) = parse_trim_select(f, a[2])?;
    let (pt2, par2) = parse_trim_select(f, a[3])?;
    let sense = flag(a[4])?;
    if !matches!(a[5], ".CARTESIAN." | ".PARAMETER." | ".UNSPECIFIED.") {
        return Err(Invalid);
    }
    let prefer_param = a[5] == ".PARAMETER.";

    // Resolve endpoints and cross-check when both CARTESIAN_POINT and PARAMETER_VALUE exist.
    let resolve_end = |pt: Option<V>, par: Option<f64>| -> Result<V> {
        match (pt, par) {
            (Some(p), Some(t)) => {
                let ep = eval_curve_param(f, basis, t, angle)?;
                if (ep - p).norm() > tol * 4. {
                    return Err(Invalid);
                }
                Ok(if prefer_param { ep } else { p })
            }
            (Some(p), None) => Ok(p),
            (None, Some(t)) => eval_curve_param(f, basis, t, angle),
            (None, None) => Err(Invalid),
        }
    };
    let p1 = resolve_end(pt1, par1)?;
    let p2 = resolve_end(pt2, par2)?;

    let basis_kind = f.kind(basis)?;
    match basis_kind {
        "CIRCLE" | "ELLIPSE" => {
            let is_circle = basis_kind == "CIRCLE";
            let ca = f.args(basis, basis_kind, if is_circle { 3 } else { 4 })?;
            let frame = f.frame(id(ca[1])?)?;
            let rx = number(ca[2])?;
            let ry = if is_circle { rx } else { number(ca[3])? };
            if !rx.is_finite() || !ry.is_finite() || rx <= 0. || ry <= 0. {
                return Err(Invalid);
            }
            let to_angle = |v: V| -> Result<f64> {
                let l = frame.local(v);
                let ang = (l.1 / ry).atan2(l.0 / rx);
                let on = frame.o + frame.x * (rx * ang.cos()) + frame.y * (ry * ang.sin());
                if (on - v).norm() > tol * 2. {
                    return Err(Invalid);
                }
                Ok(ang)
            };
            let a1 = if let (true, Some(t)) = (prefer_param, par1) {
                t * angle
            } else {
                to_angle(p1)?
            };
            let a2 = if let (true, Some(t)) = (prefer_param, par2) {
                t * angle
            } else {
                to_angle(p2)?
            };
            let sign = if sense { 1. } else { -1. };
            // Decide full-circle vs sub-arc robustly against floating-point endpoint drift.
            let r_max = rx.max(ry);
            let close_eps = (1e-6 * r_max).max(1e-9).min(tol * 0.5);
            let span = if let (Some(t1), Some(t2)) = (par1, par2) {
                let delta = (t2 - t1).abs() * angle;
                if delta < 1e-12 {
                    return Err(Invalid);
                }
                if delta > TAU + 1e-4 {
                    return Err(Unsupported);
                }
                if (delta - TAU).abs() <= 1e-4 {
                    if (p1 - p2).norm() > tol {
                        return Err(Invalid);
                    }
                    TAU
                } else {
                    let s = ((a2 - a1) * sign).rem_euclid(TAU);
                    if s < 1e-9 {
                        return Err(Invalid);
                    }
                    s
                }
            } else if (p1 - p2).norm() <= close_eps {
                TAU
            } else {
                let s = ((a2 - a1) * sign).rem_euclid(TAU);
                if s < 1e-9 {
                    return Err(Invalid);
                }
                s
            };
            let mut pts = sample_conic_arc(frame, rx, ry, a1, span, sign, tol)?;
            pts[0] = p1;
            *pts.last_mut().unwrap() = p2;
            Ok(pts)
        }
        "LINE" => {
            let la = f.args(basis, "LINE", 3)?;
            let origin = f.vector(id(la[1])?, "CARTESIAN_POINT")?;
            let vec = f.args(id(la[2])?, "VECTOR", 3)?;
            let dir = f.vector(id(vec[1])?, "DIRECTION")?.unit()?;
            let mag = number(vec[2])?;
            if !mag.is_finite() || mag <= 0. {
                return Err(Invalid);
            }
            if (p1 - origin).cross(dir).norm() > tol || (p2 - origin).cross(dir).norm() > tol {
                return Err(Invalid);
            }
            let t1 = (p1 - origin).dot(dir) / mag;
            let t2 = (p2 - origin).dot(dir) / mag;
            if (sense && t2 <= t1 + 1e-12) || (!sense && t1 <= t2 + 1e-12) {
                return Err(Invalid);
            }
            Ok(vec![p1, p2])
        }
        "PARABOLA" | "HYPERBOLA" => {
            let (t1, t2) = if basis_kind == "PARABOLA" {
                let pa = f.args(basis, "PARABOLA", 3)?;
                let fr = f.frame(id(pa[1])?)?;
                let focal = number(pa[2])?;
                if !focal.is_finite() || focal == 0. {
                    return Err(Invalid);
                }
                (fr.local(p1).1 / (2. * focal), fr.local(p2).1 / (2. * focal))
            } else {
                let ha = f.args(basis, "HYPERBOLA", 4)?;
                let fr = f.frame(id(ha[1])?)?;
                let b = number(ha[3])?;
                if !b.is_finite() || b <= 0. {
                    return Err(Invalid);
                }
                ((fr.local(p1).1 / b).asinh(), (fr.local(p2).1 / b).asinh())
            };
            if (sense && t2 <= t1 + 1e-12) || (!sense && t1 <= t2 + 1e-12) {
                return Err(Invalid);
            }
            f.sample(basis, p1, p2, sense, scale)
        }
        "B_SPLINE_CURVE_WITH_KNOTS"
        | "QUASI_UNIFORM_CURVE"
        | "UNIFORM_CURVE"
        | "BEZIER_CURVE"
        | "" => {
            let c = spline::Curve::read(f, basis)?;
            if c.closed {
                let u1 = if let Some(t) = par1 {
                    c.raw_to_unit_unbounded(t)?
                } else {
                    c.project(p1, tol).ok_or(Invalid)?
                };
                let u2 = if let Some(t) = par2 {
                    c.raw_to_unit_unbounded(t)?
                } else {
                    c.project(p2, tol).ok_or(Invalid)?
                };
                let sign = if sense { 1. } else { -1. };
                let span = if let (Some(t1), Some(t2)) = (par1, par2) {
                    let delta = (t2 - t1).abs();
                    let raw_span = c.raw_span();
                    if !raw_span.is_finite() || raw_span <= 0. {
                        return Err(Invalid);
                    }
                    let norm_delta = delta / raw_span;
                    if norm_delta < 1e-12 {
                        return Err(Invalid);
                    }
                    if norm_delta > 1.0 + 1e-4 {
                        return Err(Unsupported);
                    }
                    if (norm_delta - 1.0).abs() <= 1e-4 {
                        if (p1 - p2).norm() > tol {
                            return Err(Invalid);
                        }
                        1.0
                    } else {
                        let s = ((u2 - u1) * sign).rem_euclid(1.0);
                        if s < 1e-9 {
                            return Err(Invalid);
                        }
                        s
                    }
                } else if (p1 - p2).norm() <= tol * 0.25 {
                    1.0
                } else {
                    let s = ((u2 - u1) * sign).rem_euclid(1.0);
                    if s < 1e-9 {
                        return Err(Invalid);
                    }
                    s
                };
                let mut pts = c.sample_param_range(u1, u1 + sign * span, tol)?;
                pts[0] = p1;
                *pts.last_mut().unwrap() = p2;
                Ok(pts)
            } else {
                let t1 = if let Some(t) = par1 {
                    c.raw_to_unit(t)?
                } else {
                    c.project(p1, tol).ok_or(Invalid)?
                };
                let t2 = if let Some(t) = par2 {
                    c.raw_to_unit(t)?
                } else {
                    c.project(p2, tol).ok_or(Invalid)?
                };
                if (sense && t2 <= t1 + 1e-12) || (!sense && t1 <= t2 + 1e-12) {
                    return Err(Invalid);
                }
                let mut pts = c.sample_param_range(t1, t2, tol)?;
                pts[0] = p1;
                *pts.last_mut().unwrap() = p2;
                Ok(pts)
            }
        }
        "OFFSET_CURVE_3D" => patch::sample_offset_curve_3d_trimmed(
            f, basis, p1, p2, par1, par2, sense, tol, angle, true,
        ),
        "POLYLINE" => {
            let pts = read_polyline_raw(f, basis)?;
            let closed_poly = (pts[0] - *pts.last().unwrap()).norm() <= 1e-9;
            let locate = |p: V, par: Option<f64>, prefer_end: bool| -> Result<f64> {
                if let Some(t) = par {
                    let max_t = (pts.len() - 1) as f64;
                    if t < -1e-6 || t > max_t + 1e-6 {
                        return Err(Invalid);
                    }
                    return Ok(t.clamp(0., max_t));
                }
                if closed_poly && prefer_end && (p - pts[0]).norm() <= tol {
                    return Ok((pts.len() - 1) as f64);
                }
                let mut best = (f64::INFINITY, 0.);
                for (i, w) in pts.windows(2).enumerate() {
                    let d = w[1] - w[0];
                    let len2 = d.dot(d);
                    let frac = if len2 > 1e-24 {
                        ((p - w[0]).dot(d) / len2).clamp(0., 1.)
                    } else {
                        0.
                    };
                    let q = w[0] + d * frac;
                    let dist2 = (q - p).dot(q - p);
                    if dist2 < best.0 {
                        best = (dist2, i as f64 + frac);
                    }
                }
                if best.0 <= tol * tol {
                    Ok(best.1)
                } else {
                    Err(Invalid)
                }
            };
            let t1 = locate(p1, par1, !sense)?;
            let t2 = locate(p2, par2, sense)?;
            if (sense && t2 <= t1 + 1e-12) || (!sense && t1 <= t2 + 1e-12) {
                return Err(Invalid);
            }
            let (lo, hi) = if sense { (t1, t2) } else { (t2, t1) };
            let mut sub = vec![if sense { p1 } else { p2 }];
            let start_idx = (lo.floor() as usize) + 1;
            let end_idx = (hi.ceil() as usize).saturating_sub(1);
            if start_idx <= end_idx && end_idx < pts.len() {
                for &pt in &pts[start_idx..=end_idx] {
                    if (pt - *sub.last().unwrap()).norm() > 1e-12 {
                        sub.push(pt);
                    }
                }
            }
            let tail = if sense { p2 } else { p1 };
            if (tail - *sub.last().unwrap()).norm() > 1e-12 {
                sub.push(tail);
            }
            if !sense {
                sub.reverse();
            }
            if sub.len() < 2 {
                return Err(Invalid);
            }
            Ok(sub)
        }
        "TRIMMED_CURVE" => {
            let mut inner = sample_trimmed_curve(f, basis, scale, angle, tol, depth + 1)?;
            if !sense {
                inner.reverse();
            }
            if (inner[0] - p1).norm() > tol || (*inner.last().unwrap() - p2).norm() > tol {
                return Err(Unsupported);
            }
            inner[0] = p1;
            *inner.last_mut().unwrap() = p2;
            Ok(inner)
        }
        _ => Err(Unsupported),
    }
}

fn sample_composite_curve(
    f: &File,
    k: Id,
    scale: f64,
    angle: f64,
    tol: f64,
    depth: u8,
) -> Result<(Vec<V>, bool)> {
    if depth > MAX_CURVE_DEPTH {
        return Err(Unsupported);
    }
    let kind = f.kind(k)?;
    let require_closed = matches!(kind, "BOUNDARY_CURVE" | "OUTER_BOUNDARY_CURVE");
    let a = f.args(k, kind, 3)?;
    if logical(a[2])? == Some(true) {
        return Err(Unsupported);
    }
    let seg_ids = refs(a[1])?;
    if seg_ids.is_empty() {
        return Err(Invalid);
    }
    if seg_ids.len() > 512 {
        return Err(Limit);
    }
    let allow_full_conic = require_closed && seg_ids.len() == 1;
    let mut out: Vec<V> = Vec::new();
    let mut closed = false;
    for (idx, &seg_id) in seg_ids.iter().enumerate() {
        let sa = f.args(seg_id, "COMPOSITE_CURVE_SEGMENT", 3)?;
        let is_last = idx + 1 == seg_ids.len();
        let discont = match sa[0] {
            ".DISCONTINUOUS." => true,
            ".CONTINUOUS." | ".CONT_SAME_GRADIENT." | ".CONT_SAME_GRADIENT_SAME_CURVATURE." => {
                false
            }
            _ => return Err(Invalid),
        };
        // ISO 10303-42 WR1: only the final segment may have .DISCONTINUOUS. transition.
        if discont && !is_last {
            return Err(Invalid);
        }
        if is_last {
            closed = !discont;
            if require_closed && !closed {
                return Err(Invalid);
            }
        }
        let seg_same = flag(sa[1])?;
        let parent = id(sa[2])?;
        let mut pts = sample_bounded(f, parent, scale, angle, tol, depth + 1, allow_full_conic)?;
        if !seg_same {
            pts.reverse();
        }
        if pts.len() < 2 {
            return Err(Invalid);
        }
        if let Some(&prev) = out.last() {
            if (prev - pts[0]).norm() > tol {
                return Err(Incomplete);
            }
            out.extend_from_slice(&pts[1..]);
        } else {
            out.extend_from_slice(&pts);
        }
        if out.len() > 4096 {
            return Err(Limit);
        }
    }
    if out.len() < 2 {
        return Err(Invalid);
    }
    if closed && (out[0] - *out.last().unwrap()).norm() > tol {
        return Err(Incomplete);
    }
    Ok((out, closed))
}

/// Sample a standalone bounded curve (`TRIMMED_CURVE`, `POLYLINE`, `B_SPLINE_CURVE_*`,
/// `COMPOSITE_CURVE*`, `BOUNDARY_CURVE`, `OUTER_BOUNDARY_CURVE`, and optionally full
/// closed `CIRCLE`/`ELLIPSE` when used as a single-segment `BOUNDARY_CURVE`).
pub fn sample_bounded(
    f: &File,
    k: Id,
    scale: f64,
    angle: f64,
    tol: f64,
    depth: u8,
    allow_full_conic: bool,
) -> Result<Vec<V>> {
    if depth > MAX_CURVE_DEPTH {
        return Err(Unsupported);
    }
    let k = f.curve(k)?.0;
    match f.kind(k)? {
        "POLYLINE" => read_polyline(f, k),
        "TRIMMED_CURVE" => sample_trimmed_curve(f, k, scale, angle, tol, depth + 1),
        "COMPOSITE_CURVE"
        | "COMPOSITE_CURVE_ON_SURFACE"
        | "BOUNDARY_CURVE"
        | "OUTER_BOUNDARY_CURVE" => {
            Ok(sample_composite_curve(f, k, scale, angle, tol, depth + 1)?.0)
        }
        "B_SPLINE_CURVE_WITH_KNOTS"
        | "QUASI_UNIFORM_CURVE"
        | "UNIFORM_CURVE"
        | "BEZIER_CURVE"
        | "" => {
            let c = spline::Curve::read(f, k)?;
            c.sample_param_range(0., 1., tol)
        }
        "CIRCLE" | "ELLIPSE" if allow_full_conic => {
            let is_circle = f.kind(k)? == "CIRCLE";
            let ca = f.args(k, f.kind(k)?, if is_circle { 3 } else { 4 })?;
            let frame = f.frame(id(ca[1])?)?;
            let rx = number(ca[2])?;
            let ry = if is_circle { rx } else { number(ca[3])? };
            if !rx.is_finite() || !ry.is_finite() || rx <= 0. || ry <= 0. {
                return Err(Invalid);
            }
            sample_conic_arc(frame, rx, ry, 0., TAU, 1., tol)
        }
        _ => Err(Unsupported),
    }
}

fn dedup_loop(pts: Vec<V>) -> Vec<V> {
    let mut clean: Vec<V> = Vec::with_capacity(pts.len());
    for p in pts {
        if clean.last().is_none_or(|&prev| (prev - p).norm() > 1e-9) {
            clean.push(p);
        }
    }
    while clean.len() > 1 && (clean[0] - *clean.last().unwrap()).norm() <= 1e-9 {
        clean.pop();
    }
    clean
}

/// Sample a closed boundary curve (`BOUNDARY_CURVE`, `OUTER_BOUNDARY_CURVE`, or
/// closed `COMPOSITE_CURVE` / `POLYLINE`) and return `N >= 3` unique loop vertices
/// (without duplicating the closing start point at the end).
pub fn sample_closed_loop(f: &File, k: Id, scale: f64, angle: f64, tol: f64) -> Result<Vec<V>> {
    let mut pts = sample_bounded(f, k, scale, angle, tol, 0, true)?;
    if pts.len() < 3 || (pts[0] - *pts.last().unwrap()).norm() > tol {
        return Err(Incomplete);
    }
    pts.pop();
    let clean = dedup_loop(pts);
    if clean.len() < 3 {
        return Err(Invalid);
    }
    Ok(clean)
}

/// Sample a Batch 2 curve (`POLYLINE`, `TRIMMED_CURVE`, `COMPOSITE_CURVE*`) used
/// inside a B-rep `EDGE_CURVE(v1, v2, curve, same_sense)`.
/// Preserves the `[p, ..., q]` contract (and `[p, ..., p]` with `N+1` points when `p == q`).
#[allow(clippy::too_many_arguments)]
pub fn sample_edge_curve(
    f: &File,
    k: Id,
    p: V,
    q: V,
    same: bool,
    scale: f64,
    angle: f64,
    tol: f64,
) -> Result<Vec<V>> {
    let mut pts = sample_bounded(f, k, scale, angle, tol, 0, false)?;
    let closed_edge = (p - q).norm() < 1e-9;
    if closed_edge {
        if (pts[0] - *pts.last().unwrap()).norm() > tol {
            return Err(Invalid);
        }
        pts.pop();
        let mut loop_pts = dedup_loop(pts);
        if loop_pts.len() < 3 {
            return Err(Invalid);
        }
        if !same {
            loop_pts.reverse();
        }
        // First check if `p` matches an existing discrete vertex within `tol`.
        let (v_idx, v_dist) = loop_pts
            .iter()
            .enumerate()
            .map(|(i, &pt)| (i, (pt - p).norm()))
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .ok_or(Invalid)?;
        if v_dist <= tol {
            loop_pts.rotate_left(v_idx);
            loop_pts[0] = p;
        } else {
            // Vertex `p` may lie in the interior of a sampled chord/segment (e.g. a
            // closed TRIMMED_CURVE circle whose vertex is at an arbitrary angle).
            let n = loop_pts.len();
            let mut best = (f64::INFINITY, 0usize);
            for i in 0..n {
                let a = loop_pts[i];
                let b = loop_pts[(i + 1) % n];
                let d = b - a;
                let len2 = d.dot(d);
                let frac = if len2 > 1e-24 {
                    ((p - a).dot(d) / len2).clamp(0., 1.)
                } else {
                    0.
                };
                let proj = a + d * frac;
                let dist = (proj - p).norm();
                if dist < best.0 {
                    best = (dist, i);
                }
            }
            if best.0 > tol {
                return Err(Invalid);
            }
            let insert_pos = best.1 + 1;
            loop_pts.insert(insert_pos, p);
            loop_pts.rotate_left(insert_pos);
        }
        loop_pts.push(p);
        return Ok(loop_pts);
    }
    if !same {
        pts.reverse();
    }
    if (pts[0] - p).norm() > tol || (*pts.last().unwrap() - q).norm() > tol {
        return Err(Invalid);
    }
    pts[0] = p;
    *pts.last_mut().unwrap() = q;
    Ok(pts)
}
