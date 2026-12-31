//! Improve the diagonals of a constrained triangulation before subdividing.
//! Boundary edges are never flipped. Test convexity in UV, quality in 3D.
use crate::{geometry::V, part21::Id, patch::Vertex, trim::Budget, Result};
use std::collections::{BTreeSet, HashMap};
fn orientation(a: Vertex, b: Vertex, c: Vertex) -> f64 {
    (b.u - a.u) * (c.v - a.v) - (c.u - a.u) * (b.v - a.v)
}
fn quality(a: Vertex, b: Vertex, c: Vertex) -> f64 {
    let x = b.p - a.p;
    let y = c.p - a.p;
    let z = b.p - c.p;
    let n = x.cross(y);
    let den = (x.dot(x) + y.dot(y) + z.dot(z)).max(1e-24);
    n.dot(n) / (den * den)
}
fn aligned(a: Vertex, b: Vertex, c: Vertex, sign: f64) -> bool {
    let n = (b.p - a.p).cross(c.p - a.p);
    n.dot(a.normal + b.normal + c.normal) * sign > 0.
}
// A pass uses the original neighbours. After a swap neither triangle may
// participate again until adjacency has been rebuilt.
fn flip(
    p: &[Vertex],
    t: &mut [[usize; 3]],
    budget: &mut Budget,
    rounds: usize,
    accept: impl Fn([usize; 4], f64) -> bool,
) -> Result<()> {
    let mut edges = HashMap::<(usize, usize), (usize, usize)>::new();
    let mut changed = vec![0; t.len()];
    for pass in 1..=rounds {
        budget.spend(t.len() * 3)?;
        edges.clear();
        let mut flips = 0;
        for i in 0..t.len() {
            for j in 0..3 {
                let (a, b, c) = (t[i][j], t[i][(j + 1) % 3], t[i][(j + 2) % 3]);
                let Some(&(k, d)) = edges.get(&(b, a)) else {
                    edges.insert((a, b), (i, c));
                    continue;
                };
                if changed[k] == pass || d == c {
                    continue;
                }
                let (x, y, z, w) = (p[a], p[b], p[c], p[d]);
                let side = orientation(x, y, z).signum();
                if orientation(z, w, y) * side <= 1e-14 || orientation(w, z, x) * side <= 1e-14 {
                    continue;
                }
                if accept([a, b, c, d], side) {
                    t[i] = [c, d, b];
                    t[k] = [d, c, a];
                    changed[i] = pass;
                    changed[k] = pass;
                    flips += 1;
                    break;
                }
            }
        }
        if flips == 0 {
            break;
        }
    }
    Ok(())
}

pub fn improve(
    p: &[Vertex],
    t: &mut [[usize; 3]],
    trims: &[[Id; 2]],
    budget: &mut Budget,
) -> Result<()> {
    let same = |a: usize, b: usize| trims[a].iter().any(|&id| id != 0 && trims[b].contains(&id));
    flip(p, t, budget, 48, |[a, b, c, d], side| {
        let [x, y, z, w] = [a, b, c, d].map(|i| p[i]);
        let before = quality(x, y, z).min(quality(y, x, w));
        let after = quality(z, w, y).min(quality(w, z, x));
        // A fan made entirely of samples on one curved trim can
        // fold over itself and overlap the opposite face's fan.
        // Prefer an interior diagonal, but only within a convex UV
        // quad whose new triangles agree with the surface normals.
        let valid_before = aligned(x, y, z, side) && aligned(y, x, w, side);
        let valid_after = aligned(z, w, y, side) && aligned(w, z, x, side);
        match (valid_before, valid_after) {
            (true, false) => false,
            (false, true) => true,
            _ if same(a, b) != same(c, d) => valid_after && !same(c, d),
            _ => after > before * 1.0001,
        }
    })
}

// A long, curved chord can look well-shaped in space even when the
// triangle is nearly collinear in parameter space.
fn uv_quality(a: Vertex, b: Vertex, c: Vertex) -> f64 {
    let d = |p: Vertex, q: Vertex| (p.u - q.u).powi(2) + (p.v - q.v).powi(2);
    orientation(a, b, c).abs() / (d(a, b) + d(b, c) + d(c, a)).max(1e-25)
}

