//! Markdown structural indexing powered by `pulldown-cmark` (MIT).
//!
//! Provides:
//! - Document outline extraction (H1–H6 level, text, slug, 1-based line)
//! - Inline `#tag` and nested `#parent/child` extraction skipping code blocks,
//!   inline code, URLs, HTML, and hex color literals
//! - Vault-wide tag summary merged with YAML frontmatter `tags:`

use crate::error::VaultError;
use crate::frontmatter::{normalize_tag, parse_frontmatter};
use crate::model::ListOptions;
use crate::vault::Vault;
use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// One heading in a note's outline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineHeading {
    pub level: u8,
    pub text: String,
    pub slug: String,
    pub line: usize,
}

/// Aggregated tag statistics across the vault.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagSummary {
    pub tag: String,
    pub count: usize,
    pub notes: Vec<String>,
}

impl Vault {
    /// Returns the heading outline (H1–H6) of `path` in document order.
    pub fn note_outline(&self, path: &str) -> Result<Vec<OutlineHeading>, VaultError> {
        let note = self.read(path)?;
        Ok(parse_outline(&note.content))
    }

    /// Returns all normalized, deduplicated tags in `path` (YAML frontmatter
    /// merged with inline `#tags`).
    pub fn note_all_tags(&self, path: &str) -> Result<Vec<String>, VaultError> {
        let note = self.read(path)?;
        Ok(collect_note_tags(&note.content))
    }

    /// Scans the vault and returns every tag (merged from frontmatter and
    /// inline `#tags`) with its occurrence count (number of notes) and sorted
    /// vault-relative note paths.
    pub fn list_tags(&self) -> Result<Vec<TagSummary>, VaultError> {
        let mut by_tag: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for entry in self.list(ListOptions::default())? {
            if entry.utf8 == Some(false) {
                continue;
            }
            let note = match self.read(&entry.relative_path) {
                Ok(n) => n,
                Err(e) if e.code == "ENOENT" || e.code == "INVALID_ENCODING" => continue,
                Err(e) => return Err(e),
            };
            for tag in collect_note_tags(&note.content) {
                by_tag
                    .entry(tag)
                    .or_default()
                    .insert(note.relative_path.clone());
            }
        }
        Ok(by_tag
            .into_iter()
            .map(|(tag, notes)| {
                let notes: Vec<String> = notes.into_iter().collect();
                let count = notes.len();
                TagSummary { tag, count, notes }
            })
            .collect())
    }
}

/// Collects merged, normalized, deduplicated tags (frontmatter + inline body).
pub fn collect_note_tags(content: &str) -> Vec<String> {
    let fm = parse_frontmatter(content);
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for tag in fm.tags {
        seen.insert(tag);
    }
    for tag in extract_inline_tags(&content[fm.body_start..]) {
        seen.insert(tag);
    }
    seen.into_iter().collect()
}

/// Extracts H1–H6 headings from Markdown content (skipping YAML frontmatter
/// and fenced/indented code blocks). Line numbers are 1-based.
pub fn parse_outline(content: &str) -> Vec<OutlineHeading> {
    let fm = parse_frontmatter(content);
    let body = &content[fm.body_start..];
    let body_line_offset = content[..fm.body_start]
        .bytes()
        .filter(|&b| b == b'\n')
        .count();
    let line_starts = build_line_starts(body);

    let mut headings = Vec::new();
    let mut active_level: Option<u8> = None;
    let mut active_text = String::new();
    let mut active_line = 1usize;

    let parser = Parser::new_ext(body, Options::all()).into_offset_iter();
    for (event, range) in parser {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                active_level = Some(heading_level_num(level));
                active_text.clear();
                active_line = body_line_offset + line_at(&line_starts, range.start);
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some(level) = active_level.take() {
                    let text = active_text.trim().to_string();
                    if !text.is_empty() {
                        let slug = slugify_heading(&text);
                        headings.push(OutlineHeading {
                            level,
                            text,
                            slug,
                            line: active_line,
                        });
                    }
                    active_text.clear();
                }
            }
            Event::Text(t) | Event::Code(t) if active_level.is_some() => {
                active_text.push_str(&t);
            }
            Event::SoftBreak | Event::HardBreak if active_level.is_some() => {
                active_text.push(' ');
            }
            _ => {}
        }
    }
    headings
}

/// Extracts normalized, deduplicated inline `#tag` and nested `#parent/child`
/// tags from Markdown text, ignoring code blocks, inline code, HTML, URLs, and
/// CSS hex color literals.
pub fn extract_inline_tags(markdown_body: &str) -> Vec<String> {
    let mut tags: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut in_code_block = false;
    let mut in_link_url_text = false;

    let parser = Parser::new_ext(markdown_body, Options::all());
    for event in parser {
        match event {
            Event::Start(Tag::CodeBlock(_)) => in_code_block = true,
            Event::End(TagEnd::CodeBlock) => in_code_block = false,
            Event::Start(Tag::Link { dest_url, .. }) => {
                if dest_url.starts_with("http://")
                    || dest_url.starts_with("https://")
                    || dest_url.starts_with("mailto:")
                {
                    in_link_url_text = true;
                }
            }
            Event::End(TagEnd::Link) => in_link_url_text = false,
            Event::Text(text) if !in_code_block && !in_link_url_text => {
                scan_text_for_tags(&text, &mut tags, &mut seen);
            }
            _ => {}
        }
    }
    tags
}

