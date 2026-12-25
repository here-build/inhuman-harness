//! Replica-facing Composer widget rendering stacked ask/queue panels, UTF-16 caret/selection,
//! command picker, fallback command actions, progress, and quota windows.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Widget;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

use crate::syntax;
use crate::theme::{FgP, Role};
use crate::widgets::speech::parse_hex_color;
use crate::widgets::WidgetPalette;

/// A single visual row produced by soft-wrapping a multi-line UTF-8 draft.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappedRow {
    /// Byte offset in `draft` where this visual row starts (inclusive).
    pub byte_start: usize,
    /// Byte offset in `draft` where this visual row ends (exclusive).
    pub byte_end: usize,
    /// Visual display column width of the slice `draft[byte_start..byte_end]`.
    pub display_width: usize,
    /// Zero-based index of the hard (newline-delimited) logical line.
    pub logical_line: usize,
    /// True when this row is a continuation of a soft-wrapped logical line.
    pub is_continuation: bool,
    /// True when this row ends with a soft wrap before the end of its logical line.
    pub soft_wrapped: bool,
}

/// Soft-wrap `draft` into visual rows bounded by `max_width` terminal columns.
///
/// Uses Unicode grapheme clusters (`UnicodeSegmentation`) and terminal column widths
/// (`UnicodeWidthStr`). Prefers breaking after whitespace when a word overflows `max_width`,
/// falling back to grapheme boundaries for long unbreakable tokens.
pub fn soft_wrap_draft(draft: &str, max_width: usize) -> Vec<WrappedRow> {
    let max_w = max_width.max(1);
    let mut rows = Vec::new();
    let mut line_start = 0usize;

    for (logical_line, line_str) in draft.split('\n').enumerate() {
        if line_str.is_empty() {
            rows.push(WrappedRow {
                byte_start: line_start,
                byte_end: line_start,
                display_width: 0,
                logical_line,
                is_continuation: false,
                soft_wrapped: false,
            });
            line_start += 1; // skip '\n'
            continue;
        }

        let mut row_start = 0usize;
        let mut row_width = 0usize;
        let mut is_continuation = false;
        // (rel_byte_end_after_ws, width_up_to_that_point)
        let mut last_break: Option<(usize, usize)> = None;

        for (rel_idx, g) in line_str.grapheme_indices(true) {
            let g_w = g.width();

            if row_width > 0 && row_width + g_w > max_w {
                if let Some((brk_end, brk_w)) = last_break {
                    if brk_end > row_start && brk_end <= rel_idx {
                        rows.push(WrappedRow {
                            byte_start: line_start + row_start,
                            byte_end: line_start + brk_end,
                            display_width: brk_w,
                            logical_line,
                            is_continuation,
                            soft_wrapped: true,
                        });
                        row_start = brk_end;
                        is_continuation = true;
                        last_break = None;
                        row_width = line_str[row_start..rel_idx].width();

                        if row_width > 0 && row_width + g_w > max_w {
                            rows.push(WrappedRow {
                                byte_start: line_start + row_start,
                                byte_end: line_start + rel_idx,
                                display_width: row_width,
                                logical_line,
                                is_continuation,
                                soft_wrapped: true,
                            });
                            row_start = rel_idx;
                            row_width = 0;
                        }
                    } else {
                        rows.push(WrappedRow {
                            byte_start: line_start + row_start,
                            byte_end: line_start + rel_idx,
                            display_width: row_width,
                            logical_line,
                            is_continuation,
                            soft_wrapped: true,
                        });
                        row_start = rel_idx;
                        row_width = 0;
                        is_continuation = true;
                        last_break = None;
                    }
                } else {
                    rows.push(WrappedRow {
                        byte_start: line_start + row_start,
                        byte_end: line_start + rel_idx,
                        display_width: row_width,
                        logical_line,
                        is_continuation,
                        soft_wrapped: true,
                    });
                    row_start = rel_idx;
                    row_width = 0;
                    is_continuation = true;
                    last_break = None;
                }
            }

            row_width += g_w;
            if g.chars().all(char::is_whitespace) {
                last_break = Some((rel_idx + g.len(), row_width));
            }
        }

        rows.push(WrappedRow {
            byte_start: line_start + row_start,
            byte_end: line_start + line_str.len(),
            display_width: row_width,
            logical_line,
            is_continuation,
            soft_wrapped: false,
        });

        line_start += line_str.len() + 1; // skip '\n'
    }

    if rows.is_empty() {
        rows.push(WrappedRow {
            byte_start: 0,
            byte_end: 0,
            display_width: 0,
            logical_line: 0,
            is_continuation: false,
            soft_wrapped: false,
        });
    }

    rows
}

