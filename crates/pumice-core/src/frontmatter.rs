//! Typed frontmatter and tag interface.
//!
//! Parses a leading `---`-fenced YAML block using `yaml-rust2` while preserving
//! the raw YAML text verbatim in [`Frontmatter::raw`]. Exposes both the
//! backwards-compatible flat [`Frontmatter::properties`] list and the full
//! nested representation in [`Frontmatter::structured`], plus normalized
//! [`Frontmatter::tags`] and [`Frontmatter::aliases`].

use crate::error::VaultError;
use crate::vault::Vault;
use serde::Serialize;
use serde_json::{Map, Value as JsonValue};
use yaml_rust2::{Yaml, YamlLoader};

/// One flat frontmatter entry, in document order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontmatterProperty {
    pub key: String,
    pub value: String,
}

/// Parsed frontmatter for a note.
///
/// `present` is false when the note does not start with a closed `---` block.
/// `body_start` is the byte offset of the Markdown body (just after the closing
/// delimiter line and its newline), so callers can render the body without
/// re-parsing. `raw` keeps the exact verbatim YAML text inside the fences.
/// `tags` are normalized (see [`normalize_tag`]) and deduplicated.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frontmatter {
    pub present: bool,
    pub body_start: usize,
    pub raw: Option<String>,
    pub properties: Vec<FrontmatterProperty>,
    pub tags: Vec<String>,
    pub aliases: Vec<String>,
    pub structured: Option<JsonValue>,
}

impl Default for Frontmatter {
    fn default() -> Self {
        Self {
            present: false,
            body_start: 0,
            raw: None,
            properties: Vec::new(),
            tags: Vec::new(),
            aliases: Vec::new(),
            structured: None,
        }
    }
}

impl Vault {
    /// Parses the frontmatter of the note at `path`.
    ///
    /// Errors are the same as [`Vault::read`] (missing note, symlink,
    /// invalid UTF-8). A note without frontmatter returns
    /// `Frontmatter::default()`.
    pub fn frontmatter(&self, path: &str) -> Result<Frontmatter, VaultError> {
        let note = self.read(path)?;
        Ok(parse_frontmatter(&note.content))
    }

    /// Returns the normalized, deduplicated tags of a note's frontmatter.
    pub fn tags(&self, path: &str) -> Result<Vec<String>, VaultError> {
        Ok(self.frontmatter(path)?.tags)
    }
}

/// Parses a leading `---` fenced frontmatter block.
///
/// The block must start at byte 0 and end with a line that is exactly `---` or
/// `...` (trailing whitespace allowed, CRLF accepted). Without a closing
/// delimiter the content is treated as plain Markdown.
pub fn parse_frontmatter(content: &str) -> Frontmatter {
    let first_line_end = content.find('\n').map(|i| i + 1).unwrap_or(content.len());
    let first_line = content[..first_line_end].trim_end_matches(['\r', '\n']);
    if first_line.trim() != "---" {
        return Frontmatter::default();
    }

    let mut cursor = first_line_end;
    let mut closing: Option<(usize, usize)> = None;
    while cursor < content.len() {
        let (line, next) = next_line(content, cursor);
        let marker = line.trim();
        if marker == "---" || marker == "..." {
            closing = Some((cursor, next));
            break;
        }
        cursor = next;
    }
    let Some((block_start, block_end)) = closing else {
        return Frontmatter::default();
    };
    let raw = &content[first_line_end..block_start];
    let mut frontmatter = Frontmatter {
        present: true,
        body_start: block_end,
        raw: Some(raw.to_string()),
        ..Default::default()
    };

    // Preserve exact line-based flat properties (keeps backwards compatibility
    // with existing display strings like "[A, B]" and tolerates loose YAML).
    parse_properties_fallback(raw, &mut frontmatter);

    // Upgrade tags, aliases, and `structured` with proper YAML 1.2 parsing.
    if let Ok(docs) = YamlLoader::load_from_str(raw) {
        if let Some(Yaml::Hash(map)) = docs.into_iter().next() {
            let mut json_map = Map::new();
            let mut yaml_tags: Vec<String> = Vec::new();
            let mut seen_tags: Vec<String> = Vec::new();
            let mut aliases: Vec<String> = Vec::new();
            let mut seen_aliases: Vec<String> = Vec::new();

            for (k, v) in map {
                let key = yaml_key_to_string(&k);
                let lower = key.to_ascii_lowercase();
                if lower == "tags" || lower == "tag" {
                    collect_yaml_strings(&v, true, true, &mut yaml_tags, &mut seen_tags);
                } else if lower == "aliases" || lower == "alias" {
                    collect_yaml_strings(&v, false, true, &mut aliases, &mut seen_aliases);
                }
                json_map.insert(key, yaml_to_json(v));
            }
            if !yaml_tags.is_empty() {
                frontmatter.tags = yaml_tags;
            }
            if !aliases.is_empty() {
                frontmatter.aliases = aliases;
            }
            frontmatter.structured = Some(JsonValue::Object(json_map));
        }
    }
    frontmatter
}

