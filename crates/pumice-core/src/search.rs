//! Typed search interface.
//!
//! This is the v1 contract used by the UI. The initial implementation is a
//! deliberately small literal substring search so the shape (query in, typed
//! matches out, stable offsets) is settled; ranking, fuzzy matching, and
//! incremental indexes are owned by a follow-on card.

use crate::error::{error, VaultError};
use crate::model::ListOptions;
use crate::vault::Vault;
use serde::{Deserialize, Serialize};

/// A search request.
///
/// `text` is matched literally against each line of every note. Matching is
/// case-insensitive unless `case_sensitive` is set. `max_results` caps the
/// number of matches returned (after sorting by vault path, then line).
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchQuery {
    pub text: String,
    pub case_sensitive: bool,
    pub max_results: Option<usize>,
}

impl Default for SearchQuery {
    fn default() -> Self {
        Self {
            text: String::new(),
            case_sensitive: false,
            max_results: None,
        }
    }
}

/// One line of a note that contains the query.
///
/// `start` and `end` are byte offsets into `line` (end exclusive), so the UI
/// can highlight the match without re-searching.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub relative_path: String,
    pub line_number: usize,
    pub line: String,
    pub start: usize,
    pub end: usize,
}

impl Vault {
    /// Searches Markdown notes for a literal substring.
    ///
    /// Hidden and symlinked entries are excluded by the listing rules. Notes
    /// that cannot be read as UTF-8 are skipped rather than failing the whole
    /// search. An empty (or whitespace-only) query is `INVALID_OPTIONS`.
    /// Results are ordered by path and line number; at most one match is
    /// reported per line.
    pub fn search(&self, query: &SearchQuery) -> Result<Vec<SearchMatch>, VaultError> {
        if query.text.trim().is_empty() {
            return Err(error("INVALID_OPTIONS", None));
        }
        let mut matches = Vec::new();
        let limit = query.max_results.unwrap_or(usize::MAX);
        if limit == 0 {
            return Ok(matches);
        }
        for entry in self.list(ListOptions::default())? {
            if entry.utf8 == Some(false) {
                continue;
            }
            let note = match self.read(&entry.relative_path) {
                Ok(note) => note,
                Err(e) if e.code == "ENOENT" || e.code == "INVALID_ENCODING" => continue,
                Err(e) => return Err(e),
            };
            for (index, line) in note.content.lines().enumerate() {
                if let Some((start, end)) = find_literal(line, &query.text, query.case_sensitive) {
                    matches.push(SearchMatch {
                        relative_path: note.relative_path.clone(),
                        line_number: index + 1,
                        line: line.to_string(),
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
}
