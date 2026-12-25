use std::collections::BTreeMap;

use harness_wire_fst::{
    assemble_events, coerce_tagged_args, has_unclosed_json, normalize_message,
    normalize_message_with_finish, parse_json_args_body, repair_and_parse_json, schema_repair_args,
    ChannelState, DialectKind, HoldMode, NormalizedMessage, NormalizerConfig, SpanFate,
    StreamEvent, StreamNormalizer, ToolDef,
};
use serde_json::{json, Value};

/// Feed `input` in fixed char-count chunks, verify span conservation, and return
/// both the raw events and the assembled [`NormalizedMessage`].
fn run_chunked(
    input: &str,
    chunk_chars: usize,
    config: &NormalizerConfig,
    finish_reason: Option<&str>,
) -> (Vec<StreamEvent>, NormalizedMessage) {
    let mut norm = StreamNormalizer::new(config.clone());
    let mut events = Vec::new();
    let chars: Vec<char> = input.chars().collect();
    for slice in chars.chunks(chunk_chars.max(1)) {
        let piece: String = slice.iter().collect();
        events.extend(norm.ingest_chunk(&piece));
    }
    events.extend(norm.finish(finish_reason));
    norm.verify_span_conservation()
        .expect("strict span conservation violated");
    assert_eq!(norm.ingested_len(), input.len());
    let assembled = assemble_events(&events);
    (events, assembled)
}

fn assert_chunk_parity(input: &str, config: &NormalizerConfig, finish_reason: Option<&str>) {
    let batch = normalize_message_with_finish(input, config, finish_reason);
    for &step in &[1usize, 2, 3, 5, 7, 13, 29, input.len().max(1)] {
        let (_, streamed) = run_chunked(input, step, config, finish_reason);
        assert_eq!(
            batch, streamed,
            "stream/batch parity mismatch for chunk_chars={step} on input:\n{input}"
        );
    }
}

// ---------------------------------------------------------------------------
// 1. Hermes dialect
// ---------------------------------------------------------------------------

#[test]
fn hermes_single_call_with_prose() {
    let input = r#"Let me check that.<tool_call>{"name": "read_file", "arguments": {"path": "README.md"}}</tool_call>Done."#;
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.content.as_deref(), Some("Let me check that.Done."));
    assert_eq!(msg.reasoning, None);
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "read_file");
    assert_eq!(msg.tool_calls[0].dialect, DialectKind::Hermes);
    let args: Value = serde_json::from_str(&msg.tool_calls[0].arguments).unwrap();
    assert_eq!(args, json!({"path": "README.md"}));
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn hermes_multiple_calls_and_streaming_lifecycle() {
    let input = r#"<tool_call>{"name":"ls","arguments":{"dir":"."}}</tool_call> and <tool_call>{"name":"pwd","parameters":{}}</tool_call>"#;
    let cfg = NormalizerConfig::default();
    let (events, msg) = run_chunked(input, 3, &cfg, None);
    assert_eq!(msg.content.as_deref(), Some(" and "));
    assert_eq!(msg.tool_calls.len(), 2);
    assert_eq!(msg.tool_calls[0].name, "ls");
    assert_eq!(msg.tool_calls[1].name, "pwd");
    assert_ne!(msg.tool_calls[0].id, msg.tool_calls[1].id);

    // Must observe Start -> Delta(s) -> Complete for streaming chunks.
    let starts = events
        .iter()
        .filter(|e| matches!(e, StreamEvent::ToolCallStart { .. }))
        .count();
    let deltas = events
        .iter()
        .filter(|e| matches!(e, StreamEvent::ToolCallDelta { .. }))
        .count();
    let completes = events
        .iter()
        .filter(|e| matches!(e, StreamEvent::ToolCallComplete(_)))
        .count();
    assert_eq!(starts, 2);
    assert!(deltas >= 2);
    assert_eq!(completes, 2);
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn hermes_double_encoded_arguments_unwrapped() {
    let input = r#"<tool_call>{"name": "search", "arguments": "{\"query\": \"rust fst\"}"}</tool_call>"#;
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.tool_calls.len(), 1);
    let args: Value = serde_json::from_str(&msg.tool_calls[0].arguments).unwrap();
    assert_eq!(args, json!({"query": "rust fst"}));
    assert_chunk_parity(input, &cfg, None);
}

