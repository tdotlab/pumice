//! Pumice core: safe, GUI-independent Markdown vault storage.
//!
//! The crate is split by concern:
//!
//! - [`Vault`](vault::Vault) opening, path resolution, listing, and shared
//!   filesystem helpers (`vault.rs`)
//! - note read/write/create/rename/move/delete (`notes.rs`)
//! - directory create/rename/delete (`folders.rs`)
//! - typed search (`search.rs`), link/backlink (`links.rs`), and
//!   frontmatter/tag (`frontmatter.rs`) interfaces
//! - the shared error and data types (`error.rs`, `model.rs`)
//!
//! Every operation refuses symlinks, traversal outside the canonicalized
//! vault root, and absolute paths. Writes and renames are atomic and
//! no-clobber where the API promises it.
//!
//! ```no_run
//! use pumice_core::{SearchQuery, Vault, WriteOptions};
//!
//! # fn main() -> Result<(), pumice_core::VaultError> {
//! let vault = Vault::open("/path/to/vault")?;
//! vault.create_note("hello.md", "# Hello\n")?;
//! let note = vault.read("hello.md")?;
//! vault.write(
//!     &note.relative_path,
//!     "# Hello again\n",
//!     WriteOptions { expected_version: Some(note.version), ..Default::default() },
//! )?;
//! let matches = vault.search(&SearchQuery { text: "Hello".into(), ..Default::default() })?;
//! # let _ = matches;
//! # Ok(())
//! # }
//! ```

mod assets;
mod error;
mod folders;
mod frontmatter;
mod links;
mod model;
mod notes;
#[cfg(target_os = "linux")]
mod safeio;
mod search;
mod vault;

pub use assets::{ImageAsset, MAX_IMAGE_BYTES};
pub use error::VaultError;
pub use frontmatter::{normalize_tag, parse_frontmatter, Frontmatter, FrontmatterProperty};
pub use links::{normalize_link_target, parse_links, Backlink, Link, LinkKind};
pub use model::{FolderEntry, ListEntry, ListOptions, Note, WriteOptions, WriteResult};
pub use search::{SearchMatch, SearchQuery};
pub use vault::Vault;
