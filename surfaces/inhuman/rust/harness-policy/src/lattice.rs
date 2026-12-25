//! Monotone policy disposition lattice and evaluation types.
//!
//! Dispositions form a total order (`Approve < Ask < SoftDeny < HardBlock`)
//! with `join` as the least upper bound (`max`). Joining any additional rule
//! or finding can only tighten a verdict, never weaken it.

use serde::{Deserialize, Serialize};

/// Monotone policy disposition lattice ordered from least to most restrictive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Disposition {
    Approve,
    Ask,
    SoftDeny,
    HardBlock,
}

impl Disposition {
    /// Monotone join (least upper bound) on the disposition lattice.
    #[inline]
    pub const fn join(self, other: Self) -> Self {
        match (self, other) {
            (Self::HardBlock, _) | (_, Self::HardBlock) => Self::HardBlock,
            (Self::SoftDeny, _) | (_, Self::SoftDeny) => Self::SoftDeny,
            (Self::Ask, _) | (_, Self::Ask) => Self::Ask,
            (Self::Approve, Self::Approve) => Self::Approve,
        }
    }

    /// Joins an iterator of dispositions, returning `Approve` (bottom) when empty.
    pub fn join_all(iter: impl IntoIterator<Item = Self>) -> Self {
        iter.into_iter().fold(Self::Approve, Self::join)
    }

    /// Returns `true` if this disposition is an unliftable hard block.
    #[inline]
    pub const fn is_hard_block(self) -> bool {
        matches!(self, Self::HardBlock)
    }
}

/// Severity classification of a policy rule finding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleSeverity {
    Info,
    Ask,
    Coarse,
    HardBlock,
}

impl RuleSeverity {
    /// Maps a finding severity onto the monotone disposition lattice.
    #[inline]
    pub const fn disposition(self) -> Disposition {
        match self {
            Self::Info => Disposition::Approve,
            Self::Ask => Disposition::Ask,
            Self::Coarse => Disposition::SoftDeny,
            Self::HardBlock => Disposition::HardBlock,
        }
    }
}

/// A single concrete policy rule match with human- and model-facing context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Finding {
    pub rule_id: String,
    pub severity: RuleSeverity,
    pub title: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
}

impl Finding {
    pub fn new(
        rule_id: impl Into<String>,
        severity: RuleSeverity,
        title: impl Into<String>,
        description: impl Into<String>,
    ) -> Self {
        Self {
            rule_id: rule_id.into(),
            severity,
            title: title.into(),
            description: description.into(),
            matched: None,
            remediation: None,
        }
    }

    pub fn with_matched(mut self, matched: impl Into<String>) -> Self {
        self.matched = Some(matched.into());
        self
    }

    pub fn with_remediation(mut self, remediation: impl Into<String>) -> Self {
        self.remediation = Some(remediation.into());
        self
    }
}

/// Aggregated policy evaluation: the joined disposition and all contributing findings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PolicyEvaluation {
    pub disposition: Disposition,
    pub findings: Vec<Finding>,
}

impl PolicyEvaluation {
    pub const fn approve() -> Self {
        Self {
            disposition: Disposition::Approve,
            findings: Vec::new(),
        }
    }

    pub fn from_findings(findings: Vec<Finding>) -> Self {
        let disposition = Disposition::join_all(findings.iter().map(|f| f.severity.disposition()));
        Self {
            disposition,
            findings,
        }
    }

    /// Monotone join of two evaluations: takes the stricter disposition and concatenates findings.
    pub fn join(mut self, mut other: Self) -> Self {
        self.disposition = self.disposition.join(other.disposition);
        self.findings.append(&mut other.findings);
        self
    }

    /// Returns `true` if any finding has the given `rule_id`.
    pub fn has_rule(&self, rule_id: &str) -> bool {
        self.findings.iter().any(|f| f.rule_id == rule_id)
    }
}
