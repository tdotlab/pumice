//! Typed search interface: full-text (literal or linear-time regex) with
//! `path:` / `tag:` filters, plus fuzzy note/alias `quick_search`.

use crate::error::{error, VaultError};
use crate::frontmatter::{normalize_tag, parse_frontmatter};
use crate::markdown_index::collect_note_tags;
use crate::model::ListOptions;
use crate::vault::Vault;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};

/// Defensive ceiling on user-supplied regex pattern length.
pub const MAX_REGEX_LEN: usize = 256;

/// A search request.
///
/// `text` is matched literally (or as a bounded linear-time regex when `regex`
/// is true) against each line of every note. Inline `path:<prefix>` and
/// `tag:<name>` tokens in `text` are combined with `path_filter` / `tag_filter`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchQuery {
    pub text: String,
    pub case_sensitive: bool,
    pub regex: bool,
    pub path_filter: Option<String>,
    pub tag_filter: Option<String>,
    pub max_results: Option<usize>,
}

impl Default for SearchQuery {
    fn default() -> Self {
        Self {
            text: String::new(),
            case_sensitive: false,
            regex: false,
            path_filter: None,
            tag_filter: None,
            max_results: None,
        }
    }
}

/// One line of a note that matches the query.
///
/// `start` and `end` are byte offsets into `line` (end exclusive), `column` is
/// the 1-based character column, and `snippet` is a trimmed context window
/// around the match.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub relative_path: String,
    pub line_number: usize,
    pub column: usize,
    pub line: String,
    pub snippet: String,
    pub start: usize,
    pub end: usize,
}

/// One fuzzy hit returned by [`Vault::quick_search`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickSearchHit {
    pub relative_path: String,
    pub title: String,
    pub matched_alias: Option<String>,
    pub score: i64,
}

struct ParsedFilters {
    term: String,
    path_filters: Vec<String>,
    tag_filters: Vec<String>,
}

fn parse_query_filters(query: &SearchQuery) -> ParsedFilters {
    let mut path_filters = Vec::new();
    let mut tag_filters = Vec::new();
    if let Some(p) = query.path_filter.as_deref() {
        let p = p.trim().replace('\\', "/").to_lowercase();
        if !p.is_empty() {
            path_filters.push(p);
        }
    }
    if let Some(t) = query.tag_filter.as_deref() {
        if let Some(norm) = normalize_tag(t) {
            tag_filters.push(norm);
        }
    }

    if query.regex {
        return ParsedFilters {
            term: query.text.clone(),
            path_filters,
            tag_filters,
        };
    }

    let mut remaining = Vec::new();
    for token in query.text.split_whitespace() {
        if let Some(rest) = token.strip_prefix("path:") {
            let p = rest.trim().replace('\\', "/").to_lowercase();
            if !p.is_empty() {
                path_filters.push(p);
                continue;
            }
        }
        if let Some(rest) = token.strip_prefix("tag:") {
            if let Some(norm) = normalize_tag(rest) {
                tag_filters.push(norm);
                continue;
            }
        }
        remaining.push(token);
    }
    ParsedFilters {
        term: remaining.join(" "),
        path_filters,
        tag_filters,
    }
}

