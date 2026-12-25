//! Pure Sans-I/O stateful streaming multi-dialect tool-call normalizer FST.
//!
//! No I/O, no clocks, no filesystem, no async, and no `unsafe`.
//!
//! Both streaming ([`StreamNormalizer`]) and batch ([`normalize_message`])
//! execute the exact same finite-state transducer, guaranteeing stream/batch
//! parity and strict byte-level span conservation.

#![forbid(unsafe_code)]

pub mod dialects;
pub mod fst;
pub mod schema_repair;

use serde::{Deserialize, Serialize};

pub use dialects::{DialectKind, THINK_TAG_PAIRS};
pub use fst::{
    ChannelState, CommittedSpan, HoldMode, NormalizedToolCall, NormalizerConfig, SpanFate,
    StreamEvent, StreamNormalizer, DEFAULT_MAX_BUFFER_BYTES,
};
pub use schema_repair::{
    coerce_tagged_args, conforms, has_unclosed_json, is_missing_required, maybe_unstringify_json,
    parse_json_args_body, repair_and_parse_json, schema_repair_args, ToolDef,
};

/// Batch normalization output assembled from [`StreamNormalizer`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NormalizedMessage {
    /// User-visible prose content (or `None` when empty).
    pub content: Option<String>,
    /// Extracted reasoning content from `<think>` / `<thought>` blocks (or `None`).
    pub reasoning: Option<String>,
    /// Normalized tool calls in emission order.
    pub tool_calls: Vec<NormalizedToolCall>,
    /// Total bytes dropped as markup or quarantined truncated calls.
    pub dropped_bytes: usize,
}

/// Normalize a complete message using the exact same FST as [`StreamNormalizer`]
/// (`ingest_chunk` + `finish(None)`), guaranteeing stream/batch parity.
pub fn normalize_message(content: &str, config: &NormalizerConfig) -> NormalizedMessage {
    normalize_message_with_finish(content, config, None)
}

/// Batch normalize with an explicit provider `finish_reason` (e.g. `Some("length")`).
pub fn normalize_message_with_finish(
    content: &str,
    config: &NormalizerConfig,
    finish_reason: Option<&str>,
) -> NormalizedMessage {
    let mut normalizer = StreamNormalizer::new(config.clone());
    let mut events = normalizer.ingest_chunk(content);
    events.extend(normalizer.finish(finish_reason));
    assemble_events(&events)
}

/// Fold a sequence of [`StreamEvent`]s into a [`NormalizedMessage`].
pub fn assemble_events(events: &[StreamEvent]) -> NormalizedMessage {
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut tool_calls = Vec::new();
    let mut dropped_bytes = 0usize;

    for ev in events {
        match ev {
            StreamEvent::Text(s) => text.push_str(s),
            StreamEvent::Reasoning(s) => reasoning.push_str(s),
            StreamEvent::ToolCallComplete(tc) => tool_calls.push(tc.clone()),
            StreamEvent::Dropped { len } => dropped_bytes += *len,
            StreamEvent::ToolCallStart { .. } | StreamEvent::ToolCallDelta { .. } => {}
        }
    }

    NormalizedMessage {
        content: if text.is_empty() { None } else { Some(text) },
        reasoning: if reasoning.is_empty() {
            None
        } else {
            Some(reasoning)
        },
        tool_calls,
        dropped_bytes,
    }
}
