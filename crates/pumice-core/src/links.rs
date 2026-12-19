//! Typed link interface: outgoing links and backlinks.
//!
//! v1 owns the data shape and a conservative parser for the two link syntaxes
//! Pumice supports: Obsidian-style `[[wikilinks]]` and inline Markdown
//! `[text](target.md)`. Resolution rules (aliases, shortest-path matches,
//! embeds, block references) are follow-on work; the parser here only
//! normalizes what it can prove and silently skips anything ambiguous
//! (external URLs, images, bare anchors).

use crate::error::VaultError;
use crate::model::ListOptions;
use crate::vault::Vault;
use serde::{Deserialize, Serialize};

/// The syntax a link was written in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LinkKind {
    Wiki,
    Markdown,
}

/// A link found in a note.
///
/// `target` is a normalized vault-relative path: forward slashes, no leading
/// `./`, and no Markdown extension. `heading` keeps an optional `#fragment`
/// (without the `#`), and `text` is the display text when one was given.
/// `line` is 1-based.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub kind: LinkKind,
    pub target: String,
    pub heading: Option<String>,
    pub text: Option<String>,
    pub line: usize,
}

/// Another note linking to the requested note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub relative_path: String,
    pub line: usize,
    pub text: Option<String>,
}

impl Vault {
    /// Returns the links written in `path`, in document order.
    ///
    /// The note must be valid UTF-8; errors are the same as [`Vault::read`].
    pub fn outgoing_links(&self, path: &str) -> Result<Vec<Link>, VaultError> {
        let note = self.read(path)?;
        Ok(parse_links(&note.content))
    }

    /// Returns notes that link to `path`.
    ///
    /// The scan matches exact normalized targets (vault path without the
    /// Markdown extension); it does not yet resolve aliases or bare filenames
    /// from other folders. Hidden and symlinked entries are skipped by
    /// [`Vault::list`], and unreadable notes are ignored so one bad file does
    /// not break the whole backlink view.
    pub fn backlinks(&self, path: &str) -> Result<Vec<Backlink>, VaultError> {
        let target = self.read(path)?;
        let key = strip_markdown_extension(&target.relative_path);
        let mut found = Vec::new();
        for entry in self.list(ListOptions::default())? {
            if entry.utf8 == Some(false) {
                continue;
            }
            let note = match self.read(&entry.relative_path) {
                Ok(note) => note,
                Err(e) if e.code == "ENOENT" || e.code == "INVALID_ENCODING" => continue,
                Err(e) => return Err(e),
            };
            for link in parse_links(&note.content) {
                if link.target == key {
                    found.push(Backlink {
                        relative_path: note.relative_path.clone(),
                        line: link.line,
                        text: link.text,
                    });
                }
            }
        }
        found.sort_by(|a, b| {
            a.relative_path
                .encode_utf16()
                .cmp(b.relative_path.encode_utf16())
                .then(a.line.cmp(&b.line))
        });
        Ok(found)
    }
}

/// Parses every recognized link in `content`.
///
/// The scanner is linear and tolerant: malformed brackets are skipped rather
/// than aborting the note. It deliberately does not understand reference-style
/// links, nested brackets, or Markdown image embeds (images are skipped).
pub fn parse_links(content: &str) -> Vec<Link> {
    let mut links = Vec::new();
    let bytes = content.as_bytes();
    let total = bytes.len();
    let line_starts = line_starts(content);
    let mut index = 0;
    while index < total {
        if bytes[index] == b'['
            && index + 1 < total
            && bytes[index + 1] == b'['
            && !(index > 0 && bytes[index - 1] == b'!')
        {
            if let Some(close) = content[index + 2..].find("]]") {
                let end = index + 2 + close;
                let inner = &content[index + 2..end];
                if let Some(link) = parse_wiki_inner(inner, line_at(&line_starts, index)) {
                    links.push(link);
                }
                index = end + 2;
                continue;
            }
        } else if bytes[index] == b'[' && !(index > 0 && bytes[index - 1] == b'!') {
            if let Some(link) = parse_markdown_at(content, index, &line_starts) {
                index += link.0;
                links.push(link.1);
                continue;
            }
        }
        index += 1;
    }
    links
}

