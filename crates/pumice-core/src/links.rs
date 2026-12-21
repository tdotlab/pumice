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
use std::collections::BTreeMap;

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
    /// Notes whose links should have been updated but could not be read or
    /// saved. The rename itself has already happened when this is not empty.
    pub failed_notes: Vec<String>,
}

/// Result of renaming a folder with optional link refactoring.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderRenameWithLinksResult {
    pub folder: FolderEntry,
    pub updated_notes: Vec<String>,
    pub updated_links: usize,
    /// See [`RenameWithLinksResult::failed_notes`].
    pub failed_notes: Vec<String>,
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

    /// The index as it will be once `old_to_new` has been applied. Contents do
    /// not change in a rename, so aliases carry over and nothing is re-read.
    fn renamed(&self, old_to_new: &BTreeMap<String, String>) -> Self {
        let renamed = |path: &String| old_to_new.get(path).unwrap_or(path).clone();
        let mut idx = Self {
            paths: self.paths.iter().map(renamed).collect(),
            ..Self::default()
        };
        idx.paths.sort();
        for path in &idx.paths {
            let key = strip_markdown_extension(path).to_ascii_lowercase();
            let base = key.rsplit('/').next().unwrap_or(&key).to_string();
            idx.by_exact.insert(key, path.clone());
            idx.by_basename.entry(base).or_default().push(path.clone());
        }
        for (alias, paths) in &self.by_alias {
            idx.by_alias
                .insert(alias.clone(), paths.iter().map(renamed).collect());
        }
        idx
    }

    /// Resolves a target that is an actual path (case-insensitive): relative to
    /// the vault root first, then to the source note's folder.
    fn resolve_path(&self, source_path: &str, raw_target: &str) -> Option<String> {
        let key = normalize_link_target(raw_target)?
            .replace('\\', "/")
            .to_ascii_lowercase();
        if let Some(hit) = self.by_exact.get(&key) {
            return Some(hit.clone());
        }
        let (parent, _) = source_path.rsplit_once('/')?;
        let relative = format!("{}/{key}", parent.to_ascii_lowercase());
        self.by_exact.get(&relative).cloned()
    }

    /// Resolves a normalized link target written inside `source_path` to a
    /// vault-relative `.md` path when a unique/best match exists.
    pub(crate) fn resolve(&self, source_path: &str, raw_target: &str) -> Option<String> {
        // 1. and 2. A real path, from the vault root or the note's folder.
        if let Some(hit) = self.resolve_path(source_path, raw_target) {
            return Some(hit);
        }
        let normalized = normalize_link_target(raw_target)?.replace('\\', "/");
        let target_lower = normalized.to_ascii_lowercase();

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
    /// Markdown links across the vault so each still reaches the same note.
    ///
    /// Skips fenced code blocks and inline code spans, and preserves each
    /// updated note's exact line endings (`CRLF`/`LF`). Once the rename itself
    /// has succeeded this returns `Ok`: a note whose links could not be
    /// updated is reported in `failed_notes`, because an error would tell the
    /// caller that the note is still at its old path.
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
                failed_notes: Vec::new(),
            });
        }
        // Snapshot the index BEFORE renaming so shortest-path and alias links
        // that resolved to `from` are identified accurately.
        let (_, from_api) = self.resolve(from)?;
        let before_index = NoteIndex::build(self)?;
        let mut note = self.rename_note(from, to)?;
        let to_api = note.relative_path.clone();
        let mut old_to_new = BTreeMap::new();
        if from_api != to_api {
            old_to_new.insert(from_api, to_api.clone());
        }
        let refactor = self.refactor_links(&before_index, &old_to_new);

        // Re-read metadata if the renamed note itself had links updated.
        if refactor.updated_notes.contains(&to_api) {
            if let Ok(updated) = self.read(&to_api) {
                note = WriteResult {
                    relative_path: updated.relative_path,
                    version: updated.version,
                    size: updated.size,
                    mtime_ms: updated.mtime_ms,
                };
            }
        }
        Ok(RenameWithLinksResult {
            note,
            updated_notes: refactor.updated_notes,
            updated_links: refactor.updated_links,
            failed_notes: refactor.failed_notes,
        })
    }

    /// Renames a folder and optionally updates links across the vault pointing
    /// to notes inside that folder. Partial failures are reported the same way
    /// as in [`Vault::rename_note_with_links`].
    pub fn rename_folder_with_links(
        &self,
        from: &str,
        to: &str,
        update_links: bool,
    ) -> Result<FolderRenameWithLinksResult, VaultError> {
        if !update_links {
            return Ok(FolderRenameWithLinksResult {
                folder: self.rename_folder(from, to)?,
                updated_notes: Vec::new(),
                updated_links: 0,
                failed_notes: Vec::new(),
            });
        }
        let (_, from_api) = self.resolve_folder(from)?;
        let before_index = NoteIndex::build(self)?;
        let folder = self.rename_folder(from, to)?;
        let to_api = &folder.relative_path;
        let prefix = format!("{from_api}/");
        let mut old_to_new = BTreeMap::new();
        if from_api != *to_api {
            for old_path in &before_index.paths {
                if let Some(rest) = old_path.strip_prefix(&prefix) {
                    old_to_new.insert(old_path.clone(), format!("{to_api}/{rest}"));
                }
            }
        }
        let refactor = self.refactor_links(&before_index, &old_to_new);
        Ok(FolderRenameWithLinksResult {
            folder,
            updated_notes: refactor.updated_notes,
            updated_links: refactor.updated_links,
            failed_notes: refactor.failed_notes,
        })
    }

    /// Rewrites every link whose destination changed because of `old_to_new`.
    /// Never fails as a whole; see [`Vault::rename_note_with_links`].
    fn refactor_links(
        &self,
        before: &NoteIndex,
        old_to_new: &BTreeMap<String, String>,
    ) -> LinkRefactor {
        let mut out = LinkRefactor::default();
        if old_to_new.is_empty() {
            return out;
        }
        let after = before.renamed(old_to_new);
        let new_to_old: BTreeMap<&str, &str> = old_to_new
            .iter()
            .map(|(old, new)| (new.as_str(), old.as_str()))
            .collect();
        for path in &after.paths {
            let existing = match self.read(path) {
                Ok(note) => note,
                Err(e) if e.code == "ENOENT" || e.code == "INVALID_ENCODING" => continue,
                Err(_) => {
                    out.failed_notes.push(path.clone());
                    continue;
                }
            };
            let map = LinkMap {
                before,
                after: &after,
                old_to_new,
                old_source: new_to_old.get(path.as_str()).copied().unwrap_or(path),
                new_source: path,
            };
            let (rewritten, count) = rewrite_links_in_content(&existing.content, &map);
            if count == 0 {
                continue;
            }
            let saved = self.write(
                path,
                &rewritten,
                WriteOptions {
                    expected_version: Some(existing.version),
                    ..Default::default()
                },
            );
            match saved {
                Ok(_) => {
                    out.updated_notes.push(path.clone());
                    out.updated_links += count;
                }
                Err(_) => out.failed_notes.push(path.clone()),
            }
        }
        out
    }
}

