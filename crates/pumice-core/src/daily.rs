//! Daily notes and template helpers with safe variable substitution.
//!
//! Supports `{{date}}`, `{{time}}`, `{{title}}`, `{{date:FORMAT}}`, and
//! `{{time:FORMAT}}` without any arbitrary code execution.

use crate::error::{error, VaultError};
use crate::model::{ListEntry, ListOptions, Note};
use crate::vault::Vault;
use chrono::{DateTime, Local};
use serde::Serialize;

/// Default date pattern for daily note filenames and `{{date}}`.
pub const DEFAULT_DATE_FORMAT: &str = "YYYY-MM-DD";
/// Default time pattern for `{{time}}`.
pub const DEFAULT_TIME_FORMAT: &str = "HH:mm";

/// Result returned by [`Vault::ensure_daily_note`].
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyNoteResult {
    pub path: String,
    pub created: bool,
    pub note: Note,
}

impl Vault {
    /// Opens today's daily note (or `date_override`), creating it safely from
    /// an optional template if it does not yet exist.
    pub fn ensure_daily_note(
        &self,
        folder: &str,
        date_format: Option<&str>,
        date_override: Option<&str>,
        template_path: Option<&str>,
    ) -> Result<DailyNoteResult, VaultError> {
        let now = Local::now();
        let fmt = date_format
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_DATE_FORMAT);
        let stem = match date_override.map(str::trim).filter(|s| !s.is_empty()) {
            Some(ov) => {
                if ov.contains('/') || ov.contains('\\') || ov.contains('\0') || ov == ".." || ov == "." {
                    return Err(error("INVALID_PATH", Some(ov)));
                }
                #[cfg(windows)]
                crate::vault::reject_windows_invalid_path(ov)?;
                ov.to_string()
            }
            None => format_date_tokens(fmt, &now),
        };
        // A format such as `YYYY/MM/YYYY-MM-DD` files notes into subfolders.
        let folder = folder.trim().trim_matches('/');
        let (folder, stem) = match stem.trim_matches('/').rsplit_once('/') {
            Some((sub, name)) if folder.is_empty() => (sub.to_string(), name.to_string()),
            Some((sub, name)) => (format!("{folder}/{sub}"), name.to_string()),
            None => (folder.to_string(), stem),
        };
        let (_, folder_api) = self.ensure_dir_safe(&folder)?;
        let filename = if stem.to_ascii_lowercase().ends_with(".md") {
            stem.clone()
        } else {
            format!("{stem}.md")
        };
        let title = filename
            .strip_suffix(".md")
            .or_else(|| filename.strip_suffix(".MD"))
            .unwrap_or(&filename)
            .to_string();
        let rel_path = if folder_api.is_empty() {
            filename
        } else {
            format!("{folder_api}/{filename}")
        };

        match self.read(&rel_path) {
            Ok(note) => Ok(DailyNoteResult {
                path: note.relative_path.clone(),
                created: false,
                note,
            }),
            Err(e) if e.code == "ENOENT" => {
                let body = if let Some(tmpl_path) = template_path.filter(|s| !s.trim().is_empty()) {
                    let tmpl = self.read(tmpl_path)?;
                    render_template_vars(&tmpl.content, &title, fmt, DEFAULT_TIME_FORMAT, &now)
                } else {
                    format!("# {title}\n\n")
                };
                self.create_note(&rel_path, &body)?;
                let note = self.read(&rel_path)?;
                Ok(DailyNoteResult {
                    path: note.relative_path.clone(),
                    created: true,
                    note,
                })
            }
            Err(e) => Err(e),
        }
    }

    /// Lists Markdown templates inside `folder`. Returns an empty list if
    /// `folder` does not exist yet.
    pub fn list_templates(&self, folder: &str) -> Result<Vec<ListEntry>, VaultError> {
        let folder = folder.trim().trim_matches('/');
        if folder.is_empty() {
            return Ok(Vec::new());
        }
        let (target, api) = self.resolve_folder(folder)?;
        if !target.exists() {
            return Ok(Vec::new());
        }
        let prefix = format!("{api}/");
        let entries = self.list(ListOptions::default())?;
        Ok(entries
            .into_iter()
            .filter(|e| e.relative_path.starts_with(&prefix))
            .collect())
    }

    /// Reads a template note at `path` and substitutes `{{date}}`, `{{time}}`,
    /// `{{title}}`, `{{date:FMT}}`, and `{{time:FMT}}`.
    pub fn read_template(
        &self,
        path: &str,
        title: Option<&str>,
        date_format: Option<&str>,
        time_format: Option<&str>,
    ) -> Result<String, VaultError> {
        let note = self.read(path)?;
        let now = Local::now();
        let default_title = note
            .relative_path
            .rsplit('/')
            .next()
            .unwrap_or(&note.relative_path);
        let default_title = default_title
            .strip_suffix(".md")
            .or_else(|| default_title.strip_suffix(".MD"))
            .unwrap_or(default_title);
        let t = title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(default_title);
        let df = date_format
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_DATE_FORMAT);
        let tf = time_format
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_TIME_FORMAT);
        Ok(render_template_vars(&note.content, t, df, tf, &now))
    }
}