#[derive(Debug, Clone, Default)]
pub struct ComposerReplicaChoice {
    pub key: String,
    pub name: String,
    pub annotation: String,
    pub description: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ComposerReplicaCommandAction {
    pub display_name: String,
    pub actions: Vec<(String, String)>,
    pub href: String,
}

#[derive(Debug, Clone)]
pub struct ComposerReplicaFace {
    pub draft: String,
    pub cursor: Option<usize>,
    pub mark: Option<usize>,
    pub mode: String,
    pub placeholder: String,
    pub annotation: String,
    pub join_annotation: String,
    pub error_level: String,
    pub error_message: String,
    pub completion: String,
    pub interactive: bool,
    pub read_only: bool,
    pub contour_role: String,
    pub progress: Option<f64>,
    pub progress_color: String,
    pub progress_annotation: String,
    pub hotkeys: Vec<(String, String)>,
    pub stacked_body: String,
    pub stacked_viewport: usize,
    pub stacked_numbered: bool,
    pub stacked_lang: String,
    pub stacked_rows: Vec<(String, String)>,
    pub stacked_hotkeys: Vec<(String, String)>,
    pub scroll_offset: usize,
    pub choices: Vec<ComposerReplicaChoice>,
    pub selected_command_key: String,
    pub command_action: Option<ComposerReplicaCommandAction>,
    pub status_items: Vec<String>,
    pub quota_windows: Vec<(u32, Option<i64>)>,
    pub context_used: f64,
    pub context_limit: f64,
}

impl Default for ComposerReplicaFace {
    fn default() -> Self {
        Self {
            draft: String::new(),
            cursor: Some(0),
            mark: None,
            mode: "normal".to_string(),
            placeholder: String::new(),
            annotation: String::new(),
            join_annotation: String::new(),
            error_level: String::new(),
            error_message: String::new(),
            completion: String::new(),
            interactive: true,
            read_only: false,
            contour_role: String::new(),
            progress: None,
            progress_color: String::new(),
            progress_annotation: String::new(),
            hotkeys: Vec::new(),
            stacked_body: String::new(),
            stacked_viewport: 0,
            stacked_numbered: false,
            stacked_lang: String::new(),
            stacked_rows: Vec::new(),
            stacked_hotkeys: Vec::new(),
            scroll_offset: 0,
            choices: Vec::new(),
            selected_command_key: String::new(),
            command_action: None,
            status_items: Vec::new(),
            quota_windows: Vec::new(),
            context_used: 0.0,
            context_limit: 0.0,
        }
    }
}

pub struct ComposerReplicaWidget<'a> {
    pub face: &'a ComposerReplicaFace,
    pub palette: WidgetPalette,
}

