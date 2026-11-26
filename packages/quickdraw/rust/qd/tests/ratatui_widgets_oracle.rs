//! Oracle tests for ratatui custom widgets, TestBackend rendering, and live PaintReplica.

use ratatui::backend::TestBackend;
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Modifier;
use ratatui::widgets::Widget;
use ratatui::Terminal;
use unicode_width::UnicodeWidthStr;

use qd::paint_replica::PaintReplica;
use qd::widgets::composer::ComposerReplicaWidget;
use qd::widgets::pierre_diff::PierreDiffWidget;
use qd::widgets::speech::{
    markdown_lines_with_palette, RecallBlock, SpeechWidget, ThinkingBlock,
};
use qd::widgets::statusline::StatuslineReplicaWidget;
use qd::widgets::toast::{ToastPlacement, ToastWidget};
use qd::widgets::work_cell::{ReplicaWorkCellItem, ReplicaWorkCellWidget};
use qd::widgets::WidgetPalette;

fn buffer_to_lines(buf: &Buffer) -> Vec<String> {
    let mut lines = Vec::new();
    for y in buf.area.top()..buf.area.bottom() {
        let mut line = String::new();
        for x in buf.area.left()..buf.area.right() {
            line.push_str(buf.cell((x, y)).map_or(" ", |c| c.symbol()));
        }
        lines.push(line);
    }
    lines
}

fn display_col(line: &str, needle: &str) -> u16 {
    let byte_idx = line.find(needle).expect("needle in rendered line");
    line[..byte_idx].width() as u16
}

fn work_cell(
    id: u32,
    kind: &str,
    name: &str,
    state: &str,
    receipt_kind: &str,
    receipt_text: &str,
) -> ReplicaWorkCellItem {
    ReplicaWorkCellItem::from_replica_fields(
        id,
        kind,
        name,
        "",
        "",
        "",
        state,
        0,
        false,
        "",
        receipt_kind,
        receipt_text,
        "",
        "",
        "",
        1,
        false,
    )
}

#[test]
fn test_speech_widget_with_thinking_and_recall() {
    let thinking = ThinkingBlock::new(vec!["analyzing problem".into()], 1200);
    let recall = RecallBlock::new("Auth flow", vec!["JWT".into(), "OAuth".into()]);

    let widget = SpeechWidget::assistant("Here is the answer.")
        .with_thinking(thinking)
        .with_recall(recall)
        .with_hotkey('r', "retry")
        .with_hotkey('c', "copy");

    let area = Rect::new(0, 0, 50, 8);
    let mut buf = Buffer::empty(area);
    widget.render(area, &mut buf);

    let rendered = buffer_to_lines(&buf);
    assert!(rendered.iter().any(|l| l.contains("Thought for 1.2s")));
    assert!(rendered.iter().any(|l| l.contains("analyzing problem")));
    assert!(rendered.iter().any(|l| l.contains("Recall: Auth flow")));
    assert!(rendered.iter().any(|l| l.contains("Here is the answer.")));
    assert!(rendered.iter().any(|l| l.contains("[r] retry")));
    assert!(rendered.iter().any(|l| l.contains("[c] copy")));
}

