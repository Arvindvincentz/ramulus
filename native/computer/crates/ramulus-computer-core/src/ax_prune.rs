// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! 9-step semantic accessibility (AX) tree pruning and incremental diff
//! pipeline designed for compact LLM vision/semantic context.
//!
//! Pipeline stages:
//! 1. Strip invisible, offscreen, and zero-size decorative nodes
//! 2. Strip empty generic containers
//! 3. Flatten single-child wrapper chains
//! 4. Merge adjacent identical static text nodes
//! 5. Truncate overly long URLs, `data:`/base64 blobs, and hex hashes
//! 6. Drop noisy / redundant layout and runtime attributes
//! 7. Normalize whitespace (NBSP, zero-width chars, tabs/newlines, trimming)
//! 8. Enforce `max_depth` and `max_nodes` budget while prioritizing focused and
//!    interactive controls
//! 9. Compute compact [`AxTreeDiff`] (`added`, `removed`, `changed`)

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

fn is_true(v: &bool) -> bool {
    *v
}

fn is_false(v: &bool) -> bool {
    !*v
}

/// Screen or window bounding box for an AX node.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AxBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl AxBounds {
    pub fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self { x, y, width, height }
    }

    pub fn is_zero_size(&self) -> bool {
        !self.width.is_finite() || !self.height.is_finite() || self.width <= 0.0 || self.height <= 0.0
    }

    pub fn intersects(&self, other: &AxBounds) -> bool {
        if self.is_zero_size() || other.is_zero_size() {
            return false;
        }
        self.x < other.x + other.width
            && other.x < self.x + self.width
            && self.y < other.y + other.height
            && other.y < self.y + self.height
    }

    pub fn union(&self, other: &AxBounds) -> AxBounds {
        let x0 = self.x.min(other.x);
        let y0 = self.y.min(other.y);
        let x1 = (self.x + self.width).max(other.x + other.width);
        let y1 = (self.y + self.height).max(other.y + other.height);
        AxBounds {
            x: x0,
            y: y0,
            width: (x1 - x0).max(0.0),
            height: (y1 - y0).max(0.0),
        }
    }

    fn approx_eq(&self, other: &AxBounds) -> bool {
        (self.x - other.x).abs() < 0.5
            && (self.y - other.y).abs() < 0.5
            && (self.width - other.width).abs() < 0.5
            && (self.height - other.height).abs() < 0.5
    }
}

/// Platform-neutral accessibility tree node.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AxNode {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<AxBounds>,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub visible: bool,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub focused: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub interactive: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<AxNode>,
}

impl Default for AxNode {
    fn default() -> Self {
        Self {
            id: None,
            role: String::new(),
            name: None,
            value: None,
            description: None,
            bounds: None,
            visible: true,
            enabled: true,
            focused: false,
            interactive: false,
            attributes: BTreeMap::new(),
            children: Vec::new(),
        }
    }
}

impl AxNode {
    /// True when the node is explicitly marked interactive or carries an
    /// interactive ARIA / AX / UIA / AT-SPI role.
    pub fn is_interactive(&self) -> bool {
        self.interactive || is_interactive_role(&self.role)
    }

    pub fn node_count(&self) -> usize {
        1 + self.children.iter().map(Self::node_count).sum::<usize>()
    }

    pub fn max_depth(&self) -> usize {
        if self.children.is_empty() {
            0
        } else {
            1 + self.children.iter().map(Self::max_depth).max().unwrap_or(0)
        }
    }
}

/// Pruning parameters controlling viewport clipping, token truncation, and
/// depth/node budgets.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AxPruneConfig {
    /// Optional viewport bounds; nodes completely outside it (with no
    /// on-screen descendants) are stripped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewport: Option<AxBounds>,
    /// Maximum allowed depth (root = 0). Deeper interactive nodes are hoisted.
    pub max_depth: usize,
    /// Maximum total nodes retained in the pruned tree.
    pub max_nodes: usize,
    /// Maximum character length for `name`, `value`, `description`, and attribute values.
    pub max_text_chars: usize,
    /// Maximum character length for URLs before truncation.
    pub max_url_chars: usize,
    /// Minimum character length for hex hashes / base64 tokens before truncation.
    pub max_token_chars: usize,
}

impl Default for AxPruneConfig {
    fn default() -> Self {
        Self {
            viewport: None,
            max_depth: 12,
            max_nodes: 256,
            max_text_chars: 240,
            max_url_chars: 96,
            max_token_chars: 32,
        }
    }
}

/// Diagnostic stats returned by [`prune_ax_tree_with_stats`].
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AxPruneStats {
    pub input_nodes: usize,
    pub output_nodes: usize,
    pub stripped_invisible_or_decorative: usize,
    pub stripped_empty_containers: usize,
    pub flattened_wrappers: usize,
    pub merged_static_text: usize,
    pub dropped_attributes: usize,
    pub budget_trimmed: usize,
}

/// Output of [`prune_ax_tree_with_stats`].
#[derive(Debug, Clone, PartialEq)]
pub struct PrunedAxResult {
    pub tree: Option<AxNode>,
    pub stats: AxPruneStats,
}

/// Compact node entry used inside [`AxTreeDiff::added`] and [`AxTreeDiff::removed`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AxNodeSummary {
    pub key: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<AxBounds>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub focused: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub interactive: bool,
}