#[derive(Default)]
struct LinkRefactor {
    updated_notes: Vec<String>,
    updated_links: usize,
    failed_notes: Vec<String>,
}

/// Everything needed to decide where a link in one note pointed before a
/// rename and where it points now.
struct LinkMap<'a> {
    before: &'a NoteIndex,
    after: &'a NoteIndex,
    old_to_new: &'a BTreeMap<String, String>,
    old_source: &'a str,
    new_source: &'a str,
}

impl LinkMap<'_> {
    /// The path `target` must be rewritten to reach, or `None` when the link
    /// is not resolved or still reaches the same note as it stands.
    fn moved_destination(&self, target: &str) -> Option<String> {
        let old_path = self.before.resolve(self.old_source, target)?;
        let new_path = self.old_to_new.get(&old_path).unwrap_or(&old_path);
        if self.after.resolve(self.new_source, target).as_ref() == Some(new_path) {
            return None;
        }
        Some(new_path.clone())
    }

    /// Like [`Self::moved_destination`], but a Markdown link that was a real
    /// path has to stay one: other viewers do not search the vault by name.
    fn moved_path(&self, target: &str) -> Option<String> {
        let Some(old_path) = self.before.resolve_path(self.old_source, target) else {
            return self.moved_destination(target);
        };
        let new_path = self.old_to_new.get(&old_path).unwrap_or(&old_path);
        if self.after.resolve_path(self.new_source, target).as_ref() == Some(new_path) {
            return None;
        }
        Some(new_path.clone())
    }
}

