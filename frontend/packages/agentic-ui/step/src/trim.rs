use crate::{geometry::*, Error::*, Result};
use std::f64::consts::{PI, TAU};

pub type Triangle = [V; 3];
pub struct Budget(pub usize);
impl Budget {
    pub fn spend(&mut self, n: usize) -> Result<()> {
        self.0 = self.0.checked_sub(n).ok_or(Limit)?;
        Ok(())
    }
}
#[derive(Clone, Copy)]
struct Point {
    p: V,
    u: f64,
    v: f64,
}
impl Point {
    fn distance(self, b: Self) -> f64 {
        (self.u - b.u).hypot(self.v - b.v)
    }
}
fn side(a: Point, b: Point, c: Point) -> f64 {
    (b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u)
}
fn area(q: &[Point]) -> f64 {
    q.windows(2).map(|a| side(q[0], a[0], a[1])).sum::<f64>() * 0.5
}
fn edges(q: &[Point]) -> impl Iterator<Item = (Point, Point)> + '_ {
    q.iter().copied().zip(q.iter().copied().cycle().skip(1))
}
fn inside(p: Point, q: &[Point]) -> bool {
    edges(q)
        .filter(|(a, b)| (a.v > p.v) != (b.v > p.v) && (side(*a, *b, p) > 0.) == (b.v > a.v))
        .count()
        % 2
        == 1
}
fn crosses(a: Point, b: Point, c: Point, d: Point) -> bool {
    if [a, b]
        .iter()
        .any(|p| p.distance(c) < 1e-10 || p.distance(d) < 1e-10)
    {
        return false;
    }
    if a.u.max(b.u) < c.u.min(d.u)
        || c.u.max(d.u) < a.u.min(b.u)
        || a.v.max(b.v) < c.v.min(d.v)
        || c.v.max(d.v) < a.v.min(b.v)
    {
        return false;
    }
    side(a, b, c) * side(a, b, d) <= 0. && side(c, d, a) * side(c, d, b) <= 0.
}
// Join holes by visible, non-crossing diagonals. Their two opposite
// uses cancel when the polygon is triangulated.
fn bridge(
    mut q: Vec<Point>,
    mut holes: Vec<Vec<Point>>,
    budget: &mut Budget,
) -> Result<Vec<Point>> {
    let right = |ring: &Vec<Point>| ring.iter().map(|p| p.u).fold(f64::NEG_INFINITY, f64::max);
    holes.sort_by(|a, b| right(a).total_cmp(&right(b)));
    while let Some(mut h) = holes.pop() {
        if area(&h) > 0. {
            h.reverse()
        }
        let mut h_order: Vec<usize> = (0..h.len()).collect();
        h_order.sort_by(|&a, &b| h[b].u.total_cmp(&h[a].u));
        let mut chosen = None;
        'hole_vertex: for hi in h_order {
            budget.spend(q.len())?;
            let a = h[hi];
            let mut options: Vec<_> = q
                .iter()
                .enumerate()
                .map(|(i, &p)| (i, a.distance(p)))
                .collect();
            options.sort_by(|a, b| a.1.total_cmp(&b.1));
            let hp = h[(hi + h.len() - 1) % h.len()];
            let hn = h[(hi + 1) % h.len()];
            for (j, _) in options {
                let b = q[j];
                let c = q[(j + q.len() - 1) % q.len()];
                let d = q[(j + 1) % q.len()];
                let left = side(c, b, a) > 0.;
                let right = side(b, d, a) > 0.;
                if !(if side(c, b, d) > 0. {
                    left && right
                } else {
                    left || right
                }) {
                    continue;
                }
                let h_left = side(hp, a, b) > 0.;
                let h_right = side(a, hn, b) > 0.;
                if !(if side(hp, a, hn) > 0. {
                    h_left && h_right
                } else {
                    h_left || h_right
                }) {
                    continue;
                }
                let mid = Point {
                    p: a.p,
                    u: (a.u + b.u) * 0.5,
                    v: (a.v + b.v) * 0.5,
                };
                budget.spend(q.len() + h.len() + holes.iter().map(Vec::len).sum::<usize>())?;
                if !inside(mid, &q) || inside(mid, &h) || holes.iter().any(|r| inside(mid, r)) {
                    continue;
                }
                if edges(&q)
                    .chain(edges(&h))
                    .chain(holes.iter().flat_map(|r| edges(r)))
                    .any(|(c, d)| crosses(a, b, c, d))
                {
                    continue;
                }
                chosen = Some((hi, j));
                break 'hole_vertex;
            }
        }
        let (hi, j) = chosen.ok_or(Invalid)?;
        h.rotate_left(hi);
        let a = h[0];
        h.push(a);
        h.push(q[j]);
        q.splice(j + 1..j + 1, h);
    }
    Ok(q)
}
fn clip(mut q: Vec<Point>, plane: bool, budget: &mut Budget) -> Result<Vec<Triangle>> {
    let expected = area(&q);
    let mut sum = 0.;
    let mut out = vec![];
    let mut start = 0;
    // The ear score depends only on the two neighbours. Keep the original
    // stable tie order but avoid evaluating hypot in every sort comparison.
    let score = |q: &[Point], i: usize| {
        let n = q.len();
        let (a, c) = (q[(i + n - 1) % n], q[(i + 1) % n]);
        (a.u - c.u).abs() + 0.01 * a.distance(c)
    };
    let mut scores = if plane {
        Vec::new()
    } else {
        (0..q.len()).map(|i| score(&q, i)).collect()
    };
    let mut options = Vec::with_capacity(q.len());
    while q.len() >= 3 {
        let n = q.len();
        let mut found = false;
        options.clear();
        for k in 0..n {
            let i = (start + k) % n;
            if side(q[(i + n - 1) % n], q[i], q[(i + 1) % n]) > 1e-13 {
                options.push(i)
            }
        }
        if !plane {
            options.sort_by(|&a, &b| scores[a].total_cmp(&scores[b]));
        }
        for &i in &options {
            let (a, b, c) = (q[(i + n - 1) % n], q[i], q[(i + 1) % n]);
            let ar = side(a, b, c);

            budget.spend(n)?;
            if q.iter().copied().any(|p| {
                side(a, b, p) >= -1e-12
                    && side(b, c, p) >= -1e-12
                    && side(c, a, p) >= -1e-12
                    && p.distance(a) > 1e-10
                    && p.distance(b) > 1e-10
                    && p.distance(c) > 1e-10
            }) {
                continue;
            }
            out.push([a.p, b.p, c.p]);
            sum += ar * 0.5;
            q.remove(i);
            if !plane && q.len() >= 3 {
                scores.remove(i);
                for j in [(i + q.len() - 1) % q.len(), i % q.len()] {
                    scores[j] = score(&q, j);
                }
            }
            start = i;
            found = true;
            break;
        }
        if !found {
            return Err(Invalid);
        }
    }
    if out.is_empty() || (sum - expected).abs() > 1e-7 * expected.abs() {
        return Err(Invalid);
    }
    Ok(out)
}
fn unwrap(a: f64, prev: f64) -> f64 {
    prev + (a - prev + PI).rem_euclid(TAU) - PI
}
pub fn patch(surface: &Surface, rings: Vec<Vec<V>>, budget: &mut Budget) -> Result<Vec<Triangle>> {
    let mut contours = vec![];
    let plane = matches!(surface.form, Form::Plane);
    if !plane && rings.len() != 1 {
        return Err(Unsupported);
    }
    for ring in rings {
        let mut q = Vec::<Point>::new();
        for p in ring {
            let l = surface.f.local(p);
            let (u, v) = if plane {
                (l.0, l.1)
            } else {
                (q.last().map_or(l.angle(), |s| unwrap(l.angle(), s.u)), l.2)
            };
            q.push(Point { p, u, v });
        }
        if q.len() < 3 {
            return Err(Invalid);
        }
        if !plane && (q[0].u - q.last().unwrap().u).abs() >= PI {
            return Err(Unsupported);
        }
        if area(&q).abs() < 1e-12 {
            return Err(Invalid);
        }
        budget.spend(q.len() * q.len())?;
        for (a, b) in edges(&q) {
            if edges(&q).any(|(c, d)| crosses(a, b, c, d)) {
                return Err(Invalid);
            }
        }
        contours.push(q);
    }
    contours.sort_by(|a, b| area(a).abs().total_cmp(&area(b).abs()));
    let mut q = contours.pop().ok_or(Invalid)?;
    if area(&q) < 0. {
        q.reverse()
    }
    let mut tris = clip(bridge(q, contours, budget)?, plane, budget)?;
    if !plane {
        // Refine long interior chords in parameter space. Shared midpoints
        // are evaluated in the same order on both sides of an edge.
        refine(surface, &mut tris, budget)?;
    }
    Ok(tris)
}

