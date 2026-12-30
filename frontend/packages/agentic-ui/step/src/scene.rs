//! Traverse occurrence paths, including nodes with both geometry and children.
use crate::{
    assembly::{product, relation},
    geometry::*,
    part21::*,
    shell,
    trim::Budget,
    Error::*,
    Mesh, Result,
};
use std::collections::{BTreeMap, BTreeSet};

const SHAPE: &str = "SHAPE_REPRESENTATION";
const LINK: &str = "SHAPE_REPRESENTATION_RELATIONSHIP";
const BREP: &str = "ADVANCED_BREP_SHAPE_REPRESENTATION";
const OCC: &str = "NEXT_ASSEMBLY_USAGE_OCCURRENCE";
const CONTEXT: &str = "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION";
const ITEM: &str = "ITEM_DEFINED_TRANSFORMATION";
use crate::style::{OccurrenceFill, OVERRIDE};

struct Node {
    product: Id,
    axes: BTreeSet<Id>,
    parts: Vec<Id>,
    children: Vec<(Id, Frame, Option<OccurrenceFill>)>,
}
impl Frame {
    fn identity() -> Self {
        Self {
            o: V::default(),
            x: V(1., 0., 0.),
            y: V(0., 1., 0.),
            z: V(0., 0., 1.),
        }
    }
    fn rotate(&self, p: V) -> V {
        self.x * p.0 + self.y * p.1 + self.z * p.2
    }
    fn compose(&self, f: Frame) -> Self {
        Self {
            o: self.o + self.rotate(f.o),
            x: self.rotate(f.x),
            y: self.rotate(f.y),
            z: self.rotate(f.z),
        }
    }
    fn inverse(self) -> Self {
        let Self { x, y, z, .. } = self;
        Self {
            o: self.local(V::default()),
            x: V(x.0, y.0, z.0),
            y: V(x.1, y.1, z.1),
            z: V(x.2, y.2, z.2),
        }
    }
}

