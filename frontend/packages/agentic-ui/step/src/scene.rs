//! Traverse occurrence paths, including nodes with both geometry and children,
//! geometric MAPPED_ITEM instances (rigid, scaled, or mirrored), cross-product
//! multi-unit assemblies, GBSR bounded surfaces, swept solids, and per-face /
//! per-part appearance overrides via zero-orphan prototype baking.
use crate::{
    assembly::{product, relation},
    geometry::*,
    part21::*,
    representation::{gbsr_content, gbsr_is_auxiliary, is_surface_only_part, GBSR},
    shell,
    style::{Appearance, OccurrenceFill, OverrideTarget, OVERRIDE},
    trim::Budget,
    Error::*,
    Mesh, Result,
};
use std::collections::{BTreeMap, BTreeSet};

const SHAPE: &str = "SHAPE_REPRESENTATION";
const LINK: &str = "SHAPE_REPRESENTATION_RELATIONSHIP";
const BREP: &str = "ADVANCED_BREP_SHAPE_REPRESENTATION";
const SURFACES: &str = "MANIFOLD_SURFACE_SHAPE_REPRESENTATION";
const CSG_REP: &str = "CSG_SHAPE_REPRESENTATION";
const SWEPT_REP: &str = "CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION";
const OCC: &str = "NEXT_ASSEMBLY_USAGE_OCCURRENCE";
const CONTEXT: &str = "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION";
const ITEM: &str = "ITEM_DEFINED_TRANSFORMATION";

fn is_direct_geom_rep(kind: &str) -> bool {
    matches!(kind, BREP | SURFACES | CSG_REP | SWEPT_REP | GBSR)
}

fn is_supported_part(kind: &str) -> bool {
    matches!(
        kind,
        "MANIFOLD_SOLID_BREP"
            | "BREP_WITH_VOIDS"
            | "SHELL_BASED_SURFACE_MODEL"
            | "FACE_BASED_SURFACE_MODEL"
            | "CSG_SOLID"
            | "EXTRUDED_AREA_SOLID"
            | "REVOLVED_AREA_SOLID"
            | "EXTRUDED_FACE_SOLID"
            | "REVOLVED_FACE_SOLID"
    )
}

struct Node {
    product: Option<Id>,
    scale: f64,
    angle: f64,
    axes: BTreeSet<Id>,
    parts: Vec<Id>,
    mapped_items: Vec<Id>,
    children: Vec<(Id, Transform, Vec<OccurrenceFill>)>,
}

fn parse_rep_node(
    f: &File,
    rep: Id,
    product_id: Option<Id>,
    linked: &mut BTreeSet<Id>,
) -> Result<Node> {
    let kind = f.kind(rep)?;
    let direct = is_direct_geom_rep(kind);
    if !direct && kind != SHAPE {
        return Err(Unsupported);
    }
    if direct {
        linked.insert(rep);
    }
    let shape = f.args(rep, kind, 3)?;
    let ctx = id(shape[2])?;
    let scale = f.scale(ctx)?;
    let angle = f.angle_scale(ctx)?;
    if kind == GBSR {
        let c = gbsr_content(f, rep)?;
        return Ok(Node {
            product: product_id,
            scale,
            angle,
            axes: c.axes,
            parts: c.parts,
            mapped_items: c.mapped_items,
            children: vec![],
        });
    }
    let mut node = Node {
        product: product_id,
        scale,
        angle,
        axes: BTreeSet::new(),
        parts: vec![],
        mapped_items: vec![],
        children: vec![],
    };
    for k in refs(shape[1])? {
        let ik = f.kind(k)?;
        if ik == "AXIS2_PLACEMENT_3D" || f.is_transform_operator_3d(k)? {
            if !node.axes.insert(k) {
                return Err(Unsupported);
            }
            continue;
        }
        match ik {
            "MAPPED_ITEM" => {
                if node.mapped_items.contains(&k) {
                    return Err(Invalid);
                }
                node.mapped_items.push(k);
            }
            "SHELL_BASED_SURFACE_MODEL"
            | "FACE_BASED_SURFACE_MODEL"
            | "CSG_SOLID"
            | "EXTRUDED_AREA_SOLID"
            | "REVOLVED_AREA_SOLID"
            | "EXTRUDED_FACE_SOLID"
            | "REVOLVED_FACE_SOLID" => node.parts.push(k),
            "COMPOSITE_TEXT_WITH_EXTENT"
            | "LEADER_DIRECTED_CALLOUT"
            | "TEXT_LITERAL_WITH_EXTENT"
            | "GEOMETRIC_CURVE_SET"
            | "COMPOSITE_TEXT"
            | "TEXT_LITERAL" => {}
            "MANIFOLD_SOLID_BREP" | "BREP_WITH_VOIDS" if direct => node.parts.push(k),
            _ => return Err(Unsupported),
        }
    }
    if direct && node.parts.is_empty() && node.mapped_items.is_empty() {
        return Err(Incomplete);
    }
    Ok(node)
}

