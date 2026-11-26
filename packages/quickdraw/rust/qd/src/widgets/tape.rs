//! Replica-facing rewind pin and wait pin widgets.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::widgets::Widget;

use crate::widgets::speech::format_duration_compact;
use crate::widgets::WidgetPalette;

/// One rewind neighbor the host already chose.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RewindPin {
    pub key: String,
    pub text: String,
}

/// First line, collapsed spaces. A multiline prompt keeps an ellipsis.
pub fn compact_pin_draft(prompt: &str) -> String {
    let first = prompt.split('\n').next().unwrap_or("");
    let mut collapsed = String::new();
    let mut gap = false;
    for ch in first.chars() {
        if ch.is_whitespace() {
            gap = !collapsed.is_empty();
            continue;
        }
        if gap {
            collapsed.push(' ');
            gap = false;
        }
        collapsed.push(ch);
    }
    if prompt.contains('\n') {
        collapsed.push('…');
    }
    collapsed
}

/// Rewind pins widget rendering past or future rewind pins at the top/bottom of the tape.
pub struct RewindPinsWidget<'a> {
    pub pins: &'a [RewindPin],
    pub palette: WidgetPalette,
}

impl<'a> RewindPinsWidget<'a> {
    pub fn new(pins: &'a [RewindPin]) -> Self {
        Self {
            pins,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }

    pub fn height(&self) -> u16 {
        self.pins.len() as u16
    }
}

impl Widget for RewindPinsWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        for (i, pin) in self.pins.iter().enumerate() {
            let y = area.top() + i as u16;
            if y >= area.bottom() {
                break;
            }
            let spans = vec![
                Span::styled("  │ ", self.palette.border),
                Span::styled(compact_pin_draft(&pin.text), self.palette.muted),
            ];
            buf.set_line(area.left(), y, &Line::from(spans), area.width);
        }
    }
}

/// Wait/spinner pin widget rendered at the bottom of the tape when the harness is working.
pub struct WaitPinWidget<'a> {
    pub status: &'a str,
    pub error: &'a str,
    pub started_at: Option<f64>,
    pub retry_until_ms: Option<f64>,
    pub now_ms: f64,
    pub palette: WidgetPalette,
}

impl<'a> WaitPinWidget<'a> {
    pub fn new(
        status: &'a str,
        error: &'a str,
        started_at: Option<f64>,
        retry_until_ms: Option<f64>,
        now_ms: f64,
    ) -> Self {
        Self {
            status,
            error,
            started_at,
            retry_until_ms,
            now_ms,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }
}

impl Widget for WaitPinWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let mut spans = vec![
            Span::styled("  ◐ ", self.palette.running),
            Span::styled(
                if self.status.is_empty() {
                    "Working..."
                } else {
                    self.status
                },
                self.palette.muted,
            ),
        ];
        if let Some(start) = self.started_at.filter(|s| s.is_finite()) {
            if self.now_ms >= start {
                spans.push(Span::styled(
                    format!(" · {}", format_duration_compact(self.now_ms - start)),
                    self.palette.whisper,
                ));
            }
        }
        if let Some(until) = self.retry_until_ms.filter(|u| u.is_finite()) {
            if until > self.now_ms {
                spans.push(Span::styled(
                    format!(" (retry in {})", format_duration_compact(until - self.now_ms)),
                    self.palette.warning_soft,
                ));
            }
        }
        if !self.error.is_empty() {
            spans.push(Span::styled(
                format!(" — {}", self.error),
                self.palette.error_soft,
            ));
        }
        buf.set_line(area.left(), area.top(), &Line::from(spans), area.width);
    }
}