fn refine(s: &Surface, tris: &mut Vec<Triangle>, budget: &mut Budget) -> Result<()> {
    let mut i = 0;
    while i < tris.len() {
        budget.spend(1)?;
        if tris.len() > 50000 {
            return Err(Limit);
        }
        let t = tris[i];
        let mut split = false;
        let mut best = (0., 0);
        for j in 0..3 {
            let a = s.f.local(t[j]);
            let b = s.f.local(t[(j + 1) % 3]);
            let span = (unwrap(a.angle(), b.angle()) - b.angle()).abs();
            if span > best.0 {
                best = (span, j)
            }
        }
        if best.0 > PI / 36. + 1e-8 {
            let j = best.1;
            let (x, y, z) = (t[j], t[(j + 1) % 3], t[(j + 2) % 3]);
            let a = s.f.local(x);
            let b = s.f.local(y);
            let m = s.f.at(
                (a.angle().min(b.angle())
                    + unwrap(a.angle().max(b.angle()), a.angle().min(b.angle())))
                    * 0.5,
                (a.radius() + b.radius()) * 0.5,
                (a.2 + b.2) * 0.5,
            );
            tris[i] = [x, m, z];
            tris.push([m, y, z]);
            split = true
        }
        if !split {
            i += 1
        }
    }
    Ok(())
}

// Return indices into the original loops. Coincident seam vertices must
// remain distinct in parameter space even when they share a 3D position.
pub fn indices(
    loops: Vec<Vec<(f64, f64, usize)>>,
    plane: bool,
    budget: &mut Budget,
) -> Result<Vec<[usize; 3]>> {
    let mut rings = vec![];
    for r in loops {
        let q = r
            .into_iter()
            .map(|(u, v, i)| Point {
                p: V(i as f64, 0., 0.),
                u,
                v,
            })
            .collect::<Vec<_>>();
        if q.len() < 3 || area(&q).abs() < 1e-13 {
            return Err(Invalid);
        }
        budget.spend(q.len() * q.len())?;
        rings.push(q);
    }
    let mut outer = rings.remove(0);
    if area(&outer) < 0. {
        outer.reverse()
    }
    let polygon = bridge(outer, rings, budget)?;
    Ok(clip(polygon, plane, budget)?
        .into_iter()
        .map(|t| t.map(|p| p.0 as usize))
        .collect())
}