fn parse_wiki_inner(inner: &str, line: usize) -> Option<Link> {
    let (target_part, text) = match inner.split_once('|') {
        Some((target, text)) => (
            target,
            Some(text.trim().to_string()).filter(|t| !t.is_empty()),
        ),
        None => (inner, None),
    };
    let (raw_target, heading) = split_heading(target_part);
    let target = normalize_link_target(raw_target)?;
    Some(Link {
        kind: LinkKind::Wiki,
        target,
        heading,
        text,
        line,
    })
}

/// Attempts to parse `[text](target)` starting exactly at `start` (a `[`).
/// Returns the number of bytes consumed and the link when successful.
fn parse_markdown_at(content: &str, start: usize, line_starts: &[usize]) -> Option<(usize, Link)> {
    let close_text = content[start + 1..].find(']')?;
    let close_text = start + 1 + close_text;
    if content.as_bytes().get(close_text + 1) != Some(&b'(') {
        return None;
    }
    let inner_start = close_text + 2;
    let close_target = content[inner_start..].find(')')?;
    let close_target = inner_start + close_target;
    let raw_inner = content[inner_start..close_target].trim();
    let raw_target = markdown_target(raw_inner);
    if raw_target.is_empty() {
        return None;
    }
    let (raw_target, heading) = split_heading(raw_target);
    let target = normalize_link_target(raw_target)?;
    let text = {
        let value = content[start + 1..close_text].trim();
        if value.is_empty() {
            None
        } else {
            Some(value.to_string())
        }
    };
    Some((
        close_target + 1 - start,
        Link {
            kind: LinkKind::Markdown,
            target,
            heading,
            text,
            line: line_at(line_starts, start),
        },
    ))
}

/// Extracts the destination from an inline Markdown link body.
///
/// Handles `<path with spaces>` and the common `path "title"` form; titles for
/// paths without angle brackets are dropped at the first whitespace.
fn markdown_target(raw: &str) -> &str {
    let raw = raw.trim();
    if let Some(rest) = raw.strip_prefix('<') {
        if let Some(end) = rest.find('>') {
            return &rest[..end];
        }
    }
    raw.split_whitespace().next().unwrap_or("")
}

fn split_heading(raw: &str) -> (&str, Option<String>) {
    match raw.split_once('#') {
        Some((target, heading)) => {
            let heading = heading.trim();
            (
                target,
                if heading.is_empty() {
                    None
                } else {
                    Some(heading.to_string())
                },
            )
        }
        None => (raw, None),
    }
}

/// Normalizes a link destination to a vault-relative path, or `None` when it
/// points somewhere this v1 interface does not resolve (external URL,
/// absolute path, parent traversal, or an empty/fragment-only target).
/// Any `#fragment` is dropped; [`parse_links`] keeps it in [`Link::heading`].
pub fn normalize_link_target(raw: &str) -> Option<String> {
    let mut value = raw.trim();
    if value.len() >= 2 && value.starts_with('<') && value.ends_with('>') {
        value = &value[1..value.len() - 1];
    }
    let value = value.trim();
    if value.is_empty() || value.contains('\0') {
        return None;
    }
    let lower = value.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:")
        || lower.starts_with("ftp://")
        || lower.starts_with("obsidian://")
    {
        return None;
    }
    if std::path::Path::new(value).is_absolute()
        || value.starts_with('/')
        || value.starts_with('\\')
        || crate::vault::has_windows_drive_prefix(value)
    {
        return None;
    }
    let mut value = value;
    while let Some(rest) = value.strip_prefix("./").or_else(|| value.strip_prefix(".\\")) {
        value = rest;
    }
    if value
        .split(|ch| ch == '/' || ch == '\\')
        .any(|component| component == "..")
    {
        return None;
    }
    let value = value.split('#').next().unwrap_or("");
    let value = strip_markdown_extension(value);
    let value = value.trim_end_matches('/');
    if value.is_empty() || value == "." || value == ".." {
        return None;
    }
    Some(value.to_string())
}

fn strip_markdown_extension(value: &str) -> &str {
    for suffix in [".markdown", ".mdown", ".mkd", ".md"] {
        if value.len() >= suffix.len() {
            if let Some(tail) = value.get(value.len() - suffix.len()..) {
                if tail.eq_ignore_ascii_case(suffix) {
                    return &value[..value.len() - suffix.len()];
                }
            }
        }
    }
    value
}

