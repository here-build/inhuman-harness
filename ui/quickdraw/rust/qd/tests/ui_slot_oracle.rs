//! Buffer-snapshot oracle tests for the Ratatui `UiNode` slot renderer.

use harness_core::ui::{
    ApprovalDecision, SlotId, StackDirection, UiActionTarget, UiGap, UiNode, UiSlotPayload,
    UiStatus, UiTone, UiValidationError,
};
use qd::ui_slot::{render_ui_node, render_ui_slot, ui_node_height, UiNodeWidget};
use qd::widgets::WidgetPalette;
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Modifier;
use ratatui::widgets::Widget;
use unicode_width::UnicodeWidthStr;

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

fn render_lines(node: &UiNode, width: u16, height: u16) -> (Vec<String>, Buffer) {
    let area = Rect::new(0, 0, width, height);
    let mut buf = Buffer::empty(area);
    render_ui_node(node, area, &mut buf, &WidgetPalette::default());
    (buffer_to_lines(&buf), buf)
}

#[test]
fn empty_rect_and_empty_node_never_panic() {
    let node = UiNode::Text {
        content: "hello".to_owned(),
        tone: None,
    };
    let mut empty_buf = Buffer::empty(Rect::new(0, 0, 0, 0));
    render_ui_node(&node, Rect::new(0, 0, 0, 0), &mut empty_buf, &WidgetPalette::default());
    render_ui_node(&node, Rect::new(0, 0, 10, 0), &mut empty_buf, &WidgetPalette::default());
    render_ui_node(&node, Rect::new(0, 0, 0, 10), &mut empty_buf, &WidgetPalette::default());

    let (lines, _) = render_lines(&UiNode::Empty, 20, 2);
    assert_eq!(lines, vec![" ".repeat(20), " ".repeat(20)]);
    assert_eq!(ui_node_height(&UiNode::Empty), 0);
}

#[test]
fn renders_text_badge_key_value_and_tones() {
    let palette = WidgetPalette::default();

    let text = UiNode::Text {
        content: "alert\x1b[31m text".to_owned(),
        tone: Some(UiTone::Danger),
    };
    let (lines, buf) = render_lines(&text, 30, 1);
    assert!(lines[0].contains("alert[31m text"), "got: {:?}", lines[0]);
    let x = display_col(&lines[0], "alert");
    assert_eq!(buf.cell((x, 0)).unwrap().fg, palette.error.fg.unwrap());

    let badge = UiNode::Badge {
        label: "OK".to_owned(),
        tone: Some(UiTone::Success),
    };
    let (lines, buf) = render_lines(&badge, 12, 1);
    assert!(lines[0].starts_with("[OK]"), "got: {:?}", lines[0]);
    let x = display_col(&lines[0], "OK");
    assert_eq!(buf.cell((x, 0)).unwrap().fg, palette.success.fg.unwrap());
    assert!(buf.cell((x, 0)).unwrap().modifier.contains(Modifier::BOLD));

    let kv = UiNode::KeyValue {
        key: "model".to_owned(),
        value: "sonnet-4.5".to_owned(),
        tone: Some(UiTone::Info),
    };
    let (lines, buf) = render_lines(&kv, 30, 1);
    assert!(lines[0].starts_with("model: sonnet-4.5"), "got: {:?}", lines[0]);
    let x = display_col(&lines[0], "sonnet-4.5");
    assert_eq!(buf.cell((x, 0)).unwrap().fg, palette.accent.fg.unwrap());
}

#[test]
fn renders_all_status_items_and_progress_variants() {
    let palette = WidgetPalette::default();
    let cases = [
        (UiStatus::Pending, "○", palette.muted.fg.unwrap()),
        (UiStatus::Active, "◐", palette.running.fg.unwrap()),
        (UiStatus::Limbo, "?", palette.warning.fg.unwrap()),
        (UiStatus::Completed, "✓", palette.success.fg.unwrap()),
        (UiStatus::Dropped, "·", palette.whisper.fg.unwrap()),
        (UiStatus::Blocked, "⊘", palette.warning.fg.unwrap()),
        (UiStatus::Exhausted, "!", palette.error_soft.fg.unwrap()),
        (UiStatus::Failed, "■", palette.error.fg.unwrap()),
    ];

    for (status, sigil, expected_fg) in cases {
        let node = UiNode::StatusItem {
            label: "step".to_owned(),
            status,
            detail: Some("note".to_owned()),
        };
        let (lines, buf) = render_lines(&node, 30, 1);
        assert!(lines[0].contains(&format!("{sigil} step · note")), "got: {:?}", lines[0]);
        let x = display_col(&lines[0], sigil);
        assert_eq!(buf.cell((x, 0)).unwrap().fg, expected_fg);
    }

    let det = UiNode::Progress {
        label: "build".to_owned(),
        current: 3,
        total: Some(6),
        status: Some(UiStatus::Active),
    };
    let (lines, _) = render_lines(&det, 40, 1);
    assert!(lines[0].contains("build [██████░░░░░░] 3/6"), "got: {:?}", lines[0]);

    let zero_total = UiNode::Progress {
        label: "sync".to_owned(),
        current: 2,
        total: Some(0),
        status: None,
    };
    let (lines, _) = render_lines(&zero_total, 40, 1);
    assert!(lines[0].contains("sync [░░░░░░░░░░░░] 2/0"), "got: {:?}", lines[0]);

    let indet = UiNode::Progress {
        label: "indexing".to_owned(),
        current: 42,
        total: None,
        status: Some(UiStatus::Active),
    };
    let (lines, _) = render_lines(&indet, 40, 1);
    assert!(lines[0].contains("indexing … 42"), "got: {:?}", lines[0]);
}