impl<'a> ComposerReplicaWidget<'a> {
    pub fn new(face: &'a ComposerReplicaFace) -> Self {
        Self {
            face,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }

    fn effective_stacked_rows(&self) -> Vec<(String, Vec<Span<'static>>)> {
        if !self.face.stacked_body.is_empty() {
            let raw_rows: Vec<&str> = self.face.stacked_body.split('\n').collect();
            let total = raw_rows.len();
            let cap = if self.face.stacked_viewport > 0 {
                self.face.stacked_viewport
            } else {
                8
            };
            let start = if self.face.choices.is_empty() {
                self.face.scroll_offset.min(total.saturating_sub(cap))
            } else {
                0
            };
            let end = (start + cap).min(total);
            let tok_lines = if !self.face.stacked_lang.is_empty() {
                syntax::highlight(&self.face.stacked_body, &self.face.stacked_lang)
            } else {
                Vec::new()
            };

            let mut out = Vec::with_capacity(end.saturating_sub(start));
            for idx in start..end {
                let glyph = if self.face.stacked_numbered {
                    format!("{}", idx + 1)
                } else {
                    "•".to_string()
                };
                let spans = if let Some(tl) = tok_lines.get(idx) {
                    tl.iter()
                        .map(|tok| {
                            let st = tok
                                .color
                                .as_deref()
                                .and_then(parse_hex_color)
                                .map_or(self.palette.fg, |c| Style::default().fg(c));
                            Span::styled(tok.text.clone(), st)
                        })
                        .collect()
                } else {
                    vec![Span::styled(raw_rows[idx].to_string(), self.palette.fg)]
                };
                out.push((glyph, spans));
            }
            return out;
        }

        self.face
            .stacked_rows
            .iter()
            .map(|(g, t)| (g.clone(), vec![Span::styled(t.clone(), self.palette.fg)]))
            .collect()
    }

    fn prompt_prefix_width(&self) -> usize {
        if self.face.mode == "secret" {
            4 // " 🔒 " (1 + 2 + 1)
        } else {
            3 // " ❯ " (1 + 1 + 1)
        }
    }

    fn draft_content_width(&self, total_width: u16) -> usize {
        (total_width as usize)
            .saturating_sub(2 + self.prompt_prefix_width())
            .max(1)
    }

    fn caret_byte(&self) -> Option<usize> {
        let caret_active =
            self.face.interactive && !self.face.read_only && self.face.mode != "waiting";
        if caret_active {
            self.face
                .cursor
                .map(|c| utf16_to_byte_idx(&self.face.draft, c))
        } else {
            None
        }
    }

    fn visual_draft_rows(&self, total_width: u16) -> Vec<VisualDraftRow> {
        let content_w = self.draft_content_width(total_width);
        let wrapped = soft_wrap_draft(&self.face.draft, content_w);
        let caret_byte = self.caret_byte();

        let mut out = Vec::with_capacity(wrapped.len() + 1);
        for row in wrapped {
            let needs_trailing_caret_row = caret_byte.is_some_and(|cb| {
                cb == row.byte_end && !row.soft_wrapped && row.display_width >= content_w
            });
            let logical_line = row.logical_line;
            let byte_end = row.byte_end;
            out.push(VisualDraftRow {
                row,
                trailing_caret_only: false,
            });
            if needs_trailing_caret_row {
                out.push(VisualDraftRow {
                    row: WrappedRow {
                        byte_start: byte_end,
                        byte_end,
                        display_width: 0,
                        logical_line,
                        is_continuation: true,
                        soft_wrapped: false,
                    },
                    trailing_caret_only: true,
                });
            }
        }
        out
    }

    fn height_with_body_lines(&self, body_lines: usize) -> u16 {
        let mut h: u16 = 2; // top + bottom borders
        h = h.saturating_add(body_lines.max(1) as u16);

        let stacked_len = self.effective_stacked_rows().len();
        if stacked_len > 0 {
            h = h.saturating_add((stacked_len as u16).saturating_add(1));
        }

        if !self.face.choices.is_empty() {
            let visible_choices = self
                .face
                .choices
                .iter()
                .skip(self.face.scroll_offset)
                .take(8)
                .count();
            if visible_choices > 0 {
                h = h.saturating_add((visible_choices as u16).saturating_add(1));
            }
        } else if self.face.command_action.is_some() {
            h = h.saturating_add(2);
        }
        h
    }

    pub fn height(&self) -> u16 {
        let body_lines = self.face.draft.split('\n').count().max(1);
        self.height_with_body_lines(body_lines)
    }

    pub fn height_for_width(&self, width: u16) -> u16 {
        let body_lines = self.visual_draft_rows(width).len().max(1);
        self.height_with_body_lines(body_lines)
    }
}

#[derive(Debug, Clone)]
struct VisualDraftRow {
    row: WrappedRow,
    trailing_caret_only: bool,
}

fn utf16_to_byte_idx(s: &str, utf16_offset: usize) -> usize {
    let mut units = 0usize;
    for (byte_idx, ch) in s.char_indices() {
        if units >= utf16_offset {
            return byte_idx;
        }
        units += ch.len_utf16();
    }
    s.len()
}

fn format_hotkey_hints(hotkeys: &[(String, String)]) -> String {
    let hints = hotkeys
        .iter()
        .map(|(k, a)| {
            if a.trim().is_empty() {
                k.trim().to_string()
            } else {
                format!("{}: {}", k.trim(), a.trim())
            }
        })
        .collect::<Vec<_>>()
        .join("  ");
    format!(" {hints} ")
}

impl Widget for ComposerReplicaWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() || area.width < 4 || area.height < 2 {
            return;
        }
        let border_style = if !self.face.error_message.trim().is_empty() {
            if self.face.error_level == "warning" {
                self.palette.warning
            } else {
                self.palette.error
            }
        } else if !self.face.contour_role.is_empty() {
            Role::parse(&self.face.contour_role)
                .map(|r| self.palette.role(r, FgP::RISING, false))
                .unwrap_or(self.palette.border)
        } else if self.face.interactive && self.face.mode != "waiting" {
            self.palette.accent
        } else {
            self.palette.border
        };