fn yaml_key_to_string(key: &Yaml) -> String {
    match key {
        Yaml::String(s) => s.clone(),
        Yaml::Integer(i) => i.to_string(),
        Yaml::Real(r) => r.clone(),
        Yaml::Boolean(b) => b.to_string(),
        Yaml::Null => "null".to_string(),
        other => format!("{other:?}"),
    }
}

fn yaml_to_json(value: Yaml) -> JsonValue {
    match value {
        Yaml::Real(r) => r
            .parse::<f64>()
            .ok()
            .and_then(serde_json::Number::from_f64)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::String(r)),
        Yaml::Integer(i) => JsonValue::Number(i.into()),
        Yaml::String(s) => JsonValue::String(s),
        Yaml::Boolean(b) => JsonValue::Bool(b),
        Yaml::Array(items) => JsonValue::Array(items.into_iter().map(yaml_to_json).collect()),
        Yaml::Hash(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                out.insert(yaml_key_to_string(&k), yaml_to_json(v));
            }
            JsonValue::Object(out)
        }
        Yaml::Null | Yaml::BadValue | Yaml::Alias(_) => JsonValue::Null,
    }
}

fn collect_yaml_strings(
    value: &Yaml,
    as_tags: bool,
    split_scalar: bool,
    out: &mut Vec<String>,
    seen: &mut Vec<String>,
) {
    match value {
        Yaml::Array(items) => {
            for item in items {
                collect_yaml_strings(item, as_tags, false, out, seen);
            }
        }
        Yaml::String(s) => {
            if as_tags {
                if split_scalar {
                    for candidate in split_tag_value(s) {
                        push_tag(out, seen, candidate);
                    }
                } else {
                    push_tag(out, seen, s);
                }
            } else {
                let iter: Vec<&str> = if split_scalar {
                    s.split(',').collect()
                } else {
                    vec![s.as_str()]
                };
                for candidate in iter {
                    let trimmed = candidate.trim();
                    if !trimmed.is_empty() && !seen.iter().any(|x| x.eq_ignore_ascii_case(trimmed))
                    {
                        seen.push(trimmed.to_string());
                        out.push(trimmed.to_string());
                    }
                }
            }
        }
        Yaml::Integer(i) => {
            let s = i.to_string();
            if as_tags {
                push_tag(out, seen, &s);
            } else if !seen.contains(&s) {
                seen.push(s.clone());
                out.push(s);
            }
        }
        Yaml::Boolean(b) if !as_tags => {
            let s = b.to_string();
            if !seen.contains(&s) {
                seen.push(s.clone());
                out.push(s);
            }
        }
        _ => {}
    }
}

fn parse_properties_fallback(raw: &str, frontmatter: &mut Frontmatter) {
    let mut seen_tags: Vec<String> = Vec::new();
    let mut seen_aliases: Vec<String> = Vec::new();
    let mut pending_list: Option<&str> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(kind) = pending_list {
            if let Some(item) = trimmed.strip_prefix("- ") {
                if kind == "tags" {
                    push_tag(&mut frontmatter.tags, &mut seen_tags, item);
                } else {
                    let cleaned = strip_quotes(item).trim();
                    if !cleaned.is_empty()
                        && !seen_aliases.iter().any(|x| x.eq_ignore_ascii_case(cleaned))
                    {
                        seen_aliases.push(cleaned.to_string());
                        frontmatter.aliases.push(cleaned.to_string());
                    }
                }
                continue;
            }
            pending_list = None;
        }
        let Some((key, value)) = trimmed.split_once(':') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let value = value.trim();
        frontmatter.properties.push(FrontmatterProperty {
            key: key.to_string(),
            value: strip_quotes(value).to_string(),
        });
        let lower = key.to_ascii_lowercase();
        if lower == "tags" || lower == "tag" {
            if value.is_empty() {
                pending_list = Some("tags");
            } else {
                for candidate in split_tag_value(value) {
                    push_tag(&mut frontmatter.tags, &mut seen_tags, candidate);
                }
            }
        } else if lower == "aliases" || lower == "alias" {
            if value.is_empty() {
                pending_list = Some("aliases");
            } else {
                let inner = strip_quotes(value.trim());
                let inner = inner
                    .strip_prefix('[')
                    .and_then(|v| v.strip_suffix(']'))
                    .unwrap_or(inner);
                for candidate in inner.split(',') {
                    let cleaned = strip_quotes(candidate).trim();
                    if !cleaned.is_empty()
                        && !seen_aliases.iter().any(|x| x.eq_ignore_ascii_case(cleaned))
                    {
                        seen_aliases.push(cleaned.to_string());
                        frontmatter.aliases.push(cleaned.to_string());
                    }
                }
            }
        }
    }
}

