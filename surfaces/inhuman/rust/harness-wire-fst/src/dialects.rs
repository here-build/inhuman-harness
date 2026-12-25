//! Multi-dialect tool-call markup parsers, open/close marker matchers,
//! argument-value delimiter masking, and think-tag recognition.
//!
//! Supports:
//! - `Hermes`: `<tool_call>{"name": ..., "arguments": ...}</tool_call>`
//! - `QwenXml`: `<tool_call><function=name><parameter=k>v</parameter></function></tool_call>`
//!   and bare `<function=name>...</function>`
//! - `Longcat`: `<longcat_tool_call>...</longcat_tool_call>` (JSON and tagged forms)
//! - `OpenAi`: pass-through (no text-markup tool extraction)

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::schema_repair::ToolDef;

/// Tool-call wire dialect.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DialectKind {
    OpenAi,
    Hermes,
    QwenXml,
    Longcat,
}

/// Open-tag family used to pair nested close markers (e.g. Qwen `<tool_call>`
/// wrapping `<function=...>` must not close at the inner `</function>`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OpenFamily {
    ToolCallTag,
    BareFunction,
    LongcatTag,
}

/// Result of matching a tag or marker at the start of a slice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TagMatch<T> {
    Complete { len: usize, payload: T },
    Incomplete,
    NoMatch,
}

/// Supported think/reasoning tag pairs `(open_name, canonical_close_tag)`.
pub const THINK_TAG_PAIRS: &[(&str, &str)] = &[
    ("think", "</think>"),
    ("thinking", "</thinking>"),
    ("thought", "</thought>"),
    ("reason", "</reason>"),
    ("reasoning", "</reasoning>"),
];

const LONGCAT_OPENS: &[&str] = &[
    "<longcat_tool_call",
    "<longcattoolcall",
    "<longcat-tool-call",
];

const LONGCAT_CLOSES: &[&str] = &[
    "</longcat_tool_call",
    "</longcattoolcall",
    "</longcat-tool-call",
];

/// Case-insensitive ASCII prefix check.
fn starts_with_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack.len() >= needle.len()
        && haystack.as_bytes()[..needle.len()].eq_ignore_ascii_case(needle.as_bytes())
}

/// Match an XML-like opening tag `<name ...>` at index 0 of `s` (case-insensitive).
fn match_xml_open_tag(s: &str, tag_name: &str, allow_attrs: bool) -> TagMatch<()> {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes[0] != b'<' {
        return TagMatch::NoMatch;
    }
    let name_bytes = tag_name.as_bytes();
    let after_lt = &bytes[1..];
    if after_lt.len() < name_bytes.len() {
        if name_bytes[..after_lt.len()].eq_ignore_ascii_case(after_lt) {
            return TagMatch::Incomplete;
        }
        return TagMatch::NoMatch;
    }
    if !after_lt[..name_bytes.len()].eq_ignore_ascii_case(name_bytes) {
        return TagMatch::NoMatch;
    }

    let mut i = 1 + name_bytes.len();
    if i == bytes.len() {
        return TagMatch::Incomplete;
    }

    // Must be followed by `>` or whitespace (word boundary).
    if bytes[i] == b'>' {
        return TagMatch::Complete {
            len: i + 1,
            payload: (),
        };
    }
    if !bytes[i].is_ascii_whitespace() {
        return TagMatch::NoMatch;
    }

    if !allow_attrs {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i == bytes.len() {
            return TagMatch::Incomplete;
        }
        if bytes[i] == b'>' {
            return TagMatch::Complete {
                len: i + 1,
                payload: (),
            };
        }
        return TagMatch::NoMatch;
    }

    // Allow attributes up to `>`, bounded to avoid runaway holds on stray `<think ...`.
    let limit = bytes.len().min(1 + name_bytes.len() + 128);
    while i < limit {
        if bytes[i] == b'>' {
            return TagMatch::Complete {
                len: i + 1,
                payload: (),
            };
        }
        if bytes[i] == b'<' || bytes[i] == b'\n' {
            return TagMatch::NoMatch;
        }
        i += 1;
    }
    if bytes.len() < 1 + name_bytes.len() + 128 {
        TagMatch::Incomplete
    } else {
        TagMatch::NoMatch
    }
}

