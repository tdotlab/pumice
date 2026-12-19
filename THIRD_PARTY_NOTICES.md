# Third-Party Notices

Pumice incorporates the following open-source libraries and tools. Where a dependency is dual- or multi-licensed, Pumice elects the permissive option listed below. Full license texts can be retrieved from each upstream repository or your package cache.

---

## Direct Rust Dependencies

### `crates/pumice-core`
| Crate | Version | License (Elected) | Upstream |
| --- | --- | --- | --- |
| `chrono` | `0.4.46` | MIT OR Apache-2.0 | https://github.com/chronotope/chrono |
| `libc` *(unix only)* | `0.2.191` | MIT OR Apache-2.0 | https://github.com/rust-lang/libc |
| `pulldown-cmark` | `0.13.6` | MIT | https://github.com/raphlinus/pulldown-cmark |
| `regex` | `1.13.2` | MIT OR Apache-2.0 | https://github.com/rust-lang/regex |
| `serde` | `1.0.229` | MIT OR Apache-2.0 | https://github.com/serde-rs/serde |
| `serde_json` | `1.0.154` | MIT OR Apache-2.0 | https://github.com/serde-rs/json |
| `sha2` | `0.10.9` | MIT OR Apache-2.0 | https://github.com/RustCrypto/hashes |
| `tempfile` | `3.27.0` | MIT OR Apache-2.0 | https://github.com/Stebalien/tempfile |
| `trash` | `5.4.2` | MIT | https://github.com/Byron/trash-rs |
| `yaml-rust2` | `0.13.2` | MIT OR Apache-2.0 | https://github.com/Ethiraric/yaml-rust2 |

### `src-tauri` (`pumice-desktop`)
| Crate | Version | License (Elected) | Upstream |
| --- | --- | --- | --- |
| `notify` | `9.0.0` | CC0-1.0 | https://github.com/notify-rs/notify.git |
| `notify-debouncer-mini` | `0.8.0` | MIT OR Apache-2.0 | https://github.com/notify-rs/notify.git |
| `serde` | `1.0.229` | MIT OR Apache-2.0 | https://github.com/serde-rs/serde |
| `serde_json` | `1.0.154` | MIT OR Apache-2.0 | https://github.com/serde-rs/json |
| `tauri` | `2.12.7` | Apache-2.0 OR MIT | https://github.com/tauri-apps/tauri |
| `tauri-build` *(build)* | `2.7.6` | Apache-2.0 OR MIT | https://github.com/tauri-apps/tauri |
| `tauri-plugin-dialog` | `2.8.4` | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tempfile` *(dev)* | `3.27.0` | MIT OR Apache-2.0 | https://github.com/Stebalien/tempfile |

### Notable Transitive Rust Dependencies
The remaining transitive Rust crates resolved by Cargo are licensed under permissive terms (`MIT`, `Apache-2.0`, `BSD-3-Clause`, `ISC`, `0BSD`, `BSL-1.0`, `CC0-1.0`, `Unlicense`, `Zlib`, `Unicode-3.0`, or `MIT OR Apache-2.0`). The following unmodified transitive crates carry additional notice terms:

- **`MPL-2.0`** (file-level; source remains unmodified): `cssparser` (`0.37.0`, `0.38.0`), `cssparser-macros` (`0.7.1`), `dtoa-short` (`0.3.5`), `option-ext` (`0.2.0`), `selectors` (`0.38.0`, `0.41.0`).
- **`MIT OR Apache-2.0 OR LGPL-2.1-or-later`** (Pumice elects `MIT OR Apache-2.0`): `r-efi` (`5.3.0`, `6.0.0`).
- **`BSL-1.0`**: `xxhash-rust` (`0.8.21`).
- **`CC0-1.0 OR MIT-0 OR Apache-2.0`**: `dunce` (`1.0.5`).

---

## Direct JavaScript / TypeScript Dependencies (`frontend`)

### Runtime Dependencies
| Package | Version | License (Elected) |
| --- | --- | --- |
| `@codemirror/autocomplete` | `6.20.4` | MIT |
| `@codemirror/commands` | `6.11.2` | MIT |
| `@codemirror/lang-markdown` | `6.5.3` | MIT |
| `@codemirror/language` | `6.13.1` | MIT |
| `@codemirror/language-data` | `6.5.2` | MIT |
| `@codemirror/search` | `6.7.3` | MIT |
| `@codemirror/state` | `6.7.6` | MIT |
| `@codemirror/view` | `6.44.3` | MIT |
| `@lezer/highlight` | `1.2.5` | MIT |
| `@tauri-apps/api` | `2.12.5` | Apache-2.0 OR MIT |
| `dompurify` | `3.5.1` | Apache-2.0 *(dual-licensed `MPL-2.0 OR Apache-2.0`)* |
| `highlight.js` | `11.13.0` | BSD-3-Clause |
| `katex` | `0.19.1` | MIT |
| `marked` | `18.4.0` | MIT |
| `mermaid` | `13.0.0` | MIT |

### Development Dependencies
| Package | Version | License |
| --- | --- | --- |
| `@types/katex` | `0.16.8` | MIT |
| `@types/node` | `22.20.7` | MIT |
| `jsdom` | `26.1.0` | MIT |
| `tsx` | `4.23.15` | MIT |
| `typescript` | `5.9.3` | Apache-2.0 |
| `vite` | `6.4.6` | MIT |

All 232 resolved packages in `frontend/package-lock.json` are permissively licensed (`MIT`, `MIT-0`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, or dual `Apache-2.0 OR MIT` / `MPL-2.0 OR Apache-2.0`).

---

## Original Assets & Fonts

- **Pumice brand mark & icons** (`frontend/src/icons.ts`, `src-tauri/icons/*`): Original geometric artwork created for Pumice.
- **Typography:** Uses operating-system UI/serif/monospace font stacks by default (no proprietary fonts bundled). *Note: If KaTeX webfonts are bundled into `frontend/dist` in a future build, include KaTeX's SIL Open Font License 1.1 (`OFL-1.1`) notice here.*

---

## Interoperability Notice

Pumice operates on standard plain-Markdown vaults (CommonMark / GFM, YAML frontmatter, and wikilinks). It is an independent project and is not affiliated with, endorsed by, or sponsored by Dynalist Inc. / Obsidian.