        let mut y = area.top();

        // Top border
        buf.set_stringn(area.left(), y, "╭", 1, border_style);
        for x in (area.left() + 1)..area.right().saturating_sub(1) {
            buf.set_stringn(x, y, "─", 1, border_style);
        }
        buf.set_stringn(area.right().saturating_sub(1), y, "╮", 1, border_style);

        let stacked_rows = self.effective_stacked_rows();
        let top_hotkeys = if !stacked_rows.is_empty() && !self.face.stacked_hotkeys.is_empty() {
            &self.face.stacked_hotkeys
        } else {
            &self.face.hotkeys
        };
        if !top_hotkeys.is_empty() {
            let label = format_hotkey_hints(top_hotkeys);
            let w = label.chars().count() as u16;
            if w + 4 <= area.width {
                let hx = area.right().saturating_sub(w + 2);
                buf.set_stringn(hx, y, &label, w as usize, self.palette.chrome);
            }
        }
        y = y.saturating_add(1);

        // Optional stacked frame (numbered queue / steer / ask cover)
        if !stacked_rows.is_empty() {
            for (glyph, row_spans) in &stacked_rows {
                if y >= area.bottom().saturating_sub(1) {
                    break;
                }
                buf.set_stringn(area.left(), y, "│", 1, border_style);
                buf.set_stringn(area.right().saturating_sub(1), y, "│", 1, border_style);
                let g = if glyph.is_empty() { " " } else { glyph.as_str() };
                let mut spans = vec![Span::styled(format!(" {g} "), self.palette.accent)];
                spans.extend(row_spans.iter().cloned());
                buf.set_line(
                    area.left().saturating_add(1),
                    y,
                    &Line::from(spans),
                    area.width.saturating_sub(2),
                );
                y = y.saturating_add(1);
            }
            if y < area.bottom().saturating_sub(1) {
                buf.set_stringn(area.left(), y, "├", 1, border_style);
                for x in (area.left() + 1)..area.right().saturating_sub(1) {
                    buf.set_stringn(x, y, "─", 1, border_style);
                }
                buf.set_stringn(area.right().saturating_sub(1), y, "┤", 1, border_style);
                if !self.face.hotkeys.is_empty() {
                    let label = format_hotkey_hints(&self.face.hotkeys);
                    let w = label.chars().count() as u16;
                    if w + 4 <= area.width {
                        let hx = area.right().saturating_sub(w + 2);
                        buf.set_stringn(hx, y, &label, w as usize, self.palette.chrome);
                    }
                }
                y = y.saturating_add(1);
            }
        }

        // Main draft / body rows with soft-wrap and UTF-16 caret + mark selection
        let caret_byte = self.caret_byte();
        let sel_range = match (caret_byte, self.face.mark) {
            (Some(cb), Some(m)) => {
                let mb = utf16_to_byte_idx(&self.face.draft, m);
                if mb < cb {
                    Some((mb, cb))
                } else if cb < mb {
                    Some((cb, mb))
                } else {
                    None
                }
            }
            _ => None,
        };

        let first_prefix = if self.face.mode == "secret" {
            " 🔒 "
        } else {
            " ❯ "
        };
        let cont_prefix = if self.face.mode == "secret" {
            "    "
        } else {
            "   "
        };

        let visual_rows = self.visual_draft_rows(area.width);
        let content_w = self.draft_content_width(area.width);
        let last_row_idx = visual_rows.len().saturating_sub(1);

