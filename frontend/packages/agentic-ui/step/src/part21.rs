use crate::{Error::*, Result};
use std::{
    collections::{BTreeMap, BTreeSet},
    ops::Range,
};

pub type Id = u32;
pub struct File {
    text: String,
    records: Vec<(Id, Range<usize>)>,
    by_kind: BTreeMap<String, Vec<Id>>,
}

pub fn id(s: &str) -> Result<Id> {
    s.strip_prefix('#')
        .ok_or(Invalid)?
        .parse::<u32>()
        .ok()
        .filter(|i| *i != 0)
        .ok_or(Invalid)
}
pub fn number(s: &str) -> Result<f64> {
    s.parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && v.abs() < 1e12)
        .ok_or(Invalid)
}
pub fn flag(s: &str) -> Result<bool> {
    match s {
        ".T." => Ok(true),
        ".F." => Ok(false),
        _ => Err(Invalid),
    }
}
pub fn logical(s: &str) -> Result<Option<bool>> {
    match s {
        ".T." => Ok(Some(true)),
        ".F." => Ok(Some(false)),
        ".U." => Ok(None),
        _ => Err(Invalid),
    }
}

pub fn list(s: &str) -> Result<Vec<&str>> {
    let s = s
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .ok_or(Invalid)?;
    let mut args = vec![];
    let (mut start, mut depth) = (0, 0i32);
    for (i, c) in s.bytes().enumerate() {
        match c {
            b'(' => depth += 1,
            b')' => depth -= 1,
            b',' if depth == 0 => {
                args.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
        if !(0..=64).contains(&depth) || args.len() > 32768 {
            return Err(Limit);
        }
    }
    if depth != 0 {
        return Err(Invalid);
    }
    args.push(&s[start..]);
    Ok(args)
}
pub fn refs(s: &str) -> Result<Vec<Id>> {
    list(s)?.into_iter().map(id).collect()
}

/// Split a Part 21 complex entity instance `(NAME1(...) NAME2(...) ...)` into
/// `(name, "(...)")` component pairs with balanced parentheses.
pub fn complex_parts(raw: &str) -> Result<Vec<(&str, &str)>> {
    let inner = raw
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .ok_or(Invalid)?;
    let bytes = inner.as_bytes();
    let mut parts = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let name_start = i;
        while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
            i += 1;
        }
        if i == name_start || i >= bytes.len() || bytes[i] != b'(' {
            return Err(Invalid);
        }
        let name = &inner[name_start..i];
        let args_start = i;
        let mut depth = 0i32;
        while i < bytes.len() {
            match bytes[i] {
                b'(' => depth += 1,
                b')' => {
                    depth -= 1;
                    if depth == 0 {
                        i += 1;
                        break;
                    }
                }
                _ => {}
            }
            if !(0..=64).contains(&depth) {
                return Err(Limit);
            }
            i += 1;
        }
        if depth != 0 {
            return Err(Invalid);
        }
        parts.push((name, &inner[args_start..i]));
        if parts.len() > 64 {
            return Err(Limit);
        }
    }
    if parts.is_empty() {
        return Err(Invalid);
    }
    Ok(parts)
}

const MAX_RECORD: usize = 262144;

fn hex(it: &mut impl Iterator<Item = u8>, n: usize) -> Result<u32> {
    let mut v = 0;
    for _ in 0..n {
        let c = it.next().ok_or(Invalid)? as char;
        v = v * 16 + c.to_digit(16).ok_or(Invalid)?;
    }
    Ok(v)
}

