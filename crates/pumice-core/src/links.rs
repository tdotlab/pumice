//! Typed link interface: outgoing links, embeds, backlinks, resolution, and
//! wikilink refactoring on rename/move.
//!
//! Supports `[[wikilinks]]`, `![[embeds]]`, `[[Note#Heading]]`,
//! `[[Note^block]]`, `[[Note|Alias]]`, and inline Markdown `[text](target.md)`.
//! Code blocks and inline code spans are skipped so examples in prose are
//! never indexed or rewritten. Resolution follows shortest-path + relative
//! fallback (case-insensitive) plus YAML frontmatter `aliases`.

use crate::error::VaultError;
use crate::frontmatter::parse_frontmatter;
use crate::model::{FolderEntry, ListOptions, WriteOptions, WriteResult};
use crate::vault::Vault;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

/// The syntax a link was written in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LinkKind {
    Wiki,
    Markdown,
    Embed,
}

/// A link or embed found in a note.
///
/// `target` is a normalized vault-relative or shortest-path target: forward
/// slashes, no leading `./`, and no Markdown extension. `heading` keeps an
/// optional `#fragment` (without the `#`), `block` keeps an optional `^block-id`
/// (without the `^`), and `text` is the display text/alias when one was given.
/// `line` is 1-based.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub kind: LinkKind,
    pub target: String,
    pub heading: Option<String>,
    pub block: Option<String>,
    pub text: Option<String>,
    pub embed: bool,
    pub line: usize,
}

/// Another note linking to or embedding the requested note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub relative_path: String,
    pub line: usize,
    pub text: Option<String>,
    pub snippet: String,
    pub embed: bool,
}

/// Result of renaming/moving a note with optional wikilink refactoring.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameWithLinksResult {
    pub note: WriteResult,
    pub updated_notes: Vec<String>,
    pub updated_links: usize,
}

/// Lightweight vault-wide lookup index for resolving shortest-path, relative,
/// case-insensitive, and alias-based wikilinks.
#[derive(Debug, Default)]
pub(crate) struct NoteIndex {
    /// Vault-relative paths (e.g. `"notes/foo.md"`), sorted.
    pub paths: Vec<String>,
    /// Lowercase stem without extension -> canonical vault-relative path.
    by_exact: BTreeMap<String, String>,
    /// Lowercase basename without extension -> list of matching vault-relative paths.
    by_basename: BTreeMap<String, Vec<String>>,
    /// Lowercase alias -> list of matching vault-relative paths.
    by_alias: BTreeMap<String, Vec<String>>,
}

impl NoteIndex {
    pub(crate) fn build(vault: &Vault) -> Result<Self, VaultError> {
        let mut idx = Self::default();
        for entry in vault.list(ListOptions::default())? {
            let path = entry.relative_path;
            let key = strip_markdown_extension(&path).to_ascii_lowercase();
            idx.by_exact.insert(key.clone(), path.clone());
            let base = key.rsplit('/').next().unwrap_or(&key).to_string();
            idx.by_basename.entry(base).or_default().push(path.clone());
            if entry.utf8 != Some(false) {
                if let Ok(note) = vault.read(&path) {
                    let fm = parse_frontmatter(&note.content);
                    for alias in fm.aliases {
                        let a = alias.trim().to_ascii_lowercase();
                        if !a.is_empty() {
                            idx.by_alias.entry(a).or_default().push(path.clone());
                        }
                    }
                }
            }
            idx.paths.push(path);
        }
        Ok(idx)
    }