impl Vault {
    /// Searches Markdown notes by literal substring or bounded regex with
    /// optional `path:` / `tag:` filters.
    ///
    /// Empty `text` is allowed only when at least one `path:` or `tag:` filter
    /// is supplied; otherwise returns `INVALID_OPTIONS`.
    pub fn search(&self, query: &SearchQuery) -> Result<Vec<SearchMatch>, VaultError> {
        let filters = parse_query_filters(query);
        let has_term = !filters.term.trim().is_empty();
        let has_filters = !filters.path_filters.is_empty() || !filters.tag_filters.is_empty();
        if !has_term && !has_filters {
            return Err(error("INVALID_OPTIONS", None));
        }

        let compiled_regex = if query.regex && has_term {
            if filters.term.len() > MAX_REGEX_LEN {
                let mut e = error("INVALID_OPTIONS", None);
                e.message = format!("Regex pattern exceeds maximum length ({MAX_REGEX_LEN} bytes)");
                return Err(e);
            }
            let re = RegexBuilder::new(&filters.term)
                .case_insensitive(!query.case_sensitive)
                .size_limit(1 << 20)
                .dfa_size_limit(1 << 20)
                .build()
                .map_err(|err| {
                    let mut e = error("INVALID_OPTIONS", None);
                    e.message = format!("Invalid regex pattern: {err}");
                    e
                })?;
            Some(re)
        } else {
            None
        };

        let mut matches = Vec::new();
        let limit = query.max_results.unwrap_or(usize::MAX);
        if limit == 0 {
            return Ok(matches);
        }

        for entry in self.list(ListOptions::default())? {
            if entry.utf8 == Some(false) {
                continue;
            }
            let lower_path = entry.relative_path.to_lowercase();
            if !filters
                .path_filters
                .iter()
                .all(|pf| lower_path.contains(pf))
            {
                continue;
            }
            let note = match self.read(&entry.relative_path) {
                Ok(note) => note,
                Err(e) if e.code == "ENOENT" || e.code == "INVALID_ENCODING" => continue,
                Err(e) => return Err(e),
            };
            if !filters.tag_filters.is_empty() {
                let note_tags = collect_note_tags(&note.content);
                let all_match = filters.tag_filters.iter().all(|wanted| {
                    note_tags
                        .iter()
                        .any(|t| t == wanted || t.starts_with(&format!("{wanted}/")))
                });
                if !all_match {
                    continue;
                }
            }
            if !has_term {
                let first_line = note.content.lines().next().unwrap_or("").to_string();
                let snippet = make_line_snippet(&first_line, 0, 0);
                matches.push(SearchMatch {
                    relative_path: note.relative_path.clone(),
                    line_number: 1,
                    column: 1,
                    line: first_line,
                    snippet,
                    start: 0,
                    end: 0,
                });
                if matches.len() >= limit {
                    return Ok(matches);
                }
                continue;
            }
            for (index, line) in note.content.lines().enumerate() {
                let hit = if let Some(re) = &compiled_regex {
                    re.find(line).map(|m| (m.start(), m.end()))
                } else {
                    find_literal(line, &filters.term, query.case_sensitive)
                };
                if let Some((start, end)) = hit {
                    let column = line[..start].chars().count() + 1;
                    let snippet = make_line_snippet(line, start, end);
                    matches.push(SearchMatch {
                        relative_path: note.relative_path.clone(),
                        line_number: index + 1,
                        column,
                        line: line.to_string(),
                        snippet,
                        start,
                        end,
                    });
                    if matches.len() >= limit {
                        return Ok(matches);
                    }
                }
            }
        }
        Ok(matches)
    }

    /// Fuzzy note path, title, and frontmatter alias search for Quick Switcher.
    pub fn quick_search(
        &self,
        query: &str,
        max_results: Option<usize>,
    ) -> Result<Vec<QuickSearchHit>, VaultError> {
        let limit = max_results.unwrap_or(50);
        if limit == 0 {
            return Ok(Vec::new());
        }
        let needle = query.trim().to_lowercase();
        let mut hits = Vec::new();
        for entry in self.list(ListOptions::default())? {
            let path = entry.relative_path;
            let file_name = path.rsplit('/').next().unwrap_or(&path);
            let stem = strip_ext(file_name);
            let mut title = stem.to_string();
            let mut aliases = Vec::new();
            if entry.utf8 != Some(false) {
                if let Ok(note) = self.read(&path) {
                    let fm = parse_frontmatter(&note.content);
                    if let Some(t) = fm
                        .properties
                        .iter()
                        .find(|p| p.key.eq_ignore_ascii_case("title"))
                    {
                        if !t.value.trim().is_empty() {
                            title = t.value.trim().to_string();
                        }
                    }
                    aliases = fm.aliases;
                }
            }

            if needle.is_empty() {
                hits.push(QuickSearchHit {
                    relative_path: path,
                    title,
                    matched_alias: None,
                    score: 0,
                });
                continue;
            }

            let mut best_score: Option<i64> = None;
            let mut matched_alias: Option<String> = None;

            if let Some(s) = fuzzy_score(&needle, stem) {
                best_score = Some(s + 30);
            }
            if let Some(s) = fuzzy_score(&needle, &title) {
                let boosted = s + 20;
                if best_score.map(|b| boosted > b).unwrap_or(true) {
                    best_score = Some(boosted);
                }
            }
            if let Some(s) = fuzzy_score(&needle, &path) {
                if best_score.map(|b| s > b).unwrap_or(true) {
                    best_score = Some(s);
                }
            }
            for alias in &aliases {
                if let Some(s) = fuzzy_score(&needle, alias) {
                    let boosted = s + 15;
                    if best_score.map(|b| boosted > b).unwrap_or(true) {
                        best_score = Some(boosted);
                        matched_alias = Some(alias.clone());
                    }
                }
            }

            if let Some(score) = best_score {
                hits.push(QuickSearchHit {
                    relative_path: path,
                    title,
                    matched_alias,
                    score,
                });
            }
        }
        if !needle.is_empty() {
            hits.sort_by(|a, b| {
                b.score
                    .cmp(&a.score)
                    .then_with(|| a.relative_path.len().cmp(&b.relative_path.len()))
                    .then_with(|| a.relative_path.cmp(&b.relative_path))
            });
        }
        hits.truncate(limit);
        Ok(hits)
    }
}

