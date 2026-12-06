//! Typed frontmatter and tag interface.
//!
//! The v1 parser understands the rectangular part of YAML frontmatter that
//! Pumice actually round-trips: a leading `---` fenced block of flat
//! `key: value` pairs, plus `tags`/`tag` written inline (`[a, b]`, `a, b`) or
//! as a `- item` list. Nested mappings, anchors, and multi-line scalars are
//! intentionally out of scope for this interface; a full YAML parser is a
//! follow-on card. Unknown keys are preserved verbatim in `properties`.

use crate::error::VaultError;
use crate::vault::Vault;
use serde::Serialize;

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
/// re-parsing. `tags` are normalized (see [`normalize_tag`]) and deduplicated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frontmatter {
    pub present: bool,
    pub body_start: usize,
    pub properties: Vec<FrontmatterProperty>,
    pub tags: Vec<String>,
}

impl Default for Frontmatter {
    fn default() -> Self {
        Self {
            present: false,
            body_start: 0,
            properties: Vec::new(),
            tags: Vec::new(),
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
    let mut frontmatter = Frontmatter {
        present: true,
        body_start: block_end,
        ..Default::default()
    };
    let raw = &content[first_line_end..block_start];
    parse_properties(raw, &mut frontmatter);
    frontmatter
}

fn parse_properties(raw: &str, frontmatter: &mut Frontmatter) {
    let mut seen_tags: Vec<String> = Vec::new();
    let mut pending_tag_list = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if pending_tag_list {
            if let Some(item) = trimmed.strip_prefix("- ") {
                push_tag(&mut frontmatter.tags, &mut seen_tags, item);
                continue;
            }
            pending_tag_list = false;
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
                pending_tag_list = true;
            } else {
                for candidate in split_tag_value(value) {
                    push_tag(&mut frontmatter.tags, &mut seen_tags, candidate);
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