fn nodes(f: &File) -> Result<(BTreeMap<Id, Node>, BTreeSet<Id>)> {
    let mut nodes = BTreeMap::new();
    let mut products = BTreeSet::new();
    let mut linked = BTreeSet::new();
    let mut properties = BTreeMap::new();
    let mut aux_reps = BTreeSet::new();
    for i in f.ids("SHAPE_DEFINITION_REPRESENTATION") {
        let a = f.args(i, "SHAPE_DEFINITION_REPRESENTATION", 2)?;
        let rep = id(a[1])?;
        let definition = id(a[0])?;
        match f.kind(definition)? {
            "PROPERTY_DEFINITION" => {
                let target = id(f.args(definition, "PROPERTY_DEFINITION", 3)?[2])?;
                let owner = if f.kind(target)? == "SHAPE_ASPECT" {
                    id(f.args(target, "SHAPE_ASPECT", 4)?[2])?
                } else {
                    target
                };
                let pd = id(f.args(owner, "PRODUCT_DEFINITION_SHAPE", 3)?[2])?;
                if properties.insert(rep, pd).is_some() {
                    return Err(Invalid);
                }
                continue;
            }
            "SHAPE_ASPECT" => {
                aux_reps.insert(rep);
                continue;
            }
            "PRODUCT_DEFINITION_SHAPE" => {}
            _ => return Err(Unsupported),
        }
        let pd = product(f, a[0])?;
        if f.kind(pd)? != "PRODUCT_DEFINITION" {
            // Non-product feature/aspect SDRs (handled by shell auxiliary filter).
            aux_reps.insert(rep);
            continue;
        }
        f.args(pd, "PRODUCT_DEFINITION", 4)?;
        let rk = f.kind(rep)?;
        if (rk == GBSR && gbsr_is_auxiliary(f, rep)?)
            || (rk == "TESSELLATED_SHAPE_REPRESENTATION"
                && crate::tessellated::is_auxiliary_coord_tess_rep(f, rep)?)
        {
            aux_reps.insert(rep);
            continue;
        }
        if !products.insert(pd) || nodes.contains_key(&rep) {
            return Err(Unsupported);
        }
        let node = parse_rep_node(f, rep, Some(pd), &mut linked)?;
        nodes.insert(rep, node);
    }

    // Pre-collect LINK edges and representations targeted by any MAPPED_ITEM so
    // LINKs and MAPPED_ITEMs expand together in a single fixed-point pass without
    // losing un-SDR'd LINK owners or duplicating shared direct representations.
    let mut all_mapped_targets = BTreeSet::new();
    for mi in f.ids("MAPPED_ITEM") {
        let a = f.args(mi, "MAPPED_ITEM", 3)?;
        let map = f.args(id(a[1])?, "REPRESENTATION_MAP", 2)?;
        all_mapped_targets.insert(id(map[1])?);
    }
    let mut link_pairs: BTreeMap<Id, Vec<(Id, &str)>> = BTreeMap::new();
    let mut seen_link_reps = BTreeSet::new();
    for i in f.ids(LINK) {
        let a = f.args(i, LINK, 4)?;
        let (a_id, b_id) = (id(a[2])?, id(a[3])?);
        let (ka, kb) = (f.kind(a_id)?, f.kind(b_id)?);
        let (owner, rep, rk) = match (ka, kb) {
            (SHAPE, k) if is_direct_geom_rep(k) => (a_id, b_id, k),
            (k, SHAPE) if is_direct_geom_rep(k) => (b_id, a_id, k),
            _ => return Err(Unsupported),
        };
        if !seen_link_reps.insert(rep) {
            return Err(Invalid);
        }
        if aux_reps.contains(&owner) || (rk == GBSR && gbsr_is_auxiliary(f, rep)?) {
            aux_reps.insert(rep);
            continue;
        }
        link_pairs.entry(owner).or_default().push((rep, rk));
    }

    // Unified fixed-point expansion of LINKs and geometric MAPPED_ITEMs.
    let mut mapped_reps = BTreeSet::new();
    let mut queue: Vec<Id> = nodes.keys().copied().collect();
    let mut expanded_mapped = BTreeSet::new();
    while let Some(nid) = queue.pop() {
        let (owner_scale, owner_angle) = (nodes[&nid].scale, nodes[&nid].angle);
        if let Some(children) = link_pairs.remove(&nid) {
            for (rep, rk) in children {
                let rep_shape = f.args(rep, rk, 3)?;
                let rep_ctx = id(rep_shape[2])?;
                let (rep_scale, rep_angle) = (f.scale(rep_ctx)?, f.angle_scale(rep_ctx)?);
                // Same-product LINK must always agree on length and angle units
                // (prevents ambiguous mixed contexts within one product).
                if rep_scale != owner_scale || rep_angle != owner_angle {
                    return Err(Unsupported);
                }
                if all_mapped_targets.contains(&rep) {
                    if nodes.get(&rep).is_some_and(|n| n.product.is_some()) {
                        return Err(Invalid);
                    }
                    mapped_reps.insert(rep);
                    if let std::collections::btree_map::Entry::Vacant(e) = nodes.entry(rep) {
                        let child_node = parse_rep_node(f, rep, None, &mut linked)?;
                        e.insert(child_node);
                        queue.push(rep);
                    }
                    nodes.get_mut(&nid).unwrap().children.push((
                        rep,
                        Transform::identity(),
                        Vec::new(),
                    ));
                } else if rk == GBSR {
                    let c = gbsr_content(f, rep)?;
                    if !linked.insert(rep) {
                        return Err(Invalid);
                    }
                    let target_node = nodes.get_mut(&nid).unwrap();
                    target_node.parts.extend(c.parts);
                    for mi in c.mapped_items {
                        if target_node.mapped_items.contains(&mi) {
                            return Err(Invalid);
                        }
                        target_node.mapped_items.push(mi);
                    }
                } else {
                    let mut parts = Vec::new();
                    let mut mapped = Vec::new();
                    for p in refs(rep_shape[1])? {
                        let pk = f.kind(p)?;
                        if pk == "AXIS2_PLACEMENT_3D" || f.is_transform_operator_3d(p)? {
                            continue;
                        }
                        match pk {
                            "GEOMETRIC_CURVE_SET" | "COMPOSITE_TEXT" | "TEXT_LITERAL" => {}
                            "MAPPED_ITEM" => {
                                if mapped.contains(&p) {
                                    return Err(Invalid);
                                }
                                mapped.push(p);
                            }
                            k if is_supported_part(k) => parts.push(p),
                            _ => return Err(Unsupported),
                        }
                    }
                    if !linked.insert(rep) || (parts.is_empty() && mapped.is_empty()) {
                        return Err(Invalid);
                    }
                    let target_node = nodes.get_mut(&nid).unwrap();
                    target_node.parts.extend(parts);
                    for mi in mapped {
                        if target_node.mapped_items.contains(&mi) {
                            return Err(Invalid);
                        }
                        target_node.mapped_items.push(mi);
                    }
                }
            }
        }
        let items = nodes[&nid].mapped_items.clone();
        for mi in items {
            if !expanded_mapped.insert(mi) {
                continue;
            }
            let a = f.args(mi, "MAPPED_ITEM", 3)?;
            let map = f.args(id(a[1])?, "REPRESENTATION_MAP", 2)?;
            let target_rep = id(map[1])?;
            mapped_reps.insert(target_rep);
            if let std::collections::btree_map::Entry::Vacant(e) = nodes.entry(target_rep) {
                let child_node = parse_rep_node(f, target_rep, None, &mut linked)?;
                e.insert(child_node);
                queue.push(target_rep);
            }
        }
    }
    if !link_pairs.is_empty() {
        return Err(Invalid);
    }

    let owners: BTreeMap<_, _> = nodes
        .values()
        .filter_map(|node| Some((node.product?, node)))
        .collect();
    for (&rep, pd) in &properties {
        let owner = owners.get(pd).ok_or(Incomplete)?;
        if nodes.contains_key(&rep) {
            return Err(Invalid);
        }
        let prop = f.args(rep, SHAPE, 3)?;
        for item in refs(prop[1])? {
            let owned = owner.parts.contains(&item)
                || owner
                    .children
                    .iter()
                    .any(|(c, _, _)| nodes.get(c).is_some_and(|cn| cn.parts.contains(&item)));
            if !owned
                && !matches!(
                    f.kind(item)?,
                    "CARTESIAN_POINT" | "MEASURE_REPRESENTATION_ITEM"
                )
            {
                return Err(Unsupported);
            }
        }
    }
    let aux_direct = aux_reps
        .iter()
        .filter(|&&k| f.kind(k).is_ok_and(is_direct_geom_rep))
        .count();
    let aux_shape = aux_reps.iter().filter(|&&k| f.kind(k) == Ok(SHAPE)).count();
    let mut unlinked_aux_gbsr = 0usize;
    for k in f.ids(GBSR) {
        if !linked.contains(&k) && !aux_reps.contains(&k) && gbsr_is_auxiliary(f, k)? {
            unlinked_aux_gbsr += 1;
        }
    }
    let expected_direct: usize = [BREP, SURFACES, CSG_REP, SWEPT_REP, GBSR]
        .iter()
        .map(|k| f.ids(k).count())
        .sum::<usize>()
        .saturating_sub(aux_direct + unlinked_aux_gbsr);
    let sdr_shape_count = nodes
        .iter()
        .filter(|(&k, _)| f.kind(k) == Ok(SHAPE))
        .count();
    if linked.len() != expected_direct
        || products.len() != f.ids("PRODUCT_DEFINITION").count()
        || sdr_shape_count + properties.len() + aux_shape != f.ids(SHAPE).count()
    {
        return Err(Incomplete);
    }
    Ok((nodes, mapped_reps))
}