/// Match any think opening tag (`<think>`, `<thought>`, etc.) at index 0 of `s`.
pub(crate) fn match_think_open(s: &str) -> TagMatch<&'static str> {
    if !s.starts_with('<') {
        return TagMatch::NoMatch;
    }
    let mut any_incomplete = false;
    for &(name, close_tag) in THINK_TAG_PAIRS {
        match match_xml_open_tag(s, name, true) {
            TagMatch::Complete { len, .. } => {
                return TagMatch::Complete {
                    len,
                    payload: close_tag,
                };
            }
            TagMatch::Incomplete => any_incomplete = true,
            TagMatch::NoMatch => {}
        }
    }
    if any_incomplete {
        TagMatch::Incomplete
    } else {
        TagMatch::NoMatch
    }
}

/// Match a closing tag like `</think>` (case-insensitive, optional whitespace before `>`) at index 0.
pub(crate) fn match_close_tag(s: &str, close_tag: &str) -> TagMatch<()> {
    // `close_tag` is e.g. `</think>` — strip trailing `>` to allow optional whitespace.
    let stem = close_tag.strip_suffix('>').unwrap_or(close_tag);
    let bytes = s.as_bytes();
    let stem_bytes = stem.as_bytes();

    if bytes.len() < stem_bytes.len() {
        if stem_bytes[..bytes.len()].eq_ignore_ascii_case(bytes) {
            return TagMatch::Incomplete;
        }
        return TagMatch::NoMatch;
    }
    if !bytes[..stem_bytes.len()].eq_ignore_ascii_case(stem_bytes) {
        return TagMatch::NoMatch;
    }
    let mut i = stem_bytes.len();
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i == bytes.len() {
        return TagMatch::Incomplete;
    }
    if bytes[i] == b'>' {
        TagMatch::Complete {
            len: i + 1,
            payload: (),
        }
    } else {
        TagMatch::NoMatch
    }
}

/// Find the first occurrence of `close_tag` (case-insensitive, optional whitespace before `>`) in `s`.
pub(crate) fn find_close_tag(s: &str, close_tag: &str) -> Option<(usize, usize)> {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            if let TagMatch::Complete { len, .. } = match_close_tag(&s[i..], close_tag) {
                return Some((i, i + len));
            }
        }
        i += 1;
    }
    None
}

/// Match `<function=` (case-insensitive, optional whitespace before `=`) at index 0.
fn match_bare_function_open(s: &str) -> TagMatch<()> {
    let stem = "<function";
    let bytes = s.as_bytes();
    let stem_bytes = stem.as_bytes();
    if bytes.len() < stem_bytes.len() {
        if stem_bytes[..bytes.len()].eq_ignore_ascii_case(bytes) {
            return TagMatch::Incomplete;
        }
        return TagMatch::NoMatch;
    }
    if !bytes[..stem_bytes.len()].eq_ignore_ascii_case(stem_bytes) {
        return TagMatch::NoMatch;
    }
    let mut i = stem_bytes.len();
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i == bytes.len() {
        return TagMatch::Incomplete;
    }
    if bytes[i] == b'=' {
        TagMatch::Complete {
            len: i + 1,
            payload: (),
        }
    } else {
        TagMatch::NoMatch
    }
}