fn nodes(f: &File, scale: f64, angle: f64) -> Result<BTreeMap<Id, Node>> {
    let mut nodes = BTreeMap::new();
    let mut products = BTreeSet::new();
    let mut linked = BTreeSet::new();
    let mut properties = BTreeMap::new();
    for i in f.ids("SHAPE_DEFINITION_REPRESENTATION") {
        let a = f.args(i, "SHAPE_DEFINITION_REPRESENTATION", 2)?;
        let rep = id(a[1])?;
        // A validation property may have its own SHAPE_REPRESENTATION
        // referring to an already placed body. It is not a new occurrence.
        let definition = id(a[0])?;
        if f.kind(definition)? == "PROPERTY_DEFINITION" {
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
        let pd = product(f, a[0])?;
        f.args(pd, "PRODUCT_DEFINITION", 4)?;
        let direct = f.kind(rep)? == BREP;
        if direct {
            linked.insert(rep);
        }
        let shape = f.args(rep, if direct { BREP } else { SHAPE }, 3)?;
        if !products.insert(pd)
            || nodes.contains_key(&rep)
            || f.scale(id(shape[2])?)? != scale
            || f.angle_scale(id(shape[2])?)? != angle
        {
            return Err(Unsupported);
        }
        let mut node = Node {
            product: pd,
            axes: BTreeSet::new(),
            parts: vec![],
            children: vec![],
        };
        for k in refs(shape[1])? {
            match f.kind(k)? {
                "AXIS2_PLACEMENT_3D" if node.axes.insert(k) => {}
                "SHELL_BASED_SURFACE_MODEL" => node.parts.push(k),
                "COMPOSITE_TEXT_WITH_EXTENT"
                | "LEADER_DIRECTED_CALLOUT"
                | "TEXT_LITERAL_WITH_EXTENT" => {}
                "MANIFOLD_SOLID_BREP" | "BREP_WITH_VOIDS" if direct => node.parts.push(k),
                _ => return Err(Unsupported),
            }
        }
        if direct && node.parts.is_empty() {
            return Err(Incomplete);
        }
        nodes.insert(rep, node);
    }
    let direct_count = linked.len();
    for i in f.ids(LINK) {
        let a = f.args(i, LINK, 4)?;
        // Plain (non-transforming) representation links are emitted in
        // either order. The product-bearing shape is the owner in both.
        let (a, b) = (id(a[2])?, id(a[3])?);
        let (owner, rep) = match (f.kind(a)?, f.kind(b)?) {
            (SHAPE, BREP) => (a, b),
            (BREP, SHAPE) => (b, a),
            _ => return Err(Unsupported),
        };
        let b = f.args(rep, BREP, 3)?;
        let parts = refs(b[1])?
            .into_iter()
            .filter(|&p| f.kind(p) != Ok("AXIS2_PLACEMENT_3D"))
            .collect::<Vec<_>>();
        if !linked.insert(rep)
            || parts.is_empty()
            || f.scale(id(b[2])?)? != scale
            || f.angle_scale(id(b[2])?)? != angle
        {
            return Err(Invalid);
        }
        nodes.get_mut(&owner).ok_or(Invalid)?.parts.extend(parts);
    }
    let owners: BTreeMap<_, _> = nodes.values().map(|node| (node.product, node)).collect();
    for (&rep, pd) in &properties {
        let owner = owners.get(pd).ok_or(Incomplete)?;
        if nodes.contains_key(&rep) {
            return Err(Invalid);
        }
        let prop = f.args(rep, SHAPE, 3)?;
        for item in refs(prop[1])? {
            if !owner.parts.contains(&item)
                && !matches!(
                    f.kind(item)?,
                    "CARTESIAN_POINT" | "MEASURE_REPRESENTATION_ITEM"
                )
            {
                return Err(Unsupported);
            }
        }
    }
    if linked.len() != f.ids(BREP).count()
        || products.len() != f.ids("PRODUCT_DEFINITION").count()
        || nodes.len() + properties.len() != f.ids(SHAPE).count() + direct_count
    {
        return Err(Incomplete);
    }
    Ok(nodes)
}

fn graph(f: &File, nodes: &mut BTreeMap<Id, Node>, scale: f64) -> Result<Id> {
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
    let mut seen = BTreeSet::new();
    let mut transforms = BTreeSet::new();
    let mut sources = BTreeMap::<Id, BTreeSet<Id>>::new();
    for i in f.ids(CONTEXT) {
        let a = f.args(i, CONTEXT, 2)?;
        let link = id(a[0])?;
        let (child, parent, t) = relation(f, link)?;
        let usage = product(f, a[1])?;
        let u = f.args(usage, OCC, 6)?;
        let m = f.args(t, ITEM, 4)?;
        let (src, dst) = (id(m[2])?, id(m[3])?);
        let c = nodes.get(&child).ok_or(Incomplete)?;
        if c.product != id(u[4])?
            || !seen.insert(usage)
            || !transforms.insert(t)
            || !c.axes.contains(&src)
        {
            return Err(Invalid);
        }
        // Repeated placements can name distinct source frames on the
        // same definition. Validate each independently against its own item.
        sources.entry(child).or_default().insert(src);
        let p = nodes.get_mut(&parent).ok_or(Incomplete)?;
        if p.product != id(u[3])? || !p.axes.remove(&dst) {
            return Err(Invalid);
        }
        let mut pose = f.frame(dst)?.compose(f.frame(src)?.inverse());
        pose.o = pose.o * scale;
        p.children.push((child, pose, colors.remove(&link)));
        roots.remove(&child);
    }
    if roots.len() != 1 || !colors.is_empty() {
        return Err(Incomplete);
    }
    let root = *roots.first().ok_or(Invalid)?;
    for (&k, node) in nodes.iter() {
        if k == root {
            // Some writers include the world frame, others only target axes.
            if node.axes.len() > 1 {
                return Err(Invalid);
            }
            if let Some(&axis) = node.axes.first() {
                f.frame(axis)?;
            }
        } else if sources.get(&k) != Some(&node.axes) {
            return Err(Invalid);
        }
    }
    // The presentation context may map back to the root. Geometry items in
    // product nodes are restricted above, so this is never another occurrence.
    let mut drawings = BTreeSet::new();
    for view in f.ids("DRAUGHTING_MODEL") {
        for item in refs(f.args(view, "DRAUGHTING_MODEL", 3)?[1])? {
            if f.kind(item)? == "MAPPED_ITEM" {
                drawings.insert(item);
            }
        }
    }
    for i in f.ids("MAPPED_ITEM") {
        let a = f.args(i, "MAPPED_ITEM", 3)?;
        let map = f.args(id(a[1])?, "REPRESENTATION_MAP", 2)?;
        let mapped = id(map[1])?;
        if mapped == root && map[0] == a[2] {
            continue;
        }
        let source = id(map[0])?;
        if !drawings.contains(&i) || !nodes.get(&mapped).is_some_and(|n| n.axes.contains(&source)) {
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
    // A lower-numbered auxiliary representation can carry a different
    // measure context. Take model units from a product representation.
    let mut context = None;
    for sdr in f.ids("SHAPE_DEFINITION_REPRESENTATION") {
        let binding = f.args(sdr, "SHAPE_DEFINITION_REPRESENTATION", 2)?;
        if f.kind(id(binding[0])?)? == "PRODUCT_DEFINITION_SHAPE" {
            let rep = id(binding[1])?;
            let kind = f.kind(rep)?;
            if !matches!(kind, SHAPE | BREP) {
                return Err(Unsupported);
            }
            context = Some(id(f.args(rep, kind, 3)?[2])?);
            break;
        }
    }
    let context = context.ok_or(Incomplete)?;
    let scale = f.scale(context)?;
    let angle = f.angle_scale(context)?;
    let mut nodes = nodes(f, scale, angle)?;
    let root = graph(f, &mut nodes, scale)?;
    let mut parts = BTreeSet::new();
    for node in nodes.values() {
        for &p in &node.parts {
            if !parts.insert(p) {
                return Err(Invalid);
            }
        }
    }
    if parts.len() > 512 || f.ids("ADVANCED_FACE").count() > 16384 {
        return Err(Limit);
    }
    let mut mesh = Mesh::default();
    let ranges = shell::build(f, parts, scale, angle, &mut mesh)?;
    let mut stack = vec![(root, Frame::identity(), None::<OccurrenceFill>, 0)];
    let mut fills = Vec::new();
    let mut matched = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut vertices = Budget(2_000_000);
    let mut triangles = Budget(2_000_000);
    let mut paths = Budget(4096);
    while let Some((key, pose, fill, depth)) = stack.pop() {
        if depth > 32 {
            return Err(Limit);
        }
        // Depth-first traversal keeps one style slot per active ancestor.
        // A child's fill can supersede a parent's without leaking to siblings.
        fills.truncate(depth);
        fills.push(fill);
        let node = &nodes[&key];
        seen.insert(key);
        for p in &node.parts {
            if mesh.instances.len() >= 512 {
                return Err(Limit);
            }
            let [v, n, i, m] = ranges[p];
            vertices.spend(n)?;
            triangles.spend(m / 3)?;
            let mut row = [0.; 20];
            for (j, x) in [v, n, i, m].iter().enumerate() {
                row[j] = *x as f32
            }
            for (chunk, axis) in row[4..16]
                .as_chunks_mut::<3>()
                .0
                .iter_mut()
                .zip([pose.x, pose.y, pose.z, pose.o])
            {
                chunk.copy_from_slice(&axis.position()?);
            }
            for fill in fills.iter().flatten() {
                if fill.part.is_none_or(|target| target == *p) {
                    matched.insert(fill.link);
                    row[16..19].copy_from_slice(&fill.color);
                    row[19] = 1.;
                }
            }
            mesh.instances.push(row);
            mesh.record_body(*p, i, m, f.kind(*p)? == "SHELL_BASED_SURFACE_MODEL");
        }
        paths.spend(node.children.len())?;
        for &(c, t, fill) in node.children.iter().rev() {
            stack.push((c, pose.compose(t), fill, depth + 1))
        }
    }
    if matched.len() != f.ids(OVERRIDE).count()
        || seen.len() != nodes.len()
        || mesh.instances.is_empty()
    {
        return Err(Incomplete);
    }
    Ok(mesh)
}