        for (vidx, vrow) in visual_rows.iter().enumerate() {
            if y >= area.bottom().saturating_sub(1) {
                break;
            }
            let row = &vrow.row;
            let row_str = &self.face.draft[row.byte_start..row.byte_end];

            buf.set_stringn(area.left(), y, "│", 1, border_style);
            buf.set_stringn(area.right().saturating_sub(1), y, "│", 1, border_style);
            let prefix = if vidx == 0 { first_prefix } else { cont_prefix };
            let mut spans = vec![Span::styled(prefix.to_string(), self.palette.accent)];

            if vrow.trailing_caret_only {
                spans.push(Span::styled(" ", self.palette.cursor));
            } else if vidx == 0 && self.face.draft.is_empty() && !self.face.placeholder.is_empty() {
                if caret_byte == Some(0) {
                    let mut ph_graphemes = self.face.placeholder.graphemes(true);
                    if let Some(first_g) = ph_graphemes.next() {
                        spans.push(Span::styled(first_g.to_string(), self.palette.cursor));
                        let rest = ph_graphemes.as_str();
                        if !rest.is_empty() {
                            spans.push(Span::styled(
                                rest.to_string(),
                                self.palette.whisper.add_modifier(Modifier::ITALIC),
                            ));
                        }
                    }
                } else {
                    spans.push(Span::styled(
                        self.face.placeholder.clone(),
                        self.palette.whisper.add_modifier(Modifier::ITALIC),
                    ));
                }
            } else {
                let row_caret = caret_byte.and_then(|cb| {
                    if row.soft_wrapped {
                        // A caret at row.byte_end belongs to the start of the next wrapped row.
                        (cb >= row.byte_start && cb < row.byte_end).then(|| cb - row.byte_start)
                    } else {
                        (cb >= row.byte_start && cb <= row.byte_end).then(|| cb - row.byte_start)
                    }
                });

                let mut cur_run = String::new();
                let mut cur_style: Option<Style> = None;

                let flush_run = |spans: &mut Vec<Span<'static>>,
                                 buf_str: &mut String,
                                 st: &mut Option<Style>| {
                    if !buf_str.is_empty() {
                        spans.push(Span::styled(
                            std::mem::take(buf_str),
                            st.unwrap_or(self.palette.fg),
                        ));
                    }
                    *st = None;
                };

                for (rel_idx, g) in row_str.grapheme_indices(true) {
                    let abs_idx = row.byte_start + rel_idx;
                    let is_caret = row_caret == Some(rel_idx);
                    let in_sel = sel_range.is_some_and(|(a, b)| abs_idx >= a && abs_idx < b);
                    let st = if is_caret {
                        self.palette.cursor
                    } else if in_sel {
                        self.palette.selected
                    } else {
                        self.palette.fg
                    };

                    if cur_style == Some(st) {
                        cur_run.push_str(g);
                    } else {
                        flush_run(&mut spans, &mut cur_run, &mut cur_style);
                        cur_run.push_str(g);
                        cur_style = Some(st);
                    }
                }
                flush_run(&mut spans, &mut cur_run, &mut cur_style);

                // Render trailing end-of-line caret when it fits on this row (otherwise
                // `trailing_caret_only` on the next visual row renders it).
                if !row.soft_wrapped
                    && row_caret == Some(row_str.len())
                    && row.display_width < content_w
                {
                    spans.push(Span::styled(" ", self.palette.cursor));
                }

                if vidx == last_row_idx && !self.face.completion.is_empty() {
                    spans.push(Span::styled(
                        self.face.completion.clone(),
                        self.palette.whisper,
                    ));
                }
            }

            buf.set_line(
                area.left().saturating_add(1),
                y,
                &Line::from(spans),
                area.width.saturating_sub(2),
            );
            y = y.saturating_add(1);
        }