    /// Resolves a normalized link target written inside `source_path` to a
    /// vault-relative `.md` path when a unique/best match exists.
    pub(crate) fn resolve(&self, source_path: &str, raw_target: &str) -> Option<String> {
        let normalized = normalize_link_target(raw_target)?.replace('\\', "/");
        let target_lower = normalized.to_ascii_lowercase();

        // 1. Exact vault-relative match (case-insensitive).
        if let Some(hit) = self.by_exact.get(&target_lower) {
            return Some(hit.clone());
        }

        // 2. Relative to source note's parent folder.
        if let Some((parent, _)) = source_path.rsplit_once('/') {
            let rel_key = format!("{parent}/{normalized}").to_ascii_lowercase();
            if let Some(hit) = self.by_exact.get(&rel_key) {
                return Some(hit.clone());
            }
        }

        // 3. Shortest-path suffix match (e.g. `[[sub/note]]` or `[[note]]`).
        let source_dir = source_path
            .rsplit_once('/')
            .map(|(p, _)| p.to_ascii_lowercase());
        if let Some(candidates) = self.by_basename.get(target_lower.rsplit('/').next().unwrap_or(&target_lower)) {
            let mut matched: Vec<&String> = if target_lower.contains('/') {
                let suffix = format!("/{target_lower}");
                candidates
                    .iter()
                    .filter(|p| {
                        let k = strip_markdown_extension(p).to_ascii_lowercase();
                        k == target_lower || k.ends_with(&suffix)
                    })
                    .collect()
            } else {
                candidates.iter().collect()
            };
            if !matched.is_empty() {
                matched.sort_by(|a, b| {
                    let a_same = source_dir
                        .as_deref()
                        .map(|d| a.to_ascii_lowercase().starts_with(&format!("{d}/")))
                        .unwrap_or(false);
                    let b_same = source_dir
                        .as_deref()
                        .map(|d| b.to_ascii_lowercase().starts_with(&format!("{d}/")))
                        .unwrap_or(false);
                    b_same
                        .cmp(&a_same)
                        .then_with(|| a.matches('/').count().cmp(&b.matches('/').count()))
                        .then_with(|| a.len().cmp(&b.len()))
                        .then_with(|| a.cmp(b))
                });
                return Some(matched[0].clone());
            }
        }

        // 4. Exact case-insensitive frontmatter alias match.
        if let Some(candidates) = self.by_alias.get(&target_lower) {
            if let Some(first) = candidates.first() {
                return Some(first.clone());
            }
        }
        None
    }

    /// Returns whether `raw_target` matches `target_path` either via vault
    /// resolution or direct case-insensitive stem equality.
    pub(crate) fn target_matches(
        &self,
        source_path: &str,
        raw_target: &str,
        target_path: &str,
    ) -> bool {
        if let Some(resolved) = self.resolve(source_path, raw_target) {
            return resolved.eq_ignore_ascii_case(target_path);
        }
        if let Some(norm) = normalize_link_target(raw_target) {
            let norm_key = norm.replace('\\', "/");
            let target_key = strip_markdown_extension(target_path);
            return norm_key.eq_ignore_ascii_case(target_key);
        }
        false
    }

    /// Computes the cleanest wikilink target string for `new_path`: uses bare
    /// filename when unique across the vault, otherwise full path without ext.
    pub(crate) fn preferred_wiki_target(&self, new_path: &str) -> String {
        let stem = strip_markdown_extension(new_path);
        let base = stem.rsplit('/').next().unwrap_or(stem);
        let count = self
            .by_basename
            .get(&base.to_ascii_lowercase())
            .map(|v| v.len())
            .unwrap_or(0);
        if count <= 1 {
            base.to_string()
        } else {
            stem.to_string()
        }
    }
}

impl Vault {
    /// Returns the links and embeds written in `path`, in document order.
    ///
    /// Code blocks and inline code spans are ignored. The note must be valid
    /// UTF-8; errors are the same as [`Vault::read`].
    pub fn outgoing_links(&self, path: &str) -> Result<Vec<Link>, VaultError> {
        let note = self.read(path)?;
        Ok(parse_links(&note.content))
    }