/// Field-level delta for a node present in both `before` and `after` trees.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AxNodeChange {
    pub key: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<(Option<String>, Option<String>)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<(Option<String>, Option<String>)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<(Option<String>, Option<String>)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused: Option<(bool, bool)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<(bool, bool)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<(Option<AxBounds>, Option<AxBounds>)>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, (Option<String>, Option<String>)>,
}

/// Step 9 compact incremental diff between two pruned AX trees.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AxTreeDiff {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub added: Vec<AxNodeSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed: Vec<AxNodeSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changed: Vec<AxNodeChange>,
}

impl AxTreeDiff {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty() && self.changed.is_empty()
    }
}

// ── Role Classification Helpers ───────────────────────────────────────────────

fn normalize_role(role: &str) -> String {
    let lower = role.trim().to_ascii_lowercase();
    let stripped = lower.strip_prefix("ax").unwrap_or(&lower);
    stripped.replace(['-', ' '], "")
}

fn is_interactive_role(role: &str) -> bool {
    matches!(
        normalize_role(role).as_str(),
        "button"
            | "link"
            | "textbox"
            | "textfield"
            | "textarea"
            | "searchbox"
            | "searchfield"
            | "combobox"
            | "popupbutton"
            | "checkbox"
            | "radio"
            | "radiobutton"
            | "switch"
            | "togglebutton"
            | "slider"
            | "spinbutton"
            | "tab"
            | "menuitem"
            | "menuitemcheckbox"
            | "menuitemradio"
            | "option"
            | "listbox"
            | "treeitem"
            | "menubaritem"
            | "disclosuretriangle"
            | "incrementor"
            | "colorwell"
    )
}

fn is_editable_role(role: &str) -> bool {
    matches!(
        normalize_role(role).as_str(),
        "textbox" | "textfield" | "textarea" | "searchbox" | "searchfield" | "combobox" | "spinbutton"
    )
}

fn is_decorative_role(role: &str) -> bool {
    matches!(
        normalize_role(role).as_str(),
        "none"
            | "presentation"
            | "separator"
            | "splitter"
            | "scrollbar"
            | "ignored"
            | "growarea"
            | "matte"
            | "decorative"
            | "spacer"
            | "linebreak"
            | "svgdecorative"
    )
}

fn is_generic_container_role(role: &str) -> bool {
    matches!(
        normalize_role(role).as_str(),
        "generic"
            | "genericcontainer"
            | "group"
            | "div"
            | "span"
            | "section"
            | "container"
            | "pane"
            | "panel"
            | "layoutarea"
            | "scrollarea"
            | "unknown"
            | "none"
            | "presentation"
            | "paragraph"
            | "block"
    )
}

fn is_static_text_role(role: &str) -> bool {
    matches!(
        normalize_role(role).as_str(),
        "statictext" | "text" | "inlinetextbox" | "label"
    )
}

fn is_noisy_attribute_key(key: &str) -> bool {
    let k = key.trim().to_ascii_lowercase();
    matches!(
        k.as_str(),
        "class"
            | "classname"
            | "style"
            | "css"
            | "font"
            | "fontfamily"
            | "fontsize"
            | "fontweight"
            | "color"
            | "backgroundcolor"
            | "display"
            | "position"
            | "zindex"
            | "margin"
            | "padding"
            | "text-align"
            | "inline"
            | "layout-guess"
            | "tag"
            | "html-tag"
            | "xml-roles"
            | "domid"
            | "domnodeid"
            | "backendnodeid"
            | "frameid"
            | "chromeid"
            | "uiaruntimeid"
            | "hwnd"
            | "pid"
            | "processid"
            | "automationmetadata"
            | "data-reactid"
            | "data-reactroot"
            | "data-v-id"
            | "axsubrole"
    ) || k.starts_with("webkit")
        || k.starts_with("gtk")
        || k.starts_with("data-css")
        || k.starts_with("data-emotion")
        || k.starts_with("data-styled")
}

// ── Step 7, 5, 6: Whitespace, Token Truncation & Attribute Pruning ───────────

/// Step 7: Normalize Unicode NBSP/zero-width chars and collapse all whitespace
/// runs into single ASCII spaces, returning `None` for blank text.
pub fn normalize_whitespace(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len());
    let mut in_space = true;
    for ch in raw.chars() {
        if matches!(ch, '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}' | '\u{00AD}') {
            continue;
        }
        if ch.is_whitespace() || ch == '\u{00A0}' {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    (!out.is_empty()).then_some(out)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if max_chars == 0 || s.chars().count() <= max_chars {
        return s.to_owned();
    }
    if max_chars <= 3 {
        return ".".repeat(max_chars);
    }
    let prefix: String = s.chars().take(max_chars - 3).collect();
    format!("{prefix}...")
}

fn is_url_token(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("file://")
        || lower.starts_with("ws://")
        || lower.starts_with("wss://")
}

fn truncate_data_uri(token: &str) -> Option<String> {
    let lower = token.to_ascii_lowercase();
    if !lower.starts_with("data:") {
        return None;
    }
    let idx = lower.find(";base64,")?;
    let header = &token[..idx + ";base64,".len()];
    Some(format!("{header}[truncated]"))
}

fn is_long_hex_hash(token: &str, min_len: usize) -> bool {
    let body = token
        .strip_prefix("0x")
        .or_else(|| token.strip_prefix("0X"))
        .unwrap_or(token);
    if body.len() < min_len.max(24) || !body.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    let has_digit = body.bytes().any(|b| b.is_ascii_digit());
    let has_alpha = body.bytes().any(|b| b.is_ascii_alphabetic());
    (has_digit && has_alpha) || body.len() >= 32
}

fn is_long_base64_blob(token: &str, min_len: usize) -> bool {
    let threshold = min_len.max(32);
    if token.len() < threshold {
        return false;
    }
    if !token
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'_' | b'-'))
    {
        return false;
    }
    let has_b64_punct = token.contains('+') || token.contains('/') || token.ends_with('=');
    let has_upper = token.bytes().any(|b| b.is_ascii_uppercase());
    let has_lower = token.bytes().any(|b| b.is_ascii_lowercase());
    let has_digit = token.bytes().any(|b| b.is_ascii_digit());
    let class_count = usize::from(has_upper) + usize::from(has_lower) + usize::from(has_digit);
    has_b64_punct || (class_count >= 3 && token.len() >= 36)
}

