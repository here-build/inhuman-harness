//! Replica work cell widget for tool calls, scheme REPL, loop, ask, wait, sigils, and all 9 receipt kinds.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Modifier;
use ratatui::text::{Line, Span};
use ratatui::widgets::Widget;
use serde_json::Value;
use unicode_width::UnicodeWidthStr;

use crate::embed::guess_lang;
use crate::syntax;
use crate::widgets::pierre_diff::PierreDiffWidget;
use crate::widgets::speech::{markdown_lines_with_palette, parse_hex_color, wrap_styled_lines};
use crate::widgets::WidgetPalette;

/// Replica work cell item constructed from `PaintReplica` `Tool`/`Scheme`/`Loop`/`Ask`/`Wait` nodes.
#[derive(Debug, Clone)]
pub struct ReplicaWorkCellItem {
    pub id: u32,
    pub kind_str: String,
    pub name: String,
    pub object: String,
    pub status_text: String,
    pub caption: String,
    pub state: String,
    pub indent: usize,
    pub agent: bool,
    pub pretty_block: String,
    pub receipt_kind: String,
    pub receipt_text: String,
    pub diff_old: String,
    pub diff_new: String,
    pub diff_path: String,
    pub diff_line_start: usize,
    pub collapsed: bool,
}

impl ReplicaWorkCellItem {
    #[allow(clippy::too_many_arguments)]
    pub fn from_replica_fields(
        id: u32,
        kind_str: &str,
        name: &str,
        object: &str,
        status_text: &str,
        caption: &str,
        state: &str,
        indent: usize,
        agent: bool,
        pretty_block: &str,
        receipt_kind: &str,
        receipt_text: &str,
        diff_old: &str,
        diff_new: &str,
        diff_path: &str,
        diff_line_start: usize,
        collapsed: bool,
    ) -> Self {
        Self {
            id,
            kind_str: kind_str.to_string(),
            name: name.to_string(),
            object: object.to_string(),
            status_text: status_text.to_string(),
            caption: caption.to_string(),
            state: state.to_string(),
            indent,
            agent,
            pretty_block: pretty_block.to_string(),
            receipt_kind: receipt_kind.to_string(),
            receipt_text: receipt_text.to_string(),
            diff_old: diff_old.to_string(),
            diff_new: diff_new.to_string(),
            diff_path: diff_path.to_string(),
            diff_line_start,
            collapsed,
        }
    }
}

pub struct ReplicaWorkCellWidget<'a> {
    pub cell: &'a ReplicaWorkCellItem,
    pub max_receipt_lines: usize,
    pub palette: WidgetPalette,
}

impl<'a> ReplicaWorkCellWidget<'a> {
    pub fn new(cell: &'a ReplicaWorkCellItem) -> Self {
        Self {
            cell,
            max_receipt_lines: 18,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }

    pub fn with_max_receipt_lines(mut self, max_lines: usize) -> Self {
        self.max_receipt_lines = max_lines;
        self
    }

    fn is_shell(&self) -> bool {
        self.cell.name == "shell"
            || self.cell.name == "Bash"
            || self.cell.receipt_kind == "shell"
    }

    fn is_failed(&self) -> bool {
        matches!(self.cell.state.as_str(), "fail" | "failed")
    }

    fn receipt_indent_cols(&self) -> u16 {
        (4 + self.cell.indent * 2) as u16
    }

    fn syntax_lang(&self, text: &str) -> &'static str {
        if self.cell.kind_str == "scheme" || self.cell.receipt_kind == "scheme" {
            "scheme"
        } else if self.is_shell() {
            "bash"
        } else {
            syntax::lang_for_path(&self.cell.object)
                .or_else(|| syntax::lang_for_path(&self.cell.diff_path))
                .or_else(|| guess_lang(text))
                .unwrap_or("text")
        }
    }

    fn push_highlighted_code_lines(
        &self,
        text: &str,
        lang: &str,
        out: &mut Vec<Line<'static>>,
    ) {
        let fallback_style = self.palette.code;
        for tl in syntax::highlight(text, lang) {
            let mut spans = Vec::with_capacity(tl.len());
            for tok in tl {
                let mut st = tok
                    .color
                    .as_deref()
                    .and_then(parse_hex_color)
                    .map_or(fallback_style, |c| ratatui::style::Style::default().fg(c));
                if tok.bold {
                    st = st.add_modifier(Modifier::BOLD);
                }
                if tok.italic {
                    st = st.add_modifier(Modifier::ITALIC);
                }
                spans.push(Span::styled(tok.text, st));
            }
            out.push(Line::from(spans));
        }
    }

    fn build_receipt_lines(&self, content_width: Option<u16>) -> Vec<Line<'static>> {
        if self.cell.collapsed {
            return Vec::new();
        }
        let mut lines: Vec<Line<'static>> = Vec::new();
        let text_style = if self.cell.receipt_kind == "error" || self.is_failed() {
            self.palette.error_soft
        } else {
            self.palette.muted
        };