// Only presentation names have semantic text in this preview. Part 21 X2
// and X4 escapes may spell an ASCII named colour, including mixed runs.
fn colour_name(raw: &[u8], text: &mut String) -> Result<()> {
    let mut it = raw.iter().copied().peekable();
    while let Some(c) = it.next() {
        if c != b'\\' {
            if !c.is_ascii_alphabetic() {
                return Err(Unsupported);
            }
            text.push(c.to_ascii_uppercase() as char);
            continue;
        }
        if it.next() != Some(b'X') {
            return Err(Unsupported);
        }
        let width = match it.next() {
            Some(b'\\') => 2,
            Some(b'2') => 4,
            Some(b'4') => 8,
            _ => return Err(Unsupported),
        };
        if width != 2 && it.next() != Some(b'\\') {
            return Err(Invalid);
        }
        loop {
            let v = u8::try_from(hex(&mut it, width)?).map_err(|_| Unsupported)?;
            if !v.is_ascii_alphabetic() {
                return Err(Unsupported);
            }
            text.push(v.to_ascii_uppercase() as char);
            if width == 2 {
                break;
            }
            if it.peek() == Some(&b'\\') {
                if !it.by_ref().take(4).eq(*b"\\X0\\") {
                    return Err(Invalid);
                }
                break;
            }
        }
    }
    Ok(())
}

// Discard string values, not their argument slots. Delimiters inside quoted
// labels and comments never become part of the record grammar.
fn records(bytes: &[u8]) -> Result<(String, Vec<Range<usize>>)> {
    let mut it = bytes
        .strip_prefix(&[239, 187, 191])
        .unwrap_or(bytes)
        .iter()
        .copied()
        .peekable();
    let mut out = vec![];
    let mut large = false;
    // Keep canonical ASCII records in one buffer. Only offsets survive sorting.
    let mut text = String::with_capacity(bytes.len());
    let mut start = 0;
    let mut depth = 0i32;
    while let Some(c) = it.next() {
        match c {
            b'/' if it.peek() == Some(&b'*') => {
                it.next();
                loop {
                    if it.next().ok_or(Invalid)? == b'*' && it.peek() == Some(&b'/') {
                        it.next();
                        break;
                    }
                }
            }
            b'/' => return Err(Invalid),
            b'\'' | b'"' => {
                let prefix = &text[start..];
                let colour = prefix.ends_with("DRAUGHTING_PRE_DEFINED_COLOUR(");
                let schema = prefix.starts_with("FILE_SCHEMA(")
                    || prefix.starts_with("DATA(") && prefix.contains(',');
                let string_start = bytes.len() - it.len();
                text.push('~');
                let mut n = 0;
                loop {
                    n += 1;
                    if n > 1_048_576 {
                        return Err(Limit);
                    }
                    let next = it.next().ok_or(Invalid)?;
                    if next == c {
                        if it.peek() != Some(&c) {
                            let raw = &bytes[string_start..bytes.len() - it.len() - 1];
                            if colour {
                                let mark = text.len();
                                if colour_name(raw, &mut text).is_err() {
                                    // Unsupported annotation styles need not invalidate the geometry.
                                    text.truncate(mark);
                                }
                            } else if schema {
                                // The optional version / object identifier follows the schema name.
                                let ident = raw
                                    .iter()
                                    .copied()
                                    .skip_while(u8::is_ascii_whitespace)
                                    .take_while(|c| c.is_ascii_alphanumeric() || *c == b'_');
                                text.extend(ident.map(|c| c.to_ascii_uppercase() as char));
                            }
                            break;
                        }
                        it.next();
                    }
                }
            }
            b';' => {
                if depth != 0 || start == text.len() {
                    return Err(Invalid);
                }
                out.push(start..text.len());
                start = text.len();
                large = false;
            }
            _ if c.is_ascii_whitespace() => {}
            33..=126 => {
                if c == b'(' {
                    depth += 1
                }
                if c == b')' {
                    depth -= 1
                }
                if !(0..=64).contains(&depth) {
                    return Err(Invalid);
                }
                text.push(c.to_ascii_uppercase() as char)
            }
            _ => return Err(Invalid),
        }
        if out.len() > 400_000 {
            return Err(Limit);
        }
        if !large && text.len() - start > MAX_RECORD {
            if !text[start..].split_once('=').is_some_and(|(_, v)| {
                v.starts_with("COORDINATES_LIST(")
                    || v.starts_with("COMPLEX_TRIANGULATED_SURFACE_SET(")
            }) {
                return Err(Limit);
            }
            large = true;
        }
    }
    if start != text.len() {
        return Err(Invalid);
    }
    Ok((text, out))
}

