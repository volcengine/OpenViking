//! Resolve conversion factors by dimension, never by a unit's display name.
use crate::{part21::*, Error::*, Result};

#[derive(Clone, Copy, PartialEq)]
enum Dimension {
    Length,
    Angle,
}

fn dimension(raw: &str) -> Result<Option<Dimension>> {
    match (
        raw.contains("LENGTH_UNIT()"),
        raw.contains("PLANE_ANGLE_UNIT()"),
    ) {
        (true, false) => Ok(Some(Dimension::Length)),
        (false, true) => Ok(Some(Dimension::Angle)),
        (false, false) => Ok(None),
        _ => Err(Invalid),
    }
}

fn component<'a>(raw: &'a str, name: &str) -> Result<&'a str> {
    let (_, rest) = raw.split_once(name).ok_or(Unsupported)?;
    if rest.contains(name) {
        return Err(Invalid);
    }
    Ok(rest.split_once(')').ok_or(Invalid)?.0)
}

impl File {
    fn factor(&self, key: Id, dim: Dimension, depth: usize) -> Result<f64> {
        if depth >= 8 {
            return Err(Limit);
        }
        let raw = self.raw(key)?;
        if dimension(raw)? != Some(dim) {
            return Err(Invalid);
        }
        if raw.contains("SI_UNIT(") {
            if raw.contains("CONVERSION_BASED_UNIT(") {
                return Err(Invalid);
            }
            let (prefix, unit) = component(raw, "SI_UNIT(")?.split_once(',').ok_or(Invalid)?;
            let multiplier = match prefix {
                "$" => 1.,
                ".MILLI." => 1e-3,
                ".CENTI." => 1e-2,
                ".DECI." => 1e-1,
                ".DECA." => 10.,
                ".HECTO." => 100.,
                ".KILO." => 1000.,
                ".MICRO." => 1e-6,
                ".NANO." => 1e-9,
                _ => return Err(Unsupported),
            };
            return match (dim, unit) {
                (Dimension::Length, ".METRE.") => Ok(1000. * multiplier),
                (Dimension::Angle, ".RADIAN.") => Ok(multiplier),
                _ => Err(Invalid),
            };
        }
        let (label, reference) = component(raw, "CONVERSION_BASED_UNIT(")?
            .split_once(',')
            .ok_or(Invalid)?;
        if label != "~" {
            return Err(Invalid);
        }
        let m = id(reference)?;
        let kind = self.kind(m)?;
        let name = match dim {
            Dimension::Length => "LENGTH_MEASURE_WITH_UNIT",
            Dimension::Angle => "PLANE_ANGLE_MEASURE_WITH_UNIT",
        };
        if kind != name && kind != "MEASURE_WITH_UNIT" {
            return Err(Unsupported);
        }
        let a = self.args(m, kind, 2)?;
        let (measure, value) = a[0].split_once('(').ok_or(Invalid)?;
        let valid = match dim {
            Dimension::Length => matches!(measure, "LENGTH_MEASURE" | "POSITIVE_LENGTH_MEASURE"),
            Dimension::Angle => matches!(
                measure,
                "PLANE_ANGLE_MEASURE" | "POSITIVE_PLANE_ANGLE_MEASURE"
            ),
        };
        if !valid {
            return Err(Invalid);
        }
        let factor = number(value.strip_suffix(')').ok_or(Invalid)?)?;
        if factor <= 0. {
            return Err(Invalid);
        }
        let result = factor * self.factor(id(a[1])?, dim, depth + 1)?;
        if !result.is_normal() || result >= 1e12 {
            return Err(Invalid);
        }
        Ok(result)
    }

    fn units(&self, context_id: Id) -> Result<(f64, f64)> {
        let context = self.raw(context_id)?;
        let units = component(context, "GLOBAL_UNIT_ASSIGNED_CONTEXT((")?;
        let (mut length, mut angle) = (None, None);
        for key in units.split(',') {
            let key = id(key)?;
            let Some(dim) = dimension(self.raw(key)?)? else {
                continue;
            };
            let slot = match dim {
                Dimension::Length => &mut length,
                Dimension::Angle => &mut angle,
            };
            if slot.is_some() {
                return Err(Invalid);
            }
            *slot = Some(self.factor(key, dim, 0)?);
        }
        Ok((length.ok_or(Unsupported)?, angle.ok_or(Unsupported)?))
    }

    pub fn scale(&self, context_id: Id) -> Result<f64> {
        Ok(self.units(context_id)?.0)
    }

    pub fn angle_scale(&self, context_id: Id) -> Result<f64> {
        Ok(self.units(context_id)?.1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn degree_conversion_uses_its_explicit_radian_measure() {
        let test=include_str!("../tests/cylinder.step").replace("#5=(PLANE_ANGLE_UNIT()","#5=(CONVERSION_BASED_UNIT('DEGREE',#61)NAMED_UNIT(*)PLANE_ANGLE_UNIT());#61=PLANE_ANGLE_MEASURE_WITH_UNIT(PLANE_ANGLE_MEASURE(0.0174532925199433),#60);#60=(PLANE_ANGLE_UNIT()");
        let file = File::read(test.as_bytes()).unwrap();
        assert_eq!(file.scale(3).unwrap(), 1.);
        assert!((file.angle_scale(3).unwrap() * 180. - std::f64::consts::PI).abs() < 1e-12);
    }
}
