//! Coarse-grained JSON/serde WASM exports over `harness-core`.
//!
//! Every exported function accepts a JSON string and returns a JSON envelope:
//! `{ "ok": true, "value": <T> }` or `{ "ok": false, "error": <String> }`.

use harness_core::{
    classify_job_recovery as core_classify_job_recovery, decide_round as core_decide_round,
    evaluate_compact as core_evaluate_compact, plan_round_lanes as core_plan_round_lanes,
    project_round_facts as core_project_round_facts, step as core_step,
    validate_ui_slot as core_validate_ui_slot, CompactInput, ContinuationCandidate, CoreCommand,
    CoreEvent, IntentAssessment, JobRecoveryFacts, LanePlanInput, ProjectRoundFactsInput,
    RoundGate, SessionControlState, UiSlotPayload,
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[derive(Serialize)]
struct OkBody<V: Serialize> {
    ok: bool,
    value: V,
}

#[derive(Serialize)]
struct ErrBody<E: Serialize> {
    ok: bool,
    error: E,
}

fn err_json(error: impl ToString) -> String {
    serde_json::to_string(&ErrBody {
        ok: false,
        error: error.to_string(),
    })
    .unwrap_or_else(|_| r#"{"ok":false,"error":"serialization failure"}"#.to_owned())
}

fn ok_envelope<T: Serialize>(value: T) -> String {
    serde_json::to_string(&OkBody { ok: true, value }).unwrap_or_else(err_json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StepSessionRequest {
    state: SessionControlState,
    event: CoreEvent,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StepSessionResponse {
    state: SessionControlState,
    commands: Vec<CoreCommand>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecideRoundRequest {
    candidates: Vec<ContinuationCandidate>,
    #[serde(default)]
    gate: Option<RoundGate>,
    #[serde(default)]
    intent: Option<IntentAssessment>,
}

#[wasm_bindgen]
pub fn step_session(input_json: &str) -> String {
    let req: StepSessionRequest = match serde_json::from_str(input_json) {
        Ok(req) => req,
        Err(err) => return err_json(err),
    };
    let (state, commands) = core_step(req.state, req.event);
    ok_envelope(StepSessionResponse { state, commands })
}

#[wasm_bindgen]
pub fn decide_round(input_json: &str) -> String {
    let req: DecideRoundRequest = match serde_json::from_str(input_json) {
        Ok(req) => req,
        Err(err) => return err_json(err),
    };
    ok_envelope(core_decide_round(&req.candidates, req.gate, req.intent))
}

#[wasm_bindgen]
pub fn classify_job_recovery(input_json: &str) -> String {
    let facts: JobRecoveryFacts = match serde_json::from_str(input_json) {
        Ok(facts) => facts,
        Err(err) => return err_json(err),
    };
    ok_envelope(core_classify_job_recovery(facts))
}

#[wasm_bindgen]
pub fn plan_round_lanes(input_json: &str) -> String {
    let calls: Vec<LanePlanInput> = match serde_json::from_str(input_json) {
        Ok(calls) => calls,
        Err(err) => return err_json(err),
    };
    ok_envelope(core_plan_round_lanes(&calls))
}

#[wasm_bindgen]
pub fn project_round_facts(input_json: &str) -> String {
    let input: ProjectRoundFactsInput = match serde_json::from_str(input_json) {
        Ok(input) => input,
        Err(err) => return err_json(err),
    };
    ok_envelope(core_project_round_facts(&input))
}

#[wasm_bindgen]
pub fn evaluate_compact(input_json: &str) -> String {
    let input: CompactInput = match serde_json::from_str(input_json) {
        Ok(input) => input,
        Err(err) => return err_json(err),
    };
    ok_envelope(core_evaluate_compact(&input))
}

#[wasm_bindgen]
pub fn validate_ui_slot(input_json: &str) -> String {
    let payload: UiSlotPayload = match serde_json::from_str(input_json) {
        Ok(payload) => payload,
        Err(err) => return err_json(err),
    };
    match core_validate_ui_slot(&payload) {
        Ok(()) => ok_envelope(serde_json::json!({ "valid": true })),
        Err(err) => serde_json::to_string(&ErrBody {
            ok: false,
            error: err,
        })
        .unwrap_or_else(err_json),
    }
}