fn line_starts(content: &str) -> Vec<usize> {
    let mut starts = vec![0];
    for (index, byte) in content.bytes().enumerate() {
        if byte == b'\n' {
            starts.push(index + 1);
        }
    }
    starts
}

fn line_at(starts: &[usize], index: usize) -> usize {
    starts.partition_point(|&start| start <= index)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_wiki_links_with_alias_and_heading() {
        let links = parse_links("a [[Note]] b [[Folder/Other#H|Alias]]\n[[Second]]\n");
        assert_eq!(links.len(), 3);
        assert_eq!(links[0].kind, LinkKind::Wiki);
        assert_eq!(links[0].target, "Note");
        assert_eq!(links[0].line, 1);
        assert_eq!(links[1].target, "Folder/Other");
        assert_eq!(links[1].heading.as_deref(), Some("H"));
        assert_eq!(links[1].text.as_deref(), Some("Alias"));
        assert_eq!(links[2].line, 2);
    }

    #[test]
    fn parses_markdown_links_and_skips_images_and_urls() {
        let links = parse_links(
            "[one](a.md) ![alt](image.png) [two](<dir with space/b.markdown> \"title\")\n[web](https://example.com) [anchor](#local)\n",
        );
        assert_eq!(links.len(), 2);
        assert_eq!(links[0].kind, LinkKind::Markdown);
        assert_eq!(links[0].target, "a");
        assert_eq!(links[0].text.as_deref(), Some("one"));
        assert_eq!(links[1].target, "dir with space/b");
        assert_eq!(links[1].line, 1);
    }

    #[test]
    fn normalizes_targets_conservatively() {
        assert_eq!(normalize_link_target(" Note.md ").as_deref(), Some("Note"));
        assert_eq!(
            normalize_link_target("./a/B.MARKDOWN").as_deref(),
            Some("a/B")
        );
        assert_eq!(normalize_link_target("a/b/").as_deref(), Some("a/b"));
        assert_eq!(normalize_link_target("a/b#x"), Some("a/b".into()));
        assert_eq!(normalize_link_target("../escape.md"), None);
        assert_eq!(normalize_link_target("..\\escape.md"), None);
        assert_eq!(normalize_link_target("a/../b.md"), None);
        assert_eq!(normalize_link_target("a\\..\\b.md"), None);
        assert_eq!(normalize_link_target("/etc/passwd"), None);
        assert_eq!(normalize_link_target("\\etc\\passwd"), None);
        assert_eq!(normalize_link_target("\\\\server\\share\\note.md"), None);
        assert_eq!(normalize_link_target("C:foo.md"), None);
        assert_eq!(normalize_link_target("C:\\vault\\note.md"), None);
        assert_eq!(normalize_link_target("https://x/y.md"), None);
        assert_eq!(normalize_link_target(""), None);
        assert_eq!(normalize_link_target(".md"), None);
    }

    #[test]
    fn malformed_markdown_is_skipped_without_panicking() {
        for content in [
            "[unclosed",
            "[](nope)",
            "[text]()",
            "[[",
            "[[target",
            "![[embed]]",
            "[a](b(c)",
            "[[#heading]]",
        ] {
            let links = parse_links(content);
            assert!(
                links.iter().all(|link| !link.target.is_empty()),
                "{content:?} produced an empty target"
            );
        }
    }

    #[test]
    fn outgoing_links_and_backlinks_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("notes")).unwrap();
        std::fs::write(
            dir.path().join("notes/a.md"),
            "See [[notes/b]] and [[notes/b#Section|B]].\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("notes/b.md"), "# B\n").unwrap();
        std::fs::write(dir.path().join("other.md"), "[back](notes/b.md)\n").unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        let outgoing = vault.outgoing_links("notes/a.md").unwrap();
        assert_eq!(outgoing.len(), 2);
        let backlinks = vault.backlinks("notes/b.md").unwrap();
        assert_eq!(backlinks.len(), 3);
        assert_eq!(backlinks[0].relative_path, "notes/a.md");
        assert_eq!(backlinks[2].relative_path, "other.md");
    }
}