fn strip_ext(name: &str) -> &str {
    for suffix in [".markdown", ".mdown", ".mkd", ".md"] {
        if name.len() > suffix.len() {
            if let Some(tail) = name.get(name.len() - suffix.len()..) {
                if tail.eq_ignore_ascii_case(suffix) {
                    return &name[..name.len() - suffix.len()];
                }
            }
        }
    }
    name
}

/// Simple, deterministic fuzzy scorer (higher is better; `None` means no match).
fn fuzzy_score(needle_lower: &str, haystack: &str) -> Option<i64> {
    let hay_lower = haystack.to_lowercase();
    if hay_lower == needle_lower {
        return Some(1000);
    }
    if hay_lower.starts_with(needle_lower) {
        return Some(800 - (hay_lower.len() as i64).min(200));
    }
    if let Some(pos) = hay_lower.find(needle_lower) {
        let bonus = if pos == 0
            || matches!(
                hay_lower.as_bytes().get(pos.saturating_sub(1)),
                Some(b'/' | b'-' | b'_' | b' ')
            ) {
            100
        } else {
            0
        };
        return Some(500 + bonus - (pos as i64).min(200));
    }
    // Subsequence match.
    let mut score = 100i64;
    let mut hay_chars = hay_lower.chars().enumerate().peekable();
    let mut last_idx: Option<usize> = None;
    let mut prev_char: Option<char> = None;
    for nc in needle_lower.chars() {
        let mut found = false;
        while let Some((idx, hc)) = hay_chars.next() {
            if hc == nc {
                if let Some(last) = last_idx {
                    if idx == last + 1 {
                        score += 20;
                    } else {
                        score -= ((idx - last) as i64).min(10);
                    }
                }
                if prev_char.map(|p| matches!(p, '/' | '-' | '_' | ' ')).unwrap_or(true) {
                    score += 15;
                }
                last_idx = Some(idx);
                prev_char = Some(hc);
                found = true;
                break;
            }
            prev_char = Some(hc);
        }
        if !found {
            return None;
        }
    }
    Some(score)
}

fn make_line_snippet(line: &str, start: usize, end: usize) -> String {
    const MAX_SNIPPET_CHARS: usize = 160;
    let trimmed = line.trim();
    if trimmed.chars().count() <= MAX_SNIPPET_CHARS {
        return trimmed.to_string();
    }
    let char_start = line[..start.min(line.len())].chars().count();
    let char_end = line[..end.min(line.len())].chars().count();
    let total_chars = line.chars().count();
    let pad = MAX_SNIPPET_CHARS.saturating_sub(char_end.saturating_sub(char_start)) / 2;
    let win_start = char_start.saturating_sub(pad);
    let win_end = (win_start + MAX_SNIPPET_CHARS).min(total_chars);
    let mut out = String::new();
    if win_start > 0 {
        out.push('…');
    }
    out.extend(line.chars().skip(win_start).take(win_end - win_start));
    if win_end < total_chars {
        out.push('…');
    }
    out.trim().to_string()
}