/// Computes the byte ranges of fenced code blocks and inline code spans so
/// parsers and link refactorers skip them cleanly. A stray backtick does not
/// pair with one in a later paragraph.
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
            // Three or more backticks may be a fence this scanner does not
            // recognize (nested in a list or quote), which can hold blank lines.
            if bytes[i] == b'\n' && tick_len < 3 && next_line_is_blank(bytes, i + 1) {
                return None;
            }
            i += 1;
        }
    }
    None
}

fn next_line_is_blank(bytes: &[u8], start: usize) -> bool {
    bytes[start..]
        .iter()
        .find(|b| !matches!(b, b' ' | b'\t' | b'\r'))
        .is_some_and(|b| *b == b'\n')
}

/// Finds the `]]` that closes a wikilink whose inner text begins at `start`.
/// Links are single-line and never contain brackets, as in the preview.
fn find_wiki_close(content: &str, start: usize) -> Option<usize> {
    let bytes = content.as_bytes();
    let end = start + bytes[start..].iter().position(|b| matches!(b, b'[' | b']' | b'\n'))?;
    (bytes[end] == b']' && bytes.get(end + 1) == Some(&b']')).then_some(end)
}

/// Finds the `)` that closes an inline link destination beginning at `start`,
/// allowing balanced parentheses and a `<...>` destination on one line.
fn find_destination_close(content: &str, start: usize) -> Option<usize> {
    let bytes = content.as_bytes();
    let mut i = start;
    if bytes.get(i) == Some(&b'<') {
        i += bytes[i..].iter().position(|b| matches!(b, b'>' | b'\n'))?;
    }
    let mut depth = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\n' => return None,
            b'(' => depth += 1,
            b')' if depth == 0 => return Some(i),
            b')' => depth -= 1,
            _ => {}
        }
        i += 1;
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
            if let Some(end) = find_wiki_close(content, index + 3) {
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
            if let Some(end) = find_wiki_close(content, index + 2) {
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

fn rewrite_links_in_content(content: &str, map: &LinkMap) -> (String, usize) {
    let bytes = content.as_bytes();
    let total = bytes.len();
    let skipped = code_ranges(content);
    let mut out = String::with_capacity(content.len());
    let mut cursor = 0usize;
    let mut index = 0usize;
    let mut replaced = 0usize;

    while index < total {
        if bytes[index] != b'[' || is_in_ranges(&skipped, index) {
            index += 1;
            continue;
        }
        // Wikilink or embed: `[[...]]` / `![[...]]`
        if bytes.get(index + 1) == Some(&b'[') {
            if let Some(end) = find_wiki_close(content, index + 2) {
                if let Some(new_inner) = rewrite_wiki_inner(&content[index + 2..end], map) {
                    out.push_str(&content[cursor..index + 2]);
                    out.push_str(&new_inner);
                    cursor = end;
                    replaced += 1;
                }
                index = end + 2;
                continue;
            }
        }
        // Inline Markdown link: `[text](target)`
        if !(index > 0 && bytes[index - 1] == b'!') {
            if let Some((start, end, new_dest)) = rewrite_markdown_link_at(content, index, map) {
                out.push_str(&content[cursor..start]);
                out.push_str(&new_dest);
                cursor = end;
                index = end;
                replaced += 1;
                continue;
            }
        }
        index += 1;
    }
    out.push_str(&content[cursor..]);
    (out, replaced)
}

fn rewrite_wiki_inner(inner: &str, map: &LinkMap) -> Option<String> {
    let (target_part, alias_part) = match inner.split_once('|') {
        Some((t, a)) => (t, Some(a)),
        None => (inner, None),
    };
    let (raw_target, suffix) = match target_part.find(['#', '^']) {
        Some(pos) => (&target_part[..pos], &target_part[pos..]),
        None => (target_part, ""),
    };
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return None;
    }
    let new_path = map.moved_destination(trimmed)?;
    let new_target = if has_markdown_extension(trimmed) {
        new_path
    } else if trimmed.contains('/') {
        strip_markdown_extension(&new_path).to_string()
    } else {
        // A bare name only works if it now resolves to this note.
        let bare = map.after.preferred_wiki_target(&new_path);
        if map.after.resolve(map.new_source, &bare).as_ref() == Some(&new_path) {
            bare
        } else {
            strip_markdown_extension(&new_path).to_string()
        }
    };
    let mut rebuilt = String::new();
    rebuilt.push_str(&new_target);
    rebuilt.push_str(suffix);
    if let Some(alias) = alias_part {
        rebuilt.push('|');
        rebuilt.push_str(alias);
    }
    Some(rebuilt)
}

/// Locates the destination of an inline link starting at `start` (a `[`):
/// the byte range of the destination text, without any `<...>` or title.
fn markdown_destination_at(content: &str, start: usize) -> Option<(usize, usize, usize)> {
    let close_text = start + 1 + content[start + 1..].find(']')?;
    if content.as_bytes().get(close_text + 1) != Some(&b'(') {
        return None;
    }
    let inner_start = close_text + 2;
    let close = find_destination_close(content, inner_start)?;
    let inner = &content[inner_start..close];
    let dest = markdown_target(inner);
    if dest.is_empty() {
        return None;
    }
    let dest_start = inner_start + (dest.as_ptr() as usize - inner.as_ptr() as usize);
    Some((dest_start, dest_start + dest.len(), close))
}

/// Returns the byte range to replace and the new destination text.
fn rewrite_markdown_link_at(
    content: &str,
    start: usize,
    map: &LinkMap,
) -> Option<(usize, usize, String)> {
    let (dest_start, dest_end, _) = markdown_destination_at(content, start)?;
    let raw_dest = &content[dest_start..dest_end];
    let raw_path = raw_dest.split('#').next().unwrap_or("");
    let path = percent_decode(raw_path);
    let new_path = map.moved_path(&path)?;

    // Keep a note-relative link note-relative, so other Markdown viewers that
    // resolve against the note's folder still follow it.
    let old_dir = map.old_source.rsplit_once('/').map(|(dir, _)| dir);
    let was_relative = old_dir.is_some_and(|_| {
        map.before
            .by_exact
            .get(&strip_markdown_extension(path.trim_start_matches("./")).to_ascii_lowercase())
            .is_none()
    });
    let relative = map
        .new_source
        .rsplit_once('/')
        .filter(|_| was_relative)
        .and_then(|(dir, _)| new_path.strip_prefix(dir)?.strip_prefix('/'))
        .filter(|rest| map.after.resolve(map.new_source, rest).as_ref() == Some(&new_path));
    let mut dest = relative.unwrap_or(&new_path);
    if !has_markdown_extension(&path) {
        dest = strip_markdown_extension(dest);
    }
    let bracketed = content[..dest_start].ends_with('<');
    let mut new_dest = if bracketed {
        dest.to_string()
    } else {
        percent_encode_destination(dest)
    };
    new_dest.push_str(&raw_dest[raw_path.len()..]);
    Some((dest_start, dest_end, new_dest))
}

/// Decodes `%XX` escapes; anything malformed is kept exactly as written.
fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let escape = value
            .get(i + 1..i + 3)
            .filter(|hex| bytes[i] == b'%' && hex.bytes().all(|b| b.is_ascii_hexdigit()))
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match escape {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| value.to_string())
}

