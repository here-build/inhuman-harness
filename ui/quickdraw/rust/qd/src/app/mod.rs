//! Pure Sans-I/O application state, draft editing, omnibox seat arbitration, and reducer
//! for standalone native `qd --kernel-root <path>` mode.

pub mod draft;
pub mod omnibox;
pub mod state;

pub use draft::DraftState;
pub use omnibox::{EscapeAction, OmniboxArbiter, OmniboxSeat, SeatContext};
pub use state::{
    PendingApproval, QdApp, QdEffect, QdEvent, QueuedPrompt, RewindPinEntry, SlashCommandEntry,
    TurnView, UiSlotEntry,
};