        match self.cell.receipt_kind.as_str() {
            "none" | "diff" => {}
            "text" | "error" => {
                for raw in self.cell.receipt_text.lines() {
                    lines.push(Line::from(Span::styled(raw.to_string(), text_style)));
                }
            }
            "stream" => {
                for raw in self.cell.receipt_text.lines() {
                    lines.push(Line::from(Span::styled(raw.to_string(), text_style)));
                }
            }
            "markdown" => {
                lines.extend(markdown_lines_with_palette(
                    &self.cell.receipt_text,
                    None,
                    &self.palette,
                ));
            }
            "syntax" | "shell" | "scheme" => {
                let lang = self.syntax_lang(&self.cell.receipt_text);
                self.push_highlighted_code_lines(&self.cell.receipt_text, lang, &mut lines);
            }
            "number" | "boolean" => {
                for raw in self.cell.receipt_text.lines() {
                    let trimmed = raw.trim();
                    if !trimmed.is_empty() {
                        lines.push(Line::from(Span::styled(
                            trimmed.to_string(),
                            self.palette.code,
                        )));
                    }
                }
            }
            "parts" => {
                if let Ok(Value::Array(items)) =
                    serde_json::from_str::<Value>(&self.cell.receipt_text)
                {
                    for item in items {
                        let Some(obj) = item.as_object() else {
                            continue;
                        };
                        let pkind = obj.get("kind").and_then(Value::as_str).unwrap_or("text");
                        let ptext = obj.get("text").and_then(Value::as_str).unwrap_or("");
                        if ptext.is_empty() {
                            continue;
                        }
                        match pkind {
                            "markdown" => lines.extend(markdown_lines_with_palette(
                                ptext,
                                None,
                                &self.palette,
                            )),
                            "syntax" => {
                                let lang = self.syntax_lang(ptext);
                                self.push_highlighted_code_lines(ptext, lang, &mut lines);
                            }
                            "number" | "boolean" => {
                                lines.push(Line::from(Span::styled(
                                    ptext.trim().to_string(),
                                    self.palette.code,
                                )));
                            }
                            _ => {
                                for raw in ptext.lines() {
                                    lines.push(Line::from(Span::styled(
                                        raw.to_string(),
                                        text_style,
                                    )));
                                }
                            }
                        }
                    }
                } else {
                    for raw in self.cell.receipt_text.lines() {
                        lines.push(Line::from(Span::styled(raw.to_string(), text_style)));
                    }
                }
            }
            _ => {
                for raw in self.cell.receipt_text.lines() {
                    lines.push(Line::from(Span::styled(raw.to_string(), text_style)));
                }
            }
        }

        let wrapped = match content_width {
            Some(w) if w > 0 => wrap_styled_lines(&lines, w),
            _ => lines,
        };

        if self.cell.receipt_kind == "stream" && wrapped.len() > self.max_receipt_lines {
            let start = wrapped.len() - self.max_receipt_lines;
            wrapped[start..].to_vec()
        } else {
            wrapped.into_iter().take(self.max_receipt_lines).collect()
        }
    }

    pub fn height(&self) -> u16 {
        self.height_for_width(u16::MAX)
    }

    pub fn height_for_width(&self, width: u16) -> u16 {
        let mut h = 1u16;
        if !self.cell.caption.is_empty() {
            h = h.saturating_add(1);
        }
        if !self.cell.pretty_block.trim().is_empty() && !self.cell.collapsed {
            let pb = self.cell.pretty_block.lines().count().min(12) as u16;
            h = h.saturating_add(pb);
        }
        if !self.cell.collapsed {
            if self.cell.receipt_kind == "diff" {
                let dw = PierreDiffWidget::from_old_new(
                    &self.cell.diff_path,
                    &self.cell.diff_old,
                    &self.cell.diff_new,
                    self.cell.diff_line_start,
                );
                h = h.saturating_add(dw.height().min(self.max_receipt_lines as u16));
            } else {
                let cw = if width == u16::MAX {
                    None
                } else {
                    Some(width.saturating_sub(self.receipt_indent_cols()).max(1))
                };
                h = h.saturating_add(self.build_receipt_lines(cw).len() as u16);
            }
        }
        h
    }
}

