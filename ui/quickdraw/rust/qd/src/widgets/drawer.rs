//! Subagents drawer and focused-agent peek plaque rendered for `PaintReplica`.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Widget};
use unicode_width::UnicodeWidthStr;

use crate::theme::{BgP, FgP, Role};
use crate::widgets::WidgetPalette;

/// One drawer row. `kind` is `call`, `bot`, or `session`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentRow {
    pub key: String,
    pub kind: String,
    pub name: String,
    pub recap: String,
    pub indent: i64,
    pub mark: String,
    pub model: String,
    pub ask_line: String,
    pub unfinished: String,
    pub notifies: Vec<String>,
    pub result: String,
    pub current: bool,
}

/// Replica-facing open subagents drawer (`PaintReplica::render_ratatui`).
pub struct AgentsReplicaDrawerWidget<'a> {
    pub header_left: &'a str,
    pub header_right: &'a str,
    pub rows: &'a [AgentRow],
    pub focus_key: &'a str,
    pub scroll: usize,
    pub palette: WidgetPalette,
}

impl<'a> AgentsReplicaDrawerWidget<'a> {
    pub fn new(
        header_left: &'a str,
        header_right: &'a str,
        rows: &'a [AgentRow],
        focus_key: &'a str,
        scroll: usize,
    ) -> Self {
        Self {
            header_left,
            header_right,
            rows,
            focus_key,
            scroll,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }
}

impl Widget for AgentsReplicaDrawerWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let title_str = if self.header_left.is_empty() {
            " Agents ".to_string()
        } else {
            format!(" {} ", self.header_left)
        };
        let block = Block::default()
            .title(Line::from(Span::styled(title_str, self.palette.accent)))
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(self.palette.border)
            .style(self.palette.surface);
        let inner = block.inner(area);
        block.render(area, buf);
        if inner.is_empty() {
            return;
        }

        let mut y = inner.top();
        for row in self.rows.iter().skip(self.scroll) {
            if y >= inner.bottom() {
                break;
            }
            let focused = !self.focus_key.is_empty() && row.key == self.focus_key;
            let row_base = if focused {
                self.palette
                    .role_bg(Role::Foreground, FgP::PRIMARY, Role::Surface, BgP::PANEL, false, true)
            } else {
                self.palette.surface
            };
            let with_bg = |base: Style| -> Style {
                match row_base.bg {
                    Some(bg) => base.bg(bg),
                    None => base,
                }
            };
            if focused {
                for x in inner.left()..inner.right() {
                    if let Some(cell) = buf.cell_mut((x, y)) {
                        cell.set_style(row_base);
                    }
                }
            }
            let (sigil, sigil_style) = match row.mark.as_str() {
                "live" | "●" => ("●", self.palette.running),
                "waiting" | "ask" | "?" => ("?", self.palette.warning),
                "fail" | "failed" | "■" => ("■", self.palette.error),
                _ => ("✓", self.palette.success),
            };
            let tree_pad = "  ".repeat(row.indent.max(0) as usize);
            let mut spans = vec![
                Span::styled(
                    if focused { "▸ " } else { "  " },
                    with_bg(self.palette.accent),
                ),
                Span::styled(tree_pad, row_base),
                Span::styled(format!("{sigil} "), with_bg(sigil_style)),
                Span::styled(row.name.clone(), with_bg(self.palette.emphasis)),
            ];
            if !row.recap.is_empty() {
                spans.push(Span::styled(
                    format!(" — {}", row.recap),
                    with_bg(self.palette.muted),
                ));
            }
            buf.set_line(inner.left(), y, &Line::from(spans), inner.width);

            if !row.model.is_empty() {
                let ew = row.model.width() as u16;
                if ew + 4 < inner.width {
                    buf.set_stringn(
                        inner.right().saturating_sub(ew),
                        y,
                        &row.model,
                        ew as usize,
                        with_bg(self.palette.whisper),
                    );
                }
            }
            y += 1;
        }
    }
}

/// Peek plaque widget for the focused subagent in the open Agents drawer.
pub struct AgentsPeekWidget<'a> {
    pub row: &'a AgentRow,
    pub palette: WidgetPalette,
}

impl<'a> AgentsPeekWidget<'a> {
    pub fn new(row: &'a AgentRow) -> Self {
        Self {
            row,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }
}

impl Widget for AgentsPeekWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let block = Block::default()
            .title(Line::from(Span::styled(
                format!(" {} ", self.row.name),
                self.palette.accent,
            )))
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(self.palette.border)
            .style(self.palette.surface);
        let inner = block.inner(area);
        block.render(area, buf);
        if inner.is_empty() {
            return;
        }

        let mut y = inner.top();
        if !self.row.ask_line.is_empty() && y < inner.bottom() {
            buf.set_stringn(
                inner.left(),
                y,
                format!("? {}", self.row.ask_line),
                inner.width as usize,
                self.palette.warning,
            );
            y += 1;
        }
        if !self.row.unfinished.is_empty() && y < inner.bottom() {
            buf.set_stringn(
                inner.left(),
                y,
                &self.row.unfinished,
                inner.width as usize,
                self.palette.error_soft,
            );
            y += 1;
        }
        for line in self
            .row
            .result
            .lines()
            .chain(self.row.recap.lines())
            .filter(|l: &&str| !l.trim().is_empty())
        {
            if y >= inner.bottom() {
                break;
            }
            buf.set_stringn(
                inner.left(),
                y,
                line,
                inner.width as usize,
                self.palette.fg,
            );
            y += 1;
        }
    }
}