fn stable(a: Vertex, b: Vertex, c: Vertex, scale: f64, sign: f64) -> bool {
    let quant = |v: V| {
        let [x, y, z] = (v * scale).array();
        V(x.into(), y.into(), z.into())
    };
    let (x, y, z) = (quant(a.p), quant(b.p), quant(c.p));
    let n = (y - x).cross(z - x);
    // Near perpendicular normals make a narrow fan unstable after the
    // f32 transform. Check both coordinate representations.
    let length = n.norm();
    n.dot(a.normal + b.normal + c.normal) * sign > length * 1e-5
        && length > 1e-15
        && aligned(a, b, c, sign)
}

pub fn repair(
    p: &[Vertex],
    t: &mut [[usize; 3]],
    budget: &mut Budget,
    scale: f64,
    sign: f64,
    fits: impl Fn(Vertex, Vertex) -> bool,
) -> Result<()> {
    budget.spend(t.len())?;
    let ok = |a, b, c| stable(a, b, c, scale, sign);
    if t.iter().all(|tri| {
        let [a, b, c] = tri.map(|k| p[k]);
        ok(a, b, c)
    }) {
        return Ok(());
    }
    flip(p, t, budget, 14, |[a, b, c, d], side| {
        let [x, y, z, w] = [a, b, c, d].map(|i| p[i]);
        if side != sign {
            return false;
        }
        let old = u8::from(ok(x, y, z)) + u8::from(ok(y, x, w));
        let new = u8::from(ok(z, w, y)) + u8::from(ok(w, z, x));
        let before = uv_quality(x, y, z).min(uv_quality(y, x, w));
        let after = uv_quality(z, w, y).min(uv_quality(w, z, x));
        (new > old || (new == old && after > before * 1.0001)) && fits(z, w)
    })
}

