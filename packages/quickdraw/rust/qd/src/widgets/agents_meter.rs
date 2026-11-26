//! Replica-facing closed subagents meter widget.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::widgets::Widget;
use unicode_width::UnicodeWidthStr;

use crate::widgets::WidgetPalette;

/// Replica-facing 1-row closed subagent meter (`PaintReplica::render_ratatui`).
pub struct AgentsMeterReplicaWidget<'a> {
    pub left: &'a str,
    pub right: &'a str,
    pub palette: WidgetPalette,
}

impl<'a> AgentsMeterReplicaWidget<'a> {
    pub fn new(left: &'a str, right: &'a str) -> Self {
        Self {
            left,
            right,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }
}

impl Widget for AgentsMeterReplicaWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let line = Line::from(vec![
            Span::styled("  ◈ ", self.palette.accent),
            Span::styled(self.left, self.palette.emphasis),
        ]);
        buf.set_line(area.left(), area.top(), &line, area.width);

        if !self.right.is_empty() {
            let rw = self.right.width() as u16;
            if rw + 4 < area.width {
                buf.set_stringn(
                    area.right().saturating_sub(rw),
                    area.top(),
                    self.right,
                    rw as usize,
                    self.palette.muted,
                );
            }
        }
    }
}
