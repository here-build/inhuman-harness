use ratatui::buffer::Buffer as RatatuiBuffer;
use ratatui::layout::Rect as RatatuiRect;

use qd::paint_replica::{PaintError, PaintReplica, PatchTally, ReplicaNote, SyntaxPolarity};

fn buffer_text(buf: &RatatuiBuffer) -> String {
    let mut out = String::new();
    for y in buf.area.top()..buf.area.bottom() {
        for x in buf.area.left()..buf.area.right() {
            out.push_str(buf.cell((x, y)).map_or(" ", |c| c.symbol()));
        }
        out.push('\n');
    }
    out
}

#[test]
fn paint_replica_parses_once_splices_in_place_and_keeps_sibling_nodes() {
    let mut replica = PaintReplica::new();
    let init = br#"{
        "kind": "paint_init",
        "epoch": "e1",
        "snapshot": {
            "kind": "root",
            "children": [
                {
                    "kind": "turn",
                    "children": [
                        {"kind": "speech", "voice": "user", "text": "hello ", "ended": true},
                        {"kind": "speech", "voice": "assistant", "text": "world", "ended": false},
                        {"kind": "thinking", "text": "step one"}
                    ]
                },
                {
                    "kind": "composer",
                    "draft": "/conn",
                    "placeholder": "ask anything",
                    "cursor": 5,
                    "interactive": true,
                    "readOnly": false
                }
            ]
        }
    }"#;
    let root = replica.apply(init).expect("init");
    assert_eq!(replica.epoch(), Some("e1"));
    assert_eq!(replica.seq(), 0);
    assert_eq!(replica.kind(root), Some("root"));
    assert_eq!(replica.child_count(root), Some(2));
    assert_eq!(replica.take_patch_tally(), None);

    let turn = replica.child(root, 0).expect("turn");
    let user = replica.child(turn, 0).expect("user speech");
    let assistant = replica.child(turn, 1).expect("assistant speech");
    let thinking = replica.child(turn, 2).expect("thinking");
    let composer = replica.child(root, 1).expect("composer");
    assert_eq!(replica.expands(user), Some(1));
    assert_eq!(replica.expands(assistant), Some(1));

    // Splice on the assistant speech, including a surrogate pair index.
    let patch_1 = br#"{
        "kind": "paint_patch",
        "epoch": "e1",
        "seq": 1,
        "patches": [
            {"op": "splice", "path": "/children/0/children/1/text", "from": 5, "deleteCount": 0, "insert": " \uD83D\uDE00!"},
            {"op": "splice", "path": "/children/0/children/1/text", "from": 8, "deleteCount": 1, "insert": "?"}
        ]
    }"#;
    replica.apply(patch_1).expect("patch 1");
    replica.note_replica(ReplicaNote::Patch);
    assert_eq!(replica.seq(), 1);
    assert_eq!(replica.child(turn, 0), Some(user));
    assert_eq!(replica.child(turn, 1), Some(assistant));
    assert_eq!(replica.text(assistant), Some("world 😀?"));

    let tally = replica.take_patch_tally().expect("armed");
    assert_eq!(
        tally,
        PatchTally {
            rebuilt: vec!["root", "turn", "speech"],
            cached: vec!["composer", "thinking"],
        }
    );
    assert_eq!(
        tally.line(replica.seq()),
        "seq=1 rebuilt=root,turn,speech cached=composer,thinking"
    );
    assert_eq!(replica.expands(user), Some(1));
    assert_eq!(replica.expands(assistant), Some(2));

    // Structural replace of child 2 allocates a new NodeRef; siblings keep theirs.
    let patch_2 = br#"{
        "kind": "paint_patch",
        "epoch": "e1",
        "seq": 2,
        "patches": [
            {"op": "replace", "path": "/children/0/children/2", "value": {"kind": "thinking", "text": "step two"}},
            {"op": "add", "path": "/children/0/children/-", "value": {"kind": "recall", "text": "3 files"}}
        ]
    }"#;
    replica.apply(patch_2).expect("patch 2");
    assert_eq!(replica.child(turn, 0), Some(user));
    assert_eq!(replica.child(turn, 1), Some(assistant));
    let new_thinking = replica.child(turn, 2).expect("replaced thinking");
    assert_ne!(new_thinking, thinking);
    assert_eq!(replica.text(new_thinking), Some("step two"));
    assert_eq!(replica.child_count(turn), Some(4));
    replica.note_replica(ReplicaNote::Patch);
    let _ = replica.take_patch_tally();

    // Polarity flip dirties speech and composer, not thinking.
    replica.set_syntax_polarity(SyntaxPolarity::Light);
    replica.note_replica(ReplicaNote::Patch);
    let tally = replica.take_patch_tally().expect("polarity tally");
    assert_eq!(
        tally.line(replica.seq()),
        "seq=2 rebuilt=composer,root,turn,speech cached=thinking,recall"
    );
    assert_eq!(replica.child(root, 1), Some(composer));
}