// ---------------------------------------------------------------------------
// 2. Qwen-XML dialect
// ---------------------------------------------------------------------------

#[test]
fn qwen_xml_wrapped_and_entities() {
    let input = "Checking:\n<tool_call>\n<function=write_file>\n<parameter=path>\nsrc/main.rs\n</parameter>\n<parameter=content>\nfn main() { if a &lt; b &amp;&amp; b &gt; 0 {} }\n</parameter>\n</function>\n</tool_call>";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.content.as_deref(), Some("Checking:\n"));
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "write_file");
    assert_eq!(msg.tool_calls[0].dialect, DialectKind::QwenXml);
    let args: Value = serde_json::from_str(&msg.tool_calls[0].arguments).unwrap();
    assert_eq!(args["path"], "src/main.rs");
    assert_eq!(args["content"], "fn main() { if a < b && b > 0 {} }");
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn qwen_xml_bare_function_and_embedded_close_in_value() {
    // Repro n1-repro-b: `</function>` inside `<parameter=...>` must not prematurely close the call.
    let input = "<function=edit_doc><parameter=body>Keep </function> literal</parameter></function>Tail";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.content.as_deref(), Some("Tail"));
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "edit_doc");
    assert_eq!(msg.tool_calls[0].dialect, DialectKind::QwenXml);
    let args: Value = serde_json::from_str(&msg.tool_calls[0].arguments).unwrap();
    assert_eq!(args["body"], "Keep </function> literal");
    assert_chunk_parity(input, &cfg, None);
}

// ---------------------------------------------------------------------------
// 3. Longcat dialect (JSON + tagged + hyphen/bare spellings)
// ---------------------------------------------------------------------------

#[test]
fn longcat_tagged_and_embedded_close_in_value() {
    // Repro n1-repro-a: `</longcat_tool_call>` inside `<longcat_arg_value>` must not truncate.
    let input = "Before\n<longcat_tool_call>\nwrite_file\n<longcat_arg_key>path</longcat_arg_key><longcat_arg_value>a.txt</longcat_arg_value>\n<longcat_arg_key>content</longcat_arg_key><longcat_arg_value>tag: </longcat_tool_call> ok</longcat_arg_value>\n</longcat_tool_call>\nAfter";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.content.as_deref(), Some("Before\n\nAfter"));
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "write_file");
    assert_eq!(msg.tool_calls[0].dialect, DialectKind::Longcat);
    let args: Value = serde_json::from_str(&msg.tool_calls[0].arguments).unwrap();
    assert_eq!(args["path"], "a.txt");
    assert_eq!(args["content"], "tag: </longcat_tool_call> ok");
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn longcat_json_form_and_hyphen_variant() {
    let input = r#"<longcat-tool-call>{"name": "ping", "arguments": {"host": "127.0.0.1"}}</longcat-tool-call>"#;
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.content, None);
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "ping");
    assert_eq!(msg.tool_calls[0].dialect, DialectKind::Longcat);
    let args: Value = serde_json::from_str(&msg.tool_calls[0].arguments).unwrap();
    assert_eq!(args, json!({"host": "127.0.0.1"}));
    assert_chunk_parity(input, &cfg, None);
}

// ---------------------------------------------------------------------------
// 4. OpenAi pass-through dialect
// ---------------------------------------------------------------------------

#[test]
fn openai_dialect_leaves_tool_markup_as_text() {
    let input = r#"<think>plan</think>Example: <tool_call>{"name":"foo","arguments":{}}</tool_call>"#;
    let cfg = NormalizerConfig {
        dialect: Some(DialectKind::OpenAi),
        ..Default::default()
    };
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.reasoning.as_deref(), Some("plan"));
    assert_eq!(
        msg.content.as_deref(),
        Some(r#"Example: <tool_call>{"name":"foo","arguments":{}}</tool_call>"#)
    );
    assert!(msg.tool_calls.is_empty());
    assert_chunk_parity(input, &cfg, None);
}

// ---------------------------------------------------------------------------
// 5. Think / Thought channel splitting
// ---------------------------------------------------------------------------