fn scan_text_for_tags(text: &str, out: &mut Vec<String>, seen: &mut BTreeSet<String>) {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut i = 0;
    while i < chars.len() {
        let (byte_pos, ch) = chars[i];
        if ch != '#' {
            i += 1;
            continue;
        }
        // Check preceding char: must be start-of-text, whitespace, or benign
        // opening punctuation so URLs (`https://a#b`), HTML entities (`&#39;`),
        // and mid-word hashes (`foo#bar`) are ignored.
        let prev = if i > 0 { Some(chars[i - 1].1) } else { None };
        let valid_prefix = match prev {
            None => true,
            Some(p) => p.is_whitespace() || matches!(p, '(' | '[' | '{' | ',' | ';' | '!' | '*'),
        };
        if !valid_prefix {
            i += 1;
            continue;
        }
        // Check if this sits inside a bare URL token immediately before `#`.
        let before = &text[..byte_pos];
        if let Some(tok) = before.split_whitespace().last() {
            if tok.contains("://") && !before.ends_with(char::is_whitespace) {
                i += 1;
                continue;
            }
        }
        // Consume tag characters.
        let mut j = i + 1;
        while j < chars.len() && is_tag_char(chars[j].1) {
            j += 1;
        }
        if j == i + 1 {
            i += 1;
            continue;
        }
        let start = chars[i + 1].0;
        let end = if j < chars.len() {
            chars[j].0
        } else {
            text.len()
        };
        let raw = text[start..end].trim_end_matches('/').trim_end_matches('-');
        i = j;
        if raw.is_empty() || raw.starts_with('/') || raw.starts_with('#') {
            continue;
        }
        // Skip pure numeric `#123` and CSS hex color literals (`#fff`, `#1a2b3c`, `#12345678`).
        if is_numeric_only(raw) || is_hex_color(raw) {
            continue;
        }
        if let Some(tag) = normalize_tag(raw) {
            if seen.insert(tag.clone()) {
                out.push(tag);
            }
        }
    }
}

fn is_tag_char(ch: char) -> bool {
    ch.is_alphanumeric() || matches!(ch, '_' | '-' | '/')
}

fn is_numeric_only(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_hex_color(s: &str) -> bool {
    if !matches!(s.len(), 3 | 4 | 6 | 8) {
        return false;
    }
    if !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    // Common short/full CSS hex colors: any hex literal with a digit, or
    // uniform/uppercase/lowercase 3- or 6-char hex codes like `#fff` / `#FFFFFF`.
    let has_digit = s.bytes().any(|b| b.is_ascii_digit());
    let all_same = s.bytes().all(|b| b.eq_ignore_ascii_case(&s.as_bytes()[0]));
    let is_pure_css_case =
        matches!(s.len(), 3 | 6) && (s == "fff" || s == "FFF" || s == "FFFFFF" || s == "ffffff");
    has_digit || all_same || is_pure_css_case
}

fn heading_level_num(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

/// Converts heading text into a lowercase URL-safe slug (`Hello World!` -> `hello-world`).
pub fn slugify_heading(text: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            out.extend(ch.to_lowercase());
            last_dash = false;
        } else if (ch.is_whitespace() || ch == '-' || ch == '_') && !out.is_empty() && !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    out.trim_end_matches('-').to_string()
}

fn build_line_starts(content: &str) -> Vec<usize> {
    let mut starts = vec![0];
    for (idx, b) in content.bytes().enumerate() {
        if b == b'\n' {
            starts.push(idx + 1);
        }
    }
    starts
}

fn line_at(starts: &[usize], byte_idx: usize) -> usize {
    starts.partition_point(|&s| s <= byte_idx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outline_skips_frontmatter_and_code_blocks_and_tracks_lines() {
        let md = "---\ntitle: Doc\n---\n\n# Intro\nText\n```md\n# Not a heading\n```\n## Sub Section!\n### Deep\n";
        let outline = parse_outline(md);
        assert_eq!(outline.len(), 3);
        assert_eq!(
            outline[0],
            OutlineHeading {
                level: 1,
                text: "Intro".into(),
                slug: "intro".into(),
                line: 5
            }
        );
        assert_eq!(
            outline[1],
            OutlineHeading {
                level: 2,
                text: "Sub Section!".into(),
                slug: "sub-section".into(),
                line: 10
            }
        );
        assert_eq!(outline[2].level, 3);
        assert_eq!(outline[2].line, 11);
    }

    #[test]
    fn inline_tags_handle_nested_and_ignore_code_urls_and_hex() {
        let md = "Hello #alpha and #area/sub-topic!\n\
                  Hex #fff #1a2b3c #00ff0080 and #2026 ignored.\n\
                  `#inline-code` ignored.\n\
                  ```rust\n#code-block\n```\n\
                  URL https://example.com/page#section ignored.\n\
                  Entity &#39; and midword foo#bar ignored.\n\
                  [link](https://example.com/#frag) ignored.\n\
                  Real (#paren-tag) and #cafe kept.\n";
        let tags = extract_inline_tags(md);
        assert_eq!(
            tags,
            vec!["alpha", "area/sub-topic", "paren-tag", "cafe"]
        );
    }

    #[test]
    fn vault_list_tags_merges_frontmatter_and_inline() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("a.md"),
            "---\ntags: [Project, shared]\n---\nBody #shared #notes/rust\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("b.md"), "Only #project here\n").unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        let summaries = vault.list_tags().unwrap();
        let project = summaries.iter().find(|s| s.tag == "project").unwrap();
        assert_eq!(project.count, 2);
        assert_eq!(project.notes, vec!["a.md", "b.md"]);
        let rust_tag = summaries.iter().find(|s| s.tag == "notes/rust").unwrap();
        assert_eq!(rust_tag.count, 1);
        assert_eq!(rust_tag.notes, vec!["a.md"]);
    }
}