/// Finds the first occurrence of `needle` in `haystack`.
///
/// With `case_sensitive == false` the comparison uses Unicode lowercase but
/// the returned offsets always address the original `haystack`. An empty
/// needle never matches.
pub(crate) fn find_literal(
    haystack: &str,
    needle: &str,
    case_sensitive: bool,
) -> Option<(usize, usize)> {
    if needle.is_empty() {
        return None;
    }
    if case_sensitive {
        return haystack
            .find(needle)
            .map(|start| (start, start + needle.len()));
    }
    let needle_chars = needle.chars().count();
    if needle_chars == 0 {
        return None;
    }
    let needle_lower = needle.to_lowercase();
    for (start, _) in haystack.char_indices() {
        let candidate: String = haystack[start..].chars().take(needle_chars).collect();
        if candidate.chars().count() < needle_chars {
            break;
        }
        if candidate.to_lowercase() == needle_lower {
            return Some((start, start + candidate.len()));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_query_is_invalid_options() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        for text in ["", "   ", "\t\n"] {
            assert_eq!(
                vault
                    .search(&SearchQuery {
                        text: text.into(),
                        ..Default::default()
                    })
                    .unwrap_err()
                    .code,
                "INVALID_OPTIONS"
            );
        }
    }

    #[test]
    fn finds_literal_offsets_case_insensitively() {
        assert_eq!(find_literal("Hello World", "world", true), None);
        assert_eq!(find_literal("Hello World", "world", false), Some((6, 11)));
        assert_eq!(find_literal("abcabc", "abc", true), Some((0, 3)));
        assert_eq!(find_literal("abc", "abcd", true), None);
    }

    #[test]
    fn unicode_offsets_stay_on_char_boundaries() {
        let haystack = "Grüße Welt";
        let (start, end) = find_literal(haystack, "WELT", false).unwrap();
        assert!(haystack.is_char_boundary(start));
        assert!(haystack.is_char_boundary(end));
        assert_eq!(&haystack[start..end], "Welt");
        assert_eq!(find_literal("Ärger", "ärger", false), Some((0, 6)));
    }

    #[test]
    fn empty_needle_never_matches() {
        assert_eq!(find_literal("anything", "", true), None);
        assert_eq!(find_literal("anything", "", false), None);
    }

    #[test]
    fn search_reports_line_numbers_and_respects_limit() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.md"), "alpha\nBeta\nbeta again\n").unwrap();
        std::fs::write(dir.path().join("b.md"), "BETA later\n").unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        let all = vault
            .search(&SearchQuery {
                text: "beta".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].relative_path, "a.md");
        assert_eq!(all[0].line_number, 2);
        assert_eq!(all[0].column, 1);
        assert_eq!(&all[0].line[all[0].start..all[0].end], "Beta");
        assert_eq!(all[2].relative_path, "b.md");
        let limited = vault
            .search(&SearchQuery {
                text: "beta".into(),
                max_results: Some(2),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(limited.len(), 2);
    }

    #[test]
    fn case_sensitive_search_skips_wrong_case() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.md"), "Beta\nbeta\n").unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        let hits = vault
            .search(&SearchQuery {
                text: "Beta".into(),
                case_sensitive: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].line_number, 1);
    }

    #[test]
    fn regex_search_and_filters_and_redos_cap() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("journal")).unwrap();
        std::fs::write(
            dir.path().join("journal/one.md"),
            "---\ntags: [work/alpha]\n---\nTask-42 pending\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("other.md"), "Task-99 done\n").unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        let re_hits = vault
            .search(&SearchQuery {
                text: r"Task-\d+".into(),
                regex: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(re_hits.len(), 2);

        let filtered = vault
            .search(&SearchQuery {
                text: "path:journal tag:work task".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].relative_path, "journal/one.md");

        let tag_only = vault
            .search(&SearchQuery {
                text: String::new(),
                tag_filter: Some("work".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(tag_only.len(), 1);

        let too_long = "a".repeat(MAX_REGEX_LEN + 1);
        assert_eq!(
            vault
                .search(&SearchQuery {
                    text: too_long,
                    regex: true,
                    ..Default::default()
                })
                .unwrap_err()
                .code,
            "INVALID_OPTIONS"
        );
        assert_eq!(
            vault
                .search(&SearchQuery {
                    text: "[unclosed".into(),
                    regex: true,
                    ..Default::default()
                })
                .unwrap_err()
                .code,
            "INVALID_OPTIONS"
        );
    }

    #[test]
    fn quick_search_matches_paths_titles_and_aliases() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("garden.md"),
            "---\ntitle: Courtyard Plan\naliases: [Herb Beds]\n---\nBody\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("notes.md"), "# Notes\n").unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        let by_alias = vault.quick_search("herb", None).unwrap();
        assert_eq!(by_alias.len(), 1);
        assert_eq!(by_alias[0].relative_path, "garden.md");
        assert_eq!(by_alias[0].matched_alias.as_deref(), Some("Herb Beds"));

        let by_fuzzy = vault.quick_search("grd", None).unwrap();
        assert_eq!(by_fuzzy[0].relative_path, "garden.md");
    }
}