#[test]
fn think_and_thought_channels_split_cleanly() {
    let input = "<think>step 1</think>Hello <thought>step 2</thought>world!";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.reasoning.as_deref(), Some("step 1step 2"));
    assert_eq!(msg.content.as_deref(), Some("Hello world!"));
    assert_eq!(
        msg.dropped_bytes,
        "<think>".len() + "</think>".len() + "<thought>".len() + "</thought>".len()
    );
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn tool_call_inside_closed_think_ignored_by_default() {
    let input = r#"<think>Maybe I should call <tool_call>{"name":"rm","arguments":{}}</tool_call> later.</think>Actually no."#;
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert!(msg.tool_calls.is_empty());
    assert_eq!(msg.content.as_deref(), Some("Actually no."));
    assert!(msg
        .reasoning
        .as_deref()
        .unwrap()
        .contains(r#"<tool_call>{"name":"rm","arguments":{}}</tool_call>"#));
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn tool_call_inside_closed_think_extracted_when_enabled() {
    let input = r#"<think>Calling <tool_call>{"name":"fetch","arguments":{"url":"https://example.com"}}</tool_call> now.</think>Done."#;
    let cfg = NormalizerConfig {
        tools_in_thinking: true,
        ..Default::default()
    };
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "fetch");
    assert_eq!(msg.reasoning.as_deref(), Some("Calling  now."));
    assert_eq!(msg.content.as_deref(), Some("Done."));
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn unterminated_think_closes_at_tool_call() {
    let input = r#"<think>I will call the tool now<tool_call>{"name":"ping","arguments":{}}</tool_call>"#;
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.reasoning.as_deref(), Some("I will call the tool now"));
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "ping");
    assert_chunk_parity(input, &cfg, None);
}

// ---------------------------------------------------------------------------
// 6. Markdown code-fence suppression
// ---------------------------------------------------------------------------

#[test]
fn code_fence_suppresses_decoy_tool_and_think_then_extracts_real_call() {
    let input = "Here is an example:\n```xml\n<think>not reasoning</think>\n<tool_call>{\"name\":\"decoy\",\"arguments\":{}}</tool_call>\n```\nNow real:\n<tool_call>{\"name\":\"real_tool\",\"arguments\":{\"ok\":true}}</tool_call>";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.reasoning, None);
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "real_tool");
    assert!(msg
        .content
        .as_deref()
        .unwrap()
        .contains(r#"<tool_call>{"name":"decoy","arguments":{}}</tool_call>"#));
    assert!(msg
        .content
        .as_deref()
        .unwrap()
        .contains("<think>not reasoning</think>"));
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn four_backtick_fence_masks_nested_three_backtick_tool() {
    let input = "````md\n```\n<tool_call>{\"name\":\"nested\",\"arguments\":{}}</tool_call>\n```\n````\n<tool_call>{\"name\":\"after\",\"arguments\":{}}</tool_call>";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "after");
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn tilde_fence_and_indented_fence_mask_tool_calls() {
    let input = "  ~~~\n<tool_call>{\"name\":\"indented_decoy\",\"arguments\":{}}</tool_call>\n  ~~~\n<tool_call>{\"name\":\"live\",\"arguments\":{}}</tool_call>";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "live");
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn inline_backticks_do_not_swallow_following_tool() {
    let input = r#"Use `foo` then <tool_call>{"name":"bar","arguments":{}}</tool_call>"#;
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.content.as_deref(), Some("Use `foo` then "));
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "bar");
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn think_close_adjacent_fence_does_not_swallow_tool() {
    let input = "<think>hi</think>```not a line-start fence\n<tool_call>{\"name\":\"ok\",\"arguments\":{}}</tool_call>";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.reasoning.as_deref(), Some("hi"));
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "ok");
    assert_chunk_parity(input, &cfg, None);
}

// ---------------------------------------------------------------------------
// 7. Truncated / length quarantine, max_buffer_bytes, and catalog gating
// ---------------------------------------------------------------------------

#[test]
fn length_finish_reason_quarantines_truncated_tool_call() {
    let input = r#"Starting...<tool_call>{"name":"write_file","arguments":{"path":"a.txt","content":"half"#;
    let cfg = NormalizerConfig::default();
    let msg = normalize_message_with_finish(input, &cfg, Some("length"));
    assert_eq!(msg.content.as_deref(), Some("Starting..."));
    assert!(msg.tool_calls.is_empty(), "truncated call must be quarantined");
    assert_eq!(msg.dropped_bytes, input.len() - "Starting...".len());
    assert_chunk_parity(input, &cfg, Some("length"));
}

