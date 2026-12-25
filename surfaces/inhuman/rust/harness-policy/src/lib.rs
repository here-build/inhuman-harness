//! Pure Sans-I/O MIT-licensed shell disassembler, attack-shape detector, and path policy floor.
//!
//! Native Rust replacement for AGPL-3.0 `tirith` + unified shell wrapper disassembler
//! and monotone policy disposition lattice. Zero `unsafe`, zero I/O, zero external
//! process spawning.

#![forbid(unsafe_code)]

pub mod attack_rules;
pub mod lattice;
pub mod path_policy;
pub mod shell_ast;
pub mod wrapper;

use serde::{Deserialize, Serialize};

pub use lattice::{Disposition, Finding, PolicyEvaluation, RuleSeverity};
pub use path_policy::{check_path_access, explain_path_access};
pub use shell_ast::{is_read_only_shell_command, parse_shell, split_tirith_units, ShellExpr};
pub use wrapper::{peel_leading_cd, peel_wrapper, WrapperPeel, MAX_WRAPPER_DEPTH};

/// Complete static policy analysis of a shell command string.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShellAnalysis {
    pub evaluation: PolicyEvaluation,
    pub is_read_only: bool,
    pub peeled_units: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parse_error: Option<String>,
}

impl ShellAnalysis {
    /// Serializes this analysis to JSON for host/WASM FFI boundaries.
    pub fn to_json(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }
}

/// Analyzes a shell command string through the POSIX parser, safe tail-filter peeler,
/// wrapper disassembler, and all 31 native attack-shape rules.
pub fn analyze_shell_command(cmd: &str) -> ShellAnalysis {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return ShellAnalysis {
            evaluation: PolicyEvaluation::approve(),
            is_read_only: true,
            peeled_units: Vec::new(),
            parse_error: None,
        };
    }

    match parse_shell(trimmed) {
        Ok(ast) => {
            let evaluation = attack_rules::evaluate_attack_rules(&ast, trimmed);
            let is_read_only = evaluation.disposition == Disposition::Approve
                && is_read_only_shell_command(trimmed);
            let peeled_units = split_tirith_units(trimmed);
            ShellAnalysis {
                evaluation,
                is_read_only,
                peeled_units,
                parse_error: None,
            }
        }
        Err(err) => {
            let mut eval = PolicyEvaluation::from_findings(vec![Finding::new(
                "analysis_incomplete",
                RuleSeverity::Ask,
                "Shell script could not be parsed",
                "Policy safeguards could not parse this shell script; simplify or split it.",
            )
            .with_matched(trimmed)]);
            // Even on parse failure, run raw-level checks so obvious attacks never downgrade.
            let raw_only = attack_rules::evaluate_attack_rules(&ShellExpr::List(Vec::new()), trimmed);
            eval = eval.join(raw_only);
            ShellAnalysis {
                evaluation: eval,
                is_read_only: false,
                peeled_units: vec![trimmed.to_string()],
                parse_error: Some(err.to_string()),
            }
        }
    }
}
