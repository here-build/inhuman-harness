//! Replica-facing Composer widget rendering stacked ask/queue panels, UTF-16 caret/selection,
//! command picker, fallback command actions, progress, and quota windows.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Widget;
use unicode_segmentation::UnicodeSegmentation;

use crate::syntax;
use crate::theme::{FgP, Role};
use crate::widgets::speech::parse_hex_color;
use crate::widgets::WidgetPalette;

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

    pub fn height(&self) -> u16 {
        let mut h: u16 = 2; // top + bottom borders
        let body_lines = self.face.draft.split('\n').count().max(1);
        h = h.saturating_add(body_lines as u16);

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

        // Main draft / body rows with UTF-16 caret and selection
        let caret_active =
            self.face.interactive && !self.face.read_only && self.face.mode != "waiting";
        let caret_byte = if caret_active {
            self.face
                .cursor
                .map(|c| utf16_to_byte_idx(&self.face.draft, c))
        } else {
            None
        };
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

        let prompt_glyph = if self.face.mode == "secret" {
            "🔒"
        } else {
            "❯"
        };

        let mut byte_pos = 0usize;
        for (idx, line_str) in self.face.draft.split('\n').enumerate() {
            if y >= area.bottom().saturating_sub(1) {
                break;
            }
            let line_start = byte_pos;
            let line_end = line_start + line_str.len();
            byte_pos = line_end + 1; // skip '\n'

            buf.set_stringn(area.left(), y, "│", 1, border_style);
            buf.set_stringn(area.right().saturating_sub(1), y, "│", 1, border_style);
            let glyph = if idx == 0 { prompt_glyph } else { " " };
            let mut spans = vec![Span::styled(format!(" {glyph} "), self.palette.accent)];

            let line_caret = caret_byte
                .filter(|&cb| cb >= line_start && cb <= line_end)
                .map(|cb| cb - line_start);

            if idx == 0 && self.face.draft.is_empty() && !self.face.placeholder.is_empty() {
                if line_caret == Some(0) {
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

                for (rel_idx, g) in line_str.grapheme_indices(true) {
                    let abs_idx = line_start + rel_idx;
                    let is_caret = line_caret == Some(rel_idx);
                    let in_sel =
                        sel_range.is_some_and(|(a, b)| abs_idx >= a && abs_idx < b);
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

                if line_caret == Some(line_str.len()) {
                    spans.push(Span::styled(" ", self.palette.cursor));
                }

                if idx == 0 && !self.face.completion.is_empty() {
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