fn graph(f: &File, nodes: &mut BTreeMap<Id, Node>, mapped_reps: &BTreeSet<Id>) -> Result<Id> {
    let n = f.ids(OCC).count();
    if n > 2048 || nodes.len() > 2048 {
        return Err(Limit);
    }
    if [
        f.forms(true, true)?,
        f.ids(CONTEXT).count(),
        f.ids(ITEM).count(),
    ]
    .iter()
    .any(|&x| x != n)
    {
        return Err(Incomplete);
    }
    let mut colors = f.occurrence_fills()?;
    let mut roots: BTreeSet<_> = nodes.keys().copied().collect();
    for node in nodes.values() {
        for &(child, _, _) in &node.children {
            roots.remove(&child);
        }
    }
    let mut seen = BTreeSet::new();
    let mut transforms = BTreeSet::new();
    let mut sources = BTreeMap::<Id, BTreeSet<Id>>::new();
    let mut nauo_pairs = BTreeSet::new();

    for i in f.ids(CONTEXT) {
        let a = f.args(i, CONTEXT, 2)?;
        let link = id(a[0])?;
        let (child, parent, t) = relation(f, link)?;
        let usage = product(f, a[1])?;
        let u = f.args(usage, OCC, 6)?;
        let m = f.args(t, ITEM, 4)?;
        let (src, dst) = (id(m[2])?, id(m[3])?);
        let c = nodes.get(&child).ok_or(Incomplete)?;
        let child_scale = c.scale;
        if c.product != Some(id(u[4])?)
            || !seen.insert(usage)
            || !transforms.insert(t)
            || !c.axes.contains(&src)
        {
            return Err(Invalid);
        }
        sources.entry(child).or_default().insert(src);
        let p = nodes.get_mut(&parent).ok_or(Incomplete)?;
        let parent_scale = p.scale;
        if p.product != Some(id(u[3])?) || !p.axes.remove(&dst) {
            return Err(Invalid);
        }
        let pose = f
            .transform(dst)?
            .scaled_origin(parent_scale)
            .compose(f.transform(src)?.scaled_origin(child_scale).inverse()?);
        let link_fills = colors.remove(&link).unwrap_or_default();
        p.children.push((child, pose, link_fills));
        nauo_pairs.insert((parent, child));
        roots.remove(&child);
    }

    // Wire geometric MAPPED_ITEM edges (strictly inside product/mapped nodes).
    let mut geom_mapped_items = BTreeSet::new();
    let mut mapped_dsts = BTreeMap::<Id, BTreeSet<Id>>::new();
    let node_keys: Vec<Id> = nodes.keys().copied().collect();
    for parent in node_keys {
        let parent_scale = nodes[&parent].scale;
        let items = nodes[&parent].mapped_items.clone();
        for mi in items {
            geom_mapped_items.insert(mi);
            let a = f.args(mi, "MAPPED_ITEM", 3)?;
            let map = f.args(id(a[1])?, "REPRESENTATION_MAP", 2)?;
            let src = id(map[0])?;
            let child = id(map[1])?;
            let dst = id(a[2])?;
            let Some(child_node) = nodes.get(&child) else {
                return Err(Incomplete);
            };
            let child_scale = child_node.scale;
            // Reject duplicate NAUO + MAPPED_ITEM edge between the same pair.
            if nauo_pairs.contains(&(parent, child)) {
                return Err(Unsupported);
            }
            let pose = f
                .transform(dst)?
                .scaled_origin(parent_scale)
                .compose(f.transform(src)?.scaled_origin(child_scale).inverse()?);
            mapped_dsts.entry(parent).or_default().insert(dst);
            nodes
                .get_mut(&parent)
                .unwrap()
                .children
                .push((child, pose, Vec::new()));
            roots.remove(&child);
        }
    }
    let pre_mapped_axes: BTreeMap<Id, BTreeSet<Id>> = nodes
        .iter()
        .map(|(&k, node)| (k, node.axes.clone()))
        .collect();
    for (parent, dsts) in mapped_dsts {
        if let Some(node) = nodes.get_mut(&parent) {
            let keep = sources.get(&parent);
            for dst in dsts {
                if !keep.is_some_and(|s| s.contains(&dst)) {
                    node.axes.remove(&dst);
                }
            }
        }
    }

    if roots.len() != 1 || !colors.is_empty() {
        return Err(Incomplete);
    }
    let root = *roots.first().ok_or(Invalid)?;
    for (&k, node) in nodes.iter() {
        if mapped_reps.contains(&k) {
            // Mapped child representations may define arbitrary mapping origins.
            for &axis in &node.axes {
                f.transform(axis)?;
            }
            continue;
        }
        if k == root {
            if node.axes.len() > 1 {
                return Err(Invalid);
            }
            if let Some(&axis) = node.axes.first() {
                f.transform(axis)?;
            }
        } else if sources.get(&k) != Some(&node.axes) {
            return Err(Invalid);
        }
    }

    // Validate all remaining MAPPED_ITEMs (must be root presentation or DRAUGHTING_MODEL).
    let mut drawings = BTreeSet::new();
    for view in f.ids("DRAUGHTING_MODEL") {
        for item in refs(f.args(view, "DRAUGHTING_MODEL", 3)?[1])? {
            if f.kind(item)? == "MAPPED_ITEM" {
                drawings.insert(item);
            }
        }
    }
    for i in f.ids("MAPPED_ITEM") {
        if geom_mapped_items.contains(&i) {
            continue;
        }
        let a = f.args(i, "MAPPED_ITEM", 3)?;
        let map = f.args(id(a[1])?, "REPRESENTATION_MAP", 2)?;
        let mapped = id(map[1])?;
        if mapped == root && map[0] == a[2] {
            continue;
        }
        let source = id(map[0])?;
        if !drawings.contains(&i)
            || !pre_mapped_axes
                .get(&mapped)
                .is_some_and(|axes| axes.contains(&source))
        {
            return Err(Unsupported);
        }
        f.frame(id(a[2])?)?;
    }
    Ok(root)
}

