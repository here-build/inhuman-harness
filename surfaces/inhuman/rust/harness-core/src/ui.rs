//! Closed semantic UI slot AST and plugin trust-boundary validator.
//!
//! Contains strictly 10 [`UiNode`] variants with no HTML, CSS, or ANSI escape
//! hatch, and restricts [`UiActionTarget`] to plugin invocations or approval
//! decisions.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

pub const MAX_UI_NODE_VARIANTS: usize = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotId {
    StatuslineLeft,
    StatuslineRight,
    SessionHeader,
    TurnProgress,
    ComposerCover,
    ApprovalCard,
    SidebarPanel,
    TranscriptInline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UiTone {
    Neutral,
    Info,
    Success,
    Warning,
    Danger,
    Muted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UiStatus {
    Pending,
    Active,
    Limbo,
    Completed,
    Dropped,
    Blocked,
    Exhausted,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StackDirection {
    Vertical,
    Horizontal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UiGap {
    None,
    Tight,
    Normal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowSession,
    AllowAlways,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UiActionTarget {
    PluginInvoke {
        plugin: String,
        action: String,
        #[serde(default)]
        args_json: String,
    },
    ApprovalDecide {
        approval_id: String,
        decision: ApprovalDecision,
    },
}

/// Closed 10-variant semantic UI AST shared across TUI (`qd`) and Web.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UiNode {
    Empty,
    Text {
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<UiTone>,
    },
    Badge {
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<UiTone>,
    },
    StatusItem {
        label: String,
        status: UiStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    KeyValue {
        key: String,
        value: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<UiTone>,
    },
    Progress {
        label: String,
        current: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        total: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<UiStatus>,
    },
    List {
        items: Vec<UiNode>,
        #[serde(default)]
        ordered: bool,
    },
    Diff {
        before: String,
        after: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
    Action {
        label: String,
        target: UiActionTarget,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<UiTone>,
        #[serde(default)]
        disabled: bool,
    },
    Stack {
        direction: StackDirection,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        gap: Option<UiGap>,
        children: Vec<UiNode>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSlotPayload {
    pub slot: SlotId,
    pub node: UiNode,
    pub max_depth: usize,
    pub max_nodes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum UiValidationError {
    MaxDepthExceeded { depth: usize, max_depth: usize },
    MaxNodesExceeded { nodes: usize, max_nodes: usize },
    EmptyActionField { field: String },
    InvalidActionArgsJson { detail: String },
}

impl fmt::Display for UiValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MaxDepthExceeded { depth, max_depth } => {
                write!(f, "UI node depth {depth} exceeds max_depth {max_depth}")
            }
            Self::MaxNodesExceeded { nodes, max_nodes } => {
                write!(f, "UI node count {nodes} exceeds max_nodes {max_nodes}")
            }
            Self::EmptyActionField { field } => {
                write!(f, "UI action target field '{field}' must not be blank")
            }
            Self::InvalidActionArgsJson { detail } => {
                write!(f, "UI action args_json is invalid JSON: {detail}")
            }
        }
    }
}

impl std::error::Error for UiValidationError {}

/// Validate structural bounds and action targets of a [`UiNode`] at the plugin
/// trust boundary using an explicit stack (no recursion).
///
/// Depth is 1-based at the root: a single leaf node has depth `1` and count `1`.
pub fn validate_ui_node(
    node: &UiNode,
    max_depth: usize,
    max_nodes: usize,
) -> Result<(), UiValidationError> {
    let mut stack: Vec<(&UiNode, usize)> = vec![(node, 1)];
    let mut count: usize = 0;

    while let Some((current, depth)) = stack.pop() {
        if depth > max_depth {
            return Err(UiValidationError::MaxDepthExceeded { depth, max_depth });
        }
        count = count.saturating_add(1);
        if count > max_nodes {
            return Err(UiValidationError::MaxNodesExceeded {
                nodes: count,
                max_nodes,
            });
        }

        match current {
            UiNode::Empty
            | UiNode::Text { .. }
            | UiNode::Badge { .. }
            | UiNode::StatusItem { .. }
            | UiNode::KeyValue { .. }
            | UiNode::Progress { .. }
            | UiNode::Diff { .. } => {}
            UiNode::Action { target, .. } => validate_action_target(target)?,
            UiNode::List { items, .. } => {
                for item in items.iter().rev() {
                    stack.push((item, depth.saturating_add(1)));
                }
            }
            UiNode::Stack { children, .. } => {
                for child in children.iter().rev() {
                    stack.push((child, depth.saturating_add(1)));
                }
            }
        }
    }

    Ok(())
}

fn validate_action_target(target: &UiActionTarget) -> Result<(), UiValidationError> {
    match target {
        UiActionTarget::PluginInvoke {
            plugin,
            action,
            args_json,
        } => {
            if plugin.trim().is_empty() {
                return Err(UiValidationError::EmptyActionField {
                    field: "plugin".to_owned(),
                });
            }
            if action.trim().is_empty() {
                return Err(UiValidationError::EmptyActionField {
                    field: "action".to_owned(),
                });
            }
            if !args_json.is_empty() {
                serde_json::from_str::<Value>(args_json).map_err(|err| {
                    UiValidationError::InvalidActionArgsJson {
                        detail: err.to_string(),
                    }
                })?;
            }
            Ok(())
        }
        UiActionTarget::ApprovalDecide { approval_id, .. } => {
            if approval_id.trim().is_empty() {
                return Err(UiValidationError::EmptyActionField {
                    field: "approval_id".to_owned(),
                });
            }
            Ok(())
        }
    }
}

pub fn validate_ui_slot(payload: &UiSlotPayload) -> Result<(), UiValidationError> {
    validate_ui_node(&payload.node, payload.max_depth, payload.max_nodes)
}
