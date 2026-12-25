//! Pure Sans-I/O `QdApp` state container and `QdEvent -> Vec<QdEffect>` reducer
//! ready to drive standalone `qd --kernel-root <path>` directly against `daemon.sock`.

use harness_core::ui::UiNode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::app::draft::DraftState;
use crate::app::omnibox::{EscapeAction, OmniboxArbiter, OmniboxSeat, SeatContext};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnView {
    pub id: String,
    pub role: String,
    pub text: String,
    pub status: String,
    pub at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingApproval {
    pub id: String,
    pub tool_name: String,
    pub summary: String,
    pub requested_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlashCommandEntry {
    pub name: String,
    pub description: String,
    pub annotation: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RewindPinEntry {
    pub key: String,
    pub turn_id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueuedPrompt {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UiSlotEntry {
    pub slot_id: String,
    pub node: UiNode,
}

/// Input events fed into [`QdApp::reduce`].
#[derive(Debug, Clone, PartialEq)]
pub enum QdEvent {
    Resize {
        cols: u16,
        rows: u16,
    },
    InsertText(String),
    Backspace,
    Delete,
    MoveLeft {
        extend: bool,
    },
    MoveRight {
        extend: bool,
    },
    MoveUp {
        extend: bool,
    },
    MoveDown {
        extend: bool,
    },
    Submit,
    Escape {
        now_ms: u64,
    },
    Approve {
        id: String,
        allow: bool,
        now_ms: u64,
    },
    PageUp,
    PageDown,
    ScrollTop,
    ScrollBottom,
    SessionViewLoaded {
        session_id: String,
        turns: Vec<TurnView>,
        rewind_pins: Vec<RewindPinEntry>,
        agent_busy: bool,
    },
    CommandCatalogLoaded(Vec<SlashCommandEntry>),
    UiSlotsUpdated(Vec<UiSlotEntry>),
    ApprovalRequested {
        approval: PendingApproval,
        now_ms: u64,
    },
    AuthStateChanged {
        required: bool,
        now_ms: u64,
    },
    ToggleOverlay {
        open: bool,
        now_ms: u64,
    },
    EnterHistoryNav,
    SelectRewindPin(usize),
}

/// Side effects emitted by [`QdApp::reduce`] for the shell/runtime loop to execute.
#[derive(Debug, Clone, PartialEq)]
pub enum QdEffect {
    RpcPost { path: String, body: Value },
    Repaint,
    Bell,
    Quit,
}

/// Pure Sans-I/O state machine for standalone `qd` mode.
#[derive(Debug, Clone)]
pub struct QdApp {
    pub kernel_root: String,
    pub session_id: Option<String>,
    pub turns: Vec<TurnView>,
    pub ui_slots: Vec<UiSlotEntry>,
    pub pending_approvals: Vec<PendingApproval>,
    pub command_catalog: Vec<SlashCommandEntry>,
    pub rewind_pins: Vec<RewindPinEntry>,
    pub rewind_index: Option<usize>,
    pub queue: Vec<QueuedPrompt>,
    pub draft: DraftState,
    pub omnibox: OmniboxArbiter,
    pub auth_required: bool,
    pub overlay_open: bool,
    pub focus_stolen: bool,
    pub agent_busy: bool,
    pub cancel_armed: bool,
    pub tape_scroll: usize,
    pub viewport_cols: u16,
    pub viewport_rows: u16,
    next_queue_seq: u64,
}

impl QdApp {
    pub fn new(kernel_root: impl Into<String>) -> Self {
        Self {
            kernel_root: kernel_root.into(),
            session_id: None,
            turns: Vec::new(),
            ui_slots: Vec::new(),
            pending_approvals: Vec::new(),
            command_catalog: Vec::new(),
            rewind_pins: Vec::new(),
            rewind_index: None,
            queue: Vec::new(),
            draft: DraftState::new(),
            omnibox: OmniboxArbiter::default(),
            auth_required: false,
            overlay_open: false,
            focus_stolen: false,
            agent_busy: false,
            cancel_armed: false,
            tape_scroll: 0,
            viewport_cols: 80,
            viewport_rows: 24,
            next_queue_seq: 1,
        }
    }

    pub fn seat_context(&self) -> SeatContext {
        SeatContext {
            auth_active: self.auth_required,
            overlay_open: self.overlay_open,
            ask_pending: !self.pending_approvals.is_empty(),
            slash_open: self.draft.text().starts_with('/') && !self.command_catalog.is_empty(),
            queue_len: self.queue.len(),
            has_mark: self.draft.selection().is_some(),
            has_focus_overlay: self.focus_stolen,
            draft_non_empty: !self.draft.is_empty(),
            cancel_armed: self.cancel_armed,
            history_nav_active: self.rewind_index.is_some(),
            agent_busy: self.agent_busy,
        }
    }

    pub fn active_seat(&self) -> OmniboxSeat {
        self.omnibox.active_seat(&self.seat_context())
    }

    /// Filter cached `/command` catalog entries matching the current slash draft prefix.
    pub fn matching_commands(&self) -> Vec<&SlashCommandEntry> {
        let Some(rest) = self.draft.text().strip_prefix('/') else {
            return Vec::new();
        };
        let query = rest.split_whitespace().next().unwrap_or("").to_lowercase();
        self.command_catalog
            .iter()
            .filter(|cmd| cmd.name.to_lowercase().starts_with(&query))
            .collect()
    }

    fn draft_wrap_width(&self) -> usize {
        (self.viewport_cols as usize).saturating_sub(5).max(1)
    }

    /// Pure deterministic reducer: applies `event` and returns effects to run.
    pub fn reduce(&mut self, event: QdEvent) -> Vec<QdEffect> {
        let mut effects = Vec::new();
        match event {
            QdEvent::Resize { cols, rows } => {
                self.viewport_cols = cols.max(1);
                self.viewport_rows = rows.max(1);
                effects.push(QdEffect::Repaint);
            }
            QdEvent::InsertText(text) => {
                self.cancel_armed = false;
                self.draft.insert_str(&text);
                effects.push(QdEffect::Repaint);
            }
            QdEvent::Backspace => {
                self.cancel_armed = false;
                if self.draft.backspace() {
                    effects.push(QdEffect::Repaint);
                }
            }
            QdEvent::Delete => {
                self.cancel_armed = false;
                if self.draft.delete() {
                    effects.push(QdEffect::Repaint);
                }
            }
            QdEvent::MoveLeft { extend } => {
                self.draft.move_left(extend);
                effects.push(QdEffect::Repaint);
            }
            QdEvent::MoveRight { extend } => {
                self.draft.move_right(extend);
                effects.push(QdEffect::Repaint);
            }
            QdEvent::MoveUp { extend } => {
                let w = self.draft_wrap_width();
                self.draft.move_up(w, extend);
                effects.push(QdEffect::Repaint);
            }
            QdEvent::MoveDown { extend } => {
                let w = self.draft_wrap_width();
                self.draft.move_down(w, extend);
                effects.push(QdEffect::Repaint);
            }
            QdEvent::Submit => {
                let trimmed = self.draft.text().trim().to_string();
                if trimmed.is_empty() {
                    return effects;
                }
                self.cancel_armed = false;
                self.draft.clear();

                if let Some(cmd_body) = trimmed.strip_prefix('/') {
                    let mut parts = cmd_body.splitn(2, char::is_whitespace);
                    let command = parts.next().unwrap_or("").to_string();
                    let args = parts.next().unwrap_or("").trim().to_string();
                    effects.push(QdEffect::RpcPost {
                        path: "/orpc/command/run".to_string(),
                        body: json!({
                            "sessionId": self.session_id,
                            "command": command,
                            "args": args,
                        }),
                    });
                } else if self.agent_busy {
                    let id = format!("q-{}", self.next_queue_seq);
                    self.next_queue_seq += 1;
                    self.queue.push(QueuedPrompt { id, text: trimmed });
                } else {
                    self.agent_busy = true;
                    effects.push(QdEffect::RpcPost {
                        path: "/orpc/session/prompt".to_string(),
                        body: json!({
                            "sessionId": self.session_id,
                            "text": trimmed,
                        }),
                    });
                }
                effects.push(QdEffect::Repaint);
            }
            QdEvent::Escape { now_ms: _ } => {
                let action = self.omnibox.unwind_escape(&self.seat_context());
                match action {
                    EscapeAction::ClearMark => {
                        self.draft.clear_mark();
                        effects.push(QdEffect::Repaint);
                    }
                    EscapeAction::CloseOverlay => {
                        self.overlay_open = false;
                        self.omnibox.on_cover_hidden();
                        effects.push(QdEffect::Repaint);
                    }
                    EscapeAction::BlurFocus => {
                        self.focus_stolen = false;
                        effects.push(QdEffect::Repaint);
                    }
                    EscapeAction::ClearDraft => {
                        self.draft.clear();
                        effects.push(QdEffect::Repaint);
                    }
                    EscapeAction::PopQueue => {
                        if let Some(popped) = self.queue.pop() {
                            self.draft.insert_str(&popped.text);
                            effects.push(QdEffect::Repaint);
                        }
                    }
                    EscapeAction::ArmCancel => {
                        self.cancel_armed = true;
                        effects.push(QdEffect::Repaint);
                    }
                    EscapeAction::ConfirmCancel => {
                        self.cancel_armed = false;
                        effects.push(QdEffect::RpcPost {
                            path: "/orpc/session/cancel".to_string(),
                            body: json!({ "sessionId": self.session_id }),
                        });
                        effects.push(QdEffect::Repaint);
                    }
                    EscapeAction::ExitHistoryNav => {
                        self.rewind_index = None;
                        effects.push(QdEffect::Repaint);
                    }
                    EscapeAction::None => {}
                }
            }
            QdEvent::Approve { id, allow, now_ms } => {
                if !self.omnibox.accepts_hotkey(OmniboxSeat::Ask, now_ms) {
                    effects.push(QdEffect::Bell);
                    return effects;
                }
                if let Some(pos) = self.pending_approvals.iter().position(|a| a.id == id) {
                    self.pending_approvals.remove(pos);
                    if self.pending_approvals.is_empty() {
                        self.omnibox.on_cover_hidden();
                    }
                    effects.push(QdEffect::RpcPost {
                        path: "/orpc/approval/resolve".to_string(),
                        body: json!({
                            "sessionId": self.session_id,
                            "approvalId": id,
                            "allow": allow,
                        }),
                    });
                    effects.push(QdEffect::Repaint);
                }
            }
            QdEvent::PageUp => {
                let step = (self.viewport_rows as usize / 2).max(1);
                self.tape_scroll = self.tape_scroll.saturating_add(step);
                effects.push(QdEffect::Repaint);
            }
            QdEvent::PageDown => {
                let step = (self.viewport_rows as usize / 2).max(1);
                self.tape_scroll = self.tape_scroll.saturating_sub(step);
                effects.push(QdEffect::Repaint);
            }
            QdEvent::ScrollTop => {
                self.tape_scroll = usize::MAX;
                effects.push(QdEffect::Repaint);
            }
            QdEvent::ScrollBottom => {
                self.tape_scroll = 0;
                effects.push(QdEffect::Repaint);
            }
            QdEvent::SessionViewLoaded {
                session_id,
                turns,
                rewind_pins,
                agent_busy,
            } => {
                self.session_id = Some(session_id);
                self.turns = turns;
                self.rewind_pins = rewind_pins;
                self.agent_busy = agent_busy;
                if !agent_busy {
                    self.cancel_armed = false;
                }
                effects.push(QdEffect::Repaint);
            }
            QdEvent::CommandCatalogLoaded(catalog) => {
                self.command_catalog = catalog;
                effects.push(QdEffect::Repaint);
            }
            QdEvent::UiSlotsUpdated(slots) => {
                self.ui_slots = slots;
                effects.push(QdEffect::Repaint);
            }
            QdEvent::ApprovalRequested { approval, now_ms } => {
                let was_empty = self.pending_approvals.is_empty();
                self.pending_approvals.push(approval);
                if was_empty {
                    self.omnibox.on_cover_shown(OmniboxSeat::Ask, now_ms);
                }
                effects.push(QdEffect::Repaint);
            }
            QdEvent::AuthStateChanged { required, now_ms } => {
                self.auth_required = required;
                if required {
                    self.omnibox.on_cover_shown(OmniboxSeat::Auth, now_ms);
                } else {
                    self.omnibox.on_cover_hidden();
                }
                effects.push(QdEffect::Repaint);
            }
            QdEvent::ToggleOverlay { open, now_ms } => {
                self.overlay_open = open;
                if open {
                    self.omnibox.on_cover_shown(OmniboxSeat::Overlay, now_ms);
                } else {
                    self.omnibox.on_cover_hidden();
                }
                effects.push(QdEffect::Repaint);
            }
            QdEvent::EnterHistoryNav => {
                if !self.rewind_pins.is_empty() {
                    self.rewind_index = Some(self.rewind_pins.len() - 1);
                    effects.push(QdEffect::Repaint);
                }
            }
            QdEvent::SelectRewindPin(idx) => {
                if let Some(pin) = self.rewind_pins.get(idx) {
                    self.rewind_index = Some(idx);
                    effects.push(QdEffect::RpcPost {
                        path: "/orpc/session/rewind".to_string(),
                        body: json!({
                            "sessionId": self.session_id,
                            "turnId": pin.turn_id,
                            "key": pin.key,
                        }),
                    });
                    effects.push(QdEffect::Repaint);
                }
            }
        }
        effects
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn submit_prompt_slash_command_and_busy_queueing() {
        let mut app = QdApp::new("/tmp/kernel");
        app.reduce(QdEvent::SessionViewLoaded {
            session_id: "sess-1".to_string(),
            turns: vec![],
            rewind_pins: vec![],
            agent_busy: false,
        });
        app.reduce(QdEvent::CommandCatalogLoaded(vec![
            SlashCommandEntry {
                name: "model".to_string(),
                description: "Switch model".to_string(),
                annotation: String::new(),
            },
            SlashCommandEntry {
                name: "compact".to_string(),
                description: "Compact session".to_string(),
                annotation: String::new(),
            },
        ]));

        // Slash command matching + dispatch
        app.reduce(QdEvent::InsertText("/mod".to_string()));
        assert_eq!(app.active_seat(), OmniboxSeat::Slash);
        assert_eq!(app.matching_commands().len(), 1);
        assert_eq!(app.matching_commands()[0].name, "model");

        app.reduce(QdEvent::InsertText("el gpt-5".to_string()));
        let fx = app.reduce(QdEvent::Submit);
        assert!(fx.iter().any(|e| matches!(
            e,
            QdEffect::RpcPost { path, body }
            if path == "/orpc/command/run" && body["command"] == "model" && body["args"] == "gpt-5"
        )));

        // Regular prompt dispatch sets agent_busy
        app.reduce(QdEvent::InsertText("hello daemon".to_string()));
        let fx = app.reduce(QdEvent::Submit);
        assert!(app.agent_busy);
        assert!(fx.iter().any(|e| matches!(
            e,
            QdEffect::RpcPost { path, body }
            if path == "/orpc/session/prompt" && body["text"] == "hello daemon"
        )));

        // Submitting while busy enqueues prompt instead of dispatching immediately
        app.reduce(QdEvent::InsertText("queued follow-up".to_string()));
        let fx = app.reduce(QdEvent::Submit);
        assert!(!fx.iter().any(|e| matches!(e, QdEffect::RpcPost { .. })));
        assert_eq!(app.queue.len(), 1);
        assert_eq!(app.active_seat(), OmniboxSeat::Queue);
    }

    #[test]
    fn approval_respects_cover_throttle_and_escape_unwinds_cleanly() {
        let mut app = QdApp::new("/tmp/kernel");
        app.reduce(QdEvent::SessionViewLoaded {
            session_id: "sess-2".to_string(),
            turns: vec![],
            rewind_pins: vec![RewindPinEntry {
                key: "p1".to_string(),
                turn_id: "t1".to_string(),
                text: "first prompt".to_string(),
            }],
            agent_busy: true,
        });

        // Approval cover appears at t=1000
        app.reduce(QdEvent::ApprovalRequested {
            approval: PendingApproval {
                id: "apr-1".to_string(),
                tool_name: "bash".to_string(),
                summary: "rm -rf /tmp/test".to_string(),
                requested_at_ms: 1_000,
            },
            now_ms: 1_000,
        });
        assert_eq!(app.active_seat(), OmniboxSeat::Ask);

        // Immediately pressing approve at t=1050 is throttled (VISIBLE != ARMED)
        let fx_early = app.reduce(QdEvent::Approve {
            id: "apr-1".to_string(),
            allow: true,
            now_ms: 1_050,
        });
        assert_eq!(fx_early, vec![QdEffect::Bell]);
        assert_eq!(app.pending_approvals.len(), 1);

        // After throttle window (t=1300), approve dispatches RPC
        let fx_armed = app.reduce(QdEvent::Approve {
            id: "apr-1".to_string(),
            allow: true,
            now_ms: 1_300,
        });
        assert!(fx_armed.iter().any(|e| matches!(
            e,
            QdEffect::RpcPost { path, body }
            if path == "/orpc/approval/resolve" && body["approvalId"] == "apr-1" && body["allow"] == true
        )));
        assert!(app.pending_approvals.is_empty());

        // Escape twice while busy arms then confirms cancel
        let fx1 = app.reduce(QdEvent::Escape { now_ms: 1_400 });
        assert!(app.cancel_armed);
        assert!(!fx1.iter().any(|e| matches!(e, QdEffect::RpcPost { .. })));

        let fx2 = app.reduce(QdEvent::Escape { now_ms: 1_450 });
        assert!(!app.cancel_armed);
        assert!(fx2.iter().any(|e| matches!(
            e,
            QdEffect::RpcPost { path, .. } if path == "/orpc/session/cancel"
        )));
    }
}