// Remove only a subdivision vertex of a folded triangle. Neither the
// ordered trim samples nor any other face is ever modified.
pub fn collapse_folds(
    p: &mut Vec<Vertex>,
    t: &mut Vec<[usize; 3]>,
    cut: usize,
    scale: f64,
    sign: f64,
    budget: &mut Budget,
    fits: impl Fn(Vertex, Vertex) -> bool,
) -> Result<()> {
    let original = t.len();
    let ok = |tri: [usize; 3]| {
        let [a, b, c] = tri.map(|i| p[i]);
        stable(a, b, c, scale, sign)
    };
    for _ in 0..8 {
        budget.spend(t.len())?;
        if t.iter().all(|&tr| ok(tr)) {
            break;
        }
        budget.spend(t.len() * 3 + p.len())?;
        let mut links = vec![Vec::new(); p.len()];
        let mut used = vec![false; t.len()];
        for (i, &tr) in t.iter().enumerate() {
            for j in tr {
                links[j].push(i);
            }
        }
        let mut removed_faces = vec![false; t.len()];
        'next: for i in 0..t.len() {
            if used[i] || ok(t[i]) {
                continue;
            }
            let mut candidates = vec![];
            for a in t[i] {
                if a < cut {
                    continue;
                }
                for b in t[i] {
                    if a != b {
                        candidates.push((a, b))
                    }
                }
            }

            candidates.sort_by(|&(a, b), &(c, d)| {
                (p[a].p - p[b].p)
                    .norm()
                    .total_cmp(&(p[c].p - p[d].p).norm())
            });
            'candidate: for (a, b) in candidates {
                budget.spend(links[a].len() + links[b].len())?;
                if links[a].iter().chain(&links[b]).any(|&j| used[j]) {
                    continue;
                }
                let mut represented = false;
                let mut removed = Vec::with_capacity(2);
                let mut replacements = vec![];
                let mut adjacent = BTreeSet::new();
                let mut common = BTreeSet::new();
                for &j in &links[a] {
                    let tri = t[j];
                    let new = tri.map(|v| if v == a { b } else { v });
                    for x in tri {
                        if x != a && x != b {
                            adjacent.insert(x);
                        }
                    }
                    if tri.contains(&b) {
                        removed.push(j);
                        for x in tri {
                            if x != a && x != b {
                                common.insert(x);
                            }
                        }
                        continue;
                    }
                    let [x, y, z] = new.map(|v| p[v]);
                    if orientation(x, y, z) * sign <= 1e-15 || !ok(new) {
                        continue 'candidate;
                    }
                    // A chord test alone could flatten a peak. Check the
                    // old point at its UV within the replacement fan too.
                    let w = orientation(x, y, z);
                    let weights = [
                        orientation(p[a], y, z) / w,
                        orientation(x, p[a], z) / w,
                        orientation(x, y, p[a]) / w,
                    ];
                    if weights.iter().all(|&n| n >= -1e-8) {
                        let [l, m, n] = weights;
                        let delta = (p[a].p - (x.p * l + y.p * m + z.p * n)).norm() * scale;
                        if delta <= 0.032 {
                            represented = true;
                        }
                    }
                    replacements.push((j, new));
                }
                // Edge contraction link condition: only the two opposite
                // vertices of this interior edge may be common neighbours.
                if !represented || removed.len() != 2 || common.len() != 2 {
                    continue;
                }
                if links[b].iter().any(|&j| {
                    t[j].iter()
                        .any(|x| adjacent.contains(x) && !common.contains(x))
                }) {
                    continue;
                }
                for x in adjacent {
                    if !common.contains(&x) && !fits(p[b], p[x]) {
                        continue 'candidate;
                    }
                }
                for &j in &links[a] {
                    used[j] = true;
                }
                for (j, new) in replacements {
                    t[j] = new;
                }
                for j in removed {
                    removed_faces[j] = true;
                }
                continue 'next;
            }
        }
        let mut i = 0;
        let before = t.len();
        t.retain(|_| {
            i += 1;
            !removed_faces[i - 1]
        });
        if t.len() == before {
            break;
        }
    }
    if t.len() != original {
        // Keep the trim prefix stable, compact the unused interior vertices.
        let mut map = vec![usize::MAX; p.len()];
        for &i in t.iter().flatten() {
            map[i] = 0;
        }
        let mut next = 0;
        let mut idx = 0;
        p.retain(|_| {
            let keep = idx < cut || map[idx] != usize::MAX;
            if keep {
                map[idx] = next;
                next += 1;
            }
            idx += 1;
            keep
        });
        for i in t.iter_mut().flatten() {
            *i = map[*i];
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folded_pair_changes_diagonal_only_if_the_replacement_fits() {
        let vertex = |u, v, x, y| Vertex {
            u,
            v,
            p: V(x, y, 0.),
            normal: V(0., 0., 1.),
        };
        let p = [
            vertex(0., 0., 0., 0.),
            vertex(1., 0., 0.2, 0.8),
            vertex(1., 1., 1., 1.),
            vertex(0., 1., 0., 1.),
        ];
        let mut t = [[0, 1, 2], [0, 2, 3]];
        let old = t;
        repair(&p, &mut t, &mut Budget(100), 1., 1., |_, _| false).unwrap();
        assert_eq!(t, old);
        repair(&p, &mut t, &mut Budget(100), 1., 1., |_, _| true).unwrap();
        for [a, b, c] in t {
            assert!(aligned(p[a], p[b], p[c], 1.));
            assert!([a, b, c].contains(&1) && [a, b, c].contains(&3));
        }
    }

    #[test]
    fn folded_fan_preserves_every_trim_and_cannot_erase_a_peak() {
        let fan = [[0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4]];
        let v = |u, v| Vertex {
            p: V(u, v, 0.),
            u,
            v,
            normal: V(0., 0., 1.),
        };
        let ring = [v(0., 0.), v(1., 0.), v(1., 1.), v(0., 1.)];
        for (height, cut, fits, keep) in [
            (0., 4, true, false),
            (0.1, 4, true, true),
            (0., 5, true, true),
            (0., 4, false, true),
        ] {
            let mut p = ring.to_vec();
            p.push(Vertex {
                p: V(0.5, -0.001, height),
                ..v(0.5, 0.001)
            });
            let mut t = fan.to_vec();
            collapse_folds(&mut p, &mut t, cut, 1., 1., &mut Budget(500), |_, _| fits).unwrap();
            for i in 0..4 {
                assert_eq!(p[i].p.array(), ring[i].p.array());
                assert_eq!(
                    t.iter()
                        .filter(|tri| tri.contains(&i) && tri.contains(&((i + 1) % 4)))
                        .count(),
                    1
                );
            }
            if keep {
                assert_eq!(t, fan)
            } else {
                assert_eq!(p.len(), 4);
                assert_eq!(t.len(), 2);
                for [a, b, c] in t {
                    assert!(stable(p[a], p[b], p[c], 1., 1.));
                }
            }
        }
    }
}