/// Step 5: Truncate overly long URLs, `data:` base64 URIs, base64 blobs, hex
/// hashes, and overall excessive text length.
pub fn truncate_noisy_tokens(input: &str, config: &AxPruneConfig) -> String {
    let mut parts = Vec::new();
    for raw_tok in input.split(' ') {
        if raw_tok.is_empty() {
            continue;
        }
        let trimmed_start = raw_tok.trim_start_matches(['(', '[', '{', '"', '\'']);
        let lead_len = raw_tok.len() - trimmed_start.len();
        let lead = &raw_tok[..lead_len];
        let core = trimmed_start.trim_end_matches([')', ']', '}', '"', '\'', ',', ';']);
        let trail = &trimmed_start[core.len()..];

        let cleaned = if let Some(short_data) = truncate_data_uri(core) {
            short_data
        } else if is_url_token(core) && core.chars().count() > config.max_url_chars {
            truncate_chars(core, config.max_url_chars)
        } else if is_long_hex_hash(core, config.max_token_chars) {
            let prefix: String = core.chars().take(10).collect();
            format!("{prefix}...")
        } else if is_long_base64_blob(core, config.max_token_chars) {
            let prefix: String = core.chars().take(12).collect();
            format!("{prefix}...[b64]")
        } else {
            core.to_owned()
        };

        let mut rebuilt = String::with_capacity(lead.len() + cleaned.len() + trail.len());
        rebuilt.push_str(lead);
        rebuilt.push_str(&cleaned);
        rebuilt.push_str(trail);
        parts.push(rebuilt);
    }
    let joined = parts.join(" ");
    truncate_chars(&joined, config.max_text_chars)
}

fn clean_text_field(raw: Option<&str>, config: &AxPruneConfig) -> Option<String> {
    let normalized = normalize_whitespace(raw?)?;
    let truncated = truncate_noisy_tokens(&normalized, config);
    (!truncated.is_empty()).then_some(truncated)
}

/// Step 6: Drop noisy layout/runtime attributes and redundant values that
/// merely duplicate `role`, `name`, or `value`.
fn prune_attributes_and_redundant_fields(node: &mut AxNode, config: &AxPruneConfig, stats: &mut AxPruneStats) {
    // Normalize & truncate core text fields first (Steps 7 & 5).
    node.name = clean_text_field(node.name.as_deref(), config);
    node.value = clean_text_field(node.value.as_deref(), config);
    node.description = clean_text_field(node.description.as_deref(), config);

    // Drop duplicate description matching name or value.
    if node.description.is_some() && (node.description == node.name || node.description == node.value) {
        node.description = None;
    }
    // Drop redundant value == name on non-editable nodes (e.g. StaticText / Button).
    if !is_editable_role(&node.role) && node.value.is_some() && node.value == node.name {
        node.value = None;
    }

    let role_norm = normalize_role(&node.role);
    let mut kept = BTreeMap::new();
    for (k, v) in std::mem::take(&mut node.attributes) {
        if is_noisy_attribute_key(&k) {
            stats.dropped_attributes += 1;
            continue;
        }
        let Some(cleaned_val) = clean_text_field(Some(&v), config) else {
            stats.dropped_attributes += 1;
            continue;
        };
        let lower_val = cleaned_val.to_ascii_lowercase();
        let redundant_default = matches!(lower_val.as_str(), "false" | "none" | "undefined" | "null");
        let duplicates_field = node.name.as_deref() == Some(cleaned_val.as_str())
            || node.value.as_deref() == Some(cleaned_val.as_str())
            || normalize_role(&cleaned_val) == role_norm;
        if redundant_default || duplicates_field {
            stats.dropped_attributes += 1;
            continue;
        }
        kept.insert(k, cleaned_val);
    }
    node.attributes = kept;
}

// ── Steps 1–4: Structural Pruning ─────────────────────────────────────────────

fn has_meaningful_content(node: &AxNode) -> bool {
    node.name.is_some() || node.value.is_some() || node.description.is_some() || !node.attributes.is_empty()
}

fn static_text_content(node: &AxNode) -> Option<&str> {
    if !is_static_text_role(&node.role) || node.is_interactive() || node.focused || !node.children.is_empty() {
        return None;
    }
    node.name.as_deref().or(node.value.as_deref())
}

