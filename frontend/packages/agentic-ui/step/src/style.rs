use crate::{part21::*, Error::*, Result};
use std::collections::BTreeMap;

fn one(s: &str) -> Result<Id> {
    let r = refs(s)?;
    if r.len() != 1 {
        return Err(Unsupported);
    }
    Ok(r[0])
}

pub(crate) const OVERRIDE: &str = "CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM";
pub const DEFAULT_ROUGHNESS: f32 = 0.72;
pub const DEFAULT_METALNESS: f32 = 0.06;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Appearance {
    pub rgb: [f32; 3],
    pub opacity: f32,
    pub roughness: f32,
    pub metalness: f32,
}

impl Appearance {
    pub fn has_custom_material(&self) -> bool {
        (self.roughness - DEFAULT_ROUGHNESS).abs() > 1e-4
            || (self.metalness - DEFAULT_METALNESS).abs() > 1e-4
    }
}

impl Default for Appearance {
    fn default() -> Self {
        Self {
            rgb: [0.078, 0.275, 0.491],
            opacity: 1.,
            roughness: DEFAULT_ROUGHNESS,
            metalness: DEFAULT_METALNESS,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum OverrideTarget {
    Whole,
    Part(Id),
    Face(Id),
}

#[derive(Clone, Copy)]
pub(crate) struct OccurrenceFill {
    pub override_id: Id,
    pub target: OverrideTarget,
    pub appearance: Appearance,
}

impl File {
    fn rgb_value(&self, k: Id) -> Result<[f32; 3]> {
        match self.kind(k)? {
            "COLOUR_RGB" => {
                let a = self.args(k, "COLOUR_RGB", 4)?;
                let rgb = [number(a[1])?, number(a[2])?, number(a[3])?];
                if rgb.iter().any(|v| !(0.0..=1.0).contains(v)) {
                    return Err(Invalid);
                }
                Ok(rgb.map(|x| {
                    if x <= 0.04045 {
                        (x / 12.92) as f32
                    } else {
                        ((x + 0.055) / 1.055).powf(2.4) as f32
                    }
                }))
            }
            "DRAUGHTING_PRE_DEFINED_COLOUR" => match self.args(k, self.kind(k)?, 1)?[0] {
                "~WHITE" => Ok([1.; 3]),
                "~BLACK" => Ok([0.; 3]),
                "~RED" => Ok([1., 0., 0.]),
                "~GREEN" => Ok([0., 1., 0.]),
                "~BLUE" => Ok([0., 0., 1.]),
                "~YELLOW" => Ok([1., 1., 0.]),
                "~MAGENTA" => Ok([1., 0., 1.]),
                "~CYAN" => Ok([0., 1., 1.]),
                _ => Err(Unsupported),
            },
            _ => Err(Unsupported),
        }
    }

    pub(crate) fn occurrence_fills(&self) -> Result<BTreeMap<Id, Vec<OccurrenceFill>>> {
        let mut colors: BTreeMap<Id, Vec<OccurrenceFill>> = BTreeMap::new();
        let mut prim_to_csg: BTreeMap<Id, Option<Id>> = BTreeMap::new();
        for csg_id in self.ids("CSG_SOLID") {
            let pid = id(self.args(csg_id, "CSG_SOLID", 2)?[1])?;
            prim_to_csg
                .entry(pid)
                .and_modify(|slot| *slot = None)
                .or_insert(Some(csg_id));
        }
        let mut swept_inner_to_solid: BTreeMap<Id, Option<Id>> = BTreeMap::new();
        for kind in [
            "EXTRUDED_AREA_SOLID",
            "REVOLVED_AREA_SOLID",
            "EXTRUDED_FACE_SOLID",
            "REVOLVED_FACE_SOLID",
        ] {
            for sid in self.ids(kind) {
                let inner = id(self.args(sid, kind, 4)?[1])?;
                swept_inner_to_solid
                    .entry(inner)
                    .and_modify(|slot| *slot = None)
                    .or_insert(Some(sid));
            }
        }
        let mut gs_surfs: std::collections::BTreeSet<Id> = std::collections::BTreeSet::new();
        for gs_id in self.ids("GEOMETRIC_SET") {
            if let Ok(surfs) = crate::representation::geometric_set_surfaces(self, gs_id) {
                gs_surfs.extend(surfs);
            }
        }
        for (n, i) in self.ids(OVERRIDE).enumerate() {
            if n >= 2048 {
                return Err(Limit);
            }
            let s = self.args(i, OVERRIDE, 5)?;
            let ([style], [link]) = (
                refs(s[1])?.try_into().map_err(|_| Unsupported)?,
                refs(s[4])?.try_into().map_err(|_| Unsupported)?,
            );
            // Resolve overridden base item (walk chained OVER_RIDING_STYLED_ITEM if present).
            let mut base_id = id(s[3])?;
            let mut depth = 0u8;
            let target_id = loop {
                depth += 1;
                if depth > 8 {
                    return Err(Invalid);
                }
                match self.kind(base_id)? {
                    "STYLED_ITEM" => break id(self.args(base_id, "STYLED_ITEM", 3)?[2])?,
                    "OVER_RIDING_STYLED_ITEM" => {
                        base_id = id(self.args(base_id, "OVER_RIDING_STYLED_ITEM", 4)?[3])?;
                    }
                    OVERRIDE => {
                        base_id = id(self.args(base_id, OVERRIDE, 5)?[3])?;
                    }
                    _ => return Err(Unsupported),
                }
            };
            let target = match self.kind(target_id)? {
                "MAPPED_ITEM" => OverrideTarget::Whole,
                "MANIFOLD_SOLID_BREP"
                | "BREP_WITH_VOIDS"
                | "SHELL_BASED_SURFACE_MODEL"
                | "FACE_BASED_SURFACE_MODEL"
                | "CSG_SOLID"
                | "EXTRUDED_AREA_SOLID"
                | "REVOLVED_AREA_SOLID"
                | "EXTRUDED_FACE_SOLID"
                | "REVOLVED_FACE_SOLID"
                | "GEOMETRIC_SET"
                | "FACETED_BREP"
                | "TESSELLATED_SOLID"
                | "TESSELLATED_SHELL"
                | "TRIANGULATED_SURFACE_SET"
                | "COMPLEX_TRIANGULATED_SURFACE_SET" => OverrideTarget::Part(target_id),
                "BLOCK"
                | "SPHERE"
                | "RIGHT_CIRCULAR_CYLINDER"
                | "RIGHT_CIRCULAR_CONE"
                | "TORUS" => {
                    let solid_id = prim_to_csg
                        .get(&target_id)
                        .and_then(|v| *v)
                        .ok_or(Unsupported)?;
                    OverrideTarget::Part(solid_id)
                }
                "CURVE_BOUNDED_SURFACE" | "RECTANGULAR_TRIMMED_SURFACE" | "OFFSET_SURFACE" => {
                    match swept_inner_to_solid.get(&target_id) {
                        Some(Some(solid_id)) => OverrideTarget::Part(*solid_id),
                        Some(None) => return Err(Unsupported),
                        None if gs_surfs.contains(&target_id) => OverrideTarget::Face(target_id),
                        None => OverrideTarget::Part(target_id),
                    }
                }
                "ADVANCED_FACE" | "FACE_SURFACE" => match swept_inner_to_solid.get(&target_id) {
                    Some(Some(solid_id)) => OverrideTarget::Part(*solid_id),
                    Some(None) => return Err(Unsupported),
                    None => OverrideTarget::Face(target_id),
                },
                "FACE" | "TRIANGULATED_FACE" | "COMPLEX_TRIANGULATED_FACE" => {
                    OverrideTarget::Face(target_id)
                }
                _ => return Err(Unsupported),
            };
            let appearance = self.fill(style)?.ok_or(Unsupported)?;
            let item_ref = id(s[2])?;
            let child_rep = crate::assembly::relation(self, link)?.0;
            let valid_item = match target {
                OverrideTarget::Whole => item_ref == child_rep,
                OverrideTarget::Part(pid) => {
                    item_ref == child_rep || item_ref == pid || item_ref == target_id
                }
                OverrideTarget::Face(fid) => item_ref == child_rep || item_ref == fid,
            };
            if !valid_item {
                return Err(Invalid);
            }
            let list = colors.entry(link).or_default();
            if list.iter().any(|existing| existing.target == target) {
                return Err(Invalid);
            }
            list.push(OccurrenceFill {
                override_id: i,
                target,
                appearance,
            });
        }
        // Sort deterministically from coarsest to finest (Whole < Part < Face)
        // so same-level overrides do not depend on STEP entity ID ordering.
        for list in colors.values_mut() {
            list.sort_by_key(|f| f.target);
        }
        Ok(colors)
    }

    // Resolve surface fill colour, opacity, and PBR material properties.
    // Boundary-only or curve-only styles carry no surface fill and return
    // Ok(None) so callers fall back to inherited/default material.
    pub fn fill(&self, mut k: Id) -> Result<Option<Appearance>> {
        let mut opacity = 1.0f32;
        let mut roughness = DEFAULT_ROUGHNESS;
        let mut metalness = DEFAULT_METALNESS;
        for _ in 0..8 {
            k = match self.kind(k)? {
                "PRESENTATION_STYLE_ASSIGNMENT" => {
                    let mut surface = None;
                    for style in refs(self.args(k, self.kind(k)?, 1)?[0])? {
                        match self.kind(style)? {
                            "CURVE_STYLE" => {}
                            "SURFACE_STYLE_USAGE" if surface.is_none() => surface = Some(style),
                            _ => return Err(Unsupported),
                        }
                    }
                    let Some(s) = surface else {
                        return Ok(None);
                    };
                    s
                }
                "SURFACE_STYLE_USAGE" => {
                    let a = self.args(k, self.kind(k)?, 2)?;
                    if !matches!(a[0], ".BOTH." | ".POSITIVE." | ".NEGATIVE.") {
                        return Err(Unsupported);
                    }
                    id(a[1])?
                }
                "FILL_AREA_STYLE_COLOUR" => id(self.args(k, self.kind(k)?, 2)?[1])?,
                "SURFACE_SIDE_STYLE" => {
                    let mut fill = None;
                    let mut rendering = None;
                    let mut has_outline = false;
                    for s in refs(self.args(k, self.kind(k)?, 2)?[1])? {
                        match self.kind(s)? {
                            "SURFACE_STYLE_FILL_AREA" if fill.is_none() => fill = Some(s),
                            "SURFACE_STYLE_RENDERING" if rendering.is_none() => {
                                rendering = Some(id(self.args(s, self.kind(s)?, 2)?[1])?)
                            }
                            "SURFACE_STYLE_RENDERING_WITH_PROPERTIES" if rendering.is_none() => {
                                let props = self.args(s, self.kind(s)?, 3)?;
                                rendering = Some(id(props[1])?);
                                for prop in refs(props[2])? {
                                    match self.kind(prop)? {
                                        "SURFACE_STYLE_TRANSPARENT" => {
                                            let t = number(
                                                self.args(prop, "SURFACE_STYLE_TRANSPARENT", 1)?[0],
                                            )?;
                                            if !(0.0..=1.0).contains(&t) {
                                                return Err(Invalid);
                                            }
                                            opacity = (1.0 - t) as f32;
                                        }
                                        "SURFACE_STYLE_REFLECTANCE_AMBIENT" => {
                                            let amb = number(
                                                self.args(
                                                    prop,
                                                    "SURFACE_STYLE_REFLECTANCE_AMBIENT",
                                                    1,
                                                )?[0],
                                            )?;
                                            if amb < 0. {
                                                return Err(Invalid);
                                            }
                                        }
                                        "SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE" => {
                                            let p = self.args(
                                                prop,
                                                "SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE",
                                                2,
                                            )?;
                                            if number(p[0])? < 0. || number(p[1])? < 0. {
                                                return Err(Invalid);
                                            }
                                        }
                                        "SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR" => {
                                            let p = self.args(
                                                prop,
                                                "SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR",
                                                5,
                                            )?;
                                            let amb = number(p[0])?;
                                            let diff = number(p[1])?;
                                            let spec = number(p[2])?;
                                            let exp = number(p[3])?;
                                            if amb < 0.
                                                || diff < 0.
                                                || !(0.0..=1.0).contains(&spec)
                                                || exp < 0.
                                            {
                                                return Err(Invalid);
                                            }
                                            // Validate specular_colour (RGB or predefined colour).
                                            let _spec_rgb = self.rgb_value(id(p[4])?)?;
                                            roughness = ((2.0 / (exp + 2.0)).sqrt() as f32)
                                                .clamp(0.08, 0.95);
                                            metalness = ((spec * 0.85) as f32).clamp(0.0, 0.9);
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            "SURFACE_STYLE_BOUNDARY"
                            | "SURFACE_STYLE_PARAMETER_LINE"
                            | "SURFACE_STYLE_SEGMENTATION_CURVE"
                            | "SURFACE_STYLE_CONTROL_GRID"
                            | "SURFACE_STYLE_SILHOUETTE" => {
                                has_outline = true;
                            }
                            _ => return Err(Unsupported),
                        }
                    }
                    match fill.or(rendering) {
                        Some(next) => next,
                        None if has_outline => return Ok(None),
                        None => return Err(Unsupported),
                    }
                }
                "FILL_AREA_STYLE" => one(self.args(k, self.kind(k)?, 2)?[1])?,
                "SURFACE_STYLE_FILL_AREA" => id(self.args(k, self.kind(k)?, 1)?[0])?,
                "COLOUR_RGB" | "DRAUGHTING_PRE_DEFINED_COLOUR" => {
                    return Ok(Some(Appearance {
                        rgb: self.rgb_value(k)?,
                        opacity,
                        roughness,
                        metalness,
                    }));
                }
                _ => return Err(Unsupported),
            }
        }
        Err(Invalid)
    }
    pub fn colours(&self) -> Result<BTreeMap<Id, Appearance>> {
        let mut colours = BTreeMap::new();
        for (i, k) in self.ids("STYLED_ITEM").enumerate() {
            if i >= 8192 {
                return Err(Limit);
            }
            let args = self.args(k, "STYLED_ITEM", 3)?;
            let id = id(args[2])?;
            if matches!(
                self.kind(id)?,
                "ADVANCED_FACE"
                    | "FACE"
                    | "FACETED_BREP"
                    | "TRIANGULATED_FACE"
                    | "COMPLEX_TRIANGULATED_FACE"
                    | "TESSELLATED_SHELL"
                    | "TESSELLATED_SOLID"
                    | "TRIANGULATED_SURFACE_SET"
                    | "COMPLEX_TRIANGULATED_SURFACE_SET"
                    | "FACE_SURFACE"
                    | "MANIFOLD_SOLID_BREP"
                    | "BREP_WITH_VOIDS"
                    | "SHELL_BASED_SURFACE_MODEL"
                    | "FACE_BASED_SURFACE_MODEL"
                    | "CSG_SOLID"
                    | "EXTRUDED_AREA_SOLID"
                    | "REVOLVED_AREA_SOLID"
                    | "EXTRUDED_FACE_SOLID"
                    | "REVOLVED_FACE_SOLID"
                    | "GEOMETRIC_SET"
                    | "CURVE_BOUNDED_SURFACE"
                    | "RECTANGULAR_TRIMMED_SURFACE"
                    | "OFFSET_SURFACE"
                    | "BLOCK"
                    | "SPHERE"
                    | "RIGHT_CIRCULAR_CYLINDER"
                    | "RIGHT_CIRCULAR_CONE"
                    | "TORUS"
            ) {
                let Some(appearance) = self.fill(one(args[1])?)? else {
                    continue;
                };
                if colours.insert(id, appearance).is_some() {
                    return Err(Unsupported);
                }
            }
        }
        Ok(colours)
    }
}
