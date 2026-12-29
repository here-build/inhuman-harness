//! Algebraic Finite-State Transducer (FST) for streaming multi-dialect
//! tool-call normalization with strict byte-level span conservation.
//!
//! Every ingested UTF-8 byte in `0..buf.len()` resolves to exactly one
//! [`SpanFate`] (`PaintedText`, `ReasoningText`, `ToolCall`, or
//! `DroppedMarkup`) with non-overlapping, contiguous `Range<usize>` spans.

use std::ops::Range;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::dialects::{
    detect_streaming_name, find_call_close, find_close_tag, is_fence_close_line, match_close_tag,
    match_think_open, match_tool_open, mint_stable_id, parse_tool_body, resolve_tool_name,
    DialectKind, OpenFamily, ParsedRawCall, TagMatch,
};
use crate::schema_repair::{
    coerce_tagged_args, is_missing_required, parse_json_args_body, schema_repair_args, ToolDef,
};

/// Default capture-phase hold cap (256 KiB).
pub const DEFAULT_MAX_BUFFER_BYTES: usize = 256 * 1024;

/// Configuration for [`StreamNormalizer`] and [`crate::normalize_message`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NormalizerConfig {
    /// Force a specific dialect, or `None` for automatic multi-dialect detection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dialect: Option<DialectKind>,
    /// Optional tool catalog enabling name resolution, schema repair, and
    /// unknown-tool gating.
    #[serde(default)]
    pub tools: Vec<ToolDef>,
    /// When `true` and `tools` is non-empty, drop recovered calls whose resolved
    /// name is not in `tools`. Defaults to `true`.
    #[serde(default = "default_true")]
    pub require_known_tool: bool,
    /// When `true`, extract tool calls found inside `<think>...</think>` blocks.
    /// Defaults to `false` (tool markup inside closed think blocks stays reasoning).
    #[serde(default)]
    pub tools_in_thinking: bool,
    /// Maximum bytes held inside an open tool call before aborting the capture.
    #[serde(default = "default_max_buffer_bytes")]
    pub max_buffer_bytes: usize,
}

fn default_true() -> bool {
    true
}

fn default_max_buffer_bytes() -> usize {
    DEFAULT_MAX_BUFFER_BYTES
}

impl Default for NormalizerConfig {
    fn default() -> Self {
        Self {
            dialect: None,
            tools: Vec::new(),
            require_known_tool: true,
            tools_in_thinking: false,
            max_buffer_bytes: DEFAULT_MAX_BUFFER_BYTES,
        }
    }
}

/// Canonical normalized tool call emitted upon call completion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NormalizedToolCall {
    pub id: String,
    pub name: String,
    /// Authoritative JSON object string after dialect parsing and schema repair.
    pub arguments: String,
    pub dialect: DialectKind,
}

/// Active output channel of the FST.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelState {
    Ground,
    InsideThink { close_tag: &'static str },
    InsideCodeFence { marker: u8, len: usize },
}

/// Speculative lookahead / tool-capture state of the FST.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HoldMode {
    Ground,
    MaybeOpen { start: usize },
    InsideCall { start: usize, dialect: DialectKind },
}

/// Terminal fate of every ingested byte span in the conservation ledger.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SpanFate {
    PaintedText,
    ReasoningText,
    ToolCall,
    DroppedMarkup,
}

/// A committed, non-overlapping byte range and its resolved fate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommittedSpan {
    pub range: Range<usize>,
    pub fate: SpanFate,
}

/// Events emitted by [`StreamNormalizer::ingest_chunk`] and [`StreamNormalizer::finish`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum StreamEvent {
    Text(String),
    Reasoning(String),
    ToolCallStart { id: String, name: String },
    ToolCallDelta { id: String, args_delta: String },
    ToolCallComplete(NormalizedToolCall),
    Dropped { len: usize },
}