/// Step 4: Merge adjacent identical static text siblings (unioning bounds).
fn merge_adjacent_static_text(children: Vec<AxNode>, stats: &mut AxPruneStats) -> Vec<AxNode> {
    let mut merged: Vec<AxNode> = Vec::with_capacity(children.len());
    for child in children {
        let can_merge = match (merged.last(), static_text_content(&child)) {
            (Some(prev), Some(curr_text)) => static_text_content(prev) == Some(curr_text),
            _ => false,
        };
        if can_merge {
            if let Some(prev) = merged.last_mut() {
                if let (Some(pb), Some(cb)) = (prev.bounds, child.bounds) {
                    prev.bounds = Some(pb.union(&cb));
                }
            }
            stats.merged_static_text += 1;
        } else {
            merged.push(child);
        }
    }
    merged
}

fn prune_recursive(node: &AxNode, config: &AxPruneConfig, is_root: bool, stats: &mut AxPruneStats) -> Option<AxNode> {
    // Step 1a: Explicitly hidden nodes hide their entire subtree.
    if !node.visible {
        stats.stripped_invisible_or_decorative += node.node_count();
        return None;
    }

    let mut current = node.clone();
    // Apply Steps 7, 5, 6 to this node.
    prune_attributes_and_redundant_fields(&mut current, config, stats);
    let interactive = current.is_interactive();

    // Recurse children bottom-up.
    let mut pruned_children = Vec::with_capacity(current.children.len());
    for child in &node.children {
        if let Some(kept) = prune_recursive(child, config, false, stats) {
            pruned_children.push(kept);
        }
    }

    // Step 4a: Merge adjacent identical static text siblings.
    pruned_children = merge_adjacent_static_text(pruned_children, stats);

    // Step 4b: Collapse StaticText parent wrapping a sole identical StaticText/InlineTextBox child.
    if is_static_text_role(&current.role) && pruned_children.len() == 1 {
        let parent_text = current.name.as_deref().or(current.value.as_deref());
        let child_text = static_text_content(&pruned_children[0]);
        if parent_text.is_some() && parent_text == child_text {
            pruned_children.clear();
            stats.merged_static_text += 1;
        }
    }

    current.children = pruned_children;

    if !is_root {
        // Step 1b: Strip decorative nodes with no surviving children.
        if is_decorative_role(&current.role) && !interactive && !current.focused && current.children.is_empty() {
            stats.stripped_invisible_or_decorative += 1;
            return None;
        }

        // Step 1c: Strip zero-size nodes without surviving children (unless focused/interactive).
        if current.bounds.is_some_and(|b| b.is_zero_size())
            && !interactive
            && !current.focused
            && current.children.is_empty()
        {
            stats.stripped_invisible_or_decorative += 1;
            return None;
        }

        // Step 1d: Strip completely offscreen nodes with no surviving on-screen children.
        if let (Some(vp), Some(bounds)) = (config.viewport, current.bounds) {
            if !bounds.intersects(&vp) && !current.focused && current.children.is_empty() {
                stats.stripped_invisible_or_decorative += 1;
                return None;
            }
        }

        // Step 2: Strip empty generic containers.
        if is_generic_container_role(&current.role)
            && !interactive
            && !current.focused
            && !has_meaningful_content(&current)
            && current.children.is_empty()
        {
            stats.stripped_empty_containers += 1;
            return None;
        }

        // Step 3: Flatten single-child generic wrapper chains.
        if is_generic_container_role(&current.role)
            && !interactive
            && !current.focused
            && !has_meaningful_content(&current)
            && current.children.len() == 1
        {
            let mut only = current.children.pop().unwrap();
            if only.id.is_none() {
                only.id = current.id;
            }
            stats.flattened_wrappers += 1;
            return Some(only);
        }
    }

    Some(current)
}

// ── Step 8: Depth & Node Budget Prioritizing Interactive Nodes ────────────────

fn collect_hoisted_interactive(node: &AxNode, out: &mut Vec<AxNode>) {
    if node.focused || node.is_interactive() {
        let mut leaf = node.clone();
        leaf.children.clear();
        out.push(leaf);
    }
    for child in &node.children {
        collect_hoisted_interactive(child, out);
    }
}

fn enforce_max_depth(node: &mut AxNode, depth: usize, max_depth: usize, stats: &mut AxPruneStats) {
    if depth >= max_depth {
        if !node.children.is_empty() {
            let before_descendants: usize = node.children.iter().map(AxNode::node_count).sum();
            let mut hoisted = Vec::new();
            for child in &node.children {
                collect_hoisted_interactive(child, &mut hoisted);
            }
            // If `depth == max_depth`, no deeper children are allowed; replace children
            // strictly when depth < max_depth. At `depth == max_depth`, drop deeper nodes.
            if max_depth == 0 || depth >= max_depth {
                stats.budget_trimmed += before_descendants;
                node.children.clear();
            } else {
                let kept = hoisted.len();
                stats.budget_trimmed += before_descendants.saturating_sub(kept);
                node.children = hoisted;
            }
        }
        return;
    }

    if depth + 1 == max_depth {
        // Children are at the maximum allowed depth; hoist any deeper interactive
        // descendants up into this parent's children list so buttons/inputs inside
        // deep Electron wrappers survive the depth cap!
        let mut new_children = Vec::with_capacity(node.children.len());
        for mut child in std::mem::take(&mut node.children) {
            if !child.children.is_empty() {
                let before_deep: usize = child.children.iter().map(AxNode::node_count).sum();
                let mut hoisted = Vec::new();
                for grand in &child.children {
                    collect_hoisted_interactive(grand, &mut hoisted);
                }
                child.children.clear();
                let keep_child = child.focused || child.is_interactive() || has_meaningful_content(&child);
                if keep_child {
                    new_children.push(child);
                } else {
                    stats.budget_trimmed += 1;
                }
                stats.budget_trimmed += before_deep.saturating_sub(hoisted.len());
                new_children.extend(hoisted);
            } else {
                new_children.push(child);
            }
        }
        node.children = new_children;
        return;
    }

    for child in &mut node.children {
        enforce_max_depth(child, depth + 1, max_depth, stats);
    }
}

