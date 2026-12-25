//! Replica-facing statusline widget rendering model/connection, note, and git-root highlighted cwd.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::widgets::Widget;
use unicode_width::UnicodeWidthStr;

use crate::widgets::WidgetPalette;

/// Replica-facing statusline widget used by `PaintReplica::render_ratatui`.
pub struct StatuslineReplicaWidget<'a> {
    pub left: &'a str,
    pub note: &'a str,
    pub cwd: &'a str,
    pub cwd_root: &'a str,
    pub palette: WidgetPalette,
}

impl<'a> StatuslineReplicaWidget<'a> {
    pub fn new(left: &'a str, note: &'a str, cwd: &'a str, cwd_root: &'a str) -> Self {
        Self {
            left,
            note,
            cwd,
            cwd_root,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }
}

impl Widget for StatuslineReplicaWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let mut left_spans = Vec::new();
        if !self.left.is_empty() {
            left_spans.push(Span::styled(self.left, self.palette.chrome));
        }
        if !self.note.is_empty() {
            if !left_spans.is_empty() {
                left_spans.push(Span::styled(" · ", self.palette.whisper));
            }
            left_spans.push(Span::styled(self.note, self.palette.warning_soft));
        }
        buf.set_line(area.left(), area.top(), &Line::from(left_spans), area.width);

        if !self.cwd.is_empty() {
            let cw = self.cwd.width() as u16;
            if cw + 2 < area.width {
                let rx = area.right().saturating_sub(cw);
                if !self.cwd_root.is_empty() && self.cwd.starts_with(self.cwd_root) {
                    let rest = &self.cwd[self.cwd_root.len()..];
                    let right_line = Line::from(vec![
                        Span::styled(self.cwd_root, self.palette.emphasis),
                        Span::styled(rest, self.palette.muted),
                    ]);
                    buf.set_line(rx, area.top(), &right_line, cw);
                } else {
                    buf.set_stringn(
                        rx,
                        area.top(),
                        self.cwd,
                        cw as usize,
                        self.palette.muted,
                    );
                }
            }
        }
    }
}