/// Escapes only what would end or change an unbracketed link destination.
fn percent_encode_destination(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for ch in path.chars() {
        match ch {
            ' ' | '(' | ')' | '<' | '>' | '%' | '#' | '\\' => {
                out.push_str(&format!("%{:02X}", ch as u32))
            }
            _ => out.push(ch),
        }
    }
    out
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
    let (dest_start, dest_end, close) = markdown_destination_at(content, start)?;
    let (raw_target, heading, block) = split_heading_and_block(&content[dest_start..dest_end]);
    let target = normalize_link_target(&percent_decode(raw_target))?;
    let close_text = start + 1 + content[start + 1..].find(']')?;
    let text = content[start + 1..close_text].trim();
    Some((
        close + 1 - start,
        Link {
            kind: LinkKind::Markdown,
            target,
            heading,
            block,
            text: (!text.is_empty()).then(|| text.to_string()),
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

    fn vault_with(files: &[(&str, &str)]) -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        for (path, content) in files {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content).unwrap();
        }
        let vault = Vault::open(dir.path()).unwrap();
        (dir, vault)
    }

    fn read(dir: &tempfile::TempDir, path: &str) -> String {
        std::fs::read_to_string(dir.path().join(path)).unwrap()
    }

    #[test]
    fn markdown_links_survive_names_with_spaces_and_parentheses() {
        let (dir, vault) = vault_with(&[
            ("old.md", "# Old\n"),
            (
                "index.md",
                "[a](old.md) [b](old.md#Part \"t\") [c](<old.md>) [d](old)\n",
            ),
        ]);
        let res = vault
            .rename_note_with_links("old.md", "New note (v2).md", true)
            .unwrap();
        assert_eq!(res.updated_links, 4);
        assert_eq!(
            read(&dir, "index.md"),
            "[a](New%20note%20%28v2%29.md) [b](New%20note%20%28v2%29.md#Part \"t\") \
             [c](<New note (v2).md>) [d](New%20note%20%28v2%29)\n"
        );
        // The escaped links still count, and can be renamed again.
        assert_eq!(vault.backlinks("New note (v2).md").unwrap().len(), 4);
        vault
            .rename_note_with_links("New note (v2).md", "plain.md", true)
            .unwrap();
        assert_eq!(
            read(&dir, "index.md"),
            "[a](plain.md) [b](plain.md#Part \"t\") [c](<plain.md>) [d](plain)\n"
        );
    }

    #[test]
    fn note_relative_markdown_links_stay_note_relative() {
        let (dir, vault) = vault_with(&[
            ("trip/day.md", ""),
            ("trip/plan.md", "[day](day.md)\n"),
            ("done/keep.md", ""),
        ]);
        vault
            .rename_note_with_links("trip/day.md", "trip/monday.md", true)
            .unwrap();
        assert_eq!(read(&dir, "trip/plan.md"), "[day](monday.md)\n");
        vault
            .rename_note_with_links("trip/monday.md", "done/monday.md", true)
            .unwrap();
        assert_eq!(read(&dir, "trip/plan.md"), "[day](done/monday.md)\n");
        // A moved note's own note-relative links follow it too.
        let (dir, vault) = vault_with(&[
            ("trip/plan.md", "[day](day.md) [[day]]\n"),
            ("trip/day.md", ""),
            ("done/keep.md", ""),
        ]);
        vault
            .rename_note_with_links("trip/plan.md", "done/plan.md", true)
            .unwrap();
        assert_eq!(read(&dir, "done/plan.md"), "[day](trip/day.md) [[day]]\n");
    }

    #[test]
    fn rename_leaves_links_that_still_work_and_fixes_ones_it_would_hijack() {
        let (dir, vault) = vault_with(&[
            ("draft.md", "---\naliases: [The Plan]\n---\n"),
            ("deep/topic.md", "# Deep\n"),
            ("index.md", "[[The Plan]] [[topic]]\n"),
        ]);
        let res = vault
            .rename_note_with_links("draft.md", "topic.md", true)
            .unwrap();
        assert_eq!(res.updated_links, 1);
        assert_eq!(read(&dir, "index.md"), "[[The Plan]] [[deep/topic]]\n");
    }

    #[test]
    fn unclosed_brackets_and_stray_backticks_do_not_hide_later_links() {
        let (dir, vault) = vault_with(&[
            ("old.md", ""),
            (
                "index.md",
                "a [[ typo\n\n5` tall [[old]]\n\n6` wide\n\n[x] [y](old.md\nz)\n",
            ),
        ]);
        assert_eq!(vault.backlinks("old.md").unwrap().len(), 1);
        let res = vault
            .rename_note_with_links("old.md", "new.md", true)
            .unwrap();
        assert_eq!(res.updated_links, 1);
        assert_eq!(
            read(&dir, "index.md"),
            "a [[ typo\n\n5` tall [[new]]\n\n6` wide\n\n[x] [y](old.md\nz)\n"
        );
    }

    /// Root ignores the permission bits this relies on.
    #[cfg(unix)]
    #[test]
    fn a_link_that_cannot_be_updated_does_not_undo_the_rename() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (dir, vault) = vault_with(&[
            ("old.md", ""),
            ("locked/a.md", "[[old]]\n"),
            ("z.md", "[[old]]\n"),
        ]);
        let locked = dir.path().join("locked");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).unwrap();
        let res = vault.rename_note_with_links("old.md", "new.md", true);
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
        let res = res.unwrap();
        assert_eq!(res.note.relative_path, "new.md");
        assert_eq!(res.failed_notes, vec!["locked/a.md"]);
        assert_eq!(res.updated_notes, vec!["z.md"]);
        assert_eq!(read(&dir, "z.md"), "[[new]]\n");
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