/// Contiguous, non-overlapping span conservation ledger.
///
/// Full `Vec<CommittedSpan>` history is recorded only under `test` or the
/// `span-ledger` feature (enabled automatically via `[dev-dependencies]`), so
/// production release builds pay zero heap allocations per transition.
#[derive(Debug, Default)]
struct SpanLedger {
    #[cfg(any(test, feature = "span-ledger"))]
    spans: Vec<CommittedSpan>,
    #[cfg(any(test, feature = "span-ledger", debug_assertions))]
    committed_end: usize,
}

impl SpanLedger {
    #[inline]
    fn commit(&mut self, range: Range<usize>, fate: SpanFate) {
        #[cfg(not(any(test, feature = "span-ledger")))]
        let _ = fate;

        if range.start == range.end {
            return;
        }
        #[cfg(any(test, feature = "span-ledger", debug_assertions))]
        {
            debug_assert!(
                range.start < range.end,
                "inverted span range: {}..{}",
                range.start,
                range.end
            );
            debug_assert_eq!(
                range.start, self.committed_end,
                "span conservation violation: expected start {}, got {}",
                self.committed_end, range.start
            );
        }
        #[cfg(any(test, feature = "span-ledger"))]
        {
            if let Some(last) = self.spans.last_mut() {
                if last.range.end == range.start && last.fate == fate {
                    last.range.end = range.end;
                    self.committed_end = range.end;
                    return;
                }
            }
            self.committed_end = range.end;
            self.spans.push(CommittedSpan { range, fate });
        }
        #[cfg(all(not(any(test, feature = "span-ledger")), debug_assertions))]
        {
            self.committed_end = range.end;
        }
    }