        // Optional command picker inside the frame (honoring scroll_offset)
        if !self.face.choices.is_empty() && y < area.bottom().saturating_sub(1) {
            buf.set_stringn(area.left(), y, "├", 1, border_style);
            for x in (area.left() + 1)..area.right().saturating_sub(1) {
                buf.set_stringn(x, y, "─", 1, border_style);
            }
            buf.set_stringn(area.right().saturating_sub(1), y, "┤", 1, border_style);
            y = y.saturating_add(1);

            let selected_key = self.face.selected_command_key.as_str();
            for choice in self.face.choices.iter().skip(self.face.scroll_offset).take(8) {
                if y >= area.bottom().saturating_sub(1) {
                    break;
                }
                buf.set_stringn(area.left(), y, "│", 1, border_style);
                buf.set_stringn(area.right().saturating_sub(1), y, "│", 1, border_style);
                let row_key = if choice.key.is_empty() {
                    choice.name.as_str()
                } else {
                    choice.key.as_str()
                };
                let is_sel = !selected_key.is_empty() && row_key == selected_key;
                let row_bg = if is_sel {
                    self.palette.selected.bg
                } else {
                    None
                };
                if is_sel {
                    for x in (area.left() + 1)..area.right().saturating_sub(1) {
                        if let Some(cell) = buf.cell_mut((x, y)) {
                            cell.set_style(self.palette.selected);
                        }
                    }
                }
                let with_bg = |st: Style| match row_bg {
                    Some(bg) => st.bg(bg),
                    None => st,
                };
                let cursor = if is_sel { " ▸ " } else { "   " };
                let mut spans = vec![
                    Span::styled(cursor, with_bg(self.palette.accent)),
                    Span::styled(choice.name.clone(), with_bg(self.palette.emphasis)),
                ];
                if !choice.annotation.trim().is_empty() {
                    spans.push(Span::styled(
                        format!("  {}", choice.annotation.trim()),
                        with_bg(self.palette.chrome),
                    ));
                }
                if !choice.description.trim().is_empty() {
                    spans.push(Span::styled(
                        format!("  — {}", choice.description.trim()),
                        with_bg(self.palette.muted),
                    ));
                }
                buf.set_line(
                    area.left().saturating_add(1),
                    y,
                    &Line::from(spans),
                    area.width.saturating_sub(2),
                );
                y = y.saturating_add(1);
            }
        } else if let Some(action) = &self.face.command_action {
            if y < area.bottom().saturating_sub(1) {
                buf.set_stringn(area.left(), y, "├", 1, border_style);
                for x in (area.left() + 1)..area.right().saturating_sub(1) {
                    buf.set_stringn(x, y, "─", 1, border_style);
                }
                buf.set_stringn(area.right().saturating_sub(1), y, "┤", 1, border_style);
                y = y.saturating_add(1);
            }
            if y < area.bottom().saturating_sub(1) {
                buf.set_stringn(area.left(), y, "│", 1, border_style);
                buf.set_stringn(area.right().saturating_sub(1), y, "│", 1, border_style);
                let mut spans = vec![Span::styled(
                    format!(" ▸ {}", action.display_name),
                    self.palette.emphasis,
                )];
                for (hk, label) in &action.actions {
                    if !hk.is_empty() {
                        spans.push(Span::styled(format!("  [{hk}]"), self.palette.warning));
                        spans.push(Span::styled(format!(" {label}"), self.palette.muted));
                    } else if !label.is_empty() {
                        spans.push(Span::styled(format!("  {label}"), self.palette.muted));
                    }
                }
                if !action.href.is_empty() {
                    spans.push(Span::styled(
                        format!("  {}", action.href),
                        self.palette.accent.add_modifier(Modifier::UNDERLINED),
                    ));
                }
                buf.set_line(
                    area.left().saturating_add(1),
                    y,
                    &Line::from(spans),
                    area.width.saturating_sub(2),
                );
                y = y.saturating_add(1);
            }
        }

        // Fill any remaining interior rows
        let bot_y = area.bottom().saturating_sub(1);
        while y < bot_y {
            buf.set_stringn(area.left(), y, "│", 1, border_style);
            buf.set_stringn(area.right().saturating_sub(1), y, "│", 1, border_style);
            y = y.saturating_add(1);
        }

        // Bottom border
        buf.set_stringn(area.left(), bot_y, "╰", 1, border_style);
        for x in (area.left() + 1)..area.right().saturating_sub(1) {
            buf.set_stringn(x, bot_y, "─", 1, border_style);
        }
        buf.set_stringn(area.right().saturating_sub(1), bot_y, "╯", 1, border_style);

        let progress_note = if let Some(p) = self.face.progress.filter(|v| v.is_finite()) {
            let pct = (p.clamp(0.0, 1.0) * 100.0).round() as u32;
            if !self.face.progress_annotation.trim().is_empty() {
                format!("{} ({pct}%)", self.face.progress_annotation.trim())
            } else {
                format!("{pct}%")
            }
        } else {
            String::new()
        };