fn split_tag_value(value: &str) -> Vec<&str> {
    let value = strip_quotes(value.trim());
    let value = value
        .strip_prefix('[')
        .and_then(|v| v.strip_suffix(']'))
        .unwrap_or(value);
    if value.contains(',') {
        value.split(',').collect()
    } else {
        value.split_whitespace().collect()
    }
}

fn push_tag(tags: &mut Vec<String>, seen: &mut Vec<String>, raw: &str) {
    if let Some(tag) = normalize_tag(raw) {
        if !seen.contains(&tag) {
            seen.push(tag.clone());
            tags.push(tag);
        }
    }
}

/// Normalizes a tag for comparison and display.
///
/// Trims surrounding whitespace and quotes, drops a leading `#`, lowercases,
/// and turns internal whitespace into `-`. Returns `None` for empty or
/// `#`-only input. Nested tags (`area/topic`) are preserved.
pub fn normalize_tag(raw: &str) -> Option<String> {
    let value = strip_quotes(raw.trim()).trim_start_matches('#').trim();
    if value.is_empty() {
        return None;
    }
    let mut out = String::new();
    for ch in value.chars() {
        if ch.is_whitespace() {
            if !out.ends_with('-') {
                out.push('-');
            }
        } else {
            out.extend(ch.to_lowercase());
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn strip_quotes(value: &str) -> &str {
    let value = value.trim();
    if value.len() >= 2 {
        let bytes = value.as_bytes();
        let first = bytes[0];
        let last = bytes[value.len() - 1];
        if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
            return &value[1..value.len() - 1];
        }
    }
    value
}

fn next_line(content: &str, start: usize) -> (&str, usize) {
    match content[start..].find('\n') {
        Some(offset) => {
            let end = start + offset;
            (&content[start..end], end + 1)
        }
        None => (&content[start..], content.len()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_without_frontmatter_is_absent() {
        assert_eq!(parse_frontmatter("# Title\n"), Frontmatter::default());
        assert_eq!(
            parse_frontmatter("---\nnot closed\n"),
            Frontmatter::default()
        );
        assert_eq!(parse_frontmatter(""), Frontmatter::default());
    }

    #[test]
    fn parses_properties_and_body_start() {
        let content = "---\ntitle: Hello\naliases: [A, B]\n---\n\nBody\n";
        let frontmatter = parse_frontmatter(content);
        assert!(frontmatter.present);
        assert_eq!(&content[frontmatter.body_start..], "\nBody\n");
        assert_eq!(
            frontmatter.properties,
            vec![
                FrontmatterProperty {
                    key: "title".into(),
                    value: "Hello".into()
                },
                FrontmatterProperty {
                    key: "aliases".into(),
                    value: "[A, B]".into()
                }
            ]
        );
        assert!(frontmatter.tags.is_empty());
    }

    #[test]
    fn parses_inline_and_list_tags_and_deduplicates() {
        let content =
            "---\ntags: [Alpha, #beta, Alpha]\ntag: gamma\nextra:\n  - ignored\n---\nbody";
        let frontmatter = parse_frontmatter(content);
        assert_eq!(frontmatter.tags, vec!["alpha", "beta", "gamma"]);
        let content = "---\ntags:\n  - One\n  - two words\n  - One\n---\n";
        let frontmatter = parse_frontmatter(content);
        assert_eq!(frontmatter.tags, vec!["one", "two-words"]);
    }

    #[test]
    fn handles_crlf_and_alternate_closing_marker() {
        let content = "---\r\ntags: a\r\n...\r\nbody";
        let frontmatter = parse_frontmatter(content);
        assert!(frontmatter.present);
        assert_eq!(frontmatter.tags, vec!["a"]);
        assert_eq!(&content[frontmatter.body_start..], "body");
    }

    #[test]
    fn normalizes_tags_conservatively() {
        assert_eq!(
            normalize_tag("  #Area/Topic ").as_deref(),
            Some("area/topic")
        );
        assert_eq!(normalize_tag("Two  Words").as_deref(), Some("two-words"));
        assert_eq!(normalize_tag("\"Quoted\"").as_deref(), Some("quoted"));
        assert_eq!(normalize_tag("   "), None);
        assert_eq!(normalize_tag("#"), None);
        assert_eq!(normalize_tag("- -"), None);
    }

    #[test]
    fn vault_tags_reads_note_and_reports_read_errors() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.md"), "---\ntags: [x, y]\n---\nbody").unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        assert_eq!(vault.tags("a.md").unwrap(), vec!["x", "y"]);
        assert_eq!(vault.tags("missing.md").unwrap_err().code, "ENOENT");
    }
}
