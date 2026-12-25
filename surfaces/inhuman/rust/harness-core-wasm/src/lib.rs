//! Coarse-grained JSON/serde WASM exports over `harness-core`.
//!
//! Every exported function accepts a JSON string and returns a JSON envelope:
//! `{ "ok": true, "value": <T> }` or `{ "ok": false, "error": <String> }`.

use harness_core::{
    classify_job_recovery as core_classify_job_recovery, decide_round as core_decide_round,
    evaluate_compact as core_evaluate_compact,
    is_read_only_shell_command as core_is_read_only_shell_command,
    plan_round_lanes as core_plan_round_lanes, project_round_facts as core_project_round_facts,
    step as core_step, validate_ui_slot as core_validate_ui_slot, CompactInput,
    ContinuationCandidate, CoreCommand, CoreEvent, IntentAssessment, JobRecoveryFacts, LaneCall,
    LanePlanEntry, LanePlanInput, LaneScheduler, ProjectRoundFactsInput, RoundGate,
    SessionControlState, SessionPhase, TurnId, UiSlotPayload,
};
use harness_policy::{
    analyze_shell_command as policy_analyze_shell_command,
    check_path_access as policy_check_path_access,
};
use harness_wire_fst::{
    normalize_message_with_finish as wire_normalize_message_with_finish, NormalizerConfig,
    StreamNormalizer,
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

#[wasm_bindgen]
pub fn is_read_only_shell_command(command: &str) -> bool {
    core_is_read_only_shell_command(command)
}

#[wasm_bindgen]
pub struct SessionEngine {
    state: Option<SessionControlState>,
}

impl SessionEngine {
    fn state_ref(&self) -> &SessionControlState {
        self.state
            .as_ref()
            .expect("SessionEngine state is always present between steps")
    }
}

#[wasm_bindgen]
impl SessionEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(initial_state_json: &str) -> Result<SessionEngine, JsValue> {
        let state: SessionControlState = serde_json::from_str(initial_state_json)
            .map_err(|err| JsValue::from_str(&err.to_string()))?;
        Ok(Self { state: Some(state) })
    }

    pub fn step_json(&mut self, event_json: &str) -> String {
        let event: CoreEvent = match serde_json::from_str(event_json) {
            Ok(event) => event,
            Err(err) => return err_json(err),
        };
        let Some(current) = self.state.take() else {
            return err_json("SessionEngine state missing");
        };
        let (next, commands) = core_step(current, event);
        self.state = Some(next);
        ok_envelope(commands)
    }

    pub fn phase(&self) -> String {
        match self.state_ref().phase() {
            SessionPhase::Hydrated => "hydrated",
            SessionPhase::Ready => "ready",
            SessionPhase::Active => "active",
            SessionPhase::Parked => "parked",
            SessionPhase::Disposed => "disposed",
        }
        .to_owned()
    }

    pub fn revision(&self) -> f64 {
        #[allow(clippy::cast_precision_loss)]
        {
            self.state_ref().revision.0 as f64
        }
    }

    pub fn is_admission_held(&self) -> bool {
        self.state_ref().is_admission_held()
    }

    pub fn has_turn(&self, turn_id: &str) -> bool {
        self.state_ref().turns.contains_key(&TurnId::new(turn_id))
    }

    pub fn snapshot_json(&self) -> String {
        ok_envelope(self.state_ref())
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct LaneSchedulerHandle {
    inner: LaneScheduler,
}

#[wasm_bindgen]
impl LaneSchedulerHandle {
    #[wasm_bindgen(constructor)]
    pub fn new() -> LaneSchedulerHandle {
        Self::default()
    }

    pub fn acquire_json(&mut self, call_json: &str) -> String {
        let call: LaneCall = match serde_json::from_str(call_json) {
            Ok(call) => call,
            Err(err) => return err_json(err),
        };
        let (index, decision) = self.inner.schedule(call);
        ok_envelope(LanePlanEntry { index, decision })
    }

    pub fn record_outcome(&mut self, index: usize, failed: bool) {
        self.inner.record_outcome(index, failed);
    }

    pub fn is_tainted_json(&self, call_json: &str) -> bool {
        let Ok(call) = serde_json::from_str::<LaneCall>(call_json) else {
            return false;
        };
        self.inner.is_tainted(&call)
    }
}

#[wasm_bindgen]
pub fn analyze_shell_command_json(command: &str) -> String {
    ok_envelope(policy_analyze_shell_command(command))
}

#[wasm_bindgen]
pub fn check_path_access_json(path: &str, write: bool) -> String {
    ok_envelope(policy_check_path_access(path, write))
}

fn parse_normalizer_config(config_json: &str) -> Result<NormalizerConfig, serde_json::Error> {
    if config_json.trim().is_empty() {
        Ok(NormalizerConfig::default())
    } else {
        serde_json::from_str(config_json)
    }
}

#[wasm_bindgen]
pub struct WireStreamNormalizer {
    inner: StreamNormalizer,
}

#[wasm_bindgen]
impl WireStreamNormalizer {
    #[wasm_bindgen(constructor)]
    pub fn new(config_json: &str) -> Result<WireStreamNormalizer, JsValue> {
        let config = parse_normalizer_config(config_json)
            .map_err(|err| JsValue::from_str(&err.to_string()))?;
        Ok(Self {
            inner: StreamNormalizer::new(config),
        })
    }

    pub fn ingest_chunk_json(&mut self, delta: &str) -> String {
        ok_envelope(self.inner.ingest_chunk(delta))
    }

    pub fn finish_json(&mut self, finish_reason: Option<String>) -> String {
        ok_envelope(self.inner.finish(finish_reason.as_deref()))
    }
}

#[wasm_bindgen]
pub fn normalize_wire_message_json(
    content: &str,
    config_json: &str,
    finish_reason: Option<String>,
) -> String {
    let config = match parse_normalizer_config(config_json) {
        Ok(config) => config,
        Err(err) => return err_json(err),
    };
    ok_envelope(wire_normalize_message_with_finish(
        content,
        &config,
        finish_reason.as_deref(),
    ))
}
