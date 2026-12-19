//! Local and global knowledge-graph payload construction.

use crate::error::VaultError;
use crate::frontmatter::parse_frontmatter;
use crate::links::{parse_links, strip_markdown_extension, NoteIndex};
use crate::markdown_index::collect_note_tags;
use crate::vault::Vault;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// A node in the local or global vault graph.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
    pub id: String,
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub degree: usize,
    pub exists: bool,
}

/// A directed edge between two nodes in the vault graph.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdge {
    pub source: String,
    pub target: String,
    pub resolved: bool,
    pub embed: bool,
}

/// Serialized graph payload returned to the UI renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphPayload {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

impl Vault {
    /// Builds either the global graph (`center == None`) or a local BFS
    /// neighborhood graph around `center` up to `depth` hops (default 1, max 5).
    pub fn vault_graph(
        &self,
        center: Option<&str>,
        depth: Option<usize>,
        include_unresolved: bool,
    ) -> Result<GraphPayload, VaultError> {
        let index = NoteIndex::build(self)?;
        let mut nodes_by_id: BTreeMap<String, GraphNode> = BTreeMap::new();
        let mut edge_set: BTreeSet<(String, String)> = BTreeSet::new();
        let mut edges: Vec<GraphEdge> = Vec::new();
        let mut adjacency: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

        for path in &index.paths {
            let file_name = path.rsplit('/').next().unwrap_or(path);
            let mut title = strip_markdown_extension(file_name).to_string();
            let mut tags = Vec::new();
            let mut content = None;
            if let Ok(note) = self.read(path) {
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
                tags = collect_note_tags(&note.content);
                content = Some(note.content);
            }
            nodes_by_id.insert(
                path.clone(),
                GraphNode {
                    id: path.clone(),
                    path: path.clone(),
                    title,
                    tags,
                    degree: 0,
                    exists: true,
                },
            );
            if let Some(text) = content {
                for link in parse_links(&text) {
                    let (target_id, resolved) = match index.resolve(path, &link.target) {
                        Some(p) => (p, true),
                        None if include_unresolved => {
                            let id = format!("unresolved:{}", link.target.to_lowercase());
                            nodes_by_id.entry(id.clone()).or_insert_with(|| GraphNode {
                                id: id.clone(),
                                path: link.target.clone(),
                                title: link
                                    .target
                                    .rsplit('/')
                                    .next()
                                    .unwrap_or(&link.target)
                                    .to_string(),
                                tags: Vec::new(),
                                degree: 0,
                                exists: false,
                            });
                            (id, false)
                        }
                        None => continue,
                    };
                    if target_id == *path {
                        continue;
                    }
                    if edge_set.insert((path.clone(), target_id.clone())) {
                        adjacency
                            .entry(path.clone())
                            .or_default()
                            .insert(target_id.clone());
                        adjacency
                            .entry(target_id.clone())
                            .or_default()
                            .insert(path.clone());
                        edges.push(GraphEdge {
                            source: path.clone(),
                            target: target_id,
                            resolved,
                            embed: link.embed,
                        });
                    }
                }
            }
        }

        let selected_ids: BTreeSet<String> = if let Some(raw_center) = center {
            let (_, center_api) = self.resolve(raw_center)?;
            let max_depth = depth.unwrap_or(1).min(5);
            let mut visited = BTreeSet::new();
            let mut queue = VecDeque::new();
            if nodes_by_id.contains_key(&center_api) {
                visited.insert(center_api.clone());
                queue.push_back((center_api, 0usize));
            }
            while let Some((current, d)) = queue.pop_front() {
                if d >= max_depth {
                    continue;
                }
                if let Some(neighbors) = adjacency.get(&current) {
                    for next in neighbors {
                        if visited.insert(next.clone()) {
                            queue.push_back((next.clone(), d + 1));
                        }
                    }
                }
            }
            visited
        } else {
            nodes_by_id.keys().cloned().collect()
        };

        let filtered_edges: Vec<GraphEdge> = edges
            .into_iter()
            .filter(|e| selected_ids.contains(&e.source) && selected_ids.contains(&e.target))
            .collect();

        let mut degrees: BTreeMap<String, usize> = BTreeMap::new();
        for edge in &filtered_edges {
            *degrees.entry(edge.source.clone()).or_default() += 1;
            *degrees.entry(edge.target.clone()).or_default() += 1;
        }

        let nodes = selected_ids
            .into_iter()
            .filter_map(|id| {
                nodes_by_id.remove(&id).map(|mut node| {
                    node.degree = *degrees.get(&id).unwrap_or(&0);
                    node
                })
            })
            .collect();

        Ok(GraphPayload {
            nodes,
            edges: filtered_edges,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_global_and_local_graphs_with_degrees() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.md"), "# A\nSee [[b]] and [[missing]]\n").unwrap();
        std::fs::write(dir.path().join("b.md"), "# B\nSee [[c]]\n").unwrap();
        std::fs::write(dir.path().join("c.md"), "# C\n").unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        let global = vault.vault_graph(None, None, true).unwrap();
        assert_eq!(global.nodes.len(), 4);
        assert_eq!(global.edges.len(), 3);
        let node_a = global.nodes.iter().find(|n| n.id == "a.md").unwrap();
        assert_eq!(node_a.degree, 2);
        assert!(global.edges.iter().any(|e| !e.resolved));

        let local = vault.vault_graph(Some("a.md"), Some(1), false).unwrap();
        let ids: Vec<&str> = local.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["a.md", "b.md"]);
        assert_eq!(local.edges.len(), 1);
    }
}