#[test]
fn length_finish_reason_keeps_prior_complete_call_and_quarantines_second() {
    let input = r#"<tool_call>{"name":"first","arguments":{}}</tool_call><tool_call>{"name":"second","arguments":{"x":"#;
    let cfg = NormalizerConfig::default();
    let msg = normalize_message_with_finish(input, &cfg, Some("length"));
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "first");
    assert!(msg.dropped_bytes > 0);
    assert_chunk_parity(input, &cfg, Some("length"));
}

#[test]
fn max_buffer_bytes_overflow_aborts_cleanly_and_conserves_spans() {
    let input = r#"Hi <tool_call>{"name":"big","arguments":{"data":"0123456789abcdef0123456789abcdef"}}</tool_call>"#;
    let cfg = NormalizerConfig {
        max_buffer_bytes: 32,
        ..Default::default()
    };
    let mut norm = StreamNormalizer::new(cfg);
    let mut events = Vec::new();
    for ch in input.chars() {
        events.extend(norm.ingest_chunk(&ch.to_string()));
    }
    events.extend(norm.finish(None));
    norm.verify_span_conservation().unwrap();
    let msg = assemble_events(&events);
    assert!(msg.tool_calls.is_empty());
    assert!(msg.dropped_bytes > 0);
}

#[test]
fn catalog_name_resolution_and_require_known_tool() {
    let tools = vec![ToolDef {
        name: "read_file".to_string(),
        parameters: Some(json!({
            "type": "object",
            "properties": { "path": { "type": "string" } },
            "required": ["path"]
        })),
    }];
    let cfg = NormalizerConfig {
        tools,
        require_known_tool: true,
        ..Default::default()
    };

    // camelCase resolves to snake_case catalog entry.
    let ok_input = r#"<tool_call>{"name":"readFile","arguments":{"path":"Cargo.toml"}}</tool_call>"#;
    let ok_msg = normalize_message(ok_input, &cfg);
    assert_eq!(ok_msg.tool_calls.len(), 1);
    assert_eq!(ok_msg.tool_calls[0].name, "read_file");

    // Unknown tool dropped.
    let bad_input = r#"<tool_call>{"name":"delete_everything","arguments":{}}</tool_call>"#;
    let bad_msg = normalize_message(bad_input, &cfg);
    assert!(bad_msg.tool_calls.is_empty());

    // Missing required argument dropped.
    let missing_req = r#"<tool_call>{"name":"read_file","arguments":{}}</tool_call>"#;
    let missing_msg = normalize_message(missing_req, &cfg);
    assert!(missing_msg.tool_calls.is_empty());
}

// ---------------------------------------------------------------------------
// 8. Conservative Schema Repair & Coercion
// ---------------------------------------------------------------------------

#[test]
fn schema_repair_unstringifies_non_string_types_and_preserves_string_fields() {
    let tools = vec![ToolDef {
        name: "create_file".to_string(),
        parameters: Some(json!({
            "type": "object",
            "properties": {
                "path": { "type": "string" },
                "body": { "type": "string" },
                "tags": { "type": "array", "items": { "type": "string" } },
                "meta": { "type": "object" },
                "count": { "type": "integer" },
                "enabled": { "type": "boolean" },
                "optional_note": { "type": "string" }
            },
            "required": ["path", "body"]
        })),
    }];

    let args = json!({
        "path": "users.json",
        "body": "[\"a\",\"b\"]",
        "tags": "[\"x\",\"y\"]",
        "meta": "{\"author\":\"bot\"}",
        "count": "42",
        "enabled": "true",
        "optional_note": null,
        "extra_unknown": "keep_me"
    });

    let repaired = schema_repair_args("create_file", args, &tools);
    // MCP JSON body string MUST stay a string!
    assert_eq!(repaired["body"], json!("[\"a\",\"b\"]"));
    // Non-string schema fields unstringified!
    assert_eq!(repaired["tags"], json!(["x", "y"]));
    assert_eq!(repaired["meta"], json!({"author": "bot"}));
    assert_eq!(repaired["count"], json!(42));
    assert_eq!(repaired["enabled"], json!(true));
    // Optional null dropped!
    assert!(repaired.get("optional_note").is_none());
    // Unknown field preserved cleanly!
    assert_eq!(repaired["extra_unknown"], json!("keep_me"));
}

