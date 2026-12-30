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

#[derive(Clone, Copy)]
pub(crate) struct OccurrenceFill {
    pub link: Id,
    pub part: Option<Id>,
    pub color: [f32; 3],
}

impl File {
    pub(crate) fn occurrence_fills(&self) -> Result<BTreeMap<Id, OccurrenceFill>> {
        let mut colors = BTreeMap::new();
        for (n, i) in self.ids(OVERRIDE).enumerate() {
            if n >= 2048 {
                return Err(Limit);
            }
            let s = self.args(i, OVERRIDE, 5)?;
            let ([style], [link]) = (
                refs(s[1])?.try_into().map_err(|_| Unsupported)?,
                refs(s[4])?.try_into().map_err(|_| Unsupported)?,
            );
            // A context identifies the occurrence path. The overridden item's
            // target distinguishes a mapped assembly from a single body within it.
            let base = self.args(id(s[3])?, "STYLED_ITEM", 3)?;
            let target = id(base[2])?;
            let part = match self.kind(target)? {
                "MAPPED_ITEM" => None,
                "MANIFOLD_SOLID_BREP" | "BREP_WITH_VOIDS" | "SHELL_BASED_SURFACE_MODEL" => {
                    Some(target)
                }
                // The instance packet cannot replace a single face's material.
                _ => return Err(Unsupported),
            };
            let fill = OccurrenceFill {
                link,
                part,
                color: self.fill(style)?,
            };
            if crate::assembly::relation(self, link)?.0 != id(s[2])?
                || colors.insert(link, fill).is_some()
            {
                return Err(Invalid);
            }
        }
        Ok(colors)
    }

    // Accept the explicit single-colour fill chain only. Other presentation
    // styles (e.g. annotations) are not geometry.
    pub fn fill(&self, mut k: Id) -> Result<[f32; 3]> {
        for _ in 0..8 {
            k = match self.kind(k)? {
                "PRESENTATION_STYLE_ASSIGNMENT" => {
                    // Edge and surface styles can coexist in the same assignment.
                    // Only a unique surface usage can determine a mesh fill.
                    let mut surface = None;
                    for style in refs(self.args(k, self.kind(k)?, 1)?[0])? {
                        match self.kind(style)? {
                            "CURVE_STYLE" => {}
                            "SURFACE_STYLE_USAGE" if surface.is_none() => surface = Some(style),
                            _ => return Err(Unsupported),
                        }
                    }
                    surface.ok_or(Unsupported)?
                }
                "SURFACE_STYLE_USAGE" => {
                    let a = self.args(k, self.kind(k)?, 2)?;
                    if a[0] != ".BOTH." {
                        return Err(Unsupported);
                    }
                    id(a[1])?
                }
                "FILL_AREA_STYLE_COLOUR" => id(self.args(k, self.kind(k)?, 2)?[1])?,
                "SURFACE_SIDE_STYLE" => {
                    let mut fill = None;
                    let mut rendering = None;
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
                                    if self.kind(prop)? == "SURFACE_STYLE_TRANSPARENT"
                                        && number(self.args(prop, self.kind(prop)?, 1)?[0])? != 0.
                                    {
                                        return Err(Unsupported);
                                    }
                                }
                            }
                            "SURFACE_STYLE_BOUNDARY"
                            | "SURFACE_STYLE_PARAMETER_LINE"
                            | "SURFACE_STYLE_SEGMENTATION_CURVE"
                            | "SURFACE_STYLE_CONTROL_GRID"
                            | "SURFACE_STYLE_SILHOUETTE" => {}
                            _ => return Err(Unsupported),
                        }
                    }
                    fill.or(rendering).ok_or(Unsupported)?
                }
                "FILL_AREA_STYLE" => one(self.args(k, self.kind(k)?, 2)?[1])?,
                "SURFACE_STYLE_FILL_AREA" => id(self.args(k, self.kind(k)?, 1)?[0])?,
                "COLOUR_RGB" => {
                    let a = self.args(k, "COLOUR_RGB", 4)?;
                    let rgb = [number(a[1])?, number(a[2])?, number(a[3])?];
                    if rgb.iter().any(|v| !(0.0..=1.0).contains(v)) {
                        return Err(Invalid);
                    }
                    // Match the reference viewer's sRGB interpretation. Three.js
                    // expects linear components in a vertex colour attribute.
                    return Ok(rgb.map(|x| {
                        if x <= 0.04045 {
                            (x / 12.92) as f32
                        } else {
                            ((x + 0.055) / 1.055).powf(2.4) as f32
                        }
                    }));
                }
                "DRAUGHTING_PRE_DEFINED_COLOUR" => {
                    return match self.args(k, self.kind(k)?, 1)?[0] {
                        "~WHITE" => Ok([1.; 3]),
                        "~BLACK" => Ok([0.; 3]),
                        "~RED" => Ok([1., 0., 0.]),
                        "~GREEN" => Ok([0., 1., 0.]),
                        "~BLUE" => Ok([0., 0., 1.]),
                        "~YELLOW" => Ok([1., 1., 0.]),
                        "~MAGENTA" => Ok([1., 0., 1.]),
                        "~CYAN" => Ok([0., 1., 1.]),
                        _ => Err(Unsupported),
                    }
                }
                _ => return Err(Unsupported),
            }
        }
        Err(Invalid)
    }
    pub fn colours(&self) -> Result<BTreeMap<Id, [f32; 3]>> {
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
            ) {
                let colour = self.fill(one(args[1])?)?;
                if colours.insert(id, colour).is_some() {
                    return Err(Unsupported);
                }
            }
        }
        Ok(colours)
    }
}