impl File {
    pub fn read(bytes: &[u8]) -> Result<Self> {
        if bytes.len() > 24 * 1024 * 1024 {
            return Err(Limit);
        }
        let decoded;
        let bytes = if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
            let (pairs, tail) = bytes[2..].as_chunks::<2>();
            if !tail.is_empty() {
                return Err(Invalid);
            }
            let le = bytes[0] == 0xff;
            let words = pairs.iter().map(|&b| {
                if le {
                    u16::from_le_bytes(b)
                } else {
                    u16::from_be_bytes(b)
                }
            });
            let mut result = String::with_capacity(pairs.len());
            for c in char::decode_utf16(words) {
                result.push(c.map_err(|_| Invalid)?);
                if result.len() > 24 * 1024 * 1024 {
                    return Err(Limit);
                }
            }
            decoded = result;
            decoded.as_bytes()
        } else {
            bytes
        };
        let (text, rows) = records(bytes)?;
        let mut rows = rows.into_iter();
        let read = |range: Range<usize>| &text[range];
        if rows.next().map(read) != Some("ISO-10303-21") || rows.next().map(read) != Some("HEADER")
        {
            return Err(Invalid);
        }
        let mut schemas = BTreeSet::new();
        loop {
            let row = rows.next().map(read).ok_or(Invalid)?;
            if row == "ENDSEC" {
                break;
            }
            if row.len() > MAX_RECORD {
                return Err(Limit);
            }
            if let Some(raw) = row.strip_prefix("FILE_SCHEMA(") {
                for schema in list(raw.strip_suffix(')').ok_or(Invalid)?)? {
                    if !schema.starts_with('~') || schema.len() == 1 {
                        return Err(Invalid);
                    }
                    schemas.insert(schema);
                }
            }
            if row.starts_with('#') {
                return Err(Invalid);
            }
        }
        if schemas.is_empty() {
            return Err(Invalid);
        }
        let mut records = Vec::with_capacity(rows.len());
        let mut oversized = BTreeSet::new();
        let mut section = rows.next().map(read).ok_or(Invalid)?;
        loop {
            if section != "DATA" {
                let args = list(section.strip_prefix("DATA").ok_or(Invalid)?)?;
                if args.len() != 2
                    || args[0] != "~"
                    || list(args[1])?.iter().any(|name| !schemas.contains(name))
                {
                    return Err(Invalid);
                }
            }
            loop {
                let range = rows.next().ok_or(Invalid)?;
                let row = read(range.clone());
                if row == "ENDSEC" {
                    break;
                }
                let (key, body) = row.split_once('=').ok_or(Invalid)?;
                if !body.ends_with(')') || !body.contains('(') {
                    return Err(Invalid);
                }
                let key = id(key)?;
                if row.len() > MAX_RECORD {
                    oversized.insert(key);
                }
                records.push((key, range.end - body.len()..range.end));
            }
            section = rows.next().map(read).ok_or(Invalid)?;
            if section == "END-ISO-10303-21" {
                break;
            }
        }
        if rows.next().is_some() {
            return Err(Invalid);
        }
        records.sort_unstable_by_key(|row| row.0);
        if records.windows(2).any(|pair| pair[0].0 == pair[1].0) {
            return Err(Invalid);
        }
        // Validate references even for an artificial seam or a skipped style.
        let mut by_kind = BTreeMap::<String, Vec<Id>>::new();
        for &(key, ref range) in &records {
            let body = &text[range.clone()];
            let (kind, _) = body.split_once('(').ok_or(Invalid)?;
            // Keep the same numeric traversal order as the record map. The
            // assembly resolver needs several independent passes by type.
            if let Some(list) = by_kind.get_mut(kind) {
                list.push(key)
            } else {
                by_kind.insert(kind.to_owned(), vec![key]);
            }

            for reference in body.split('#').skip(1) {
                let end = reference.bytes().take_while(u8::is_ascii_digit).count();
                let key = reference[..end].parse::<Id>().map_err(|_| Invalid)?;
                Self::lookup(&records, key)?;
            }
        }
        let file = Self {
            text,
            records,
            by_kind,
        };
        if !oversized.is_empty() {
            file.check_annotations(oversized)?;
        }
        Ok(file)
    }
    pub fn entities(&self) -> impl Iterator<Item = (Id, &str)> + '_ {
        self.records
            .iter()
            .map(|(id, range)| (*id, &self.text[range.clone()]))
    }

    // Exception for non-geometric annotation payloads only. Keep every
    // canonical record and reference in the same bounded input buffer.
    // A second consumer outside the annotation chain invalidates the exemption.
    fn check_annotations(&self, oversized: BTreeSet<Id>) -> Result<()> {
        let mut targets = BTreeSet::new();
        let mut surfaces = BTreeSet::new();
        for k in oversized {
            match self.kind(k)? {
                "COORDINATES_LIST" => {
                    targets.insert(k);
                }
                "COMPLEX_TRIANGULATED_SURFACE_SET" => {
                    surfaces.insert(k);
                }
                _ => return Err(Limit),
            }
        }
        for stage in 0..3 {
            let mut next = BTreeSet::new();
            let mut used = BTreeSet::new();
            for (key, body) in self.entities() {
                let allowed =
                    match stage {
                        0 => body.starts_with("COMPLEX_TRIANGULATED_SURFACE_SET("),
                        1 => body.starts_with("TESSELLATED_GEOMETRIC_SET(")
                            || body.starts_with(
                                "(GEOMETRIC_REPRESENTATION_ITEM()REPOSITIONED_TESSELLATED_ITEM(",
                            ) && body
                                .contains(")REPRESENTATION_ITEM(~)TESSELLATED_GEOMETRIC_SET((")
                                && body.ends_with("))TESSELLATED_ITEM())"),
                        _ => body.starts_with("TESSELLATED_ANNOTATION_OCCURRENCE("),
                    };
                for token in body.split('#').skip(1) {
                    let n = token.bytes().take_while(u8::is_ascii_digit).count();
                    let target = token[..n].parse::<Id>().map_err(|_| Invalid)?;
                    if !targets.contains(&target) {
                        continue;
                    }
                    if !allowed {
                        return Err(Limit);
                    }
                    used.insert(target);
                    next.insert(key);
                }
            }
            if used != targets {
                return Err(Limit);
            }
            targets = next;
            if stage == 0 {
                targets.append(&mut surfaces)
            }
        }
        Ok(())
    }

    // Consecutive STEP ids can be resolved by offset. Gaps or very large
    // external ids must never determine allocation size or alias a neighbour.
    fn lookup(records: &[(Id, Range<usize>)], k: Id) -> Result<&Range<usize>> {
        let offset = k
            .checked_sub(records.first().ok_or(Invalid)?.0)
            .ok_or(Invalid)? as usize;
        if let Some((id, body)) = records.get(offset) {
            if *id == k {
                return Ok(body);
            }
        }
        let i = records
            .binary_search_by_key(&k, |row| row.0)
            .map_err(|_| Invalid)?;
        Ok(&records[i].1)
    }
    pub fn raw(&self, k: Id) -> Result<&str> {
        Ok(&self.text[Self::lookup(&self.records, k)?.clone()])
    }
    pub fn kind(&self, k: Id) -> Result<&str> {
        Ok(self.raw(k)?.split_once('(').ok_or(Invalid)?.0)
    }
    pub fn args(&self, k: Id, name: &str, n: usize) -> Result<Vec<&str>> {
        let raw = self.raw(k)?;
        if !raw.starts_with(name) || raw.as_bytes().get(name.len()) != Some(&b'(') {
            return Err(Unsupported);
        }
        if raw.len() > 8192
            && !matches!(
                name,
                "CLOSED_SHELL"
                    | "OPEN_SHELL"
                    | "CONNECTED_FACE_SET"
                    | "POLYLINE"
                    | "POLY_LOOP"
                    | "B_SPLINE_CURVE_WITH_KNOTS"
                    | "B_SPLINE_SURFACE_WITH_KNOTS"
            )
        {
            return Err(Limit);
        }
        let vals = list(&raw[name.len()..])?;
        if vals.len() != n {
            return Err(Invalid);
        }
        Ok(vals)
    }
    pub fn ids(&self, name: &str) -> impl Iterator<Item = Id> + '_ {
        self.by_kind.get(name).into_iter().flatten().copied()
    }
    pub fn check_forms(&self, assembly: bool) -> Result<usize> {
        self.forms(assembly, false)
    }
    /// Fail-closed entity check for tessellated / faceted assemblies.
    /// Rejects unsupported solid/surface/boolean representations and returns
    /// the total count of `REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(` records.
    pub fn tess_assembly_forms(&self, faceted: bool) -> Result<usize> {
        let mut relations = 0;
        for &(k, ref range) in &self.records {
            let v = &self.text[range.clone()];
            let kind = v.split_once('(').ok_or(Invalid)?.0;
            if kind == "TESSELLATED_SHAPE_REPRESENTATION"
                && crate::tessellated::is_auxiliary_coord_tess_rep(self, k)?
            {
                continue;
            }
            if matches!(
                kind,
                "SHAPE_REPRESENTATION"
                    | "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION"
                    | "GEOMETRICALLY_BOUNDED_WIREFRAME_SHAPE_REPRESENTATION"
                    | "GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION"
                    | "GEOMETRICALLY_BOUNDED_2D_WIREFRAME_REPRESENTATION"
                    | "TESSELLATED_ANNOTATION_OCCURRENCE"
                    | "TESSELLATED_CURVE_SET"
                    | "TESSELLATED_GEOMETRIC_SET"
            ) {
                // Allowed structural or auxiliary representations.
            } else if faceted
                && matches!(kind, "FACETED_BREP_SHAPE_REPRESENTATION" | "FACETED_BREP")
            {
                // Allowed faceted B-rep entities.
            } else if !faceted
                && matches!(
                    kind,
                    "TESSELLATED_SHAPE_REPRESENTATION" | "TESSELLATED_SOLID" | "TESSELLATED_SHELL"
                )
            {
                // Allowed AP242 tessellated entities.
            } else if kind.ends_with("SHAPE_REPRESENTATION")
                || kind.ends_with("_SOLID")
                || kind.ends_with("_SOLID_MODEL")
                || kind.ends_with("_BREP")
                || kind.ends_with("_SURFACE_MODEL")
                || matches!(
                    kind,
                    "BOOLEAN_RESULT" | "HALF_SPACE_SOLID" | "BREP_WITH_VOIDS"
                )
                || kind.starts_with("TESSELLATED_")
            {
                return Err(Unsupported);
            }
            if v.contains("REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(") {
                relations += 1;
            }
        }
        Ok(relations)
    }
    pub fn forms(&self, assembly: bool, nested: bool) -> Result<usize> {
        let mut relations = 0;
        for &(k, ref range) in &self.records {
            let v = &self.text[range.clone()];
            let kind = v.split_once('(').ok_or(Invalid)?.0;
            if kind == "TESSELLATED_SHAPE_REPRESENTATION"
                && crate::tessellated::is_auxiliary_coord_tess_rep(self, k)?
            {
                continue;
            }
            if nested
                && matches!(
                    kind,
                    "BREP_WITH_VOIDS"
                        | "OPEN_SHELL"
                        | "CONNECTED_FACE_SET"
                        | "SHELL_BASED_SURFACE_MODEL"
                        | "FACE_BASED_SURFACE_MODEL"
                        | "MANIFOLD_SURFACE_SHAPE_REPRESENTATION"
                        | "GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION"
                        | "CSG_SOLID"
                        | "CSG_SHAPE_REPRESENTATION"
                        | "CURVE_SWEPT_SOLID_SHAPE_REPRESENTATION"
                        | "EXTRUDED_AREA_SOLID"
                        | "REVOLVED_AREA_SOLID"
                        | "EXTRUDED_FACE_SOLID"
                        | "REVOLVED_FACE_SOLID"
                        | "CARTESIAN_TRANSFORMATION_OPERATOR_3D"
                        | "MAPPED_ITEM"
                )
            {
                continue;
            }
            if nested && kind.is_empty() && self.is_transform_operator_3d(k)? {
                continue;
            }
            if (kind.ends_with("SHAPE_REPRESENTATION")
                && kind != "ADVANCED_BREP_SHAPE_REPRESENTATION"
                && !(assembly
                    && matches!(
                        kind,
                        "SHAPE_REPRESENTATION" | "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION"
                    )))
                || kind.ends_with("_SOLID")
                || kind.ends_with("_SOLID_MODEL")
                || kind.ends_with("_BREP") && kind != "MANIFOLD_SOLID_BREP"
                || kind.ends_with("_SURFACE_MODEL")
                || (kind.starts_with("TESSELLATED_")
                    && !matches!(
                        kind,
                        "TESSELLATED_ANNOTATION_OCCURRENCE"
                            | "TESSELLATED_CURVE_SET"
                            | "TESSELLATED_GEOMETRIC_SET"
                    ))
            {
                return Err(Unsupported);
            }
            if v.contains("REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(") {
                if !assembly {
                    return Err(Unsupported);
                }
                relations += 1;
            }
            if !assembly
                && matches!(
                    kind,
                    "NEXT_ASSEMBLY_USAGE_OCCURRENCE" | "ITEM_DEFINED_TRANSFORMATION"
                )
            {
                return Err(Unsupported);
            }
            if [
                "MAPPED_ITEM(",
                "BREP_WITH_VOIDS(",
                "OPEN_SHELL(",
                "SHELL_BASED_SURFACE_MODEL(",
                "FACETED_BREP(",
                "TESSELLATED_SHAPE_REPRESENTATION(",
            ]
            .iter()
            .any(|tag| v.contains(tag))
            {
                return Err(Unsupported);
            }
        }
        Ok(relations)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lookup_preserves_forward_references_and_rejects_gaps_and_duplicates() {
        let read = |data: &str| {
            File::read(
                format!(
            "ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;{data}ENDSEC;END-ISO-10303-21;"
        )
                .as_bytes(),
            )
        };
        let file = read("#10=A(#11);#13=C(#4294967295);#11=B(#13);#4294967295=D($);").unwrap();
        assert_eq!(file.raw(11).unwrap(), "B(#13)");
        assert_eq!(file.raw(13).unwrap(), "C(#4294967295)");
        assert_eq!(file.raw(Id::MAX).unwrap(), "D($)");
        for missing in [0, 9, 12, 14] {
            assert!(matches!(file.raw(missing), Err(Invalid)));
        }
        for data in ["#10=A(#11);#12=B($);", "#2=B($);#1=A($);#2=C($);"] {
            assert!(matches!(read(data), Err(Invalid)));
        }
    }

    #[test]
    fn index_preserves_numeric_order_sparse_ids_and_exact_types() {
        let file=File::read(b"ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;#4000000000=A(#9);#12=AB(#9);#9=A($);ENDSEC;END-ISO-10303-21;").unwrap();
        assert_eq!(file.ids("A").collect::<Vec<_>>(), [9, 4000000000]);
        assert_eq!(file.ids("AB").collect::<Vec<_>>(), [12]);
        assert!(file.ids("B").next().is_none());
        assert!(file.args(12, "A", 1).is_err());
        assert_eq!(file.args(12, "AB", 1).unwrap(), ["#9"]);
    }
}
