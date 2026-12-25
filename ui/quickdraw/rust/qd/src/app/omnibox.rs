//! Six-layer omnibox seat priority arbiter (`Auth > Overlay > Ask > Slash > Queue > Idle`),
//! `VISIBLE != ARMED` cover throttle, and full `Escape` unwind cascade.

/// Strict 6-layer seat priority for the composer omnibox.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum OmniboxSeat {
    Idle = 0,
    Queue = 1,
    Slash = 2,
    Ask = 3,
    Overlay = 4,
    Auth = 5,
}

impl OmniboxSeat {
    /// Covers that steal confirmation hotkeys and therefore enforce `VISIBLE != ARMED`.
    pub fn is_throttled_cover(self) -> bool {
        matches!(self, Self::Auth | Self::Overlay | Self::Ask)
    }
}

/// Snapshot of UI flags consumed by [`OmniboxArbiter`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SeatContext {
    pub auth_active: bool,
    pub overlay_open: bool,
    pub ask_pending: bool,
    pub slash_open: bool,
    pub queue_len: usize,
    pub has_mark: bool,
    pub has_focus_overlay: bool,
    pub draft_non_empty: bool,
    pub cancel_armed: bool,
    pub history_nav_active: bool,
    pub agent_busy: bool,
}

/// Ordered result of pressing `Escape` in the omnibox unwind cascade.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EscapeAction {
    ClearMark,
    CloseOverlay,
    BlurFocus,
    ClearDraft,
    PopQueue,
    ArmCancel,
    ConfirmCancel,
    ExitHistoryNav,
    None,
}

const DEFAULT_COVER_THROTTLE_MS: u64 = 250;

/// Pure Sans-I/O seat arbiter with `VISIBLE != ARMED` cover-hotkey throttling.
#[derive(Debug, Clone)]
pub struct OmniboxArbiter {
    cover_throttle_ms: u64,
    active_cover: Option<(OmniboxSeat, u64)>,
}

impl Default for OmniboxArbiter {
    fn default() -> Self {
        Self::new(DEFAULT_COVER_THROTTLE_MS)
    }
}

impl OmniboxArbiter {
    pub fn new(cover_throttle_ms: u64) -> Self {
        Self {
            cover_throttle_ms,
            active_cover: None,
        }
    }

    pub fn cover_throttle_ms(&self) -> u64 {
        self.cover_throttle_ms
    }

    /// Resolve the winning seat under `Auth > Overlay > Ask > Slash > Queue > Idle`.
    pub fn active_seat(&self, ctx: &SeatContext) -> OmniboxSeat {
        if ctx.auth_active {
            OmniboxSeat::Auth
        } else if ctx.overlay_open {
            OmniboxSeat::Overlay
        } else if ctx.ask_pending {
            OmniboxSeat::Ask
        } else if ctx.slash_open {
            OmniboxSeat::Slash
        } else if ctx.queue_len > 0 {
            OmniboxSeat::Queue
        } else {
            OmniboxSeat::Idle
        }
    }

    /// Record that a throttled cover (`Auth`, `Overlay`, `Ask`) just became visible.
    /// Until `now_ms >= shown_at_ms + cover_throttle_ms`, `VISIBLE != ARMED`.
    pub fn on_cover_shown(&mut self, seat: OmniboxSeat, now_ms: u64) {
        if seat.is_throttled_cover() {
            self.active_cover = Some((seat, now_ms));
        }
    }

    pub fn on_cover_hidden(&mut self) {
        self.active_cover = None;
    }

    pub fn is_cover_visible(&self) -> bool {
        self.active_cover.is_some()
    }

    /// True only once the visible cover has aged past `cover_throttle_ms`.
    pub fn is_cover_armed(&self, now_ms: u64) -> bool {
        match self.active_cover {
            Some((_, shown_at)) => now_ms.saturating_sub(shown_at) >= self.cover_throttle_ms,
            None => false,
        }
    }

    /// Whether a hotkey targeting `seat` may execute at `now_ms`.
    /// For throttled covers (`Auth`, `Overlay`, `Ask`), rejects accidental keystrokes
    /// while the cover is visible but not yet armed (`VISIBLE != ARMED`).
    pub fn accepts_hotkey(&self, seat: OmniboxSeat, now_ms: u64) -> bool {
        if !seat.is_throttled_cover() {
            return true;
        }
        match self.active_cover {
            Some((cover_seat, shown_at)) if cover_seat == seat => {
                now_ms.saturating_sub(shown_at) >= self.cover_throttle_ms
            }
            Some(_) => false,
            None => true,
        }
    }