struct FlatEntry {
    parent: Option<usize>,
    depth: usize,
    tier: u8,
}

fn index_preorder(node: &AxNode, parent: Option<usize>, depth: usize, out: &mut Vec<FlatEntry>) {
    let idx = out.len();
    let tier = if idx == 0 {
        0
    } else if node.focused {
        1
    } else if node.is_interactive() {
        2
    } else if node.name.is_some() || node.value.is_some() {
        3
    } else {
        4
    };
    out.push(FlatEntry { parent, depth, tier });
    for child in &node.children {
        index_preorder(child, Some(idx), depth + 1, out);
    }
}

fn rebuild_selected(node: &AxNode, cursor: &mut usize, selected: &[bool]) -> Option<AxNode> {
    let idx = *cursor;
    *cursor += 1;
    let mut kept_children = Vec::new();
    for child in &node.children {
        if let Some(c) = rebuild_selected(child, cursor, selected) {
            kept_children.push(c);
        }
    }
    if !selected[idx] {
        return None;
    }
    let mut cloned = node.clone();
    cloned.children = kept_children;
    Some(cloned)
}

fn enforce_node_budget(root: AxNode, max_nodes: usize, stats: &mut AxPruneStats) -> Option<AxNode> {
    if max_nodes == 0 {
        stats.budget_trimmed += root.node_count();
        return None;
    }
    let total = root.node_count();
    if total <= max_nodes {
        return Some(root);
    }

    let mut entries = Vec::with_capacity(total);
    index_preorder(&root, None, 0, &mut entries);

    // Order candidates by priority tier (root -> focused -> interactive -> text -> container),
    // then shallower depth, then preorder position.
    let mut order: Vec<usize> = (0..entries.len()).collect();
    order.sort_by_key(|&i| (entries[i].tier, entries[i].depth, i));

    let mut selected = vec![false; entries.len()];
    let mut kept_count = 0usize;

    for idx in order {
        if selected[idx] {
            continue;
        }
        // Compute ancestor chain not yet selected so the retained tree stays connected.
        let mut chain = Vec::new();
        let mut cur = Some(idx);
        while let Some(c) = cur {
            if selected[c] {
                break;
            }
            chain.push(c);
            cur = entries[c].parent;
        }
        if kept_count + chain.len() <= max_nodes {
            for c in chain {
                selected[c] = true;
                kept_count += 1;
            }
        }
        if kept_count >= max_nodes {
            break;
        }
    }

    stats.budget_trimmed += total.saturating_sub(kept_count);
    let mut cursor = 0usize;
    rebuild_selected(&root, &mut cursor, &selected)
}

// ── Public Entry Points ───────────────────────────────────────────────────────

/// Run Steps 1–8 of the semantic AX pruning pipeline on `root`.
pub fn prune_ax_tree(root: &AxNode, config: &AxPruneConfig) -> Option<AxNode> {
    prune_ax_tree_with_stats(root, config).tree
}

/// Run Steps 1–8 and return both the pruned tree and detailed reduction stats.
pub fn prune_ax_tree_with_stats(root: &AxNode, config: &AxPruneConfig) -> PrunedAxResult {
    let mut stats = AxPruneStats {
        input_nodes: root.node_count(),
        ..AxPruneStats::default()
    };

    let Some(mut pruned) = prune_recursive(root, config, true, &mut stats) else {
        return PrunedAxResult { tree: None, stats };
    };

    enforce_max_depth(&mut pruned, 0, config.max_depth, &mut stats);
    let final_tree = enforce_node_budget(pruned, config.max_nodes, &mut stats);
    stats.output_nodes = final_tree.as_ref().map_or(0, AxNode::node_count);

    PrunedAxResult {
        tree: final_tree,
        stats,
    }
}

// ── Step 9: Incremental AX Tree Diff ──────────────────────────────────────────

fn flatten_for_diff<'a>(
    node: &'a AxNode,
    path: &str,
    out: &mut Vec<(String, &'a AxNode)>,
    used_keys: &mut HashMap<String, usize>,
) {
    let base_key = match node.id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(id) => format!("id:{id}"),
        None => format!("{path}:{}", normalize_role(&node.role)),
    };
    let count = used_keys.entry(base_key.clone()).or_insert(0);
    let key = if *count == 0 {
        base_key
    } else {
        format!("{base_key}#{}", *count)
    };
    *count += 1;

    out.push((key, node));

    let mut role_counts: HashMap<String, usize> = HashMap::new();
    for child in &node.children {
        let r = normalize_role(&child.role);
        let ordinal = role_counts.entry(r).or_insert(0);
        let child_path = format!("{path}/{ordinal}");
        *ordinal += 1;
        flatten_for_diff(child, &child_path, out, used_keys);
    }
}