#[test]
fn paint_replica_fails_seq_gap_epoch_mismatch_and_patch_before_init() {
    let mut replica = PaintReplica::new();
    let patch = br#"{"kind":"paint_patch","epoch":"e1","seq":1,"patches":[]}"#;
    assert_eq!(replica.apply(patch), Err(PaintError::PatchBeforeInit));

    let init = br#"{"kind":"paint_init","epoch":"e1","snapshot":{"kind":"root","children":[]}}"#;
    replica.apply(init).expect("init");
    assert_eq!(
        replica.apply(br#"{"kind":"paint_patch","epoch":"e2","seq":1,"patches":[]}"#),
        Err(PaintError::EpochMismatch {
            expected: "e1".into(),
            got: "e2".into(),
        })
    );
    assert_eq!(
        replica.apply(br#"{"kind":"paint_patch","epoch":"e1","seq":3,"patches":[]}"#),
        Err(PaintError::SeqGap {
            expected: 1,
            got: 3,
        })
    );
    assert_eq!(replica.seq(), 0);
}

#[test]
fn paint_replica_renders_ratatui_scene_and_handles_phase_and_flags() {
    let mut replica = PaintReplica::new();
    let init = br#"{
        "kind": "paint_init",
        "epoch": "e1",
        "snapshot": {
            "kind": "root",
            "children": [
                {
                    "kind": "statusline",
                    "left": "claude-sonnet-4-5",
                    "cwd": "~/repo/pkg",
                    "cwdRoot": "~/repo",
                    "note": "main"
                },
                {
                    "kind": "stack",
                    "children": [
                        {
                            "kind": "turn",
                            "children": [
                                {"kind": "speech", "voice": "user", "text": "hello user", "atMs": 52500000},
                                {
                                    "kind": "completion",
                                    "state": "sealed",
                                    "thoughtLive": false,
                                    "durationMs": 4200,
                                    "model": "claude-sonnet-4-5",
                                    "children": [
                                        {"kind": "thinking", "text": "step 1\nstep 2"},
                                        {"kind": "speech", "voice": "assistant", "text": "assistant reply", "ended": true, "atMs": 52560000}
                                    ]
                                },
                                {
                                    "kind": "tool",
                                    "name": "edit_file",
                                    "object": "src/main.rs",
                                    "status": "+1 -1",
                                    "state": "done",
                                    "receiptKind": "diff",
                                    "diffOld": "old line\n",
                                    "diffNew": "new line\n",
                                    "diffPath": "src/main.rs"
                                },
                                {"kind": "recall", "text": "2 memories recalled"},
                                {"kind": "compact", "text": "Compacted 4 turns"},
                                {"kind": "failure", "endDetail": "rate limit exceeded", "failReason": "error"}
                            ]
                        }
                    ]
                },
                {
                    "kind": "wait",
                    "name": "wait",
                    "status": "thinking",
                    "object": "",
                    "state": "live",
                    "startedAt": 1000
                },
                {
                    "kind": "agents",
                    "meterLeft": "2 running",
                    "meterRight": "1Sub",
                    "open": false,
                    "previewKey": ""
                },
                {
                    "kind": "rewind",
                    "atTip": true,
                    "seatRim": true,
                    "past": [{"key": "p1", "text": "previous prompt"}]
                },
                {
                    "kind": "composer",
                    "draft": "hello draft",
                    "placeholder": "Ask anything...",
                    "annotation": "normal",
                    "interactive": true,
                    "readOnly": false,
                    "contextUsed": 12000,
                    "contextLimit": 200000,
                    "statusItems": ["opus 4.6"],
                    "hotkeys": [{"key": "Enter", "action": "send"}]
                }
            ]
        }
    }"#;
    replica.apply(init).expect("init");
    assert!(replica.seat_rim());
    assert!(!replica.agents_preview_open());
    assert!(replica.set_phase("warming caches"));
    assert!(!replica.set_phase("warming caches"));
    replica.note_syntax_warm();

    let area = RatatuiRect::new(0, 0, 100, 40);
    let mut rbuf = RatatuiBuffer::empty(area);
    replica.render_ratatui(area, &mut rbuf, 5000.0);
    let rendered = buffer_text(&rbuf);

    assert!(rendered.contains("claude-sonnet-4-5"), "missing statusline:\n{rendered}");
    assert!(rendered.contains("hello user"), "missing user speech:\n{rendered}");
    assert!(rendered.contains("assistant reply"), "missing assistant speech:\n{rendered}");
    assert!(rendered.contains("src/main.rs"), "missing tool cell:\n{rendered}");
    assert!(rendered.contains("2 memories recalled"), "missing recall:\n{rendered}");
    assert!(rendered.contains("Compacted 4 turns"), "missing compact:\n{rendered}");
    assert!(rendered.contains("rate limit exceeded"), "missing failure:\n{rendered}");
    assert!(rendered.contains("warming caches"), "missing phase wait pin:\n{rendered}");
    assert!(rendered.contains("2 running"), "missing agents meter:\n{rendered}");
    assert!(rendered.contains("previous prompt"), "missing rewind pin:\n{rendered}");
    assert!(rendered.contains("hello draft"), "missing composer draft:\n{rendered}");

    let qd_buf = replica.render_to_buffer(100, 40, 5000.0);
    assert_eq!(qd_buf.area.width, 100);
    assert_eq!(qd_buf.area.height, 40);
}

#[test]
fn paint_replica_renders_ui_slot_nodes_patches_in_place_and_handles_invalid_json() {
    let mut replica = PaintReplica::new();
    let header_json = serde_json::json!({
        "type": "stack",
        "direction": "horizontal",
        "gap": "tight",
        "children": [
            {"type": "badge", "label": "Session", "tone": "success"},
            {"type": "key_value", "key": "env", "value": "pilot", "tone": "info"}
        ]
    })
    .to_string();
    let progress_json = serde_json::json!({
        "type": "stack",
        "direction": "vertical",
        "children": [
            {"type": "progress", "label": "Build", "current": 3, "total": 6, "status": "active"},
            {
                "type": "stack",
                "direction": "horizontal",
                "gap": "tight",
                "children": [
                    {"type": "status_item", "label": "Goal", "status": "active", "detail": "Ship slots"},
                    {"type": "badge", "label": "beta", "tone": "info"}
                ]
            }
        ]
    })
    .to_string();
    let tasks_json = serde_json::json!({
        "type": "list",
        "items": [
            {"type": "status_item", "label": "Wire qd", "status": "completed"}
        ]
    })
    .to_string();
    let diff_json = serde_json::json!({
        "type": "diff",
        "label": "src/ui.rs",
        "before": "old line",
        "after": "new line"
    })
    .to_string();
    let init = serde_json::json!({
        "kind": "paint_init",
        "epoch": "ui-1",
        "snapshot": {
            "kind": "root",
            "children": [
                {
                    "kind": "stack",
                    "children": [
                        {
                            "kind": "turn",
                            "children": [
                                {"kind": "speech", "voice": "assistant", "text": "Working on it"}
                            ]
                        }
                    ]
                },
                {
                    "kind": "ui_slot",
                    "slotId": "session_header",
                    "ownerId": "banner",
                    "nodeJson": header_json
                },
                {
                    "kind": "ui_slot",
                    "slotId": "turn_progress",
                    "ownerId": "goal",
                    "nodeJson": progress_json
                },
                {
                    "kind": "ui_slot",
                    "slotId": "turn_progress",
                    "ownerId": "tasks",
                    "nodeJson": tasks_json
                },
                {
                    "kind": "ui_slot",
                    "slotId": "transcript_inline",
                    "ownerId": "patch",
                    "nodeJson": diff_json
                },
                {
                    "kind": "ui_slot",
                    "slotId": "sidebar_panel",
                    "ownerId": "bad-plugin",
                    "nodeJson": "{not valid json"
                },
                {
                    "kind": "composer",
                    "draft": "",
                    "placeholder": "Type...",
                    "interactive": true,
                    "readOnly": false
                },
                {
                    "kind": "statusline",
                    "left": "main",
                    "cwd": "/repo"
                }
            ]
        }
    });

    let root = replica
        .apply(serde_json::to_vec(&init).expect("encode init").as_slice())
        .expect("init");
    let stack = replica.child(root, 0).expect("stack");
    let turn = replica.child(stack, 0).expect("turn");
    let speech = replica.child(turn, 0).expect("speech");
    let goal_slot = replica.child(root, 2).expect("goal slot");
    let tasks_slot = replica.child(root, 3).expect("tasks slot");
    let composer = replica.child(root, 6).expect("composer");
    assert_eq!(replica.kind(goal_slot), Some("ui_slot"));

    let rendered = buffer_text(&replica.render_to_buffer(100, 30, 5000.0));
    assert!(rendered.contains("[Session] env: pilot"), "missing header:\n{rendered}");
    assert!(rendered.contains("◐ Build [██████░░░░░░] 3/6"), "missing progress bar:\n{rendered}");
    assert!(rendered.contains("◐ Goal · Ship slots [beta]"), "missing goal row:\n{rendered}");
    assert!(rendered.contains("• ✓ Wire qd"), "missing tasks list:\n{rendered}");
    assert!(rendered.contains("diff: src/ui.rs"), "missing diff header:\n{rendered}");
    assert!(rendered.contains("- old line"), "missing diff del:\n{rendered}");
    assert!(rendered.contains("+ new line"), "missing diff add:\n{rendered}");
    assert!(rendered.contains("Working on it"), "missing tape speech:\n{rendered}");

    // Replace nodeJson in-place; NodeRef identities stay intact and sibling speech stays cached.
    let updated_progress = progress_json.replace("\"current\":3", "\"current\":6");
    assert_ne!(updated_progress, progress_json);
    let patch_1 = serde_json::json!({
        "kind": "paint_patch",
        "epoch": "ui-1",
        "seq": 1,
        "patches": [
            {"op": "replace", "path": "/children/2/nodeJson", "value": updated_progress}
        ]
    });
    replica
        .apply(serde_json::to_vec(&patch_1).expect("encode patch 1").as_slice())
        .expect("patch 1");
    replica.note_replica(ReplicaNote::Patch);
    assert_eq!(replica.child(root, 2), Some(goal_slot));
    assert_eq!(replica.child(root, 3), Some(tasks_slot));
    assert_eq!(replica.child(turn, 0), Some(speech));
    assert_eq!(replica.child(root, 6), Some(composer));
    let tally = replica.take_patch_tally().expect("tally");
    assert!(tally.cached.contains(&"speech"), "speech should stay cached: {tally:?}");
    assert!(tally.cached.contains(&"composer"), "composer should stay cached: {tally:?}");

    let after_replace = buffer_text(&replica.render_to_buffer(100, 30, 5000.0));
    assert!(after_replace.contains("◐ Build [████████████] 6/6"), "missing updated bar:\n{after_replace}");

    // Splice nodeJson in-place (mirrors paint-transport.ts compression) and verify re-parse.
    let idx = updated_progress.find("Ship slots").expect("detail offset");
    let patch_2 = serde_json::json!({
        "kind": "paint_patch",
        "epoch": "ui-1",
        "seq": 2,
        "patches": [
            {
                "op": "splice",
                "path": "/children/2/nodeJson",
                "from": idx,
                "deleteCount": "Ship slots".len(),
                "insert": "All done!"
            }
        ]
    });
    replica
        .apply(serde_json::to_vec(&patch_2).expect("encode patch 2").as_slice())
        .expect("patch 2");
    let after_splice = buffer_text(&replica.render_to_buffer(100, 30, 5000.0));
    assert!(after_splice.contains("◐ Goal · All done! [beta]"), "missing spliced goal:\n{after_splice}");

    // Over-deep payload falls back to Empty without crashing, and removing tasks clears it atomically.
    let mut deep = serde_json::json!({"type": "text", "content": "too-deep"});
    for _ in 0..9 {
        deep = serde_json::json!({"type": "stack", "direction": "vertical", "children": [deep]});
    }
    let patch_3 = serde_json::json!({
        "kind": "paint_patch",
        "epoch": "ui-1",
        "seq": 3,
        "patches": [
            {"op": "replace", "path": "/children/2/nodeJson", "value": deep.to_string()},
            {"op": "remove", "path": "/children/3"}
        ]
    });
    replica
        .apply(serde_json::to_vec(&patch_3).expect("encode patch 3").as_slice())
        .expect("patch 3");
    let after_clear = buffer_text(&replica.render_to_buffer(100, 30, 5000.0));
    assert!(!after_clear.contains("too-deep"), "oversized node should fall back to empty:\n{after_clear}");
    assert!(!after_clear.contains("All done!"), "replaced slot should disappear:\n{after_clear}");
    assert!(!after_clear.contains("Wire qd"), "removed slot should disappear:\n{after_clear}");
}