    #[cfg(any(test, feature = "span-ledger"))]
    fn verify(&self, total_bytes: usize) -> Result<(), String> {
        let mut expected = 0usize;
        for span in &self.spans {
            if span.range.start != expected {
                return Err(format!(
                    "gap or overlap: expected start {}, got {}..{} ({:?})",
                    expected, span.range.start, span.range.end, span.fate
                ));
            }
            if span.range.start >= span.range.end {
                return Err(format!(
                    "empty or inverted span: {}..{} ({:?})",
                    span.range.start, span.range.end, span.fate
                ));
            }
            expected = span.range.end;
        }
        if expected != total_bytes {
            return Err(format!(
                "uncommitted tail: committed {}, total ingested {}",
                expected, total_bytes
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Default)]
struct ActiveCall {
    open_len: usize,
    open_family: Option<OpenFamily>,
    started: bool,
    provisional_id: String,
    delta_emitted_len: usize,
}

impl ActiveCall {
    fn reset(&mut self) {
        self.open_len = 0;
        self.open_family = None;
        self.started = false;
        self.provisional_id.clear();
        self.delta_emitted_len = 0;
    }
}

/// Stateful streaming multi-dialect tool-call normalizer FST.
pub struct StreamNormalizer {
    config: NormalizerConfig,
    /// Single append-only UTF-8 byte buffer of all ingested input.
    buf: Vec<u8>,
    /// Next unresolved byte offset in `buf`.
    cursor: usize,
    channel: ChannelState,
    hold: HoldMode,
    /// True while we are still within valid CommonMark fence indentation (0..=3 spaces)
    /// on the current line.
    at_line_start: bool,
    line_indent: usize,
    /// Deferred tool-open inside `<think>` when `tools_in_thinking == false`:
    /// held until `</think>` (becomes reasoning) or EOS (unterminated think → tool call).
    deferred_think_tool: Option<usize>,
    active_call: ActiveCall,
    call_count: usize,
    ledger: SpanLedger,
    finished: bool,
}

impl StreamNormalizer {
    /// Construct a new streaming normalizer with the given configuration.
    pub fn new(config: NormalizerConfig) -> Self {
        Self {
            config,
            buf: Vec::new(),
            cursor: 0,
            channel: ChannelState::Ground,
            hold: HoldMode::Ground,
            at_line_start: true,
            line_indent: 0,
            deferred_think_tool: None,
            active_call: ActiveCall::default(),
            call_count: 0,
            ledger: SpanLedger::default(),
            finished: false,
        }
    }

    /// Current channel state (`Ground`, `InsideThink`, or `InsideCodeFence`).
    #[cfg(any(test, feature = "span-ledger"))]
    pub fn channel_state(&self) -> ChannelState {
        self.channel
    }

    /// Current hold mode (`Ground`, `MaybeOpen`, or `InsideCall`).
    #[cfg(any(test, feature = "span-ledger"))]
    pub fn hold_mode(&self) -> HoldMode {
        self.hold
    }

    /// All committed spans recorded so far in the conservation ledger.
    #[cfg(any(test, feature = "span-ledger"))]
    pub fn committed_spans(&self) -> &[CommittedSpan] {
        &self.ledger.spans
    }

    /// Total UTF-8 bytes ingested so far.
    #[cfg(any(test, feature = "span-ledger"))]
    pub fn ingested_len(&self) -> usize {
        self.buf.len()
    }

    /// Verify that every ingested byte `0..ingested_len()` has been committed
    /// exactly once with zero gaps and zero overlaps.
    #[cfg(any(test, feature = "span-ledger"))]
    pub fn verify_span_conservation(&self) -> Result<(), String> {
        self.ledger.verify(self.buf.len())
    }

    /// Ingest the next UTF-8 text chunk and emit any newly resolved stream events.
    pub fn ingest_chunk(&mut self, delta: &str) -> Vec<StreamEvent> {
        if delta.is_empty() || self.finished {
            return Vec::new();
        }
        self.buf.extend_from_slice(delta.as_bytes());
        let mut events = Vec::new();
        self.drive(&mut events);
        events
    }

    /// Finalize the stream and flush or quarantine any remaining held bytes.
    ///
    /// When `finish_reason == Some("length")`, any unclosed tool call is
    /// quarantined as `StreamEvent::Dropped` (`SpanFate::DroppedMarkup`) and
    /// never emitted as `ToolCallComplete`.
    pub fn finish(&mut self, finish_reason: Option<&str>) -> Vec<StreamEvent> {
        if self.finished {
            return Vec::new();
        }
        self.finished = true;
        let mut events = Vec::new();
        let is_length_truncated = finish_reason == Some("length");

        // Unterminated `<think>` with deferred tool markup: exit think and let
        // ground-state parsing resolve any complete calls (or quarantine truncated ones).
        if self.deferred_think_tool.take().is_some() {
            self.channel = ChannelState::Ground;
            self.hold = HoldMode::Ground;
            self.drive(&mut events);
        }

        // Resolve any active tool call left open at EOS.
        if let HoldMode::InsideCall { start, .. } = self.hold {
            let end = self.buf.len();
            let len = end - start;
            if is_length_truncated || self.active_call.started {
                // Length-truncated or name-certain incomplete call → quarantine/drop.
                self.ledger.commit(start..end, SpanFate::DroppedMarkup);
                if len > 0 {
                    events.push(StreamEvent::Dropped { len });
                }
            } else {
                // Never name-certain and not length-truncated → paint as text.
                let text = self.slice_str(start..end).to_string();
                self.ledger.commit(start..end, SpanFate::PaintedText);
                if !text.is_empty() {
                    events.push(StreamEvent::Text(text));
                }
            }
            self.cursor = end;
            self.hold = HoldMode::Ground;
            self.active_call.reset();
        }

        // Flush any remaining held prefix (e.g. `MaybeOpen` or pending fence line).
        if self.cursor < self.buf.len() {
            let range = self.cursor..self.buf.len();
            let text = self.slice_str(range.clone()).to_string();
            match self.channel {
                ChannelState::InsideThink { .. } => {
                    self.ledger.commit(range, SpanFate::ReasoningText);
                    if !text.is_empty() {
                        events.push(StreamEvent::Reasoning(text));
                    }
                }
                ChannelState::Ground | ChannelState::InsideCodeFence { .. } => {
                    self.ledger.commit(range, SpanFate::PaintedText);
                    if !text.is_empty() {
                        events.push(StreamEvent::Text(text));
                    }
                }
            }
            self.cursor = self.buf.len();
            self.hold = HoldMode::Ground;
        }

        events
    }

    fn slice_str(&self, range: Range<usize>) -> &str {
        std::str::from_utf8(&self.buf[range])
            .expect("FST only appends valid UTF-8 and splits at ASCII or buffer-end boundaries")
    }

    fn emit_painted(&mut self, range: Range<usize>, events: &mut Vec<StreamEvent>) {
        if range.start == range.end {
            return;
        }
        let text = self.slice_str(range.clone()).to_string();
        self.ledger.commit(range, SpanFate::PaintedText);
        events.push(StreamEvent::Text(text));
    }

    fn emit_reasoning(&mut self, range: Range<usize>, events: &mut Vec<StreamEvent>) {
        if range.start == range.end {
            return;
        }
        let text = self.slice_str(range.clone()).to_string();
        self.ledger.commit(range, SpanFate::ReasoningText);
        events.push(StreamEvent::Reasoning(text));
    }

    fn emit_dropped(&mut self, range: Range<usize>, events: &mut Vec<StreamEvent>) {
        if range.start == range.end {
            return;
        }
        let len = range.end - range.start;
        self.ledger.commit(range, SpanFate::DroppedMarkup);
        events.push(StreamEvent::Dropped { len });
    }

    fn drive(&mut self, events: &mut Vec<StreamEvent>) {
        while self.cursor < self.buf.len() {
            // 1. Active tool-call capture takes precedence.
            if let HoldMode::InsideCall { start, dialect } = self.hold {
                if !self.step_inside_call(start, dialect, events) {
                    break;
                }
                continue;
            }

            // 2. Dispatch by channel state.
            match self.channel {
                ChannelState::InsideCodeFence { marker, len } => {
                    if !self.step_inside_fence(marker, len, events) {
                        break;
                    }
                }
                ChannelState::InsideThink { close_tag } => {
                    if !self.step_inside_think(close_tag, events) {
                        break;
                    }
                }
                ChannelState::Ground => {
                    if !self.step_ground(events) {
                        break;
                    }
                }
            }
        }
    }

    /// Returns `true` if the loop should continue, `false` if waiting for more bytes.
    fn step_inside_call(
        &mut self,
        start: usize,
        dialect: DialectKind,
        events: &mut Vec<StreamEvent>,
    ) -> bool {
        let total_held = self.buf.len() - start;
        if total_held > self.config.max_buffer_bytes {
            let end = self.buf.len();
            if self.active_call.started {
                self.emit_dropped(start..end, events);
            } else {
                self.emit_painted(start..end, events);
            }
            self.cursor = end;
            self.hold = HoldMode::Ground;
            self.active_call.reset();
            return false;
        }

        let family = self
            .active_call
            .open_family
            .expect("InsideCall always has an OpenFamily");
        let body_start = start + self.active_call.open_len;
        let body_end = self.buf.len();

        let close_found = {
            let body = self.slice_str(body_start..body_end);
            find_call_close(body, family)
        };

        if let Some((close_start, close_end)) = close_found {
            let span_end = body_start + close_end;
            let inner_body = self.slice_str(body_start..(body_start + close_start)).to_string();
            let auto_dialect = self.config.dialect.is_none();

            if let Some(call) = self.finalize_tool_call(&inner_body, dialect, family, auto_dialect)
            {
                if !self.active_call.started {
                    events.push(StreamEvent::ToolCallStart {
                        id: call.id.clone(),
                        name: call.name.clone(),
                    });
                }
                self.ledger.commit(start..span_end, SpanFate::ToolCall);
                events.push(StreamEvent::ToolCallComplete(call));
            } else if self.active_call.started {
                self.emit_dropped(start..span_end, events);
            } else {
                // Never name-certain and failed to parse: preserve as literal text.
                self.emit_painted(start..span_end, events);
            }

            self.cursor = span_end;
            self.hold = HoldMode::Ground;
            self.active_call.reset();
            self.at_line_start = false;
            return true;
        }

        // Not closed yet: check for streaming name certainty and emit preview deltas.
        let auto_dialect = self.config.dialect.is_none();
        if !self.active_call.started {
            let detected = {
                let body = self.slice_str(body_start..body_end);
                detect_streaming_name(body, dialect, family, auto_dialect)
            };
            if let Some((raw_name, resolved_dialect)) = detected {
                self.hold = HoldMode::InsideCall {
                    start,
                    dialect: resolved_dialect,
                };
                let prov_id = format!("call_{}", self.call_count);
                self.active_call.started = true;
                self.active_call.provisional_id = prov_id.clone();
                events.push(StreamEvent::ToolCallStart {
                    id: prov_id,
                    name: raw_name,
                });
            }
        }

        let body_len = body_end - body_start;
        if self.active_call.started && body_len > self.active_call.delta_emitted_len {
            let delta_start = body_start + self.active_call.delta_emitted_len;
            let delta = self.slice_str(delta_start..body_end).to_string();
            self.active_call.delta_emitted_len = body_len;
            events.push(StreamEvent::ToolCallDelta {
                id: self.active_call.provisional_id.clone(),
                args_delta: delta,
            });
        }

        false
    }

    fn finalize_tool_call(
        &mut self,
        inner_body: &str,
        dialect: DialectKind,
        family: OpenFamily,
        auto_dialect: bool,
    ) -> Option<NormalizedToolCall> {
        let parsed = parse_tool_body(inner_body, dialect, family, auto_dialect)?;
        let (resolved_name, args_value, final_dialect) = match parsed {
            ParsedRawCall::Json { body_json, dialect } => {
                let (raw_name, raw_args) = parse_json_args_body(&body_json)?;
                let name = resolve_tool_name(
                    &raw_name,
                    &self.config.tools,
                    self.config.require_known_tool,
                )?;
                let repaired = schema_repair_args(&name, raw_args, &self.config.tools);
                (name, repaired, dialect)
            }
            ParsedRawCall::Tagged {
                raw_name,
                args,
                dialect,
            } => {
                let name = resolve_tool_name(
                    &raw_name,
                    &self.config.tools,
                    self.config.require_known_tool,
                )?;
                let (coerced, _) = coerce_tagged_args(&name, &args, &self.config.tools);
                let repaired = schema_repair_args(&name, coerced, &self.config.tools);
                (name, repaired, dialect)
            }
        };

        // Gate missing schema-required arguments so partial/broken calls don't execute.
        if !self.config.tools.is_empty()
            && is_missing_required(&resolved_name, &args_value, &self.config.tools)
        {
            return None;
        }

        let arguments = match args_value {
            Value::Object(_) | Value::Array(_) => {
                serde_json::to_string(&args_value).unwrap_or_else(|_| "{}".to_string())
            }
            _ => "{}".to_string(),
        };

        let index = self.call_count;
        self.call_count += 1;
        let id = mint_stable_id(index, &resolved_name, &arguments);

        Some(NormalizedToolCall {
            id,
            name: resolved_name,
            arguments,
            dialect: final_dialect,
        })
    }

    /// Returns `true` to continue stepping, `false` to wait for more bytes.
    fn step_inside_fence(
        &mut self,
        marker: u8,
        open_len: usize,
        events: &mut Vec<StreamEvent>,
    ) -> bool {
        if !self.at_line_start {
            if let Some(rel_nl) = self.buf[self.cursor..].iter().position(|&b| b == b'\n') {
                let end = self.cursor + rel_nl + 1;
                self.emit_painted(self.cursor..end, events);
                self.cursor = end;
                self.at_line_start = true;
                self.line_indent = 0;
                return true;
            }
            let end = self.buf.len();
            self.emit_painted(self.cursor..end, events);
            self.cursor = end;
            return false;
        }

        // At line start: check for a complete line or a candidate closing-fence prefix.
        let slice = &self.buf[self.cursor..];
        if let Some(rel_nl) = slice.iter().position(|&b| b == b'\n') {
            let line = &slice[..rel_nl];
            let closes = is_fence_close_line(line, marker, open_len);
            let end = self.cursor + rel_nl + 1;
            self.emit_painted(self.cursor..end, events);
            self.cursor = end;
            self.at_line_start = true;
            self.line_indent = 0;
            if closes {
                self.channel = ChannelState::Ground;
            }
            return true;
        }

        // No newline yet: hold if this partial line could still become a closing fence.
        if could_be_fence_close_prefix(slice, marker, open_len) {
            return false;
        }

        // Definitely not a closing fence line: paint immediately and leave line-start state.
        let end = self.buf.len();
        self.emit_painted(self.cursor..end, events);
        self.cursor = end;
        self.at_line_start = false;
        false
    }

    /// Returns `true` to continue stepping, `false` to wait for more bytes.
    fn step_inside_think(
        &mut self,
        close_tag: &'static str,
        events: &mut Vec<StreamEvent>,
    ) -> bool {
        if let Some(hold_start) = self.deferred_think_tool {
            let rest = self.slice_str(hold_start..self.buf.len());
            if let Some((rel_s, rel_e)) = find_close_tag(rest, close_tag) {
                let close_start = hold_start + rel_s;
                let close_end = hold_start + rel_e;
                self.emit_reasoning(hold_start..close_start, events);
                self.emit_dropped(close_start..close_end, events);
                self.cursor = close_end;
                self.channel = ChannelState::Ground;
                self.hold = HoldMode::Ground;
                self.deferred_think_tool = None;
                self.at_line_start = false;
                return true;
            }
            if self.buf.len() - hold_start > self.config.max_buffer_bytes {
                self.channel = ChannelState::Ground;
                self.hold = HoldMode::Ground;
                self.deferred_think_tool = None;
                return true;
            }
            return false;
        }

        let Some(rel_lt) = self.buf[self.cursor..].iter().position(|&b| b == b'<') else {
            let end = self.buf.len();
            self.emit_reasoning(self.cursor..end, events);
            self.cursor = end;
            self.hold = HoldMode::Ground;
            return false;
        };

        if rel_lt > 0 {
            let stop = self.cursor + rel_lt;
            self.emit_reasoning(self.cursor..stop, events);
            self.cursor = stop;
            self.hold = HoldMode::Ground;
        }

        let rest = self.slice_str(self.cursor..self.buf.len());
        match match_close_tag(rest, close_tag) {
            TagMatch::Complete { len, .. } => {
                let end = self.cursor + len;
                self.emit_dropped(self.cursor..end, events);
                self.cursor = end;
                self.channel = ChannelState::Ground;
                self.hold = HoldMode::Ground;
                self.at_line_start = false;
                return true;
            }
            TagMatch::Incomplete => {
                self.hold = HoldMode::MaybeOpen { start: self.cursor };
                return false;
            }
            TagMatch::NoMatch => {}
        }

        match match_tool_open(rest, self.config.dialect) {
            TagMatch::Complete {
                len,
                payload: (dialect, family),
            } => {
                if self.config.tools_in_thinking {
                    self.hold = HoldMode::InsideCall {
                        start: self.cursor,
                        dialect,
                    };
                    self.active_call.reset();
                    self.active_call.open_len = len;
                    self.active_call.open_family = Some(family);
                    return true;
                }
                self.deferred_think_tool = Some(self.cursor);
                self.hold = HoldMode::MaybeOpen { start: self.cursor };
                return true;
            }
            TagMatch::Incomplete => {
                self.hold = HoldMode::MaybeOpen { start: self.cursor };
                return false;
            }
            TagMatch::NoMatch => {}
        }

        // Literal `<` inside reasoning.
        let end = self.cursor + 1;
        self.emit_reasoning(self.cursor..end, events);
        self.cursor = end;
        self.hold = HoldMode::Ground;
        true
    }

    /// Returns `true` to continue stepping, `false` to wait for more bytes.
    fn step_ground(&mut self, events: &mut Vec<StreamEvent>) -> bool {
        let mut i = self.cursor;
        let mut line_ok = self.at_line_start;
        let mut indent = self.line_indent;

        while i < self.buf.len() {
            let b = self.buf[i];
            if b == b'<' || (line_ok && (b == b'`' || b == b'~')) {
                break;
            }
            if b == b'\n' {
                line_ok = true;
                indent = 0;
            } else if b == b' ' && line_ok && indent < 3 {
                indent += 1;
            } else {
                line_ok = false;
            }
            i += 1;
        }

        if i > self.cursor {
            self.emit_painted(self.cursor..i, events);
            self.cursor = i;
            self.at_line_start = line_ok;
            self.line_indent = indent;
            self.hold = HoldMode::Ground;
        }

        if self.cursor >= self.buf.len() {
            return false;
        }

        let b = self.buf[self.cursor];
        if self.at_line_start && (b == b'`' || b == b'~') {
            let marker = b;
            let mut run_len = 0;
            while self.cursor + run_len < self.buf.len()
                && self.buf[self.cursor + run_len] == marker
            {
                run_len += 1;
            }
            if self.cursor + run_len == self.buf.len() {
                // Run might still be extending across the next chunk boundary.
                self.hold = HoldMode::MaybeOpen { start: self.cursor };
                return false;
            }
            let end = self.cursor + run_len;
            self.emit_painted(self.cursor..end, events);
            self.cursor = end;
            self.at_line_start = false;
            self.hold = HoldMode::Ground;
            if run_len >= 3 {
                self.channel = ChannelState::InsideCodeFence {
                    marker,
                    len: run_len,
                };
            }
            return true;
        }

        // Must be `<`: test think-open and tool-open markers.
        let rest = self.slice_str(self.cursor..self.buf.len());
        let think_m = match_think_open(rest);
        let tool_m = match_tool_open(rest, self.config.dialect);

        if let TagMatch::Complete {
            len,
            payload: close_tag,
        } = think_m
        {
            let end = self.cursor + len;
            self.emit_dropped(self.cursor..end, events);
            self.cursor = end;
            self.at_line_start = false;
            self.hold = HoldMode::Ground;
            self.channel = ChannelState::InsideThink { close_tag };
            return true;
        }

        if let TagMatch::Complete {
            len,
            payload: (dialect, family),
        } = tool_m
        {
            self.hold = HoldMode::InsideCall {
                start: self.cursor,
                dialect,
            };
            self.active_call.reset();
            self.active_call.open_len = len;
            self.active_call.open_family = Some(family);
            return true;
        }

        if matches!(think_m, TagMatch::Incomplete) || matches!(tool_m, TagMatch::Incomplete) {
            self.hold = HoldMode::MaybeOpen { start: self.cursor };
            return false;
        }

        // Literal `<` in prose.
        let end = self.cursor + 1;
        self.emit_painted(self.cursor..end, events);
        self.cursor = end;
        self.at_line_start = false;
        self.hold = HoldMode::Ground;
        true
    }
}

/// True if `line` (with no `\n` yet) could still become a valid closing fence
/// line for `(marker, open_len)` once more bytes arrive.
fn could_be_fence_close_prefix(line: &[u8], marker: u8, open_len: usize) -> bool {
    let mut i = 0;
    while i < line.len() && i < 3 && line[i] == b' ' {
        i += 1;
    }
    if i == line.len() {
        return true;
    }
    let mut run = 0;
    while i < line.len() && line[i] == marker {
        run += 1;
        i += 1;
    }
    if run == 0 {
        return false;
    }
    if i == line.len() {
        // Still inside the marker run — could grow to `>= open_len`.
        return true;
    }
    if run < open_len {
        return false;
    }
    // Past marker run with enough markers: only spaces/tabs/CR allowed before `\n`.
    line[i..].iter().all(|&b| matches!(b, b' ' | b'\t' | b'\r'))
}
