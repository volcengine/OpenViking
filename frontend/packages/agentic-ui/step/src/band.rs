use crate::{
    geometry::*,
    trim::{Budget, Triangle},
    Error::*,
    Result,
};
use std::f64::consts::{PI, TAU};

// Rings can have different start vertices and different sampling counts.
// Start at the cut in angular order, then advance the next nearest angle.
fn ordered(s: &Surface, ring: Vec<V>) -> Result<Vec<(f64, V)>> {
    if ring.len() < 3 {
        return Err(Invalid);
    }
    let first = s.f.local(ring[0]);
    let mut a = vec![];
    for p in ring {
        let v = s.f.local(p);
        if (first.2 - v.2).abs() > 1e-7 || (first.radius() - v.radius()).abs() > 1e-7 {
            return Err(Unsupported);
        }
        a.push((v.angle().rem_euclid(TAU), p));
    }
    let mut sweep = 0.;
    for i in 0..a.len() {
        let angle = (a[(i + 1) % a.len()].0 - a[i].0 + PI).rem_euclid(TAU) - PI;
        if angle.abs() > PI / 36. + 1e-7 || angle.abs() < 1e-10 {
            return Err(Unsupported);
        }
        sweep += angle;
    }
    if (sweep.abs() - TAU).abs() > 1e-7 {
        return Err(Invalid);
    }
    a.sort_by(|p, q| p.0.total_cmp(&q.0));
    Ok(a)
}
fn join(a: &[(f64, V)], b: &[(f64, V)], out: &mut Vec<Triangle>) {
    let (mut i, mut j) = (0, 0);
    while i < a.len() || j < b.len() {
        let p = a[i % a.len()].1;
        let q = b[j % b.len()].1;
        let next = |r: &[(f64, V)], i: usize| if i == r.len() { f64::INFINITY } else { r[i].0 };
        if next(a, i) <= next(b, j) {
            i += 1;
            out.push([p, a[i % a.len()].1, q])
        } else {
            j += 1;
            out.push([p, b[j % b.len()].1, q])
        }
    }
}
pub fn band(s: &Surface, mut rings: Vec<Vec<V>>, budget: &mut Budget) -> Result<Vec<Triangle>> {
    if rings.len() != 2 {
        return Err(Unsupported);
    }
    let mut a = ordered(s, rings.pop().unwrap())?;
    let b = ordered(s, rings.pop().unwrap())?;
    let p = s.f.local(a[0].1);
    let q = s.f.local(b[0].1);
    let mut out = vec![];
    match s.form {
        Form::Plane => return Err(Invalid),
        Form::Torus(r, t) => {
            let start = p.2.atan2(p.radius() - r);
            let end = q.2.atan2(q.radius() - r);
            let delta = (end - start + PI).rem_euclid(TAU) - PI;
            if delta.abs() > PI / 2. + 1e-7 {
                return Err(Unsupported);
            }
            let n = (delta.abs() / (PI / 36.)).ceil() as usize;
            budget.spend(a.len() * n)?;
            for i in 1..n {
                let v = start + delta * i as f64 / n as f64;
                let row = a
                    .iter()
                    .map(|&(u, _)| (u, s.f.at(u, r + t * v.cos(), t * v.sin())))
                    .collect::<Vec<_>>();
                join(&a, &row, &mut out);
                a = row;
            }
        }
        _ => {
            if (p.2 - q.2).abs() < 1e-9 {
                return Err(Invalid);
            }
        }
    }
    join(&a, &b, &mut out);
    Ok(out)
}