pub fn build(f: &File) -> Result<Mesh> {
    if f.ids(SHAPE).count() > 2048
        || f.ids("SHAPE_DEFINITION_REPRESENTATION").count() > 2048
        || f.ids(LINK).count() > 2048
    {
        return Err(Limit);
    }
    let (mut nodes, mapped_reps) = nodes(f)?;
    if nodes.is_empty() {
        return Err(Incomplete);
    }
    let root = graph(f, &mut nodes, &mapped_reps)?;
    let mut part_units = BTreeMap::new();
    for node in nodes.values() {
        for &p in &node.parts {
            if part_units.insert(p, (node.scale, node.angle)).is_some() {
                return Err(Invalid);
            }
        }
    }
    if part_units.len() > 512 || f.ids("ADVANCED_FACE").count() > 16384 {
        return Err(Limit);
    }

    // Build all unique prototypes into a temporary pool using each node's own units;
    // commit into `out` on demand so non-rigid or overridden instances never leave orphans.
    let mut proto = Mesh::default();
    let proto_ranges = shell::build_with_units(f, part_units, &mut proto)?;
    let mut part_faces: BTreeMap<Id, BTreeSet<Id>> = BTreeMap::new();
    for (&pid, &[_, _, pi, pm]) in &proto_ranges {
        let fset = proto
            .face_ranges
            .iter()
            .filter(|r| {
                let fi = r[2] as usize;
                fi >= pi && fi < pi + pm
            })
            .map(|r| r[0])
            .collect();
        part_faces.insert(pid, fset);
    }

    let mut out = Mesh::default();
    let mut shared_ranges = BTreeMap::new();
    let mut stack = vec![(
        root,
        Transform::identity(),
        Vec::<OccurrenceFill>::new(),
        0usize,
    )];
    let mut fills: Vec<Vec<OccurrenceFill>> = Vec::new();
    let mut active_path: Vec<Id> = Vec::new();
    let mut matched = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut vertices = Budget(2_000_000);
    let mut triangles = Budget(2_000_000);
    let mut paths = Budget(4096);

    while let Some((key, pose, node_fills, depth)) = stack.pop() {
        if depth > 32 {
            return Err(Limit);
        }
        active_path.truncate(depth);
        if active_path.contains(&key) {
            return Err(Invalid);
        }
        active_path.push(key);
        fills.truncate(depth);
        fills.push(node_fills);
        let node = &nodes[&key];
        seen.insert(key);

        for &p in &node.parts {
            let pr = proto_ranges[&p];
            let [_, n, _, m] = pr;
            vertices.spend(n)?;
            triangles.spend(m / 3)?;
            let surface = is_surface_only_part(f, p)?;
            let mut whole_override: Option<Appearance> = None;
            let mut face_overrides: BTreeMap<Id, Appearance> = BTreeMap::new();
            let pf = &part_faces[&p];
            for level in &fills {
                for fill in level {
                    match fill.target {
                        OverrideTarget::Whole => {
                            matched.insert(fill.override_id);
                            whole_override = Some(fill.appearance);
                            face_overrides.clear();
                        }
                        OverrideTarget::Part(target) if target == p => {
                            matched.insert(fill.override_id);
                            whole_override = Some(fill.appearance);
                            face_overrides.clear();
                        }
                        OverrideTarget::Face(fid) if pf.contains(&fid) => {
                            matched.insert(fill.override_id);
                            face_overrides.insert(fid, fill.appearance);
                        }
                        _ => {}
                    }
                }
            }
            out.commit_proto_instance(
                &proto,
                p,
                pr,
                surface,
                pose,
                whole_override,
                &face_overrides,
                &mut shared_ranges,
            )?;
        }
        paths.spend(node.children.len())?;
        for (c, t, c_fills) in node.children.iter().rev() {
            stack.push((*c, pose.compose(*t), c_fills.clone(), depth + 1));
        }
    }
    if matched.len() != f.ids(OVERRIDE).count()
        || seen.len() != nodes.len()
        || out.instances.is_empty()
    {
        return Err(Incomplete);
    }
    Ok(out)
}
