use harness_core_wasm::{
    classify_job_recovery, decide_round, evaluate_compact, plan_round_lanes, project_round_facts,
    step_session, validate_ui_slot,
};
use serde_json::{json, Value};

fn parse(s: String) -> Value {
    serde_json::from_str(&s).expect("valid JSON envelope")
}

#[test]
fn wasm_json_entrypoints_roundtrip_all_surfaces() {
    let init = json!({
        "sessionId": "s1",
        "incarnation": "inc1",
        "lifecycle": { "phase": "hydrated" },
        "revision": 0,
        "lastCommittedRevision": 0,
        "blockedCheckpoint": null,
        "compactionHold": null,
        "turns": {},
        "commands": {},
        "effects": {},
        "callbacks": {}
    });
    let stepped = parse(step_session(
        &json!({
            "state": init,
            "event": { "type": "recover", "incarnation": "inc1", "policy": "resume" }
        })
        .to_string(),
    ));
    assert_eq!(stepped["ok"], true);
    assert_eq!(stepped["value"]["state"]["lifecycle"]["phase"], "ready");

    let decided = parse(decide_round(
        &json!({
            "candidates": [{
                "cause": { "kind": "observation", "sources": ["t1"] },
                "budget": { "used": 0, "limit": 2 }
            }],
            "gate": null,
            "intent": null
        })
        .to_string(),
    ));
    assert_eq!(decided["ok"], true);
    assert_eq!(decided["value"]["kind"], "advance");
    assert_eq!(decided["value"]["reason"], "triggered");

    let rec = parse(classify_job_recovery(
        &json!({
            "subject": { "kind": "session-turn", "cancel_requested": true },
            "state": "completed",
            "orchestrated": false,
            "unknownRecovery": "resume-inner"
        })
        .to_string(),
    ));
    assert_eq!(rec["ok"], true);
    assert_eq!(rec["value"], "cancel");

    let lanes = parse(plan_round_lanes(
        &json!([
            { "tool": "write_file", "lane": { "kind": "local_path", "value": ["/", "a"] }, "access": "mutate", "failedOrDenied": true },
            { "tool": "edit_file", "lane": { "kind": "local_path", "value": ["/", "a", "b"] }, "access": "destructive" },
            { "tool": "read_file", "lane": { "kind": "local_path", "value": ["/", "a", "b"] }, "access": "read" }
        ])
        .to_string(),
    ));
    assert_eq!(lanes["ok"], true);
    assert_eq!(lanes["value"][1]["decision"], "lane_tainted");
    assert_eq!(lanes["value"][2]["decision"], "run");

    let proj = parse(project_round_facts(
        &json!({
            "finishReason": "stop",
            "responseCalls": [{
                "name": "update_metadata",
                "argsJson": r#"{"current_turn_title":"Hello","current_turn_description":"World"}"#
            }],
            "declaredFacts": [],
            "prior": { "metadata": null, "contextNeed": null }
        })
        .to_string(),
    ));
    assert_eq!(proj["ok"], true);
    assert_eq!(proj["value"]["metadata"]["title"], "Hello");

    let compact = parse(evaluate_compact(
        &json!({
            "usedTokens": 95000,
            "limitTokens": 100000,
            "softRatio": 0.75,
            "hardRatio": 0.9,
            "roundHasUserInput": [true, false, true]
        })
        .to_string(),
    ));
    assert_eq!(compact["ok"], true);
    assert_eq!(compact["value"]["tailCandidate"], "overflow");

    let ui_ok = parse(validate_ui_slot(
        &json!({
            "slot": "statusline_left",
            "node": { "type": "badge", "label": "ready", "tone": "success" },
            "maxDepth": 2,
            "maxNodes": 4
        })
        .to_string(),
    ));
    assert_eq!(ui_ok["ok"], true);

    let ui_err = parse(validate_ui_slot(
        &json!({
            "slot": "approval_card",
            "node": {
                "type": "action",
                "label": "Approve",
                "target": { "type": "approval_decide", "approval_id": "", "decision": "allow_once" }
            },
            "maxDepth": 2,
            "maxNodes": 4
        })
        .to_string(),
    ));
    assert_eq!(ui_err["ok"], false);
    assert_eq!(ui_err["error"]["code"], "empty_action_field");
}