        let left_note = if !self.face.error_message.trim().is_empty() {
            self.face.error_message.trim().to_string()
        } else if !progress_note.is_empty() {
            progress_note
        } else if !self.face.annotation.trim().is_empty() {
            self.face.annotation.trim().to_string()
        } else {
            self.face.join_annotation.trim().to_string()
        };
        if !left_note.is_empty() {
            let label = format!(" {left_note} ");
            let w = label.chars().count() as u16;
            if w + 4 <= area.width {
                let note_style = if !self.face.error_message.trim().is_empty() {
                    if self.face.error_level == "warning" {
                        self.palette.warning
                    } else {
                        self.palette.error
                    }
                } else {
                    self.palette.chrome
                };
                buf.set_stringn(
                    area.left().saturating_add(2),
                    bot_y,
                    &label,
                    w as usize,
                    note_style,
                );
            }
        }

        let mut right_parts: Vec<String> = self
            .face
            .status_items
            .iter()
            .map(|item| item.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        for (pct, _reset) in &self.face.quota_windows {
            right_parts.push(format!("{pct}%"));
        }
        if self.face.context_limit > 0.0 {
            let pct = ((self.face.context_used / self.face.context_limit) * 100.0)
                .round()
                .clamp(0.0, 100.0) as u32;
            right_parts.push(format!("ctx {pct}%"));
        }
        if !right_parts.is_empty() {
            let right_label = format!(" {} ", right_parts.join(" · "));
            let rw = right_label.chars().count() as u16;
            if rw + 4 <= area.width {
                let rx = area.right().saturating_sub(rw + 2);
                buf.set_stringn(rx, bot_y, &right_label, rw as usize, self.palette.muted);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    fn render_to_test_backend(face: &ComposerReplicaFace, width: u16) -> (Buffer, u16) {
        let palette = WidgetPalette::default();
        let widget = ComposerReplicaWidget::new(face).with_palette(palette.clone());
        let h = widget.height_for_width(width);
        let backend = TestBackend::new(width, h);
        let mut terminal = Terminal::new(backend).expect("test terminal");
        terminal
            .draw(|f| {
                let area = f.area();
                ComposerReplicaWidget::new(face)
                    .with_palette(palette)
                    .render(area, f.buffer_mut());
            })
            .expect("draw");
        (terminal.backend().buffer().clone(), h)
    }

    fn row_text(buf: &Buffer, y: u16) -> String {
        (0..buf.area.width)
            .map(|x| buf.cell((x, y)).map_or(" ", |c| c.symbol()))
            .collect()
    }

    #[test]
    fn long_single_line_draft_wraps_cleanly_with_visible_caret_and_intact_borders() {
        let draft = "The quick brown fox jumps over the lazy dog and keeps running onward";
        let face = ComposerReplicaFace {
            draft: draft.to_string(),
            cursor: Some(draft.encode_utf16().count()),
            interactive: true,
            ..ComposerReplicaFace::default()
        };

        // Width 25 -> border(2) + prefix " ❯ "(3) = 5 -> content width = 20.
        let width = 25;
        let (buf, h) = render_to_test_backend(&face, width);
        assert!(h >= 5, "expected wrapped height >= 5, got {h}");

        // Every interior row must keep left and right borders intact with zero clipping.
        assert_eq!(buf.cell((0, 0)).unwrap().symbol(), "╭");
        assert_eq!(buf.cell((width - 1, 0)).unwrap().symbol(), "╮");
        for y in 1..(h - 1) {
            assert_eq!(
                buf.cell((0, y)).unwrap().symbol(),
                "│",
                "left border clipped on row {y}: {:?}",
                row_text(&buf, y)
            );
            assert_eq!(
                buf.cell((width - 1, y)).unwrap().symbol(),
                "│",
                "right border clipped on row {y}: {:?}",
                row_text(&buf, y)
            );
        }
        assert_eq!(buf.cell((0, h - 1)).unwrap().symbol(), "╰");
        assert_eq!(buf.cell((width - 1, h - 1)).unwrap().symbol(), "╯");

        // Reconstruct interior text across rows and verify full draft is visible.
        let mut combined = String::new();
        for y in 1..(h - 1) {
            let line = row_text(&buf, y);
            let inner: String = line.chars().skip(4).take((width - 5) as usize).collect();
            combined.push_str(inner.trim_end());
            if !combined.ends_with(' ') && y < h - 2 {
                combined.push(' ');
            }
        }
        assert!(
            combined.contains("onward"),
            "tail of long draft was clipped: {combined:?}"
        );

        // Verify at least one visible cursor cell with palette.cursor fg/bg.
        let cursor_style = WidgetPalette::default().cursor;
        let cursor_cells: Vec<(u16, u16)> = (1..(h - 1))
            .flat_map(|y| (1..(width - 1)).map(move |x| (x, y)))
            .filter(|&(x, y)| {
                buf.cell((x, y)).is_some_and(|c| {
                    Some(c.fg) == cursor_style.fg && Some(c.bg) == cursor_style.bg
                })
            })
            .collect();
        assert_eq!(cursor_cells.len(), 1, "expected exactly 1 visible caret");
    }

    #[test]
    fn caret_at_exact_full_line_boundary_wraps_to_next_row() {
        // Width 15 -> border(2) + prefix(3) = 5 -> content width = 10.
        let draft = "0123456789";
        let face = ComposerReplicaFace {
            draft: draft.to_string(),
            cursor: Some(10),
            interactive: true,
            ..ComposerReplicaFace::default()
        };

        let (buf, h) = render_to_test_backend(&face, 15);
        // Top border + 1 text row + 1 trailing caret row + bottom border = 4
        assert_eq!(h, 4, "exact full line with trailing caret must wrap to 4 rows");
        assert_eq!(buf.cell((14, 1)).unwrap().symbol(), "│");
        assert_eq!(buf.cell((14, 2)).unwrap().symbol(), "│");

        let cursor_style = WidgetPalette::default().cursor;
        // Trailing caret sits on row 2 right after the 3-col continuation prefix (x = 4).
        let cell = buf.cell((4, 2)).unwrap();
        assert_eq!(Some(cell.fg), cursor_style.fg);
        assert_eq!(Some(cell.bg), cursor_style.bg);
    }

    #[test]
    fn utf16_cursor_and_mark_selection_span_wrapped_multiline_rows() {
        // Contains a 2-code-unit UTF-16 emoji "😀" and multiple lines that wrap.
        let draft = "hello 😀 world\nsecond line wraps nicely here";
        let mark_utf16 = "hello ".encode_utf16().count(); // before 😀
        let cursor_utf16 = "hello 😀 world\nsecond".encode_utf16().count();

        let face = ComposerReplicaFace {
            draft: draft.to_string(),
            cursor: Some(cursor_utf16),
            mark: Some(mark_utf16),
            interactive: true,
            ..ComposerReplicaFace::default()
        };

        let (buf, h) = render_to_test_backend(&face, 18);
        assert!(h >= 5, "multiline wrapped draft should be >= 5 rows, got {h}");

        let palette = WidgetPalette::default();
        let selected_count = (1..(h - 1))
            .flat_map(|y| (1..17).map(move |x| (x, y)))
            .filter(|&(x, y)| {
                buf.cell((x, y)).is_some_and(|c| {
                    Some(c.fg) == palette.selected.fg && Some(c.bg) == palette.selected.bg
                })
            })
            .count();
        assert!(
            selected_count >= 10,
            "expected selection to span across wrapped/multiline rows, got {selected_count} cells"
        );

        let cursor_count = (1..(h - 1))
            .flat_map(|y| (1..17).map(move |x| (x, y)))
            .filter(|&(x, y)| {
                buf.cell((x, y)).is_some_and(|c| {
                    Some(c.fg) == palette.cursor.fg && Some(c.bg) == palette.cursor.bg
                })
            })
            .count();
        assert_eq!(cursor_count, 1, "expected exactly one caret cell");
    }

    #[test]
    fn soft_wrap_draft_preserves_contiguous_byte_ranges_and_cjk_widths() {
        let draft = "你好世界hello";
        // Each CJK char is 2 cols wide; max_width = 5 fits:
        // row 0: "你好" (4 cols), row 1: "世界h" (5 cols), row 2: "ello" (4 cols).
        let rows = soft_wrap_draft(draft, 5);
        assert_eq!(rows.len(), 3);
        assert_eq!(&draft[rows[0].byte_start..rows[0].byte_end], "你好");
        assert_eq!(rows[0].display_width, 4);
        assert!(rows[0].soft_wrapped);
        assert_eq!(&draft[rows[1].byte_start..rows[1].byte_end], "世界h");
        assert_eq!(rows[1].display_width, 5);
        assert!(rows[1].is_continuation);
        assert!(rows[1].soft_wrapped);
        assert_eq!(&draft[rows[2].byte_start..rows[2].byte_end], "ello");
        assert_eq!(rows[2].display_width, 4);
        assert!(!rows[2].soft_wrapped);
    }
}