#[test]
fn test_pierre_diff_widget_rendering() {
    let patch = "\
diff --git a/main.rs b/main.rs
--- a/main.rs
+++ b/main.rs
@@ -1,3 +1,3 @@
 fn main() {
-    println!(\"old\");
+    println!(\"new\");
 }
";
    let widget = PierreDiffWidget::new(patch).show_line_numbers(true);
    let area = Rect::new(0, 0, 50, 8);
    let mut buf = Buffer::empty(area);
    widget.render(area, &mut buf);

    let rendered = buffer_to_lines(&buf);
    assert!(rendered.iter().any(|l| l.contains("diff: main.rs")));
    assert!(rendered.iter().any(|l| l.contains("@@ -1,3 +1,3 @@")));
    assert!(rendered.iter().any(|l| l.contains('-') && l.contains("println!(\"old\");")));
    assert!(rendered.iter().any(|l| l.contains('+') && l.contains("println!(\"new\");")));
}

#[test]
fn test_pierre_diff_widget_similar_concise_hunks() {
    let mut old_lines: Vec<String> = (1..=200).map(|i| format!("line {i}")).collect();
    let mut new_lines = old_lines.clone();
    old_lines[0] = "first old line".to_string();
    new_lines[0] = "first new line".to_string();
    old_lines[199] = "last old line".to_string();
    new_lines[199] = "last new line".to_string();

    let old_text = old_lines.join("\n");
    let new_text = new_lines.join("\n");
    let widget = PierreDiffWidget::from_old_new("src/big.rs", &old_text, &new_text, 1);

    let h = widget.height();
    assert!(
        h < 25,
        "expected grouped_ops(2) concise hunks (< 25 rows), got {h}"
    );

    let area = Rect::new(0, 0, 60, h);
    let mut buf = Buffer::empty(area);
    widget.render(area, &mut buf);
    let rendered = buffer_to_lines(&buf);
    let full = rendered.join("\n");

    let hunk_headers = rendered.iter().filter(|l| l.contains("@@ ")).count();
    assert_eq!(hunk_headers, 2, "expected 2 separate hunks:\n{full}");
    assert!(full.contains("first old line"));
    assert!(full.contains("last new line"));
    assert!(!full.contains("line 100"), "unchanged middle lines should be elided");
}

#[test]
fn test_toast_widget() {
    let widget = ToastWidget::success("Copied to clipboard").placement(ToastPlacement::TopRight);

    let area = Rect::new(0, 0, 40, 6);
    let mut buf = Buffer::empty(area);
    widget.render(area, &mut buf);

    let rendered = buffer_to_lines(&buf);
    assert!(rendered.iter().any(|l| l.contains("✓ Copied to clipboard")));
}

#[test]
fn test_terminal_test_backend_and_two_column_mates() {
    let mut terminal = Terminal::new(TestBackend::new(24, 4)).expect("TestBackend");
    let mut replica = PaintReplica::new();
    let init_json = r#"{
        "kind": "paint_init",
        "epoch": "e1",
        "snapshot": {
            "kind": "root",
            "children": [
                {
                    "kind": "stack",
                    "children": [
                        {
                            "kind": "turn",
                            "children": [
                                { "kind": "speech", "voice": "assistant", "text": "⒪ ready" }
                            ]
                        }
                    ]
                }
            ]
        }
    }"#;
    replica.apply(init_json.as_bytes()).expect("valid init");
    terminal
        .draw(|frame| {
            replica.render_ratatui(frame.area(), frame.buffer_mut(), 1000.0);
            PaintReplica::fix_two_column_mates(frame.buffer_mut());
        })
        .expect("draw");
    let buf = terminal.backend().buffer();
    let row0 = buffer_to_lines(buf).remove(0);
    assert!(row0.contains("⒪ ready"), "row0: {row0}");
    let sym_x = display_col(&row0, "⒪");
    let mate = buf.cell((sym_x + 1, 0)).unwrap();
    assert_eq!(mate.symbol(), " ");
}

#[test]
fn test_statusline_replica_cwd_prefix() {
    let palette = WidgetPalette::default();
    let widget = StatuslineReplicaWidget::new(
        "claude · auto",
        "ctx 12%",
        "~/projects/harness/src",
        "~/projects/harness",
    )
    .with_palette(palette.clone());

    let area = Rect::new(0, 0, 80, 1);
    let mut buf = Buffer::empty(area);
    widget.render(area, &mut buf);

    let line = buffer_to_lines(&buf).remove(0);
    assert!(line.contains("~/projects/harness/src"), "row: {line}");
    let root_col = display_col(&line, "~/projects/harness");
    let tail_col = root_col + "~/projects/harness".width() as u16;
    let root_cell = buf.cell((root_col, 0)).unwrap();
    let tail_cell = buf.cell((tail_col, 0)).unwrap();
    assert!(root_cell.modifier.contains(Modifier::BOLD));
    assert!(!tail_cell.modifier.contains(Modifier::BOLD));
    assert_eq!(tail_cell.fg, palette.muted.fg.unwrap());
}

#[test]
fn test_replica_work_cell_states_and_sigils() {
    let palette = WidgetPalette::default();

    let render_header = |state: &str| -> (String, Buffer) {
        let item = work_cell(1, "tool", "edit_file", state, "none", "");
        let w = ReplicaWorkCellWidget::new(&item).with_palette(palette.clone());
        let area = Rect::new(0, 0, 40, 1);
        let mut buf = Buffer::empty(area);
        w.render(area, &mut buf);
        let text = buffer_to_lines(&buf).remove(0);
        (text, buf)
    };

    let (fail_line, fail_buf) = render_header("fail");
    assert!(fail_line.contains("■ edit_file"), "got: {fail_line}");
    assert!(!fail_line.contains('✓'));
    let fail_x = display_col(&fail_line, "■");
    assert_eq!(fail_buf.cell((fail_x, 0)).unwrap().fg, palette.error.fg.unwrap());

    let (ask_line, ask_buf) = render_header("ask");
    assert!(ask_line.contains("? edit_file"), "got: {ask_line}");
    let ask_x = display_col(&ask_line, "?");
    assert_eq!(ask_buf.cell((ask_x, 0)).unwrap().fg, palette.warning.fg.unwrap());

    let (judging_line, judging_buf) = render_header("judging");
    assert!(judging_line.contains("? edit_file"), "got: {judging_line}");
    let j_x = display_col(&judging_line, "?");
    assert_eq!(judging_buf.cell((j_x, 0)).unwrap().fg, palette.running.fg.unwrap());

    let (ok_line, ok_buf) = render_header("ok");
    assert!(ok_line.contains("✓ edit_file"), "got: {ok_line}");
    let ok_x = display_col(&ok_line, "✓");
    assert_eq!(ok_buf.cell((ok_x, 0)).unwrap().fg, palette.success.fg.unwrap());
}

#[test]
fn test_replica_work_cell_all_9_receipt_kinds() {
    let render_kind = |kind: &str, text: &str, old: &str, new: &str| -> (u16, String) {
        let mut item = work_cell(1, "tool", "check", "ok", kind, text);
        item.diff_path = "a.rs".to_string();
        item.diff_old = old.to_string();
        item.diff_new = new.to_string();
        let w = ReplicaWorkCellWidget::new(&item).with_max_receipt_lines(4);
        let h = w.height();
        let area = Rect::new(0, 0, 60, h.max(1));
        let mut buf = Buffer::empty(area);
        w.render(area, &mut buf);
        (h, buffer_to_lines(&buf).join("\n"))
    };

    let (none_h, _) = render_kind("none", "ignored", "", "");
    assert_eq!(none_h, 1);

    let (text_h, text_out) = render_kind("text", "plain output row", "", "");
    assert!(text_h > 1 && text_out.contains("plain output row"));

    let (md_h, md_out) = render_kind("markdown", "## Title\n- item one", "", "");
    assert!(md_h > 1 && md_out.contains("Title") && md_out.contains("item one"));

    let (diff_h, diff_out) = render_kind("diff", "", "fn a() {}\n", "fn b() {}\n");
    assert!(diff_h > 1 && diff_out.contains("diff: a.rs") && diff_out.contains("fn b()"));

    let stream_body = (1..=10).map(|i| format!("stream-{i}")).collect::<Vec<_>>().join("\n");
    let (stream_h, stream_out) = render_kind("stream", &stream_body, "", "");
    assert!(stream_h > 1);
    assert!(stream_out.contains("stream-10"), "stream tail missing:\n{stream_out}");
    assert!(!stream_out.contains("stream-1\n"));

    let (syn_h, syn_out) = render_kind("syntax", "def hello():\n    return 42\n", "", "");
    assert!(syn_h > 1 && syn_out.contains("def hello():"));

    let (num_h, num_out) = render_kind("number", "12345", "", "");
    assert!(num_h > 1 && num_out.contains("12345"));

    let (bool_h, bool_out) = render_kind("boolean", "true", "", "");
    assert!(bool_h > 1 && bool_out.contains("true"));

    let parts_json = r#"[{"kind":"text","text":"part-alpha"},{"kind":"number","text":"99"},{"kind":"markdown","text":"**bold-part**"}]"#;
    let (parts_h, parts_out) = render_kind("parts", parts_json, "", "");
    assert!(parts_h > 1);
    assert!(parts_out.contains("part-alpha"));
    assert!(parts_out.contains("99"));
    assert!(parts_out.contains("bold-part"));
}

#[test]
fn test_speech_markdown_pulldown_cmark_features() {
    let md = "\
# Heading One

Paragraph with **bold**, *italic*, ~~old~~, and `inline_code`.

- bullet item
- [x] done task
1. ordered first

> quoted remark

```rust
let answer = 42;
```
";
    let lines = markdown_lines_with_palette(md, None, &WidgetPalette::default());
    let plain: Vec<String> = lines
        .iter()
        .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
        .collect();
    let joined = plain.join("\n");

    assert!(joined.contains("Heading One"), "missing heading:\n{joined}");
    assert!(joined.contains("bold") && joined.contains("italic") && joined.contains("old"));
    assert!(joined.contains("inline_code"));
    assert!(joined.contains("• bullet item"));
    assert!(joined.contains("[x] done task"));
    assert!(joined.contains("1. ordered first"));
    assert!(joined.contains("│ quoted remark"));
    assert!(joined.contains("let answer = 42;"));
}

#[test]
fn test_paint_replica_sticky_bottom_scroll_and_speech_wrap() {
    let mut replica = PaintReplica::new();
    let mut children = Vec::new();
    for i in 1..=20 {
        children.push(format!(r#"{{"kind":"speech","voice":"user","text":"turn-{i:02}"}}"#));
    }
    let init_json = format!(
        r#"{{"kind":"paint_init","epoch":"e1","snapshot":{{"kind":"root","children":[{{"kind":"stack","children":[{{"kind":"turn","children":[{}]}}]}}]}}}}"#,
        children.join(",")
    );
    replica.apply(init_json.as_bytes()).expect("valid init");

    // Default sticky-bottom tailing (tape_scroll == 0) in a 10-row viewport shows the newest turns.
    assert_eq!(replica.tape_scroll(), 0);
    let bot_buf = replica.render_to_buffer(50, 10, 1000.0);
    let bot_text = buffer_to_lines(&bot_buf).join("\n");
    assert!(bot_text.contains("turn-20"), "expected latest turn at bottom:\n{bot_text}");
    assert!(!bot_text.contains("turn-01"), "expected earliest turn scrolled above viewport:\n{bot_text}");

    // Scrolling up reveals the earlier turns.
    replica.scroll_tape_up(20);
    let top_buf = replica.render_to_buffer(50, 10, 1000.0);
    let top_text = buffer_to_lines(&top_buf).join("\n");
    assert!(top_text.contains("turn-01"), "expected first turn when scrolled up:\n{top_text}");
    assert!(!top_text.contains("turn-20"), "expected bottom turn outside scrolled viewport:\n{top_text}");

    // Width-aware speech wrapping fits every word without horizontal clipping.
    let w = SpeechWidget::assistant("alpha beta gamma delta epsilon zeta");
    assert!(w.height_for_width(18) > 1);
    let wrap_area = Rect::new(0, 0, 18, w.height_for_width(18));
    let mut wrap_buf = Buffer::empty(wrap_area);
    w.render(wrap_area, &mut wrap_buf);
    let wrap_text = buffer_to_lines(&wrap_buf).join("\n");
    assert!(wrap_text.contains("zeta"), "wrapped final word missing:\n{wrap_text}");
}

#[test]
fn test_composer_replica_stacked_caret_selection_scroll_and_extras() {
    let palette = WidgetPalette::default();
    let mut replica = PaintReplica::new();
    let init_json = r#"{
        "kind": "paint_init",
        "epoch": "e1",
        "snapshot": {
            "kind": "root",
            "seat": "rim",
            "children": [
                {
                    "kind": "composer",
                    "draft": "abc\n",
                    "cursor": 1,
                    "interactive": true,
                    "selectedCommandKey": "/c3",
                    "scrollOffset": 2,
                    "stackedBody": "echo one\necho two",
                    "stackedViewport": 4,
                    "stackedNumbered": true,
                    "stackedLang": "bash",
                    "commandChoices": [
                        {"key": "/c1", "name": "c1", "annotation": "", "description": "first"},
                        {"key": "/c2", "name": "c2", "annotation": "", "description": "second"},
                        {"key": "/c3", "name": "c3", "annotation": "", "description": "third"},
                        {"key": "/c4", "name": "c4", "annotation": "", "description": "fourth"}
                    ],
                    "quotaWindows": [{"remainingPercent": 72}],
                    "hotkeys": [{"key": "Enter", "action": "send"}]
                }
            ]
        }
    }"#;
    replica.apply(init_json.as_bytes()).expect("valid composer init");
    let r_buf = replica.render_to_buffer(80, 14, 1000.0);
    let rendered = buffer_to_lines(&r_buf);
    let full = rendered.join("\n");

    // 1. stackedBody with stackedNumbered renders 1-based numbers and stacked text.
    assert!(full.contains("1  echo one") || (full.contains("1 ") && full.contains("echo one")), "missing stacked row 1:\n{full}");
    assert!(full.contains("2 ") && full.contains("echo two"), "missing stacked row 2:\n{full}");

    // 2. Trailing '\n' produces two draft rows and no literal trailing '█' is appended.
    assert!(!full.contains('█'), "unexpected literal block caret:\n{full}");
    let draft_y = rendered
        .iter()
        .position(|l| l.contains("❯ abc"))
        .expect("draft first row") as u16;
    assert!(rendered[draft_y as usize + 1].starts_with("│   "), "trailing newline second row missing:\n{full}");
    let b_col = display_col(&rendered[draft_y as usize], "b");
    assert_eq!(r_buf.cell((b_col, draft_y)).unwrap().symbol(), "b");
    assert_eq!(r_buf.cell((b_col, draft_y)).unwrap().bg, palette.cursor.bg.unwrap());

    // 3. scrollOffset=2 skips c1 and c2, showing c3 & c4.
    assert!(!full.contains("c1"), "c1 should be scrolled past:\n{full}");
    assert!(!full.contains("c2"), "c2 should be scrolled past:\n{full}");
    assert!(full.contains("▸ c3"), "selected c3 missing:\n{full}");
    assert!(full.contains("c4"), "c4 missing:\n{full}");

    // 4. quotaWindows renders in footer.
    assert!(full.contains("72%"), "quota window missing:\n{full}");

    // 5. Fallback commandAction renders when commandChoices is empty.
    let mut act_replica = PaintReplica::new();
    let act_json = r#"{
        "kind": "paint_init",
        "epoch": "e1",
        "snapshot": {
            "kind": "root",
            "seat": "rim",
            "children": [
                {
                    "kind": "composer",
                    "draft": "/login",
                    "cursor": 6,
                    "interactive": true,
                    "commandAction": {
                        "displayName": "Authorize OpenAI",
                        "actions": [{"hotkey": "Enter", "displayName": "open"}],
                        "href": "https://example.test/auth"
                    }
                }
            ]
        }
    }"#;
    act_replica.apply(act_json.as_bytes()).expect("valid commandAction init");
    let act_buf = act_replica.render_to_buffer(80, 10, 1000.0);
    let act_full = buffer_to_lines(&act_buf).join("\n");
    assert!(act_full.contains("Authorize OpenAI"), "missing commandAction:\n{act_full}");
    assert!(act_full.contains("[Enter] open"));

    // Verify ComposerReplicaWidget height counts trailing newline.
    let face = qd::widgets::ComposerReplicaFace {
        draft: "one\n".to_string(),
        ..Default::default()
    };
    assert_eq!(ComposerReplicaWidget::new(&face).height(), 4);
}

#[test]
fn test_paint_replica_render_ratatui_full_scene() {
    let mut replica = PaintReplica::new();
    let init_json = r#"{
        "kind": "paint_init",
        "epoch": "e1",
        "snapshot": {
            "kind": "root",
            "seat": "rim",
            "children": [
                {
                    "kind": "statusline",
                    "left": "claude-sonnet-4-5 · auto",
                    "note": "5h 42%",
                    "cwd": "~/projects/harness/src",
                    "cwdRoot": "~/projects/harness"
                },
                {
                    "kind": "rewind",
                    "atTip": false,
                    "past": [{"key": "p1", "text": "initial setup"}],
                    "future": [{"key": "f1", "text": "follow-up step"}]
                },
                {
                    "kind": "stack",
                    "children": [
                        {
                            "kind": "turn",
                            "children": [
                                {
                                    "kind": "speech",
                                    "voice": "user",
                                    "text": "Refactor the highlighter"
                                },
                                {
                                    "kind": "completion",
                                    "state": "done",
                                    "thoughtLive": false,
                                    "durationMs": 1400,
                                    "model": "claude-sonnet-4-5",
                                    "children": [
                                        {
                                            "kind": "thinking",
                                            "text": "Inspecting scope table"
                                        },
                                        {
                                            "kind": "speech",
                                            "voice": "assistant",
                                            "text": "Updated `syntax.rs`:\n```rust\npub fn highlight() {}\n```"
                                        }
                                    ]
                                },
                                {
                                    "kind": "tool",
                                    "name": "Edit",
                                    "object": "src/syntax.rs",
                                    "status": "0.2s",
                                    "state": "ok",
                                    "receiptKind": "diff",
                                    "diffPath": "src/syntax.rs",
                                    "diffOld": "fn old() {}\n",
                                    "diffNew": "fn new() {}\n"
                                }
                            ]
                        }
                    ]
                },
                {
                    "kind": "agents",
                    "open": false,
                    "meterLeft": "2 subagents active",
                    "meterRight": "Ctrl+A"
                },
                {
                    "kind": "composer",
                    "draft": "/mo",
                    "cursor": 3,
                    "interactive": true,
                    "selectedCommandKey": "/model",
                    "commandChoices": [
                        {
                            "key": "/model",
                            "name": "model",
                            "annotation": "sonnet-4-5",
                            "description": "Switch active model"
                        }
                    ],
                    "hotkeys": [
                        {"key": "Enter", "action": "run"},
                        {"key": "Esc", "action": "close"}
                    ]
                }
            ]
        }
    }"#;

    replica
        .apply(init_json.as_bytes())
        .expect("valid paint_init");
    let r_buf = replica.render_to_buffer(90, 28, 10_000.0);
    let rendered = buffer_to_lines(&r_buf);
    let full = rendered.join("\n");

    assert!(full.contains("claude-sonnet-4-5"), "missing statusline model:\n{full}");
    assert!(full.contains("~/projects/harness/src"), "missing statusline cwd:\n{full}");
    assert!(full.contains("initial setup"), "missing past rewind pin:\n{full}");
    assert!(full.contains("follow-up step"), "missing future rewind pin:\n{full}");
    assert!(full.contains("Refactor the highlighter"), "missing user speech:\n{full}");
    assert!(full.contains("Thought · 1.4s"), "missing sealed thinking header:\n{full}");
    assert!(full.contains("pub fn highlight()"), "missing fenced code block:\n{full}");
    assert!(full.contains("Edit src/syntax.rs"), "missing tool cell header:\n{full}");
    assert!(full.contains("diff: src/syntax.rs"), "missing PierreDiff header:\n{full}");
    assert!(full.contains("2 subagents active"), "missing closed agents meter:\n{full}");
    assert!(full.contains("▸ model"), "missing composer command choice:\n{full}");
    assert!(full.contains("Switch active model"), "missing choice description:\n{full}");
}

#[test]
fn test_resolve_ratatui_style_truecolor() {
    use qd::theme::{
        default_theme, resolve_ratatui_style, BgP, ColorDepth, FgP, ResolveCtx, Role, StyleIntent,
    };
    use ratatui::style::{Color, Modifier};

    let theme = default_theme();
    let ctx = ResolveCtx::new(&theme, ColorDepth::Truecolor);
    let intent = StyleIntent {
        role: Some(Role::Accent),
        prominence: Some(FgP::PRIMARY),
        bg_role: Some(Role::Surface),
        bg_prominence: Some(BgP::SOLID),
        bold: true,
        italic: true,
        ..StyleIntent::default()
    };

    let r_style = resolve_ratatui_style(&theme, &intent, &ctx);
    assert!(
        matches!(r_style.fg, Some(Color::Rgb(_, _, _))),
        "expected truecolor Color::Rgb fg, got: {:?}",
        r_style.fg
    );
    assert!(
        matches!(r_style.bg, Some(Color::Rgb(_, _, _))),
        "expected truecolor Color::Rgb bg, got: {:?}",
        r_style.bg
    );
    assert!(r_style.add_modifier.contains(Modifier::BOLD));
    assert!(r_style.add_modifier.contains(Modifier::ITALIC));
}