fn summarize_node(key: String, node: &AxNode) -> AxNodeSummary {
    AxNodeSummary {
        key,
        role: node.role.clone(),
        name: node.name.clone(),
        value: node.value.clone(),
        bounds: node.bounds,
        focused: node.focused,
        interactive: node.is_interactive(),
    }
}

/// Step 9: Compute a compact [`AxTreeDiff`] (`added`, `removed`, `changed`)
/// between two AX trees (typically after pruning both with [`prune_ax_tree`]).
pub fn diff_ax_trees(before: &AxNode, after: &AxNode) -> AxTreeDiff {
    let mut before_list = Vec::new();
    let mut before_keys = HashMap::new();
    flatten_for_diff(before, "0", &mut before_list, &mut before_keys);

    let mut after_list = Vec::new();
    let mut after_keys = HashMap::new();
    flatten_for_diff(after, "0", &mut after_list, &mut after_keys);

    let before_map: HashMap<&str, &AxNode> = before_list.iter().map(|(k, n)| (k.as_str(), *n)).collect();
    let after_map: HashMap<&str, &AxNode> = after_list.iter().map(|(k, n)| (k.as_str(), *n)).collect();

    let mut diff = AxTreeDiff::default();

    for (key, node) in &after_list {
        match before_map.get(key.as_str()) {
            None => diff.added.push(summarize_node(key.clone(), node)),
            Some(prev) => {
                let name = (prev.name != node.name).then(|| (prev.name.clone(), node.name.clone()));
                let value = (prev.value != node.value).then(|| (prev.value.clone(), node.value.clone()));
                let description = (prev.description != node.description)
                    .then(|| (prev.description.clone(), node.description.clone()));
                let focused = (prev.focused != node.focused).then_some((prev.focused, node.focused));
                let enabled = (prev.enabled != node.enabled).then_some((prev.enabled, node.enabled));
                let bounds_changed = match (prev.bounds, node.bounds) {
                    (Some(a), Some(b)) => !a.approx_eq(&b),
                    (None, None) => false,
                    _ => true,
                };
                let bounds = bounds_changed.then_some((prev.bounds, node.bounds));

                let mut attr_diff = BTreeMap::new();
                for (ak, av) in &node.attributes {
                    if prev.attributes.get(ak) != Some(av) {
                        attr_diff.insert(ak.clone(), (prev.attributes.get(ak).cloned(), Some(av.clone())));
                    }
                }
                for (pk, pv) in &prev.attributes {
                    if !node.attributes.contains_key(pk) {
                        attr_diff.insert(pk.clone(), (Some(pv.clone()), None));
                    }
                }

                if name.is_some()
                    || value.is_some()
                    || description.is_some()
                    || focused.is_some()
                    || enabled.is_some()
                    || bounds.is_some()
                    || !attr_diff.is_empty()
                {
                    diff.changed.push(AxNodeChange {
                        key: key.clone(),
                        role: node.role.clone(),
                        name,
                        value,
                        description,
                        focused,
                        enabled,
                        bounds,
                        attributes: attr_diff,
                    });
                }
            }
        }
    }

    for (key, node) in &before_list {
        if !after_map.contains_key(key.as_str()) {
            diff.removed.push(summarize_node(key.clone(), node));
        }
    }

    diff
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(role: &str) -> AxNode {
        AxNode {
            role: role.to_owned(),
            ..AxNode::default()
        }
    }

    fn noisy_attrs(extra: &[(&str, &str)]) -> BTreeMap<String, String> {
        let mut map = BTreeMap::from([
            (
                "class".into(),
                "flex items-center px-4 py-2 rounded-xl bg-surface-100".into(),
            ),
            ("style".into(), "display: flex; z-index: 42; font-family: Inter;".into()),
            ("data-reactid".into(), ".0.1.2.3.4.5".into()),
            ("backendNodeId".into(), "98421".into()),
            ("frameId".into(), "frame-main-001".into()),
            ("aria-hidden".into(), "false".into()),
            ("layout-guess".into(), "true".into()),
        ]);
        for (k, v) in extra {
            map.insert((*k).to_owned(), (*v).to_owned());
        }
        map
    }

    /// Build a dense synthetic Chromium/Electron AX tree mimicking a real web
    /// app with deeply nested wrappers, hidden/offscreen/zero-size nodes,
    /// duplicate static text, long URLs/base64/SHA-256 hashes, noisy attributes,
    /// and interactive controls.
    fn build_dense_electron_tree() -> AxNode {
        let mut children = Vec::new();

        // 1. Hidden modal subtree (should be completely stripped).
        let mut hidden_modal = node("dialog");
        hidden_modal.visible = false;
        hidden_modal.name = Some("Hidden Modal".into());
        for i in 0..12 {
            let mut item = node("StaticText");
            item.name = Some(format!("Hidden tooltip row {i} with verbose unused copy"));
            item.attributes = noisy_attrs(&[]);
            hidden_modal.children.push(item);
        }
        children.push(hidden_modal);

        // 2. Offscreen virtualized feed rows outside 1440x900 viewport.
        for i in 0..15 {
            let mut offscreen = node("StaticText");
            offscreen.name = Some(format!("Offscreen item {i} below the fold"));
            offscreen.bounds = Some(AxBounds::new(10.0, 2000.0 + (i as f64) * 40.0, 400.0, 32.0));
            offscreen.attributes = noisy_attrs(&[]);
            children.push(offscreen);
        }

        // 3. Zero-size decorative icons & empty generic divs.
        for i in 0..15 {
            let mut deco = node("presentation");
            deco.bounds = Some(AxBounds::new(10.0, 10.0, 0.0, 0.0));
            deco.attributes = noisy_attrs(&[("domId", &format!("svg-icon-{i}"))]);
            children.push(deco);

            let mut empty_div = node("generic");
            empty_div.name = Some("   \u{00A0}\t\n  ".into());
            empty_div.attributes = noisy_attrs(&[]);
            children.push(empty_div);
        }

        // 4. Deep single-child wrapper chain around an interactive Search input.
        let mut search_input = node("textbox");
        search_input.id = Some("search-box".into());
        search_input.name = Some("  Search\u{00A0}\u{200B}  workspace  ".into());
        search_input.value = Some("hello".into());
        search_input.focused = true;
        search_input.bounds = Some(AxBounds::new(120.0, 24.0, 320.0, 36.0));
        search_input.attributes = noisy_attrs(&[("placeholder", "Search files...")]);

        let mut wrapped_search = search_input;
        for _ in 0..7 {
            let mut wrapper = node("generic");
            wrapper.attributes = noisy_attrs(&[]);
            wrapper.children = vec![wrapped_search];
            wrapped_search = wrapper;
        }
        children.push(wrapped_search);

        // 5. Toolbar with duplicate adjacent StaticText, long URL, base64 data URI, and SHA-256 hash.
        let mut toolbar = node("toolbar");
        toolbar.id = Some("main-toolbar".into());
        toolbar.bounds = Some(AxBounds::new(0.0, 0.0, 1440.0, 64.0));
        toolbar.attributes = noisy_attrs(&[]);

        for _ in 0..4 {
            let mut dup_txt = node("StaticText");
            dup_txt.name = Some("Build\u{00A0}  Status:   Passing".into());
            dup_txt.value = Some("Build Status: Passing".into());
            dup_txt.bounds = Some(AxBounds::new(20.0, 20.0, 120.0, 20.0));
            dup_txt.attributes = noisy_attrs(&[]);
            toolbar.children.push(dup_txt);
        }

        let mut commit_link = node("link");
        commit_link.id = Some("commit-link".into());
        commit_link.name = Some(
            "Commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 at https://example.com/org/ramulus/commit/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08?tab=files&diff=unified&w=1".into(),
        );
        commit_link.bounds = Some(AxBounds::new(200.0, 20.0, 260.0, 24.0));
        commit_link.attributes = noisy_attrs(&[(
            "href",
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        )]);
        toolbar.children.push(commit_link);

        let mut submit_btn = node("button");
        submit_btn.id = Some("btn-deploy".into());
        submit_btn.name = Some("Deploy".into());
        submit_btn.description = Some("Deploy".into()); // redundant duplicate
        submit_btn.bounds = Some(AxBounds::new(1280.0, 16.0, 120.0, 32.0));
        submit_btn.attributes = noisy_attrs(&[("aria-pressed", "true")]);
        toolbar.children.push(submit_btn);

        children.push(toolbar);

        AxNode {
            id: Some("root-window".into()),
            role: "window".into(),
            name: Some("Ramulus Workbench".into()),
            bounds: Some(AxBounds::new(0.0, 0.0, 1440.0, 900.0)),
            attributes: noisy_attrs(&[]),
            children,
            ..AxNode::default()
        }
    }

    fn contains_id(node: &AxNode, target: &str) -> bool {
        if node.id.as_deref() == Some(target) {
            return true;
        }
        node.children.iter().any(|c| contains_id(c, target))
    }

    #[test]
    fn dense_electron_ax_tree_achieves_at_least_50_percent_json_byte_reduction() {
        let raw = build_dense_electron_tree();
        let config = AxPruneConfig {
            viewport: Some(AxBounds::new(0.0, 0.0, 1440.0, 900.0)),
            ..AxPruneConfig::default()
        };

        let raw_json = serde_json::to_vec(&raw).expect("serialize raw");
        let result = prune_ax_tree_with_stats(&raw, &config);
        let pruned = result.tree.expect("pruned root");
        let pruned_json = serde_json::to_vec(&pruned).expect("serialize pruned");

        let reduction_pct = (1.0 - (pruned_json.len() as f64 / raw_json.len() as f64)) * 100.0;
        assert!(
            pruned_json.len() * 2 <= raw_json.len(),
            "expected >= 50% JSON byte reduction, got {reduction_pct:.1}% (raw={}B pruned={}B)",
            raw_json.len(),
            pruned_json.len()
        );

        // All interactive controls survived!
        assert!(contains_id(&pruned, "search-box"));
        assert!(contains_id(&pruned, "commit-link"));
        assert!(contains_id(&pruned, "btn-deploy"));

        // Verify Step 3 flattened the 7-level wrapper around search-box so it is a direct child of root!
        let search = pruned
            .children
            .iter()
            .find(|c| c.id.as_deref() == Some("search-box"))
            .expect("search-box hoisted to direct child after wrapper flattening");
        assert_eq!(search.name.as_deref(), Some("Search workspace"));
        assert_eq!(
            search.attributes.get("placeholder").map(String::as_str),
            Some("Search files...")
        );
        assert!(!search.attributes.contains_key("class"));
        assert!(!search.attributes.contains_key("style"));

        // Verify Step 4 merged the 4 duplicate StaticText nodes into 1!
        let toolbar = pruned
            .children
            .iter()
            .find(|c| c.id.as_deref() == Some("main-toolbar"))
            .expect("toolbar");
        let static_texts: Vec<_> = toolbar.children.iter().filter(|c| c.role == "StaticText").collect();
        assert_eq!(static_texts.len(), 1);
        assert_eq!(static_texts[0].name.as_deref(), Some("Build Status: Passing"));
        assert_eq!(static_texts[0].value, None, "redundant value == name dropped");

        // Verify Step 5 truncated long SHA-256 hash, long URL, and base64 data URI!
        let commit = toolbar
            .children
            .iter()
            .find(|c| c.id.as_deref() == Some("commit-link"))
            .expect("commit-link");
        let commit_name = commit.name.as_deref().unwrap();
        assert!(commit_name.contains("9f86d08188..."), "hash truncated: {commit_name}");
        assert!(!commit_name.contains("b0f00a08"), "full hash removed");
        assert_eq!(
            commit.attributes.get("href").map(String::as_str),
            Some("data:image/png;base64,[truncated]")
        );

        // Verify Step 6 dropped redundant description == name and preserved semantic aria-pressed.
        let deploy = toolbar
            .children
            .iter()
            .find(|c| c.id.as_deref() == Some("btn-deploy"))
            .expect("btn-deploy");
        assert_eq!(deploy.description, None);
        assert_eq!(deploy.attributes.get("aria-pressed").map(String::as_str), Some("true"));

        assert!(result.stats.stripped_invisible_or_decorative > 0);
        assert!(result.stats.stripped_empty_containers > 0);
        assert!(result.stats.flattened_wrappers >= 7);
        assert_eq!(result.stats.merged_static_text, 3);
        assert!(result.stats.dropped_attributes > 0);
    }

    #[test]
    fn budget_prioritizes_focused_and_interactive_nodes_under_tight_limits() {
        let mut root = node("window");
        root.id = Some("win".into());
        for i in 0..20 {
            let mut text = node("StaticText");
            text.id = Some(format!("txt-{i}"));
            text.name = Some(format!("Paragraph {i}"));
            root.children.push(text);
        }
        let mut btn = node("button");
        btn.id = Some("important-btn".into());
        btn.name = Some("Confirm".into());
        root.children.push(btn);

        let mut input = node("textbox");
        input.id = Some("focused-input".into());
        input.focused = true;
        input.name = Some("Email".into());
        root.children.push(input);

        let config = AxPruneConfig {
            max_nodes: 4,
            max_depth: 2,
            ..AxPruneConfig::default()
        };
        let pruned = prune_ax_tree(&root, &config).expect("pruned");
        assert!(pruned.node_count() <= 4);
        assert!(contains_id(&pruned, "focused-input"), "focused node must win budget");
        assert!(
            contains_id(&pruned, "important-btn"),
            "interactive node must win budget"
        );
    }

    #[test]
    fn diff_ax_trees_reports_compact_added_removed_and_changed_nodes() {
        let before = AxNode {
            id: Some("win".into()),
            role: "window".into(),
            children: vec![
                AxNode {
                    id: Some("input-1".into()),
                    role: "textbox".into(),
                    name: Some("Query".into()),
                    value: Some("old".into()),
                    focused: false,
                    ..AxNode::default()
                },
                AxNode {
                    id: Some("spinner".into()),
                    role: "StaticText".into(),
                    name: Some("Loading...".into()),
                    ..AxNode::default()
                },
            ],
            ..AxNode::default()
        };

        let after = AxNode {
            id: Some("win".into()),
            role: "window".into(),
            children: vec![
                AxNode {
                    id: Some("input-1".into()),
                    role: "textbox".into(),
                    name: Some("Query".into()),
                    value: Some("new value".into()),
                    focused: true,
                    ..AxNode::default()
                },
                AxNode {
                    id: Some("toast-ok".into()),
                    role: "alert".into(),
                    name: Some("Saved!".into()),
                    ..AxNode::default()
                },
            ],
            ..AxNode::default()
        };

        let diff = diff_ax_trees(&before, &after);
        assert!(!diff.is_empty());
        assert_eq!(diff.added.len(), 1);
        assert_eq!(diff.added[0].key, "id:toast-ok");
        assert_eq!(diff.removed.len(), 1);
        assert_eq!(diff.removed[0].key, "id:spinner");
        assert_eq!(diff.changed.len(), 1);
        assert_eq!(diff.changed[0].key, "id:input-1");
        assert_eq!(
            diff.changed[0].value,
            Some((Some("old".into()), Some("new value".into())))
        );
        assert_eq!(diff.changed[0].focused, Some((false, true)));

        // Identical trees yield an empty diff.
        assert!(diff_ax_trees(&after, &after).is_empty());
    }
}