    /// Returns notes that link to or embed `path`, resolving shortest-path,
    /// relative, case-insensitive, `#Heading`, `^block`, `|Alias`, and YAML
    /// `aliases` references. Includes a trimmed context snippet around each match.
    pub fn backlinks(&self, path: &str) -> Result<Vec<Backlink>, VaultError> {
        let target = self.read(path)?;
        let index = NoteIndex::build(self)?;
        let mut found = Vec::new();
        for rel in &index.paths {
            let note = match self.read(rel) {
                Ok(note) => note,
                Err(e) if e.code == "ENOENT" || e.code == "INVALID_ENCODING" => continue,
                Err(e) => return Err(e),
            };
            let lines: Vec<&str> = note.content.lines().collect();
            for link in parse_links(&note.content) {
                if index.target_matches(&note.relative_path, &link.target, &target.relative_path) {
                    let raw_line = lines.get(link.line.saturating_sub(1)).copied().unwrap_or("");
                    found.push(Backlink {
                        relative_path: note.relative_path.clone(),
                        line: link.line,
                        text: link.text,
                        snippet: make_snippet(raw_line, 180),
                        embed: link.embed,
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

    /// Renames/moves a note and optionally updates wikilinks, embeds, and
    /// relative Markdown links pointing to it across the vault.
    ///
    /// Skips fenced code blocks and inline code spans, and preserves each
    /// updated note's exact line endings (`CRLF`/`LF`).
    pub fn rename_note_with_links(
        &self,
        from: &str,
        to: &str,
        update_links: bool,
    ) -> Result<RenameWithLinksResult, VaultError> {
        if !update_links {
            let note = self.rename_note(from, to)?;
            return Ok(RenameWithLinksResult {
                note,
                updated_notes: Vec::new(),
                updated_links: 0,
            });
        }
        // Snapshot the index BEFORE renaming so shortest-path and alias links
        // that resolved to `from` are identified accurately.
        let (_, from_api) = self.resolve(from)?;
        let before_index = NoteIndex::build(self)?;
        let note = self.rename_note(from, to)?;
        let to_api = note.relative_path.clone();

        if from_api == to_api {
            return Ok(RenameWithLinksResult {
                note,
                updated_notes: Vec::new(),
                updated_links: 0,
            });
        }

        let after_index = NoteIndex::build(self)?;
        let preferred_target = after_index.preferred_wiki_target(&to_api);
        let new_stem = strip_markdown_extension(&to_api);
        let mut updated_notes = Vec::new();
        let mut updated_links = 0usize;

        let mut old_to_new = BTreeMap::new();
        old_to_new.insert(from_api.clone(), (to_api.clone(), preferred_target));

        let all_notes = after_index.paths.clone();
        for current_path in all_notes {
            let old_source_path = if current_path == to_api {
                &from_api
            } else {
                &current_path
            };
            let existing = match self.read(&current_path) {
                Ok(n) => n,
                Err(e) if e.code == "ENOENT" || e.code == "INVALID_ENCODING" => continue,
                Err(e) => return Err(e),
            };
            let (rewritten, count) = rewrite_links_in_content(
                &existing.content,
                old_source_path,
                &before_index,
                &old_to_new,
                new_stem,
            );
            if count > 0 && rewritten != existing.content {
                self.write(
                    &current_path,
                    &rewritten,
                    WriteOptions {
                        expected_version: Some(existing.version),
                        ..Default::default()
                    },
                )?;
                updated_notes.push(current_path);
                updated_links += count;
            }
        }

        // Re-read metadata if the renamed note itself had self-links updated.
        let final_note = if updated_notes.iter().any(|p| p == &to_api) {
            let updated = self.read(&to_api)?;
            WriteResult {
                relative_path: updated.relative_path,
                version: updated.version,
                size: updated.size,
                mtime_ms: updated.mtime_ms,
            }
        } else {
            note
        };

        Ok(RenameWithLinksResult {
            note: final_note,
            updated_notes,
            updated_links,
        })
    }

    /// Renames a folder and optionally updates links across the vault pointing
    /// to notes inside that folder.
    pub fn rename_folder_with_links(
        &self,
        from: &str,
        to: &str,
        update_links: bool,
    ) -> Result<(FolderEntry, Vec<String>, usize), VaultError> {
        if !update_links {
            return Ok((self.rename_folder(from, to)?, Vec::new(), 0));
        }
        let (_, from_api) = self.resolve_folder(from)?;
        let before_index = NoteIndex::build(self)?;
        let entry = self.rename_folder(from, to)?;
        let to_api = entry.relative_path.clone();
        if from_api == to_api {
            return Ok((entry, Vec::new(), 0));
        }
        let prefix = format!("{from_api}/");
        let after_index = NoteIndex::build(self)?;
        let mut old_to_new = BTreeMap::new();
        for old_path in &before_index.paths {
            if let Some(rest) = old_path.strip_prefix(&prefix) {
                let new_path = format!("{to_api}/{rest}");
                let preferred = after_index.preferred_wiki_target(&new_path);
                old_to_new.insert(old_path.clone(), (new_path, preferred));
            }
        }
        if old_to_new.is_empty() {
            return Ok((entry, Vec::new(), 0));
        }
        let new_to_old: BTreeMap<String, String> = old_to_new
            .iter()
            .map(|(old_p, (new_p, _))| (new_p.clone(), old_p.clone()))
            .collect();

        let mut updated_notes = Vec::new();
        let mut updated_links = 0usize;
        for current_path in &after_index.paths {
            let old_source_path = new_to_old.get(current_path).unwrap_or(current_path);
            let existing = match self.read(current_path) {
                Ok(n) => n,
                Err(e) if e.code == "ENOENT" || e.code == "INVALID_ENCODING" => continue,
                Err(e) => return Err(e),
            };
            let (rewritten, count) = rewrite_links_in_content(
                &existing.content,
                old_source_path,
                &before_index,
                &old_to_new,
                "",
            );
            if count > 0 && rewritten != existing.content {
                self.write(
                    current_path,
                    &rewritten,
                    WriteOptions {
                        expected_version: Some(existing.version),
                        ..Default::default()
                    },
                )?;
                updated_notes.push(current_path.clone());
                updated_links += count;
            }
        }
        Ok((entry, updated_notes, updated_links))
    }
}

/// Computes the byte ranges of fenced code blocks and inline code spans so
/// parsers and link refactorers skip them cleanly.
fn code_ranges(content: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let bytes = content.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut at_line_start = true;
    let mut fence: Option<(u8, usize)> = None;
    let mut fence_start = 0usize;

    while i < len {
        if at_line_start {
            // Skip up to 3 leading spaces for CommonMark fences.
            let mut j = i;
            let mut spaces = 0;
            while j < len && bytes[j] == b' ' && spaces < 3 {
                j += 1;
                spaces += 1;
            }
            if j < len && (bytes[j] == b'`' || bytes[j] == b'~') {
                let marker = bytes[j];
                let mut k = j;
                while k < len && bytes[k] == marker {
                    k += 1;
                }
                let count = k - j;
                if count >= 3 {
                    let line_end = content[k..]
                        .find('\n')
                        .map(|off| k + off + 1)
                        .unwrap_or(len);
                    match fence {
                        None => {
                            fence = Some((marker, count));
                            fence_start = i;
                            i = line_end;
                            at_line_start = true;
                            continue;
                        }
                        Some((open_marker, open_count))
                            if marker == open_marker
                                && count >= open_count
                                && content[k..line_end].trim().is_empty() =>
                        {
                            ranges.push((fence_start, line_end));
                            fence = None;
                            i = line_end;
                            at_line_start = true;
                            continue;
                        }
                        _ => {}
                    }
                }
            }
        }
        if fence.is_some() {
            at_line_start = bytes[i] == b'\n';
            i += 1;
            continue;
        }
        if bytes[i] == b'`' {
            let mut tick_end = i;
            while tick_end < len && bytes[tick_end] == b'`' {
                tick_end += 1;
            }
            let tick_len = tick_end - i;
            if let Some(close) = find_closing_backticks(bytes, tick_end, tick_len) {
                ranges.push((i, close));
                at_line_start = false;
                i = close;
                continue;
            }
            i = tick_end;
            at_line_start = false;
            continue;
        }
        at_line_start = bytes[i] == b'\n';
        i += 1;
    }
    if fence.is_some() {
        ranges.push((fence_start, len));
    }
    ranges
}

fn find_closing_backticks(bytes: &[u8], start: usize, tick_len: usize) -> Option<usize> {
    let mut i = start;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let mut end = i;
            while end < bytes.len() && bytes[end] == b'`' {
                end += 1;
            }
            if end - i == tick_len {
                return Some(end);
            }
            i = end;
        } else {
            i += 1;
        }
    }
    None
}

fn is_in_ranges(ranges: &[(usize, usize)], pos: usize) -> bool {
    let idx = ranges.partition_point(|&(start, _)| start <= pos);
    if idx == 0 {
        return false;
    }
    pos < ranges[idx - 1].1
}

/// Parses every recognized link and embed in `content`, skipping code blocks
/// and inline code spans.
pub fn parse_links(content: &str) -> Vec<Link> {
    let mut links = Vec::new();
    let bytes = content.as_bytes();
    let total = bytes.len();
    let line_starts = line_starts(content);
    let skipped = code_ranges(content);
    let mut index = 0;
    while index < total {
        if is_in_ranges(&skipped, index) {
            index += 1;
            continue;
        }
        if bytes[index] == b'!'
            && index + 2 < total
            && bytes[index + 1] == b'['
            && bytes[index + 2] == b'['
        {
            if let Some(close) = content[index + 3..].find("]]") {
                let end = index + 3 + close;
                let inner = &content[index + 3..end];
                if let Some(link) = parse_wiki_inner(inner, line_at(&line_starts, index), true) {
                    links.push(link);
                }
                index = end + 2;
                continue;
            }
        } else if bytes[index] == b'['
            && index + 1 < total
            && bytes[index + 1] == b'['
            && !(index > 0 && bytes[index - 1] == b'!')
        {
            if let Some(close) = content[index + 2..].find("]]") {
                let end = index + 2 + close;
                let inner = &content[index + 2..end];
                if let Some(link) = parse_wiki_inner(inner, line_at(&line_starts, index), false) {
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

fn rewrite_links_in_content(
    content: &str,
    old_source_path: &str,
    before_index: &NoteIndex,
    old_to_new: &BTreeMap<String, (String, String)>,
    _fallback_stem: &str,
) -> (String, usize) {
    let bytes = content.as_bytes();
    let total = bytes.len();
    let skipped = code_ranges(content);
    let mut out = String::with_capacity(content.len());
    let mut cursor = 0usize;
    let mut index = 0usize;
    let mut replaced = 0usize;

    let known_old: HashSet<&str> = old_to_new.keys().map(String::as_str).collect();

    while index < total {
        if is_in_ranges(&skipped, index) {
            index += 1;
            continue;
        }
        // Wikilink or embed: `[[...]]` / `![[...]]`
        let is_embed = bytes[index] == b'!'
            && index + 2 < total
            && bytes[index + 1] == b'['
            && bytes[index + 2] == b'[';
        let is_wiki = bytes[index] == b'['
            && index + 1 < total
            && bytes[index + 1] == b'['
            && !(index > 0 && bytes[index - 1] == b'!');
        if is_embed || is_wiki {
            let inner_start = index + if is_embed { 3 } else { 2 };
            if let Some(close) = content[inner_start..].find("]]") {
                let inner_end = inner_start + close;
                let inner = &content[inner_start..inner_end];
                if let Some(new_inner) =
                    rewrite_wiki_inner(inner, old_source_path, before_index, old_to_new, &known_old)
                {
                    out.push_str(&content[cursor..inner_start]);
                    out.push_str(&new_inner);
                    cursor = inner_end;
                    replaced += 1;
                }
                index = inner_end + 2;
                continue;
            }
        }
        // Inline Markdown link: `[text](target)`
        if bytes[index] == b'[' && !(index > 0 && bytes[index - 1] == b'!') {
            if let Some((consumed, replacement)) = rewrite_markdown_link_at(
                content,
                index,
                old_source_path,
                before_index,
                old_to_new,
                &known_old,
            ) {
                out.push_str(&content[cursor..index]);
                out.push_str(&replacement);
                cursor = index + consumed;
                index += consumed;
                replaced += 1;
                continue;
            }
        }
        index += 1;
    }
    if replaced == 0 {
        return (content.to_string(), 0);
    }
    out.push_str(&content[cursor..]);
    (out, replaced)
}

fn rewrite_wiki_inner(
    inner: &str,
    old_source_path: &str,
    before_index: &NoteIndex,
    old_to_new: &BTreeMap<String, (String, String)>,
    known_old: &HashSet<&str>,
) -> Option<String> {
    let (target_part, alias_part) = match inner.split_once('|') {
        Some((t, a)) => (t, Some(a)),
        None => (inner, None),
    };
    let (raw_target, suffix) = match target_part.find(|c| c == '#' || c == '^') {
        Some(pos) => (&target_part[..pos], &target_part[pos..]),
        None => (target_part, ""),
    };
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = before_index.resolve(old_source_path, trimmed)?;
    if !known_old.contains(resolved.as_str()) {
        return None;
    }
    let (new_path, preferred) = old_to_new.get(&resolved)?;
    let has_md_ext = has_markdown_extension(trimmed);
    let new_target = if has_md_ext {
        new_path.clone()
    } else if trimmed.contains('/') {
        strip_markdown_extension(new_path).to_string()
    } else {
        preferred.clone()
    };
    if new_target == trimmed {
        return None;
    }
    let mut rebuilt = String::new();
    rebuilt.push_str(&new_target);
    rebuilt.push_str(suffix);
    if let Some(alias) = alias_part {
        rebuilt.push('|');
        rebuilt.push_str(alias);
    }
    Some(rebuilt)
}

fn rewrite_markdown_link_at(
    content: &str,
    start: usize,
    old_source_path: &str,
    before_index: &NoteIndex,
    old_to_new: &BTreeMap<String, (String, String)>,
    known_old: &HashSet<&str>,
) -> Option<(usize, String)> {
    let close_text = start + 1 + content[start + 1..].find(']')?;
    if content.as_bytes().get(close_text + 1) != Some(&b'(') {
        return None;
    }
    let inner_start = close_text + 2;
    let close_target = inner_start + content[inner_start..].find(')')?;
    let raw_inner = &content[inner_start..close_target];
    let raw_dest = markdown_target(raw_inner);
    if raw_dest.is_empty() {
        return None;
    }
    let (raw_path, suffix) = match raw_dest.find('#') {
        Some(pos) => (&raw_dest[..pos], &raw_dest[pos..]),
        None => (raw_dest, ""),
    };
    let resolved = before_index.resolve(old_source_path, raw_path)?;
    if !known_old.contains(resolved.as_str()) {
        return None;
    }
    let (new_path, _) = old_to_new.get(&resolved)?;
    let new_dest = if has_markdown_extension(raw_path) {
        format!("{new_path}{suffix}")
    } else {
        format!("{}{suffix}", strip_markdown_extension(new_path))
    };
    if new_dest == raw_dest {
        return None;
    }
    let replaced_inner = raw_inner.replacen(raw_dest, &new_dest, 1);
    let rebuilt = format!(
        "{}({replaced_inner})",
        &content[start..=close_text]
    );
    Some((close_target + 1 - start, rebuilt))
}

fn parse_wiki_inner(inner: &str, line: usize, embed: bool) -> Option<Link> {
    let (target_part, text) = match inner.split_once('|') {
        Some((target, text)) => (
            target,
            Some(text.trim().to_string()).filter(|t| !t.is_empty()),
        ),
        None => (inner, None),
    };
    let (raw_target, heading, block) = split_heading_and_block(target_part);
    let target = normalize_link_target(raw_target)?;
    Some(Link {
        kind: if embed {
            LinkKind::Embed
        } else {
            LinkKind::Wiki
        },
        target,
        heading,
        block,
        text,
        embed,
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
    let (raw_target, heading, block) = split_heading_and_block(raw_target);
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
            block,
            text,
            embed: false,
            line: line_at(line_starts, start),
        },
    ))
}

/// Extracts the destination from an inline Markdown link body.
fn markdown_target(raw: &str) -> &str {
    let raw = raw.trim();
    if let Some(rest) = raw.strip_prefix('<') {
        if let Some(end) = rest.find('>') {
            return &rest[..end];
        }
    }
    raw.split_whitespace().next().unwrap_or("")
}

fn split_heading_and_block(raw: &str) -> (&str, Option<String>, Option<String>) {
    let (target, fragment) = match raw.split_once('#') {
        Some((t, frag)) => (t, Some(frag.trim())),
        None => (raw, None),
    };
    match fragment {
        Some(frag) if !frag.is_empty() => {
            if let Some(b) = frag.strip_prefix('^') {
                let b = b.trim();
                (target, None, (!b.is_empty()).then(|| b.to_string()))
            } else if let Some((h, b)) = frag.split_once('^') {
                let h = h.trim();
                let b = b.trim();
                (
                    target,
                    (!h.is_empty()).then(|| h.to_string()),
                    (!b.is_empty()).then(|| b.to_string()),
                )
            } else {
                (target, Some(frag.to_string()), None)
            }
        }
        _ => match target.split_once('^') {
            Some((t, b)) => {
                let b = b.trim();
                (t, None, (!b.is_empty()).then(|| b.to_string()))
            }
            None => (target, None, None),
        },
    }
}

/// Normalizes a link destination to a vault-relative path, or `None` when it
/// points somewhere this interface does not resolve (external URL, absolute
/// path, parent traversal, or an empty/fragment-only target).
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
    while let Some(rest) = value
        .strip_prefix("./")
        .or_else(|| value.strip_prefix(".\\"))
    {
        value = rest;
    }
    if value
        .split(|ch| ch == '/' || ch == '\\')
        .any(|component| component == "..")
    {
        return None;
    }
    let value = value.split('#').next().unwrap_or("");
    let value = value.split('^').next().unwrap_or("");
    let value = strip_markdown_extension(value);
    let value = value.trim_end_matches('/');
    if value.is_empty() || value == "." || value == ".." {
        return None;
    }
    Some(value.to_string())
}

pub(crate) fn has_markdown_extension(value: &str) -> bool {
    strip_markdown_extension(value).len() != value.len()
}

pub(crate) fn strip_markdown_extension(value: &str) -> &str {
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

fn make_snippet(line: &str, max_chars: usize) -> String {
    let trimmed = line.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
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
    fn parses_wiki_links_embeds_blocks_and_skips_code() {
        let md = "a [[Note]] b [[Folder/Other#H|Alias]] c [[Doc^abc123]] d ![[Pic.png|300]]\n\
                  `[[NotALink]]`\n\
                  ```\n[[AlsoNotALink]]\n```\n\
                  [[Second]]\n";
        let links = parse_links(md);
        assert_eq!(links.len(), 5);
        assert_eq!(links[0].kind, LinkKind::Wiki);
        assert_eq!(links[0].target, "Note");
        assert!(!links[0].embed);
        assert_eq!(links[1].target, "Folder/Other");
        assert_eq!(links[1].heading.as_deref(), Some("H"));
        assert_eq!(links[1].text.as_deref(), Some("Alias"));
        assert_eq!(links[2].target, "Doc");
        assert_eq!(links[2].block.as_deref(), Some("abc123"));
        assert_eq!(links[3].kind, LinkKind::Embed);
        assert!(links[3].embed);
        assert_eq!(links[3].target, "Pic.png");
        assert_eq!(links[3].text.as_deref(), Some("300"));
        assert_eq!(links[4].target, "Second");
        assert_eq!(links[4].line, 6);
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
        assert_eq!(normalize_link_target("a/b^blk"), Some("a/b".into()));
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
            "[a](b(c)",
            "[[#heading]]",
            "[[#^block]]",
        ] {
            let links = parse_links(content);
            assert!(
                links.iter().all(|link| !link.target.is_empty()),
                "{content:?} produced an empty target"
            );
        }
    }

    #[test]
    fn backlinks_resolve_shortest_path_case_insensitive_alias_and_snippets() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("notes")).unwrap();
        std::fs::write(
            dir.path().join("notes/b.md"),
            "---\naliases: [Beta Note]\n---\n# B\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("notes/a.md"),
            "See [[b]] and [[NOTES/B#Section|B]].\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("other.md"),
            "Alias [[beta note]] and ![[b]] and [back](notes/b.md)\n",
        )
        .unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        let backlinks = vault.backlinks("notes/b.md").unwrap();
        assert_eq!(backlinks.len(), 5);
        assert!(backlinks.iter().all(|b| !b.snippet.is_empty()));
        assert!(backlinks.iter().any(|b| b.embed));
    }

    #[test]
    fn rename_note_with_links_updates_references_skips_code_and_preserves_crlf() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("notes")).unwrap();
        std::fs::create_dir(dir.path().join("archive")).unwrap();
        std::fs::write(dir.path().join("notes/old.md"), "# Old\r\n").unwrap();
        std::fs::write(
            dir.path().join("index.md"),
            "Link [[old]], [[notes/old#H|Alias]], ![[old]]\r\n`[[old]]`\r\n```\r\n[[old]]\r\n```\r\n[md](notes/old.md)\r\n",
        )
        .unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        let res = vault
            .rename_note_with_links("notes/old.md", "archive/new.md", true)
            .unwrap();
        assert_eq!(res.note.relative_path, "archive/new.md");
        assert_eq!(res.updated_notes, vec!["index.md"]);
        assert_eq!(res.updated_links, 4);

        let updated = std::fs::read_to_string(dir.path().join("index.md")).unwrap();
        assert_eq!(
            updated,
            "Link [[new]], [[archive/new#H|Alias]], ![[new]]\r\n`[[old]]`\r\n```\r\n[[old]]\r\n```\r\n[md](archive/new.md)\r\n"
        );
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