impl Widget for ReplicaWorkCellWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let indent_pad = "  ".repeat(self.cell.indent);
        let is_shell = self.is_shell();
        let failed = self.is_failed();
        let (sigil, sigil_style) = match self.cell.state.as_str() {
            "fail" | "failed" => ("■", self.palette.error),
            "ask" => ("?", self.palette.warning),
            "judging" => ("?", self.palette.running),
            "live" => {
                let s = match self.cell.kind_str.as_str() {
                    "scheme" => "λ",
                    "loop" => "↻",
                    "ask" => "?",
                    "wait" => "·",
                    _ if is_shell => "$",
                    _ => "·",
                };
                (s, self.palette.running)
            }
            _ => {
                let s = match self.cell.kind_str.as_str() {
                    "scheme" => "λ",
                    "loop" => "↻",
                    "ask" => "?",
                    _ if is_shell => "$",
                    _ => "✓",
                };
                (s, self.palette.success)
            }
        };

        let mut y = area.top();
        let mut hdr = vec![
            Span::raw(format!("  {indent_pad}")),
            Span::styled(format!("{sigil} "), sigil_style),
        ];
        if self.cell.agent {
            hdr.push(Span::styled("◈ ", self.palette.attention));
        }

        let title = if self.cell.name.is_empty() {
            self.cell.kind_str.as_str()
        } else {
            self.cell.name.as_str()
        };
        hdr.push(Span::styled(title.to_string(), self.palette.emphasis));
        if !self.cell.object.is_empty() {
            hdr.push(Span::raw(" "));
            if is_shell || self.cell.kind_str == "scheme" {
                let lang = if self.cell.kind_str == "scheme" {
                    "scheme"
                } else {
                    "bash"
                };
                if let Some(first_toks) =
                    syntax::highlight(&self.cell.object, lang).into_iter().next()
                {
                    for tok in first_toks {
                        let st = tok
                            .color
                            .as_deref()
                            .and_then(parse_hex_color)
                            .map_or(self.palette.muted, |c| ratatui::style::Style::default().fg(c));
                        hdr.push(Span::styled(tok.text, st));
                    }
                } else {
                    hdr.push(Span::styled(self.cell.object.clone(), self.palette.muted));
                }
            } else {
                hdr.push(Span::styled(self.cell.object.clone(), self.palette.muted));
            }
        }
        buf.set_line(area.left(), y, &Line::from(hdr), area.width);

        if !self.cell.status_text.is_empty() {
            let st_w = self.cell.status_text.width() as u16;
            if st_w + 4 < area.width {
                let st_style = if failed {
                    self.palette.error_soft
                } else if self.cell.state == "ask" {
                    self.palette.warning_soft
                } else {
                    self.palette.whisper
                };
                buf.set_stringn(
                    area.right().saturating_sub(st_w),
                    y,
                    &self.cell.status_text,
                    st_w as usize,
                    st_style,
                );
            }
        }
        y += 1;

        if !self.cell.caption.is_empty() && y < area.bottom() {
            let cap_line = Line::from(vec![
                Span::raw(format!("    {indent_pad}")),
                Span::styled(
                    self.cell.caption.as_str(),
                    self.palette.muted.add_modifier(Modifier::ITALIC),
                ),
            ]);
            buf.set_line(area.left(), y, &cap_line, area.width);
            y += 1;
        }

        if self.cell.collapsed || y >= area.bottom() {
            return;
        }

        let rule_style = if failed {
            self.palette.error
        } else if self.cell.state == "ask" {
            self.palette.warning
        } else {
            self.palette.border
        };

        if !self.cell.pretty_block.trim().is_empty() {
            let lang = if self.cell.kind_str == "scheme" {
                "scheme"
            } else {
                "bash"
            };
            for tl in syntax::highlight(&self.cell.pretty_block, lang)
                .into_iter()
                .take(12)
            {
                if y >= area.bottom() {
                    break;
                }
                let mut row_spans = vec![
                    Span::raw(format!("  {indent_pad}")),
                    Span::styled("▌ ", rule_style),
                ];
                for tok in tl {
                    let st = tok
                        .color
                        .as_deref()
                        .and_then(parse_hex_color)
                        .map_or(self.palette.fg, |c| ratatui::style::Style::default().fg(c));
                    row_spans.push(Span::styled(tok.text, st));
                }
                buf.set_line(area.left(), y, &Line::from(row_spans), area.width);
                y += 1;
            }
        }

        if y >= area.bottom() {
            return;
        }

        if self.cell.receipt_kind == "diff" {
            let left_pad = (2 + self.cell.indent * 2) as u16;
            if area.width > left_pad + 4 {
                let diff_rect = Rect::new(
                    area.left() + left_pad,
                    y,
                    area.width - left_pad,
                    area.bottom() - y,
                );
                PierreDiffWidget::from_old_new(
                    &self.cell.diff_path,
                    &self.cell.diff_old,
                    &self.cell.diff_new,
                    self.cell.diff_line_start,
                )
                .with_palette(self.palette.clone())
                .render(diff_rect, buf);
            }
            return;
        }

        let content_width = area.width.saturating_sub(self.receipt_indent_cols()).max(1);
        for receipt_line in self.build_receipt_lines(Some(content_width)) {
            if y >= area.bottom() {
                break;
            }
            let mut row_spans = vec![
                Span::raw(format!("  {indent_pad}")),
                Span::styled("▌ ", rule_style),
            ];
            row_spans.extend(receipt_line.spans);
            buf.set_line(area.left(), y, &Line::from(row_spans), area.width);
            y += 1;
        }
    }
}
