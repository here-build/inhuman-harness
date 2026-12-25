pub mod agents_meter;
pub mod composer;
pub mod drawer;
pub mod pierre_diff;
pub mod speech;
pub mod statusline;
pub mod tape;
pub mod toast;
pub mod work_cell;

use ratatui::style::{Color, Modifier, Style};

use crate::theme::{
    default_theme, resolve_ratatui_style, BgP, ColorDepth, FgP, ResolveCtx, Role, StyleIntent,
    Theme,
};

pub use agents_meter::AgentsMeterReplicaWidget;
pub use composer::{
    soft_wrap_draft, ComposerReplicaChoice, ComposerReplicaCommandAction, ComposerReplicaFace,
    ComposerReplicaWidget, WrappedRow,
};
pub use drawer::{AgentRow, AgentsPeekWidget, AgentsReplicaDrawerWidget};
pub use pierre_diff::PierreDiffWidget;
pub use speech::{
    format_clock_12h, format_duration_compact, markdown_lines, markdown_lines_with_palette,
    CompactBlock, CompactWidget, FailureBlock, FailureWidget, RecallBlock, ReplicaRecallWidget,
    ReplicaThinkingBlock, ReplicaThinkingWidget, SpeechRole, SpeechWidget, ThinkingBlock,
};
pub use statusline::StatuslineReplicaWidget;
pub use tape::{compact_pin_draft, RewindPin, RewindPinsWidget, WaitPinWidget};
pub use toast::{ToastKind, ToastPlacement, ToastWidget};
pub use work_cell::{ReplicaWorkCellItem, ReplicaWorkCellWidget};

/// Resolved perceptual styles shared across all live Ratatui replica widgets.
#[derive(Debug, Clone)]
pub struct WidgetPalette {
    pub fg: Style,
    pub muted: Style,
    pub whisper: Style,
    pub emphasis: Style,
    pub code: Style,
    pub chrome: Style,
    pub border: Style,
    pub surface: Style,
    pub surface_bg: Style,
    pub error: Style,
    pub error_soft: Style,
    pub warning: Style,
    pub warning_soft: Style,
    pub success: Style,
    pub running: Style,
    pub attention: Style,
    pub accent: Style,
    pub diff_add: Style,
    pub diff_del: Style,
    pub diff_mod: Style,
    pub selected: Style,
    pub cursor: Style,
    theme: Theme,
    depth: ColorDepth,
}

impl Default for WidgetPalette {
    fn default() -> Self {
        Self::new(default_theme(), ColorDepth::Truecolor)
    }
}

impl WidgetPalette {
    pub fn new(theme: &Theme, depth: ColorDepth) -> Self {
        let resolve = |intent: StyleIntent| -> Style {
            let ctx = ResolveCtx::new(theme, depth);
            resolve_ratatui_style(theme, &intent, &ctx)
        };
        let fg_intent = |role: Role, prominence: f64, bold: bool| StyleIntent {
            role: Some(role),
            prominence: Some(prominence),
            bold,
            ..StyleIntent::default()
        };
        let accent = resolve(fg_intent(Role::Accent, FgP::PRIMARY, true));
        let surface_bg = resolve(StyleIntent {
            bg_role: Some(Role::Surface),
            bg_prominence: Some(BgP::PANEL),
            ..StyleIntent::default()
        });
        let cursor = match depth {
            ColorDepth::Mono => Style::default().add_modifier(Modifier::REVERSED),
            _ => {
                let ground = theme.ground_rgb();
                let cursor_fg = match depth {
                    ColorDepth::Truecolor => Color::Rgb(ground.r, ground.g, ground.b),
                    _ if theme.ground() < 0.5 => Color::Black,
                    _ => Color::White,
                };
                Style::default()
                    .fg(cursor_fg)
                    .bg(accent.fg.unwrap_or(Color::Cyan))
            }
        };

        Self {
            fg: resolve(fg_intent(Role::Foreground, FgP::PRIMARY, false)),
            muted: resolve(fg_intent(Role::Muted, FgP::SECONDARY, false)),
            whisper: resolve(fg_intent(Role::Muted, FgP::GHOST, false)),
            emphasis: resolve(fg_intent(Role::Emphasis, FgP::PRIMARY, true)),
            code: resolve(fg_intent(Role::Code, FgP::PRIMARY, false)),
            chrome: resolve(fg_intent(Role::Chrome, FgP::SECONDARY, false)),
            border: resolve(fg_intent(Role::Border, FgP::RISING, false)),
            surface: resolve(StyleIntent {
                role: Some(Role::Foreground),
                prominence: Some(FgP::PRIMARY),
                bg_role: Some(Role::Surface),
                bg_prominence: Some(BgP::PANEL),
                ..StyleIntent::default()
            }),
            surface_bg,
            error: resolve(fg_intent(Role::Error, FgP::PRIMARY, true)),
            error_soft: resolve(fg_intent(Role::Error, FgP::SECONDARY, false)),
            warning: resolve(fg_intent(Role::Warning, FgP::PRIMARY, true)),
            warning_soft: resolve(fg_intent(Role::Warning, FgP::SECONDARY, false)),
            success: resolve(fg_intent(Role::Success, FgP::PRIMARY, true)),
            running: resolve(fg_intent(Role::Running, FgP::PRIMARY, true)),
            attention: resolve(fg_intent(Role::Attention, FgP::PRIMARY, true)),
            accent,
            diff_add: resolve(fg_intent(Role::DiffAdd, FgP::PRIMARY, false)),
            diff_del: resolve(fg_intent(Role::DiffDel, FgP::PRIMARY, false)),
            diff_mod: resolve(fg_intent(Role::DiffMod, FgP::PRIMARY, false)),
            selected: resolve(StyleIntent {
                role: Some(Role::Foreground),
                prominence: Some(FgP::PRIMARY),
                selected: true,
                ..StyleIntent::default()
            }),
            cursor,
            theme: theme.clone(),
            depth,
        }
    }

    pub fn role(&self, role: Role, prominence: f64, bold: bool) -> Style {
        let ctx = ResolveCtx::new(&self.theme, self.depth);
        resolve_ratatui_style(
            &self.theme,
            &StyleIntent {
                role: Some(role),
                prominence: Some(prominence),
                bold,
                ..StyleIntent::default()
            },
            &ctx,
        )
    }

    pub fn role_bg(
        &self,
        fg_role: Role,
        fg_prominence: f64,
        bg_role: Role,
        bg_prominence: f64,
        bold: bool,
        selected: bool,
    ) -> Style {
        let ctx = ResolveCtx::new(&self.theme, self.depth);
        resolve_ratatui_style(
            &self.theme,
            &StyleIntent {
                role: Some(fg_role),
                prominence: Some(fg_prominence),
                bg_role: Some(bg_role),
                bg_prominence: Some(bg_prominence),
                bold,
                selected,
                ..StyleIntent::default()
            },
            &ctx,
        )
    }
}
