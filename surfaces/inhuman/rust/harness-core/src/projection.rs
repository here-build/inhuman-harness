//! Pure declarative round-fact projection (`update_metadata`, `context_need`)
//! and compaction threshold / zone / deficit calculations.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const UPDATE_METADATA_TOOL_NAME: &str = "update_metadata";
pub const CONTEXT_NEED_TOOL_NAME: &str = "context_need";

pub const SESSION_TITLE_MAX_CHARS: usize = 80;
pub const SESSION_DESCRIPTION_MAX_CHARS: usize = 400;
pub const CONTEXT_NEED_FOCUS_MAX_CHARS: usize = 400;
pub const CONTEXT_NEED_PRESERVE_MAX: u32 = 10_000;
pub const CONTEXT_NEED_TOKENS_MAX: u64 = 100_000_000;

pub const DEFAULT_COMPACT_KEEP_TURNS_MID_TURN: u32 = 1;
pub const DEFAULT_COMPACT_KEEP_TURNS_EXPLICIT: u32 = 2;

const CONTENT_FILTER_FINISH_REASON: &str = "content_filter";

fn clamp_chars(text: &str, max_chars: usize) -> String {
    let mut out = String::with_capacity(text.len().min(max_chars.saturating_mul(4)));
    for ch in text.chars().take(max_chars) {
        out.push(ch);
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnMetadata {
    pub title: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct ContextNeedPreserve {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_turns: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rounds: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct ContextNeed {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_remaining_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve: Option<ContextNeedPreserve>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub current_phase_settled: bool,
}

impl ContextNeed {
    fn normalized(self) -> Option<Self> {
        let min_remaining_tokens = self
            .min_remaining_tokens
            .map(|n| n.min(CONTEXT_NEED_TOKENS_MAX));
        if min_remaining_tokens.is_none() && !self.current_phase_settled {
            return None;
        }
        let preserve = self.preserve.and_then(|p| {
            let user_turns = p.user_turns.map(|n| n.min(CONTEXT_NEED_PRESERVE_MAX));
            let rounds = p.rounds.map(|n| n.min(CONTEXT_NEED_PRESERVE_MAX));
            if user_turns.is_none() && rounds.is_none() {
                None
            } else {
                Some(ContextNeedPreserve { user_turns, rounds })
            }
        });
        let focus = self.focus.and_then(|raw| {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(clamp_chars(trimmed, CONTEXT_NEED_FOCUS_MAX_CHARS))
            }
        });
        Some(Self {
            min_remaining_tokens,
            preserve,
            focus,
            current_phase_settled: self.current_phase_settled,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundFacts {
    pub metadata: Option<TurnMetadata>,
    pub context_need: Option<ContextNeed>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseCallFact {
    pub name: String,
    pub args_json: String,
    #[serde(default)]
    pub drop_reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum DeclaredFact {
    MetadataUpdated { title: String, description: String },
    ContextNeed { need: ContextNeed },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRoundFactsInput {
    #[serde(default)]
    pub completion_failed: bool,
    #[serde(default)]
    pub finish_reason: String,
    #[serde(default)]
    pub response_calls: Vec<ResponseCallFact>,
    #[serde(default)]
    pub declared_facts: Vec<DeclaredFact>,
    #[serde(default)]
    pub prior: RoundFacts,
}

fn parse_args_object(args_json: &str) -> Option<serde_json::Map<String, Value>> {
    let raw = if args_json.is_empty() { "{}" } else { args_json };
    match serde_json::from_str::<Value>(raw).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

fn parse_bounded_u32(val: Option<&Value>, max: u32) -> Result<Option<u32>, ()> {
    let Some(val) = val else {
        return Ok(None);
    };
    let n = val.as_u64().ok_or(())?;
    let capped = n.min(u64::from(max));
    Ok(Some(u32::try_from(capped).map_err(|_| ())?))
}

fn parse_bounded_u64(val: Option<&Value>, max: u64) -> Result<Option<u64>, ()> {
    let Some(val) = val else {
        return Ok(None);
    };
    Ok(Some(val.as_u64().ok_or(())?.min(max)))
}

fn normalize_title(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    clamp_chars(&collapsed, SESSION_TITLE_MAX_CHARS)
}

/// Parse `update_metadata` tool arguments. Returns `None` on invalid JSON,
/// non-object payloads, or missing/blank `current_turn_title`.
pub fn parse_update_metadata_args(args_json: &str) -> Option<TurnMetadata> {
    let map = parse_args_object(args_json)?;
    let title_raw = map.get("current_turn_title")?.as_str()?;
    let title = normalize_title(title_raw);
    if title.is_empty() {
        return None;
    }
    let description = map
        .get("current_turn_description")
        .and_then(Value::as_str)
        .map(|s| clamp_chars(s.trim(), SESSION_DESCRIPTION_MAX_CHARS))
        .unwrap_or_default();
    Some(TurnMetadata { title, description })
}

/// Parse `context_need` tool arguments matching `contextNeedAdmitSchema`.
pub fn parse_context_need_args(args_json: &str) -> Option<ContextNeed> {
    let map = parse_args_object(args_json)?;
    let min_remaining_tokens =
        parse_bounded_u64(map.get("min_remaining_tokens"), CONTEXT_NEED_TOKENS_MAX).ok()?;
    let current_phase_settled = match map.get("current_phase_settled") {
        None => false,
        Some(Value::Bool(true)) => true,
        Some(_) => return None,
    };
    let preserve = match map.get("preserve") {
        None => None,
        Some(Value::Object(pmap)) => {
            let user_turns =
                parse_bounded_u32(pmap.get("user_turns"), CONTEXT_NEED_PRESERVE_MAX).ok()?;
            let rounds = parse_bounded_u32(pmap.get("rounds"), CONTEXT_NEED_PRESERVE_MAX).ok()?;
            if user_turns.is_none() && rounds.is_none() {
                None
            } else {
                Some(ContextNeedPreserve { user_turns, rounds })
            }
        }
        Some(_) => return None,
    };
    let focus = match map.get("focus") {
        None => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(clamp_chars(trimmed, CONTEXT_NEED_FOCUS_MAX_CHARS))
            }
        }
        Some(_) => return None,
    };
    ContextNeed {
        min_remaining_tokens,
        preserve,
        focus,
        current_phase_settled,
    }
    .normalized()
}

fn validate_metadata_fact(title: &str, description: &str) -> Option<TurnMetadata> {
    let title = normalize_title(title);
    if title.is_empty() {
        return None;
    }
    Some(TurnMetadata {
        title,
        description: clamp_chars(description.trim(), SESSION_DESCRIPTION_MAX_CHARS),
    })
}

/// Project declarative round facts (`update_metadata`, `context_need`) from a
/// completion's response calls and `ProgrammaticJob.declaredFacts`, falling back
/// to `input.prior` (`failedKeeps`) whenever args are missing or invalid.
///
/// Failed completions, `content_filter` finishes, and calls with a non-empty
/// `drop_reason` are skipped entirely.
pub fn project_round_facts(input: &ProjectRoundFactsInput) -> RoundFacts {
    if input.completion_failed || input.finish_reason == CONTENT_FILTER_FINISH_REASON {
        return input.prior.clone();
    }

    let mut metadata: Option<TurnMetadata> = None;
    let mut context_need: Option<ContextNeed> = None;

    for fact in input.declared_facts.iter().rev() {
        match fact {
            DeclaredFact::MetadataUpdated { title, description } if metadata.is_none() => {
                metadata = validate_metadata_fact(title, description);
            }
            DeclaredFact::ContextNeed { need } if context_need.is_none() => {
                context_need = need.clone().normalized();
            }
            _ => {}
        }
        if metadata.is_some() && context_need.is_some() {
            break;
        }
    }

    if metadata.is_none() || context_need.is_none() {
        for call in input.response_calls.iter().rev() {
            if !call.drop_reason.is_empty() {
                continue;
            }
            if metadata.is_none() && call.name == UPDATE_METADATA_TOOL_NAME {
                metadata = parse_update_metadata_args(&call.args_json);
            } else if context_need.is_none() && call.name == CONTEXT_NEED_TOOL_NAME {
                context_need = parse_context_need_args(&call.args_json);
            }
            if metadata.is_some() && context_need.is_some() {
                break;
            }
        }
    }

    RoundFacts {
        metadata: metadata.or_else(|| input.prior.metadata.clone()),
        context_need: context_need.or_else(|| input.prior.context_need.clone()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepFloors {
    pub user_turns: u32,
    pub rounds: u32,
}

/// Half-open round index boundaries dividing a transcript eat into
/// `prefix = 0..prefix_end`, `squeeze = prefix_end..squeeze_end`,
/// `keep = squeeze_end..total_rounds`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactZones {
    pub prefix_end: usize,
    pub squeeze_end: usize,
    pub total_rounds: usize,
}

impl CompactZones {
    pub fn prefix_len(self) -> usize {
        self.prefix_end
    }

    pub fn squeeze_len(self) -> usize {
        self.squeeze_end.saturating_sub(self.prefix_end)
    }

    pub fn keep_len(self) -> usize {
        self.total_rounds.saturating_sub(self.squeeze_end)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CompactRejectReason {
    Empty,
    AlreadyCompacted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TailCompactCandidate {
    Overflow,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AmbientCompact {
    pub focus: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactInput {
    pub used_tokens: u64,
    pub limit_tokens: u64,
    #[serde(default)]
    pub soft_ratio: Option<f64>,
    #[serde(default)]
    pub hard_ratio: Option<f64>,
    #[serde(default)]
    pub explicit_user_request: bool,
    #[serde(default)]
    pub config_floor: u32,
    #[serde(default)]
    pub kv_keep_turns: u32,
    #[serde(default)]
    pub context_need: Option<ContextNeed>,
    /// One entry per round, oldest first: `true` if that round carries user prompt,
    /// attachments, or visuals.
    #[serde(default)]
    pub round_has_user_input: Vec<bool>,
    #[serde(default)]
    pub reject_reason: Option<CompactRejectReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactDecision {
    pub floors: KeepFloors,
    pub zones: CompactZones,
    pub soft_due: bool,
    pub hard_due: bool,
    pub need_deficit: bool,
    pub tail_candidate: Option<TailCompactCandidate>,
    pub ambient_decision: Option<AmbientCompact>,
}

pub fn compact_due(used_tokens: u64, limit_tokens: u64, ratio: Option<f64>) -> bool {
    let Some(ratio) = ratio else {
        return false;
    };
    if !ratio.is_finite() || ratio <= 0.0 || used_tokens == 0 || limit_tokens == 0 {
        return false;
    }
    #[allow(clippy::cast_precision_loss)]
    let occupancy = (used_tokens as f64) / (limit_tokens as f64);
    occupancy >= ratio
}

/// Unknown occupancy (`used_tokens == 0` or `limit_tokens == 0`) is never a deficit.
pub fn need_deficit(used_tokens: u64, limit_tokens: u64, need: Option<&ContextNeed>) -> bool {
    let Some(min_remaining) = need.and_then(|n| n.min_remaining_tokens) else {
        return false;
    };
    if used_tokens == 0 || limit_tokens == 0 {
        return false;
    }
    let want = min_remaining.min(limit_tokens);
    limit_tokens.saturating_sub(used_tokens) < want
}

pub fn need_feasible(limit_tokens: u64, need: Option<&ContextNeed>, keep_tokens: u64) -> bool {
    let Some(min_remaining) = need.and_then(|n| n.min_remaining_tokens) else {
        return true;
    };
    if limit_tokens == 0 {
        return false;
    }
    let runway = min_remaining.min(limit_tokens);
    keep_tokens.saturating_add(runway) <= limit_tokens
}

pub fn keep_floors(
    need: Option<&ContextNeed>,
    kv_keep_turns: u32,
    explicit_user_request: bool,
    config_floor: u32,
) -> KeepFloors {
    let highest = kv_keep_turns.max(config_floor);
    let floor = if highest > 0 {
        highest
    } else if explicit_user_request {
        DEFAULT_COMPACT_KEEP_TURNS_EXPLICIT
    } else {
        DEFAULT_COMPACT_KEEP_TURNS_MID_TURN
    };
    let preserve = need.and_then(|n| n.preserve.as_ref());
    KeepFloors {
        user_turns: floor.max(preserve.and_then(|p| p.user_turns).unwrap_or(0)),
        rounds: floor.max(preserve.and_then(|p| p.rounds).unwrap_or(0)),
    }
}

/// Split rounds into `(prefix, squeeze, keep)` matching `sliceCompactEat` and
/// `sliceCompactZones` in `packages-runtime/turn/src/context/transcript.ts`.
pub fn slice_compact_zones(round_has_user_input: &[bool], floors: KeepFloors) -> CompactZones {
    let total = round_has_user_input.len();
    if total == 0 {
        return CompactZones {
            prefix_end: 0,
            squeeze_end: 0,
            total_rounds: 0,
        };
    }

    let mut keep_rounds = usize::try_from(floors.rounds).unwrap_or(usize::MAX);
    let user_turns = usize::try_from(floors.user_turns).unwrap_or(usize::MAX);
    if keep_rounds > 0 || user_turns > 0 {
        keep_rounds = keep_rounds.max(1);
    }

    let mut keep_from = total;
    if keep_rounds > 0 {
        keep_from = keep_from.min(total.saturating_sub(keep_rounds));
    }
    if user_turns > 0 {
        let mut counted = 0usize;
        let mut idx = total;
        for (i, &has_input) in round_has_user_input.iter().enumerate().rev() {
            if has_input {
                counted += 1;
            }
            idx = i;
            if counted >= user_turns {
                break;
            }
        }
        if counted > 0 {
            keep_from = keep_from.min(idx);
        }
    }
    // Preserve floors are a preference, not a right to keep everything when >= 2 rounds exist.
    if total >= 2 && keep_from < 1 {
        keep_from = 1;
    }

    let slice_prefix_len = keep_from.min(total);
    let mut squeeze_count = usize::try_from(floors.rounds)
        .unwrap_or(usize::MAX)
        .min(slice_prefix_len);
    if total >= 2 && slice_prefix_len.saturating_sub(squeeze_count) < 1 {
        squeeze_count = slice_prefix_len.saturating_sub(1);
    }
    let prefix_end = slice_prefix_len.saturating_sub(squeeze_count);
    CompactZones {
        prefix_end,
        squeeze_end: slice_prefix_len,
        total_rounds: total,
    }
}

/// Evaluate compaction thresholds, zone slicing, tail overflow candidate, and
/// ambient `context_need` compaction decision.
pub fn evaluate_compact(input: &CompactInput) -> CompactDecision {
    let floors = keep_floors(
        input.context_need.as_ref(),
        input.kv_keep_turns,
        input.explicit_user_request,
        input.config_floor,
    );
    let zones = slice_compact_zones(&input.round_has_user_input, floors);
    let soft_due = compact_due(input.used_tokens, input.limit_tokens, input.soft_ratio);
    let hard_due = compact_due(input.used_tokens, input.limit_tokens, input.hard_ratio);
    let deficit = need_deficit(input.used_tokens, input.limit_tokens, input.context_need.as_ref());

    // Keep-all (`prefix` empty while `keep` non-empty) vetoes hard overflow.
    let eat_prefix_len = zones.squeeze_end;
    let keep_len = zones.keep_len();
    let keep_all = eat_prefix_len == 0 && keep_len > 0;
    let tail_candidate = if !keep_all && hard_due {
        Some(TailCompactCandidate::Overflow)
    } else {
        None
    };

    let ambient_decision = if eat_prefix_len == 0 || input.reject_reason.is_some() {
        None
    } else if let Some(need) = &input.context_need {
        let named = deficit || need.preserve.is_some() || need.current_phase_settled;
        if named {
            Some(AmbientCompact {
                focus: need.focus.clone().unwrap_or_default(),
            })
        } else {
            None
        }
    } else {
        None
    };

    CompactDecision {
        floors,
        zones,
        soft_due,
        hard_due,
        need_deficit: deficit,
        tail_candidate,
        ambient_decision,
    }
}