    /// Full `Escape` unwind cascade:
    /// `mark -> overlay -> focus -> esc_clear_draft -> pop_queue -> arm_cancel -> history_nav`.
    pub fn unwind_escape(&self, ctx: &SeatContext) -> EscapeAction {
        if ctx.has_mark {
            EscapeAction::ClearMark
        } else if ctx.overlay_open {
            EscapeAction::CloseOverlay
        } else if ctx.has_focus_overlay {
            EscapeAction::BlurFocus
        } else if ctx.draft_non_empty {
            EscapeAction::ClearDraft
        } else if ctx.queue_len > 0 {
            EscapeAction::PopQueue
        } else if ctx.agent_busy {
            if ctx.cancel_armed {
                EscapeAction::ConfirmCancel
            } else {
                EscapeAction::ArmCancel
            }
        } else if ctx.history_nav_active {
            EscapeAction::ExitHistoryNav
        } else {
            EscapeAction::None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seat_priority_is_strictly_auth_overlay_ask_slash_queue_idle() {
        let arbiter = OmniboxArbiter::default();
        let mut ctx = SeatContext {
            auth_active: true,
            overlay_open: true,
            ask_pending: true,
            slash_open: true,
            queue_len: 2,
            ..SeatContext::default()
        };
        assert_eq!(arbiter.active_seat(&ctx), OmniboxSeat::Auth);

        ctx.auth_active = false;
        assert_eq!(arbiter.active_seat(&ctx), OmniboxSeat::Overlay);

        ctx.overlay_open = false;
        assert_eq!(arbiter.active_seat(&ctx), OmniboxSeat::Ask);

        ctx.ask_pending = false;
        assert_eq!(arbiter.active_seat(&ctx), OmniboxSeat::Slash);

        ctx.slash_open = false;
        assert_eq!(arbiter.active_seat(&ctx), OmniboxSeat::Queue);

        ctx.queue_len = 0;
        assert_eq!(arbiter.active_seat(&ctx), OmniboxSeat::Idle);
    }

    #[test]
    fn visible_is_not_armed_cover_throttle() {
        let mut arbiter = OmniboxArbiter::new(300);
        arbiter.on_cover_shown(OmniboxSeat::Ask, 1_000);

        assert!(arbiter.is_cover_visible());
        assert!(!arbiter.is_cover_armed(1_000));
        assert!(!arbiter.is_cover_armed(1_299));
        assert!(!arbiter.accepts_hotkey(OmniboxSeat::Ask, 1_299));

        assert!(arbiter.is_cover_armed(1_300));
        assert!(arbiter.accepts_hotkey(OmniboxSeat::Ask, 1_300));

        // Non-matching cover seat is still rejected while Ask cover owns the seat.
        assert!(!arbiter.accepts_hotkey(OmniboxSeat::Auth, 1_500));

        arbiter.on_cover_hidden();
        assert!(!arbiter.is_cover_visible());
        assert!(!arbiter.is_cover_armed(1_500));
    }

    #[test]
    fn escape_unwind_cascade_follows_exact_order() {
        let arbiter = OmniboxArbiter::default();
        let mut ctx = SeatContext {
            has_mark: true,
            overlay_open: true,
            has_focus_overlay: true,
            draft_non_empty: true,
            queue_len: 1,
            agent_busy: true,
            cancel_armed: false,
            history_nav_active: true,
            ..SeatContext::default()
        };

        assert_eq!(arbiter.unwind_escape(&ctx), EscapeAction::ClearMark);
        ctx.has_mark = false;

        assert_eq!(arbiter.unwind_escape(&ctx), EscapeAction::CloseOverlay);
        ctx.overlay_open = false;

        assert_eq!(arbiter.unwind_escape(&ctx), EscapeAction::BlurFocus);
        ctx.has_focus_overlay = false;

        assert_eq!(arbiter.unwind_escape(&ctx), EscapeAction::ClearDraft);
        ctx.draft_non_empty = false;

        assert_eq!(arbiter.unwind_escape(&ctx), EscapeAction::PopQueue);
        ctx.queue_len = 0;

        assert_eq!(arbiter.unwind_escape(&ctx), EscapeAction::ArmCancel);
        ctx.cancel_armed = true;

        assert_eq!(arbiter.unwind_escape(&ctx), EscapeAction::ConfirmCancel);
        ctx.agent_busy = false;
        ctx.cancel_armed = false;

        assert_eq!(arbiter.unwind_escape(&ctx), EscapeAction::ExitHistoryNav);
        ctx.history_nav_active = false;

        assert_eq!(arbiter.unwind_escape(&ctx), EscapeAction::None);
    }
}