/// Match any enabled tool-call open marker at index 0 of `s`.
pub(crate) fn match_tool_open(
    s: &str,
    forced_dialect: Option<DialectKind>,
) -> TagMatch<(DialectKind, OpenFamily)> {
    if !s.starts_with('<') {
        return TagMatch::NoMatch;
    }
    if forced_dialect == Some(DialectKind::OpenAi) {
        return TagMatch::NoMatch;
    }

    let mut any_incomplete = false;

    // 1. Longcat markers
    if matches!(forced_dialect, None | Some(DialectKind::Longcat)) {
        for &stem in LONGCAT_OPENS {
            let tag_name = &stem[1..]; // strip `<`
            match match_xml_open_tag(s, tag_name, false) {
                TagMatch::Complete { len, .. } => {
                    return TagMatch::Complete {
                        len,
                        payload: (DialectKind::Longcat, OpenFamily::LongcatTag),
                    };
                }
                TagMatch::Incomplete => any_incomplete = true,
                TagMatch::NoMatch => {}
            }
        }
    }

    // 2. `<tool_call>` (shared by Hermes and QwenXml)
    if matches!(
        forced_dialect,
        None | Some(DialectKind::Hermes) | Some(DialectKind::QwenXml)
    ) {
        match match_xml_open_tag(s, "tool_call", false) {
            TagMatch::Complete { len, .. } => {
                let dialect = forced_dialect.unwrap_or(DialectKind::Hermes);
                return TagMatch::Complete {
                    len,
                    payload: (dialect, OpenFamily::ToolCallTag),
                };
            }
            TagMatch::Incomplete => any_incomplete = true,
            TagMatch::NoMatch => {}
        }
    }

    // 3. Bare `<function=` (QwenXml)
    if matches!(forced_dialect, None | Some(DialectKind::QwenXml)) {
        match match_bare_function_open(s) {
            TagMatch::Complete { len, .. } => {
                return TagMatch::Complete {
                    len,
                    payload: (DialectKind::QwenXml, OpenFamily::BareFunction),
                };
            }
            TagMatch::Incomplete => any_incomplete = true,
            TagMatch::NoMatch => {}
        }
    }

    if any_incomplete {
        TagMatch::Incomplete
    } else {
        TagMatch::NoMatch
    }
}