#[test]
fn json_syntax_recovery_single_quotes_trailing_commas_and_unclosed_rejection() {
    let single_quoted = "{'name': 'say', 'arguments': {'text': 'don't stop', 'nums': [1, 2,],},}";
    let (name, args) = parse_json_args_body(single_quoted).expect("should recover near-JSON");
    assert_eq!(name, "say");
    assert_eq!(args, json!({"text": "don't stop", "nums": [1, 2]}));

    // Unclosed JSON must be rejected, never falsely repaired.
    assert!(has_unclosed_json(r#"{"name": "say", "arguments": {"text": "abc"#));
    assert!(repair_and_parse_json(r#"{"name": "say", "arguments": {"text": "abc"#).is_none());
}

#[test]
fn coerce_tagged_args_respects_schema_and_rejects_leading_zero() {
    let tools = vec![ToolDef {
        name: "run".to_string(),
        parameters: Some(json!({
            "type": "object",
            "properties": {
                "retries": { "type": "integer" },
                "zip": { "type": "integer" },
                "dry_run": { "type": "boolean" }
            }
        })),
    }];
    let mut raw = BTreeMap::new();
    raw.insert("retries".to_string(), "3".to_string());
    raw.insert("zip".to_string(), "007".to_string());
    raw.insert("dry_run".to_string(), "True".to_string());
    raw.insert("extra".to_string(), "false".to_string());

    let (val, untyped) = coerce_tagged_args("run", &raw, &tools);
    assert!(untyped);
    assert_eq!(val["retries"], json!(3));
    assert_eq!(val["zip"], json!("007"));
    assert_eq!(val["dry_run"], json!(true));
    assert_eq!(val["extra"], json!(false));
}

// ---------------------------------------------------------------------------
// 9. Strict Span-Conservation & State-Inspection Property Tests
// ---------------------------------------------------------------------------

#[test]
fn strict_span_conservation_property_across_corpus_and_chunk_sizes() {
    let corpus = [
        "",
        "Plain text with UTF-8: привет 🚀 日本語",
        "<think>thinking... 🚀</think>Answer: 42",
        "```rust\n<tool_call>{\"name\":\"fake\",\"arguments\":{}}</tool_call>\n```\n<tool_call>{\"name\":\"real\",\"arguments\":{\"k\":\"v\"}}</tool_call>",
        "<tool_call><function=go><parameter=a>1</parameter></function></tool_call>",
        "<function=bare><parameter=x>hello </function> world</parameter></function>",
        "<longcat_tool_call>\nrun\n<longcat_arg_key>cmd</longcat_arg_key><longcat_arg_value>echo hi</longcat_arg_value>\n</longcat_tool_call>",
        "Edge < partial <thi <tool_cal <longcat ` `` ```",
        "<tool_call>not json at all</tool_call> trailing",
        "<tool_call>{\"name\":\"trunc\",\"arguments\":{\"a\":",
        "<think>unterminated with <tool_call>{\"name\":\"escape\",\"arguments\":{}}</tool_call>",
    ];

    let cfg = NormalizerConfig::default();
    for input in corpus {
        for finish_reason in [None, Some("stop"), Some("length")] {
            assert_chunk_parity(input, &cfg, finish_reason);

            let mut norm = StreamNormalizer::new(cfg.clone());
            let mut events = Vec::new();
            for ch in input.chars() {
                events.extend(norm.ingest_chunk(&ch.to_string()));
            }
            events.extend(norm.finish(finish_reason));

            // Strict span conservation: contiguous, non-overlapping, covers 0..input.len().
            norm.verify_span_conservation().unwrap();
            assert_eq!(norm.hold_mode(), HoldMode::Ground);

            // Verify every byte in each fate matches the emitted events.
            let mut painted_span_bytes = 0usize;
            let mut reasoning_span_bytes = 0usize;
            let mut tool_span_bytes = 0usize;
            let mut dropped_span_bytes = 0usize;
            for span in norm.committed_spans() {
                let len = span.range.end - span.range.start;
                match span.fate {
                    SpanFate::PaintedText => painted_span_bytes += len,
                    SpanFate::ReasoningText => reasoning_span_bytes += len,
                    SpanFate::ToolCall => tool_span_bytes += len,
                    SpanFate::DroppedMarkup => dropped_span_bytes += len,
                }
            }
            assert_eq!(
                painted_span_bytes + reasoning_span_bytes + tool_span_bytes + dropped_span_bytes,
                input.len()
            );

            let assembled = assemble_events(&events);
            assert_eq!(
                assembled.content.as_deref().map_or(0, str::len),
                painted_span_bytes
            );
            assert_eq!(
                assembled.reasoning.as_deref().map_or(0, str::len),
                reasoning_span_bytes
            );
            assert_eq!(assembled.dropped_bytes, dropped_span_bytes);
        }
    }
}

#[test]
fn channel_and_hold_adts_transition_accurately() {
    let mut norm = StreamNormalizer::new(NormalizerConfig::default());
    assert_eq!(norm.channel_state(), ChannelState::Ground);
    assert_eq!(norm.hold_mode(), HoldMode::Ground);

    norm.ingest_chunk("<thi");
    assert_eq!(norm.hold_mode(), HoldMode::MaybeOpen { start: 0 });

    norm.ingest_chunk("nk>hmm");
    assert_eq!(
        norm.channel_state(),
        ChannelState::InsideThink {
            close_tag: "</think>"
        }
    );
    assert_eq!(norm.hold_mode(), HoldMode::Ground);

    norm.ingest_chunk("</think>\n```\ncode");
    assert_eq!(
        norm.channel_state(),
        ChannelState::InsideCodeFence {
            marker: b'`',
            len: 3
        }
    );

    norm.ingest_chunk("\n```\n<tool_call>{\"name\":\"ping\"");
    assert_eq!(norm.channel_state(), ChannelState::Ground);
    assert!(matches!(
        norm.hold_mode(),
        HoldMode::InsideCall {
            dialect: DialectKind::Hermes,
            ..
        }
    ));

    norm.ingest_chunk(",\"arguments\":{}}</tool_call>");
    assert_eq!(norm.hold_mode(), HoldMode::Ground);
    norm.finish(None);
    norm.verify_span_conservation().unwrap();
}

#[test]
fn four_space_indent_does_not_open_code_fence() {
    let input = "    ```\n<tool_call>{\"name\":\"still_live\",\"arguments\":{}}</tool_call>\n    ```";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "still_live");
    assert_chunk_parity(input, &cfg, None);
}

#[test]
fn schema_repair_wraps_bare_string_array_and_restringifies_string_fields() {
    let tools = vec![ToolDef {
        name: "deploy".to_string(),
        parameters: Some(json!({
            "type": "object",
            "properties": {
                "targets": { "type": "array", "items": { "type": "string" } },
                "payload": { "type": "string" }
            }
        })),
    }];
    let args = json!({
        "targets": "prod-us",
        "payload": { "version": 2 }
    });
    let repaired = schema_repair_args("deploy", args, &tools);
    assert_eq!(repaired["targets"], json!(["prod-us"]));
    assert_eq!(repaired["payload"], json!("{\"version\":2}"));
}

#[test]
fn longcat_bare_spelling_and_forced_dialect_isolation() {
    let input = "<longcattoolcall>\nping\n<longcatargkey>host</longcatargkey><longcatargvalue>localhost</longcatargvalue>\n</longcattoolcall>";
    let cfg = NormalizerConfig {
        dialect: Some(DialectKind::Longcat),
        ..Default::default()
    };
    let msg = normalize_message(input, &cfg);
    assert_eq!(msg.tool_calls.len(), 1);
    assert_eq!(msg.tool_calls[0].name, "ping");
    assert_eq!(msg.tool_calls[0].dialect, DialectKind::Longcat);
    assert_chunk_parity(input, &cfg, None);

    // Forced Hermes must ignore Longcat markup.
    let hermes_cfg = NormalizerConfig {
        dialect: Some(DialectKind::Hermes),
        ..Default::default()
    };
    let ignored = normalize_message(input, &hermes_cfg);
    assert!(ignored.tool_calls.is_empty());
    assert_eq!(ignored.content.as_deref(), Some(input));
}

#[test]
fn unclosed_parameter_value_fails_closed_until_length_quarantine() {
    let input = "<function=write><parameter=body>unclosed </function> value";
    let cfg = NormalizerConfig::default();
    let msg = normalize_message_with_finish(input, &cfg, Some("length"));
    assert!(msg.tool_calls.is_empty());
    assert_eq!(msg.dropped_bytes, input.len());
    assert_chunk_parity(input, &cfg, Some("length"));
}