/// Replaces `{{date}}`, `{{time}}`, `{{title}}`, `{{date:FORMAT}}`, and
/// `{{time:FORMAT}}` placeholders using `dt`.
pub fn render_template_vars(
    template: &str,
    title: &str,
    date_format: &str,
    time_format: &str,
    dt: &DateTime<Local>,
) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find("{{") {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + 2..];
        let Some(close) = after_open.find("}}") else {
            out.push_str(&rest[open..]);
            return out;
        };
        let token = after_open[..close].trim();
        if token == "date" {
            out.push_str(&format_date_tokens(date_format, dt));
        } else if let Some(fmt) = token.strip_prefix("date:") {
            out.push_str(&format_date_tokens(fmt.trim(), dt));
        } else if token == "time" {
            out.push_str(&format_date_tokens(time_format, dt));
        } else if let Some(fmt) = token.strip_prefix("time:") {
            out.push_str(&format_date_tokens(fmt.trim(), dt));
        } else if token == "title" {
            out.push_str(title);
        } else {
            // Preserve unknown tokens verbatim.
            out.push_str("{{");
            out.push_str(&after_open[..close]);
            out.push_str("}}");
        }
        rest = &after_open[close + 2..];
    }
    out.push_str(rest);
    out
}

/// Formats common date/time tokens (`YYYY`, `MM`, `DD`, `HH`, `mm`, `ss`,
/// `dddd`, `ddd`, `MMMM`, `MMM`).
pub fn format_date_tokens(pattern: &str, dt: &DateTime<Local>) -> String {
    let mut out = String::with_capacity(pattern.len() + 8);
    let mut rest = pattern;
    while !rest.is_empty() {
        let matched = [
            ("YYYY", "%Y"),
            ("dddd", "%A"),
            ("MMMM", "%B"),
            ("ddd", "%a"),
            ("MMM", "%b"),
            ("MM", "%m"),
            ("DD", "%d"),
            ("HH", "%H"),
            ("mm", "%M"),
            ("ss", "%S"),
        ]
        .into_iter()
        .find(|(tok, _)| rest.starts_with(tok));
        if let Some((tok, strftime)) = matched {
            out.push_str(&dt.format(strftime).to_string());
            rest = &rest[tok.len()..];
        } else {
            let mut chars = rest.chars();
            if let Some(ch) = chars.next() {
                out.push(ch);
                rest = chars.as_str();
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn template_substitution_replaces_known_tokens_and_keeps_unknown() {
        let now = Local::now();
        let rendered = render_template_vars(
            "# {{title}}\nDate: {{date}}\nTime: {{time}}\nCustom: {{date:YYYY/MM/DD}}\nKeep: {{other}}\n",
            "Standup",
            "YYYY-MM-DD",
            "HH:mm",
            &now,
        );
        assert!(rendered.contains("# Standup\n"));
        assert!(rendered.contains(&now.format("%Y-%m-%d").to_string()));
        assert!(rendered.contains(&now.format("%H:%M").to_string()));
        assert!(rendered.contains(&now.format("%Y/%m/%d").to_string()));
        assert!(rendered.contains("{{other}}"));
    }

    #[test]
    fn daily_note_and_templates_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("templates")).unwrap();
        std::fs::write(
            dir.path().join("templates/daily.md"),
            "# {{title}}\nCreated on {{date}}\n",
        )
        .unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        let tmpls = vault.list_templates("templates").unwrap();
        assert_eq!(tmpls.len(), 1);
        assert_eq!(tmpls[0].relative_path, "templates/daily.md");
        assert!(vault.list_templates("missing").unwrap().is_empty());

        let first = vault
            .ensure_daily_note("Daily", Some("YYYY-MM-DD"), Some("2026-12-19"), Some("templates/daily.md"))
            .unwrap();
        assert!(first.created);
        assert_eq!(first.path, "Daily/2026-12-19.md");
        assert!(first.note.content.starts_with("# 2026-12-19\n"));

        let second = vault
            .ensure_daily_note("Daily", Some("YYYY-MM-DD"), Some("2026-12-19"), None)
            .unwrap();
        assert!(!second.created);
        assert_eq!(second.note.content, first.note.content);

        let now = Local::now();
        let nested = vault
            .ensure_daily_note("Daily", Some("YYYY/MM/YYYY-MM-DD"), None, None)
            .unwrap();
        assert_eq!(nested.path, now.format("Daily/%Y/%m/%Y-%m-%d.md").to_string());
        assert!(nested.note.content.starts_with(&now.format("# %Y-%m-%d\n").to_string()));

        let rendered = vault
            .read_template("templates/daily.md", Some("Retro"), None, None)
            .unwrap();
        assert!(rendered.starts_with("# Retro\n"));
    }
}