#[test]
fn renders_diff_action_and_widget_wrapper() {
    let palette = WidgetPalette::default();
    let diff = UiNode::Diff {
        before: "old line 1\nold line 2".to_owned(),
        after: "new line 1".to_owned(),
        label: Some("src/lib.rs".to_owned()),
    };
    let (lines, buf) = render_lines(&diff, 30, 4);
    assert!(lines[0].starts_with("diff: src/lib.rs"));
    assert!(lines[1].starts_with("- old line 1"));
    assert!(lines[2].starts_with("- old line 2"));
    assert!(lines[3].starts_with("+ new line 1"));
    assert_eq!(buf.cell((0, 1)).unwrap().fg, palette.diff_del.fg.unwrap());
    assert_eq!(buf.cell((0, 3)).unwrap().fg, palette.diff_add.fg.unwrap());

    let enabled = UiNode::Action {
        label: "Allow".to_owned(),
        target: UiActionTarget::ApprovalDecide {
            approval_id: "a-1".to_owned(),
            decision: ApprovalDecision::AllowOnce,
        },
        tone: Some(UiTone::Warning),
        disabled: false,
    };
    let area = Rect::new(0, 0, 20, 1);
    let mut action_buf = Buffer::empty(area);
    UiNodeWidget::new(&enabled)
        .with_palette(palette.clone())
        .render(area, &mut action_buf);
    let action_lines = buffer_to_lines(&action_buf);
    assert!(action_lines[0].starts_with("[Allow]"));
    assert_eq!(action_buf.cell((1, 0)).unwrap().fg, palette.warning.fg.unwrap());

    let disabled = UiNode::Action {
        label: "Blocked".to_owned(),
        target: UiActionTarget::PluginInvoke {
            plugin: "demo".to_owned(),
            action: "run".to_owned(),
            args_json: "{}".to_owned(),
        },
        tone: Some(UiTone::Danger),
        disabled: true,
    };
    let (d_lines, d_buf) = render_lines(&disabled, 20, 1);
    assert!(d_lines[0].starts_with("[Blocked]"));
    assert_eq!(d_buf.cell((1, 0)).unwrap().fg, palette.whisper.fg.unwrap());
}

#[test]
fn renders_nested_stack_and_list_with_truncation() {
    let tree = UiNode::Stack {
        direction: StackDirection::Vertical,
        gap: Some(UiGap::Normal),
        children: vec![
            UiNode::Stack {
                direction: StackDirection::Horizontal,
                gap: Some(UiGap::Tight),
                children: vec![
                    UiNode::Badge {
                        label: "LIVE".to_owned(),
                        tone: Some(UiTone::Info),
                    },
                    UiNode::Text {
                        content: "workspace".to_owned(),
                        tone: None,
                    },
                    UiNode::Action {
                        label: "Run".to_owned(),
                        target: UiActionTarget::PluginInvoke {
                            plugin: "ci".to_owned(),
                            action: "start".to_owned(),
                            args_json: String::new(),
                        },
                        tone: Some(UiTone::Success),
                        disabled: false,
                    },
                ],
            },
            UiNode::List {
                ordered: true,
                items: vec![
                    UiNode::Text {
                        content: "first item".to_owned(),
                        tone: None,
                    },
                    UiNode::List {
                        ordered: false,
                        items: vec![UiNode::Text {
                            content: "nested bullet".to_owned(),
                            tone: Some(UiTone::Muted),
                        }],
                    },
                ],
            },
        ],
    };

    let (lines, _) = render_lines(&tree, 40, 5);
    assert!(lines[0].starts_with("[LIVE] workspace [Run]"), "row0: {:?}", lines[0]);
    assert!(lines[1].trim().is_empty(), "expected vertical normal gap row: {:?}", lines[1]);
    assert!(lines[2].starts_with("1. first item"), "row2: {:?}", lines[2]);
    assert!(lines[3].starts_with("2. • nested bullet"), "row3: {:?}", lines[3]);

    // Narrow rect truncates cleanly without panic.
    let (narrow, _) = render_lines(&tree, 8, 2);
    assert_eq!(narrow[0], "[LIVE] w");
    assert_eq!(narrow.len(), 2);
}

#[test]
fn render_ui_slot_enforces_validate_ui_slot() {
    let valid = UiSlotPayload {
        slot: SlotId::StatuslineLeft,
        node: UiNode::Badge {
            label: "ok".to_owned(),
            tone: Some(UiTone::Success),
        },
        max_depth: 1,
        max_nodes: 1,
    };
    let area = Rect::new(0, 0, 10, 1);
    let mut buf = Buffer::empty(area);
    assert_eq!(
        render_ui_slot(&valid, area, &mut buf, &WidgetPalette::default()),
        Ok(())
    );
    assert!(buffer_to_lines(&buf)[0].starts_with("[ok]"));

    let invalid = UiSlotPayload {
        slot: SlotId::ApprovalCard,
        node: UiNode::Action {
            label: "Approve".to_owned(),
            target: UiActionTarget::PluginInvoke {
                plugin: "  ".to_owned(),
                action: "go".to_owned(),
                args_json: String::new(),
            },
            tone: None,
            disabled: false,
        },
        max_depth: 2,
        max_nodes: 2,
    };
    let mut untouched = Buffer::empty(area);
    assert_eq!(
        render_ui_slot(&invalid, area, &mut untouched, &WidgetPalette::default()),
        Err(UiValidationError::EmptyActionField {
            field: "plugin".to_owned(),
        })
    );
    assert_eq!(buffer_to_lines(&untouched)[0], " ".repeat(10));
}