/// Mask balanced (and when `fail_closed`, unclosed) fenced code blocks with
/// ASCII spaces of identical byte length so offsets stay 1:1 with `text`.
pub(crate) fn mask_fences(text: &str, fail_closed: bool) -> String {
    if !text.contains('`') && !text.contains('~') {
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let mut masked = bytes.to_vec();
    let mut i = 0;
    let mut fence: Option<(u8, usize)> = None;
    let mut fence_start = 0usize;

    while i < bytes.len() {
        let line_start = i;
        while i < bytes.len() && bytes[i] != b'\n' {
            i += 1;
        }
        let line_end = i;
        let next_line = if i < bytes.len() { i + 1 } else { i };
        let line = &bytes[line_start..line_end];

        if let Some((marker, open_len)) = fence {
            if is_fence_close_line(line, marker, open_len) {
                blank_non_newlines(&mut masked[fence_start..next_line]);
                fence = None;
            }
        } else if let Some((marker, open_len)) = parse_fence_open_line(line) {
            fence = Some((marker, open_len));
            fence_start = line_start;
        }

        i = next_line;
    }

    if fail_closed && fence.is_some() {
        blank_non_newlines(&mut masked[fence_start..]);
    }

    String::from_utf8(masked).expect("blanking ASCII ranges preserves UTF-8")
}

fn blank_non_newlines(slice: &mut [u8]) {
    for b in slice.iter_mut() {
        if *b != b'\n' && *b != b'\r' {
            *b = b' ';
        }
    }
}

/// Check if a line starts with 0..=3 spaces followed by 3+ backticks or tildes.
pub(crate) fn parse_fence_open_line(line: &[u8]) -> Option<(u8, usize)> {
    let trimmed = strip_cr(line);
    let mut idx = 0;
    while idx < trimmed.len() && idx < 3 && trimmed[idx] == b' ' {
        idx += 1;
    }
    let marker = *trimmed.get(idx)?;
    if marker != b'`' && marker != b'~' {
        return None;
    }
    let mut len = 0;
    while idx + len < trimmed.len() && trimmed[idx + len] == marker {
        len += 1;
    }
    if len >= 3 {
        Some((marker, len))
    } else {
        None
    }
}

/// Check if a line closes an open fence `(marker, open_len)`.
pub(crate) fn is_fence_close_line(line: &[u8], marker: u8, open_len: usize) -> bool {
    let trimmed = strip_cr(line);
    let mut idx = 0;
    while idx < trimmed.len() && idx < 3 && trimmed[idx] == b' ' {
        idx += 1;
    }
    let mut len = 0;
    while idx + len < trimmed.len() && trimmed[idx + len] == marker {
        len += 1;
    }
    if len < open_len {
        return false;
    }
    trimmed[idx + len..]
        .iter()
        .all(|&b| b == b' ' || b == b'\t')
}

fn strip_cr(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\r").unwrap_or(line)
}

/// Match `<parameter=KEY>` or `<longcat[_-]?arg[_-]?value>` at index 0.
fn match_value_open(s: &str) -> Option<(usize, ValueDelimKind)> {
    if starts_with_ignore_ascii_case(s, "<parameter") {
        let bytes = s.as_bytes();
        let mut i = "<parameter".len();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if bytes.get(i) != Some(&b'=') {
            return None;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
            i += 1;
        }
        if i == name_start {
            return None;
        }
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if bytes.get(i) == Some(&b'>') {
            return Some((i + 1, ValueDelimKind::QwenParam));
        }
    }
    for &tag in &[
        "longcat_arg_value",
        "longcatargvalue",
        "longcat-arg-value",
    ] {
        if let TagMatch::Complete { len, .. } = match_xml_open_tag(s, tag, false) {
            return Some((len, ValueDelimKind::LongcatValue));
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ValueDelimKind {
    QwenParam,
    LongcatValue,
}

fn find_value_close(s: &str, kind: ValueDelimKind) -> Option<(usize, usize)> {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            match kind {
                ValueDelimKind::QwenParam => {
                    if let TagMatch::Complete { len, .. } = match_close_tag(&s[i..], "</parameter>") {
                        return Some((i, i + len));
                    }
                }
                ValueDelimKind::LongcatValue => {
                    for &c in &[
                        "</longcat_arg_value>",
                        "</longcatargvalue>",
                        "</longcat-arg-value>",
                    ] {
                        if let TagMatch::Complete { len, .. } = match_close_tag(&s[i..], c) {
                            return Some((i, i + len));
                        }
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn find_outer_close_raw(s: &str, family: OpenFamily) -> Option<(usize, usize)> {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            match family {
                OpenFamily::ToolCallTag => {
                    if let TagMatch::Complete { len, .. } = match_close_tag(&s[i..], "</tool_call>")
                    {
                        return Some((i, i + len));
                    }
                }
                OpenFamily::BareFunction => {
                    if let TagMatch::Complete { len, .. } = match_close_tag(&s[i..], "</function>") {
                        return Some((i, i + len));
                    }
                }
                OpenFamily::LongcatTag => {
                    for &stem in LONGCAT_CLOSES {
                        if let TagMatch::Complete { len, .. } = match_close_tag(&s[i..], stem) {
                            return Some((i, i + len));
                        }
                    }
                }
            }
        }
        i += 1;
    }
    None
}

/// Mask argument-value interiors (`<parameter=...>...</parameter>`,
/// `<longcat_arg_value>...</longcat_arg_value>`) with same-length ASCII spaces
/// so close markers embedded inside argument values never prematurely terminate
/// the outer tool call, while keeping the delimiter tags visible for field
/// extraction (values themselves are always sliced from the unmasked body).
///
/// Unclosed values fail closed (blanked through the end of `text`).
pub(crate) fn mask_arg_values(text: &str) -> String {
    if !text.contains('<') {
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let mut masked = bytes.to_vec();
    let mut cursor = 0usize;

    while cursor < bytes.len() {
        if bytes[cursor] != b'<' {
            cursor += 1;
            continue;
        }
        let Some((open_len, kind)) = match_value_open(&text[cursor..]) else {
            cursor += 1;
            continue;
        };
        let content_start = cursor + open_len;
        let rest = &text[content_start..];
        let own_close = find_value_close(rest, kind);

        match own_close {
            Some((rel_close_start, rel_close_end)) => {
                let close_start = content_start + rel_close_start;
                let close_end = content_start + rel_close_end;
                for b in &mut masked[content_start..close_start] {
                    *b = b' ';
                }
                cursor = close_end;
            }
            None => {
                // Unclosed: fail closed through end of buffer.
                for b in &mut masked[cursor..] {
                    *b = b' ';
                }
                break;
            }
        }
    }

    String::from_utf8(masked).expect("blanking ASCII ranges preserves UTF-8")
}

/// Find the closing marker for an active tool call body, respecting code fences
/// and argument-value delimiters. Returns `(close_start, close_end)` relative to `body`.
pub(crate) fn find_call_close(body: &str, family: OpenFamily) -> Option<(usize, usize)> {
    let fence_masked = mask_fences(body, true);
    let value_masked = mask_arg_values(&fence_masked);
    find_outer_close_raw(&value_masked, family)
}

/// Extract `"name": "..."` or `'name': '...'` from a JSON body without requiring
/// the entire JSON object to be closed yet.
pub(crate) fn extract_json_name_certain(body: &str) -> Option<String> {
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let quote = bytes[i];
        if quote == b'"' || quote == b'\'' {
            if bytes.len() >= i + 6
                && &bytes[i + 1..i + 5] == b"name"
                && bytes[i + 5] == quote
            {
                let mut j = i + 6;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if bytes.get(j) == Some(&b':') {
                    j += 1;
                    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if let Some(&val_q) = bytes.get(j) {
                        if val_q == b'"' || val_q == b'\'' {
                            let val_start = j + 1;
                            let mut k = val_start;
                            let mut escaped = false;
                            while k < bytes.len() {
                                if escaped {
                                    escaped = false;
                                    k += 1;
                                    continue;
                                }
                                if bytes[k] == b'\\' {
                                    escaped = true;
                                    k += 1;
                                    continue;
                                }
                                if bytes[k] == val_q {
                                    let raw = &body[val_start..k];
                                    if val_q == b'"' {
                                        if let Ok(unescaped) =
                                            serde_json::from_str::<String>(&format!("\"{raw}\""))
                                        {
                                            let trimmed = unescaped.trim();
                                            if !trimmed.is_empty() {
                                                return Some(trimmed.to_string());
                                            }
                                        }
                                    }
                                    let trimmed = raw.trim();
                                    if !trimmed.is_empty() {
                                        return Some(trimmed.to_string());
                                    }
                                    break;
                                }
                                k += 1;
                            }
                        }
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn find_qwen_function_name(body: &str) -> Option<String> {
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            if let TagMatch::Complete { len, .. } = match_bare_function_open(&body[i..]) {
                let after = &body[i + len..];
                let trimmed = after.trim_start();
                if let Some(gt) = trimmed.find('>') {
                    let name = trimmed[..gt].trim();
                    if !name.is_empty() && !name.contains(char::is_whitespace) {
                        return Some(name.to_string());
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn strip_name_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    for prefix in &["function ", "tool ", "call "] {
        if starts_with_ignore_ascii_case(trimmed, prefix) {
            return trimmed[prefix.len()..].trim();
        }
    }
    trimmed
}

fn find_longcat_arg_key_pos(body: &str) -> Option<usize> {
    let lower = body.to_ascii_lowercase();
    for pat in &["<longcat_arg_key", "<longcatargkey", "<longcat-arg-key"] {
        if let Some(pos) = lower.find(pat) {
            return Some(pos);
        }
    }
    None
}

fn extract_longcat_name_certain(body: &str) -> Option<String> {
    let trimmed = body.trim_start();
    if trimmed.starts_with('{') {
        let before_arg = find_longcat_arg_key_pos(body).map_or(body, |p| &body[..p]);
        if let Some(name) = extract_json_name_certain(before_arg) {
            return Some(name);
        }
    }

    let before_arg = find_longcat_arg_key_pos(body).map_or(body, |p| &body[..p]);
    let has_arg = find_longcat_arg_key_pos(body).is_some();
    let first_line = before_arg.lines().map(str::trim).find(|l| !l.is_empty())?;
    let name = strip_name_prefix(first_line);
    if name.is_empty() || name.starts_with('{') || name.starts_with('<') {
        return None;
    }
    let has_newline = before_arg.contains('\n');
    let has_close = body.to_ascii_lowercase().contains("</longcat");
    if has_arg || has_newline || has_close {
        Some(name.to_string())
    } else {
        None
    }
}

/// Detect tool name once certain during streaming, before the call closes.
pub(crate) fn detect_streaming_name(
    body: &str,
    dialect: DialectKind,
    family: OpenFamily,
    auto_dialect: bool,
) -> Option<(String, DialectKind)> {
    let masked = mask_fences(body, true);
    match family {
        OpenFamily::BareFunction => {
            let trimmed = masked.trim_start();
            let gt = trimmed.find('>')?;
            let name = trimmed[..gt].trim();
            if !name.is_empty() && !name.contains(char::is_whitespace) {
                Some((name.to_string(), DialectKind::QwenXml))
            } else {
                None
            }
        }
        OpenFamily::ToolCallTag => {
            if dialect == DialectKind::QwenXml || auto_dialect {
                if let Some(name) = find_qwen_function_name(&masked) {
                    return Some((name, DialectKind::QwenXml));
                }
            }
            if dialect == DialectKind::Hermes || auto_dialect {
                if let Some(name) = extract_json_name_certain(&masked) {
                    return Some((name, DialectKind::Hermes));
                }
            }
            None
        }
        OpenFamily::LongcatTag => {
            extract_longcat_name_certain(&masked).map(|n| (n, DialectKind::Longcat))
        }
    }
}

/// Raw parsed tool call prior to name resolution and schema coercion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ParsedRawCall {
    Json {
        body_json: String,
        dialect: DialectKind,
    },
    Tagged {
        raw_name: String,
        args: BTreeMap<String, String>,
        dialect: DialectKind,
    },
}

/// Decode common XML entities (`&lt;`, `&gt;`, `&amp;`, `&quot;`, `&apos;`,
/// `&#DEC;`, `&#xHEX;`).
pub(crate) fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        if let Some(semi) = rest[1..].find(';') {
            let entity = &rest[1..1 + semi];
            let decoded = match entity {
                "lt" => Some('<'),
                "gt" => Some('>'),
                "amp" => Some('&'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                s if s.starts_with("#x") || s.starts_with("#X") => {
                    u32::from_str_radix(&s[2..], 16).ok().and_then(char::from_u32)
                }
                s if s.starts_with('#') => s[1..].parse::<u32>().ok().and_then(char::from_u32),
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &rest[1 + semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = &rest[1..];
    }
    out.push_str(rest);
    out
}

fn parse_qwen_params(masked_body: &str, original_body: &str) -> BTreeMap<String, String> {
    let mut args = BTreeMap::new();
    let bytes = masked_body.as_bytes();
    let mut cursor = 0usize;

    while cursor < bytes.len() {
        if bytes[cursor] != b'<' {
            cursor += 1;
            continue;
        }
        if !starts_with_ignore_ascii_case(&masked_body[cursor..], "<parameter") {
            cursor += 1;
            continue;
        }
        let mut i = cursor + "<parameter".len();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if bytes.get(i) != Some(&b'=') {
            cursor += 1;
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
            i += 1;
        }
        let key = masked_body[key_start..i].trim();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if key.is_empty() || bytes.get(i) != Some(&b'>') {
            cursor += 1;
            continue;
        }
        let val_start = i + 1;
        if let Some((rel_close_start, rel_close_end)) =
            find_value_close(&masked_body[val_start..], ValueDelimKind::QwenParam)
        {
            let val_end = val_start + rel_close_start;
            let mut val = &original_body[val_start..val_end];
            if let Some(stripped) = val.strip_prefix('\n') {
                val = stripped;
            }
            if let Some(stripped) = val.strip_suffix('\n') {
                val = stripped;
            }
            args.insert(key.to_string(), decode_xml_entities(val));
            cursor = val_start + rel_close_end;
        } else {
            break;
        }
    }

    args
}

fn parse_longcat_arg_pairs(masked_body: &str, original_body: &str) -> BTreeMap<String, String> {
    let mut keys = Vec::new();
    let mut vals = Vec::new();

    let bytes = masked_body.as_bytes();
    let mut cursor = 0usize;
    while cursor < bytes.len() {
        if bytes[cursor] != b'<' {
            cursor += 1;
            continue;
        }
        // Match `<longcat[_-]?arg[_-]?key>`
        let mut matched_key = None;
        for &tag in &["longcat_arg_key", "longcatargkey", "longcat-arg-key"] {
            if let TagMatch::Complete { len, .. } = match_xml_open_tag(&masked_body[cursor..], tag, false) {
                matched_key = Some(len);
                break;
            }
        }
        if let Some(open_len) = matched_key {
            let start = cursor + open_len;
            let rest = &masked_body[start..];
            let mut close = None;
            for &ctag in &["</longcat_arg_key>", "</longcatargkey>", "</longcat-arg-key>"] {
                if let Some((cs, ce)) = find_close_tag(rest, ctag) {
                    if close.is_none_or(|(best, _)| cs < best) {
                        close = Some((cs, ce));
                    }
                }
            }
            if let Some((cs, ce)) = close {
                keys.push(masked_body[start..start + cs].trim().to_string());
                cursor = start + ce;
                continue;
            }
        }

        // Match `<longcat[_-]?arg[_-]?value>`
        let mut matched_val = None;
        for &tag in &["longcat_arg_value", "longcatargvalue", "longcat-arg-value"] {
            if let TagMatch::Complete { len, .. } = match_xml_open_tag(&masked_body[cursor..], tag, false) {
                matched_val = Some(len);
                break;
            }
        }
        if let Some(open_len) = matched_val {
            let start = cursor + open_len;
            if let Some((cs, ce)) = find_value_close(&masked_body[start..], ValueDelimKind::LongcatValue) {
                vals.push((start, start + cs));
                cursor = start + ce;
                continue;
            }
        }

        cursor += 1;
    }

    let mut out = BTreeMap::new();
    for (k, (vs, ve)) in keys.into_iter().zip(vals) {
        if !k.is_empty() {
            out.insert(k, original_body[vs..ve].to_string());
        }
    }
    out
}

/// Parse the interior body of a closed tool-call span into a `ParsedRawCall`.
pub(crate) fn parse_tool_body(
    body: &str,
    dialect: DialectKind,
    family: OpenFamily,
    auto_dialect: bool,
) -> Option<ParsedRawCall> {
    let fence_masked = mask_fences(body, false);
    let value_masked = mask_arg_values(&fence_masked);

    match family {
        OpenFamily::BareFunction => {
            let trimmed = value_masked.trim_start();
            let gt = trimmed.find('>')?;
            let raw_name = trimmed[..gt].trim();
            if raw_name.is_empty() {
                return None;
            }
            let args = parse_qwen_params(&value_masked, body);
            Some(ParsedRawCall::Tagged {
                raw_name: raw_name.to_string(),
                args,
                dialect: DialectKind::QwenXml,
            })
        }
        OpenFamily::ToolCallTag => {
            if dialect == DialectKind::QwenXml || (auto_dialect && find_qwen_function_name(&value_masked).is_some()) {
                let raw_name = find_qwen_function_name(&value_masked)?;
                let args = parse_qwen_params(&value_masked, body);
                return Some(ParsedRawCall::Tagged {
                    raw_name,
                    args,
                    dialect: DialectKind::QwenXml,
                });
            }
            let json_start = fence_masked.find('{')?;
            Some(ParsedRawCall::Json {
                body_json: body[json_start..].to_string(),
                dialect: DialectKind::Hermes,
            })
        }
        OpenFamily::LongcatTag => {
            let trimmed = fence_masked.trim_start();
            if trimmed.starts_with('{') {
                let offset = fence_masked.len() - trimmed.len();
                let before_arg = find_longcat_arg_key_pos(&fence_masked[offset..])
                    .map_or(&fence_masked[offset..], |p| &fence_masked[offset..offset + p]);
                if extract_json_name_certain(before_arg).is_some() {
                    return Some(ParsedRawCall::Json {
                        body_json: body[offset..].to_string(),
                        dialect: DialectKind::Longcat,
                    });
                }
            }
            // Tagged form: first non-empty line before arg tags.
            let before_arg = find_longcat_arg_key_pos(&value_masked)
                .map_or(value_masked.as_str(), |p| &value_masked[..p]);
            let first_line = before_arg.lines().map(str::trim).find(|l| !l.is_empty())?;
            let raw_name = strip_name_prefix(first_line);
            if raw_name.is_empty() || raw_name.starts_with('<') {
                return None;
            }
            let args = parse_longcat_arg_pairs(&value_masked, body);
            Some(ParsedRawCall::Tagged {
                raw_name: raw_name.to_string(),
                args,
                dialect: DialectKind::Longcat,
            })
        }
    }
}

fn camel_to_snake(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    let chars: Vec<char> = s.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if ch == '-' {
            out.push('_');
        } else if ch.is_ascii_uppercase() {
            if idx > 0 && (chars[idx - 1].is_ascii_lowercase() || chars[idx - 1].is_ascii_digit()) {
                out.push('_');
            }
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push(ch.to_ascii_lowercase());
        }
    }
    out
}

/// Resolve a raw tool name against the optional catalog.
/// Returns `None` if empty or rejected by `require_known_tool`.
pub(crate) fn resolve_tool_name(
    raw_in: &str,
    tools: &[ToolDef],
    require_known_tool: bool,
) -> Option<String> {
    let raw = strip_name_prefix(raw_in);
    if raw.is_empty() {
        return None;
    }
    if tools.is_empty() {
        return Some(raw.to_string());
    }
    if let Some(exact) = tools.iter().find(|t| t.name == raw) {
        return Some(exact.name.clone());
    }
    let key = camel_to_snake(raw);
    let matches: Vec<&ToolDef> = tools
        .iter()
        .filter(|t| camel_to_snake(&t.name) == key)
        .collect();
    if matches.len() == 1 {
        return Some(matches[0].name.clone());
    }
    if require_known_tool {
        None
    } else {
        Some(raw.to_string())
    }
}

/// FNV-1a 32-bit hex digest matching `runtime/tool-call-normalize/src/ids.ts`.
pub(crate) fn mint_stable_id(index: usize, name: &str, args_json: &str) -> String {
    let input = format!("{index}\0{name}\0{args_json}");
    let mut h: u32 = 0x811c_9dc5;
    for unit in input.encode_utf16() {
        h ^= u32::from(unit);
        h = h.wrapping_mul(0x0100_0193);
    }
    format!("call_{h:08x}")
}
