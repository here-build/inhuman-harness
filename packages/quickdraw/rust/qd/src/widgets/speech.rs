//! Speech, thinking, recall, compact, failure, `pulldown-cmark` Markdown, and wrapping widgets.

use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Widget;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

use crate::syntax;
use crate::widgets::WidgetPalette;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpeechRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThinkingBlock {
    pub thoughts: Vec<String>,
    pub elapsed_ms: u64,
    pub collapsed: bool,
}

impl ThinkingBlock {
    pub fn new(thoughts: Vec<String>, elapsed_ms: u64) -> Self {
        Self {
            thoughts,
            elapsed_ms,
            collapsed: false,
        }
    }

    pub fn collapsed(mut self, collapsed: bool) -> Self {
        self.collapsed = collapsed;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecallBlock {
    pub summary: String,
    pub keys: Vec<String>,
}

impl RecallBlock {
    pub fn new(summary: impl Into<String>, keys: Vec<String>) -> Self {
        Self {
            summary: summary.into(),
            keys,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SpeechWidget {
    pub role: SpeechRole,
    pub content: String,
    pub thinking: Option<ThinkingBlock>,
    pub recall: Option<RecallBlock>,
    pub hotkeys: Vec<(char, String)>,
    pub rail_width: u16,
    pub style: Style,
    pub at_ms: Option<f64>,
    pub recap: bool,
    pub annotation: String,
    pub recap_hotkeys: Vec<(String, String)>,
    pub live: bool,
    pub failed: bool,
    pub palette: WidgetPalette,
}

impl SpeechWidget {
    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: SpeechRole::User,
            content: content.into(),
            thinking: None,
            recall: None,
            hotkeys: Vec::new(),
            rail_width: 2,
            style: Style::default(),
            at_ms: None,
            recap: false,
            annotation: String::new(),
            recap_hotkeys: Vec::new(),
            live: false,
            failed: false,
            palette: WidgetPalette::default(),
        }
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: SpeechRole::Assistant,
            content: content.into(),
            thinking: None,
            recall: None,
            hotkeys: Vec::new(),
            rail_width: 2,
            style: Style::default(),
            at_ms: None,
            recap: false,
            annotation: String::new(),
            recap_hotkeys: Vec::new(),
            live: false,
            failed: false,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_thinking(mut self, thinking: ThinkingBlock) -> Self {
        self.thinking = Some(thinking);
        self
    }

    pub fn with_recall(mut self, recall: RecallBlock) -> Self {
        self.recall = Some(recall);
        self
    }

    pub fn with_hotkey(mut self, key: char, action: impl Into<String>) -> Self {
        self.hotkeys.push((key, action.into()));
        self
    }

    pub fn rail_width(mut self, width: u16) -> Self {
        self.rail_width = width;
        self
    }

    pub fn with_at_ms(mut self, at_ms: Option<f64>) -> Self {
        self.at_ms = at_ms;
        self
    }

    pub fn with_recap(
        mut self,
        recap: bool,
        annotation: impl Into<String>,
        hotkeys: Vec<(String, String)>,
    ) -> Self {
        self.recap = recap;
        self.annotation = annotation.into();
        self.recap_hotkeys = hotkeys;
        self
    }

    pub fn live(mut self, live: bool) -> Self {
        self.live = live;
        self
    }

    pub fn failed(mut self, failed: bool) -> Self {
        self.failed = failed;
        self
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }

    fn chrome_rows(&self) -> u16 {
        let mut rows = 0u16;
        if let Some(thinking) = &self.thinking {
            rows += 1;
            if !thinking.collapsed {
                rows += thinking.thoughts.len() as u16;
            }
        }
        if self.recall.is_some() {
            rows += 1;
        }
        if !self.hotkeys.is_empty() || (self.recap && !self.recap_hotkeys.is_empty()) {
            rows += 1;
        }
        rows
    }

    fn body_lines(&self, content_width: Option<u16>) -> Vec<Line<'static>> {
        let base_fg = self.style.fg;
        let md = markdown_lines_with_palette(&self.content, base_fg, &self.palette);
        match content_width {
            Some(w) if w > 0 => wrap_styled_lines(&md, w),
            _ => md,
        }
    }

    pub fn height(&self) -> u16 {
        let body_lines = self.body_lines(None).len().max(1) as u16;
        self.chrome_rows() + body_lines
    }

    pub fn height_for_width(&self, width: u16) -> u16 {
        let cw = width.saturating_sub(self.rail_width).max(1);
        let body_lines = self.body_lines(Some(cw)).len().max(1) as u16;
        self.chrome_rows() + body_lines
    }
}

impl Widget for SpeechWidget {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }

        let rail_str = match self.role {
            SpeechRole::User => "❯ ",
            SpeechRole::Assistant => {
                if self.failed {
                    "■ "
                } else {
                    "│ "
                }
            }
        };
        let rail_style = match self.role {
            SpeechRole::User => self.palette.accent,
            SpeechRole::Assistant if self.failed => self.palette.error,
            SpeechRole::Assistant if self.live => self.palette.running,
            SpeechRole::Assistant => self.palette.border,
        };

        let mut y = area.top();

        if let Some(thinking) = &self.thinking {
            if y < area.bottom() {
                let arrow = if thinking.collapsed { "▶" } else { "▼" };
                let sec = (thinking.elapsed_ms as f64) / 1000.0;
                let header = format!("  {arrow} Thought for {sec:.1}s");
                buf.set_stringn(
                    area.left(),
                    y,
                    header,
                    area.width as usize,
                    self.palette.muted.add_modifier(Modifier::ITALIC),
                );
                y += 1;
            }

            if !thinking.collapsed {
                for thought in &thinking.thoughts {
                    if y >= area.bottom() {
                        break;
                    }
                    let line = format!("    │ {thought}");
                    buf.set_stringn(
                        area.left(),
                        y,
                        line,
                        area.width as usize,
                        self.palette.fg,
                    );
                    y += 1;
                }
            }
        }

        if let Some(recall) = &self.recall {
            if y < area.bottom() {
                let text = format!(
                    "  [Recall: {} (keys: {})]",
                    recall.summary,
                    recall.keys.join(", ")
                );
                buf.set_stringn(
                    area.left(),
                    y,
                    text,
                    area.width as usize,
                    self.palette.attention,
                );
                y += 1;
            }
        }

        let content_width = area.width.saturating_sub(self.rail_width);
        let styled_lines = if content_width > 0 {
            self.body_lines(Some(content_width))
        } else {
            Vec::new()
        };
        let mut first = true;
        for md_line in styled_lines {
            if y >= area.bottom() {
                break;
            }
            let is_first = first;
            let glyph = if first {
                first = false;
                rail_str
            } else {
                "  "
            };

            buf.set_stringn(area.left(), y, glyph, self.rail_width as usize, rail_style);
            buf.set_line(area.left() + self.rail_width, y, &md_line, content_width);

            if is_first {
                let mut right_meta = Vec::new();
                if !self.annotation.is_empty() {
                    right_meta.push(self.annotation.clone());
                }
                if let Some(ms) = self.at_ms {
                    let clk = format_clock_12h(ms);
                    if !clk.is_empty() {
                        right_meta.push(clk);
                    }
                }
                if !right_meta.is_empty() {
                    let meta_str = format!(" {}", right_meta.join(" · "));
                    let mw = meta_str.width() as u16;
                    if (md_line.width() as u16) + mw < content_width {
                        buf.set_stringn(
                            area.right().saturating_sub(mw),
                            y,
                            &meta_str,
                            mw as usize,
                            self.palette.whisper,
                        );
                    }
                }
            }

            y += 1;
        }

        if !self.hotkeys.is_empty() && y < area.bottom() {
            let mut hotkey_spans = Vec::new();
            hotkey_spans.push(Span::raw("  "));
            for (i, (key, label)) in self.hotkeys.iter().enumerate() {
                if i > 0 {
                    hotkey_spans.push(Span::raw("  "));
                }
                hotkey_spans.push(Span::styled(format!("[{key}]"), self.palette.warning));
                hotkey_spans.push(Span::raw(" "));
                hotkey_spans.push(Span::styled(label.as_str(), self.palette.muted));
            }
            buf.set_line(area.left(), y, &Line::from(hotkey_spans), area.width);
        } else if self.recap && !self.recap_hotkeys.is_empty() && y < area.bottom() {
            let mut hotkey_spans = Vec::new();
            hotkey_spans.push(Span::raw("  "));
            for (i, (key, label)) in self.recap_hotkeys.iter().enumerate() {
                if i > 0 {
                    hotkey_spans.push(Span::raw(" · "));
                }
                hotkey_spans.push(Span::styled(key.as_str(), self.palette.warning));
                hotkey_spans.push(Span::raw(" "));
                hotkey_spans.push(Span::styled(label.as_str(), self.palette.muted));
            }
            buf.set_line(area.left(), y, &Line::from(hotkey_spans), area.width);
        }
    }
}

/// Replica thinking block for standalone or completion-nested thinking nodes.
#[derive(Debug, Clone)]
pub struct ReplicaThinkingBlock {
    pub text: String,
    pub collapsed: bool,
    pub sealed: bool,
    pub started_at: Option<f64>,
    pub finished_at: Option<f64>,
    pub duration_ms: Option<f64>,
    pub now_ms: Option<f64>,
    pub model: String,
    pub thought_kind: String,
}

impl ReplicaThinkingBlock {
    pub fn new(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            collapsed: true,
            sealed: true,
            started_at: None,
            finished_at: None,
            duration_ms: None,
            now_ms: None,
            model: String::new(),
            thought_kind: String::new(),
        }
    }

    pub fn collapsed(mut self, collapsed: bool) -> Self {
        self.collapsed = collapsed;
        self
    }

    pub fn sealed(mut self, sealed: bool) -> Self {
        self.sealed = sealed;
        self
    }

    pub fn with_timing(
        mut self,
        started_at: Option<f64>,
        finished_at: Option<f64>,
        duration_ms: Option<f64>,
        now_ms: Option<f64>,
    ) -> Self {
        self.started_at = started_at;
        self.finished_at = finished_at;
        self.duration_ms = duration_ms;
        self.now_ms = now_ms;
        self
    }

    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = model.into();
        self
    }

    pub fn with_thought_kind(mut self, kind: impl Into<String>) -> Self {
        self.thought_kind = kind.into();
        self
    }

    pub fn effective_elapsed_ms(&self) -> Option<f64> {
        if let Some(d) = self.duration_ms.filter(|d| d.is_finite() && *d >= 0.0) {
            return Some(d);
        }
        let start = self.started_at.filter(|s| s.is_finite())?;
        let end = self
            .finished_at
            .or(self.now_ms)
            .filter(|e| e.is_finite() && *e >= start)?;
        Some(end - start)
    }
}

pub struct ReplicaThinkingWidget<'a> {
    pub block: &'a ReplicaThinkingBlock,
    pub palette: WidgetPalette,
}

impl<'a> ReplicaThinkingWidget<'a> {
    pub fn new(block: &'a ReplicaThinkingBlock) -> Self {
        Self {
            block,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }

    pub fn height(&self) -> u16 {
        if self.block.collapsed {
            1
        } else {
            let lines = self
                .block
                .text
                .lines()
                .filter(|l| !l.trim().is_empty())
                .count();
            (1 + lines).max(1) as u16
        }
    }
}

impl Widget for ReplicaThinkingWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let sigil = if !self.block.sealed {
            "◐ "
        } else if self.block.collapsed {
            "▸ "
        } else {
            "▾ "
        };
        let label = if !self.block.thought_kind.is_empty() {
            self.block.thought_kind.as_str()
        } else if self.block.sealed {
            "Thought"
        } else {
            "Thinking"
        };
        let mut spans = vec![
            Span::styled(format!("  {sigil}"), self.palette.whisper),
            Span::styled(
                label.to_string(),
                self.palette.muted.add_modifier(Modifier::ITALIC),
            ),
        ];
        if let Some(ms) = self.block.effective_elapsed_ms() {
            spans.push(Span::styled(
                format!(" · {}", format_duration_compact(ms)),
                self.palette.whisper,
            ));
        }
        if !self.block.model.is_empty() {
            spans.push(Span::styled(
                format!(" · {}", self.block.model),
                self.palette.whisper,
            ));
        }
        let first_line = self
            .block
            .text
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("");
        if self.block.collapsed && !first_line.is_empty() {
            spans.push(Span::styled(
                format!(" — {first_line}"),
                self.palette.whisper.add_modifier(Modifier::ITALIC),
            ));
        }
        buf.set_line(area.left(), area.top(), &Line::from(spans), area.width);

        if !self.block.collapsed {
            let mut y = area.top() + 1;
            for raw in self.block.text.lines() {
                if y >= area.bottom() {
                    break;
                }
                let trimmed = raw.trim_end();
                if trimmed.is_empty() {
                    continue;
                }
                let row = Line::from(vec![
                    Span::styled("    │ ", self.palette.border),
                    Span::styled(
                        trimmed.to_string(),
                        self.palette.muted.add_modifier(Modifier::ITALIC),
                    ),
                ]);
                buf.set_line(area.left(), y, &row, area.width);
                y += 1;
            }
        }
    }
}

pub struct ReplicaRecallWidget<'a> {
    pub prompt: &'a str,
    pub palette: WidgetPalette,
}

impl<'a> ReplicaRecallWidget<'a> {
    pub fn new(prompt: &'a str) -> Self {
        Self {
            prompt,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }
}

impl Widget for ReplicaRecallWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let line = Line::from(vec![
            Span::styled("  ↳ ", self.palette.attention),
            Span::styled("Recalled: ", self.palette.whisper),
            Span::styled(
                self.prompt.lines().next().unwrap_or(""),
                self.palette.muted,
            ),
        ]);
        buf.set_line(area.left(), area.top(), &line, area.width);
    }
}

#[derive(Debug, Clone)]
pub struct CompactBlock {
    pub summary: String,
}

pub struct CompactWidget<'a> {
    pub block: &'a CompactBlock,
    pub palette: WidgetPalette,
}

impl<'a> CompactWidget<'a> {
    pub fn new(block: &'a CompactBlock) -> Self {
        Self {
            block,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }
}

impl Widget for CompactWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let summary = self.block.summary.lines().next().unwrap_or("Compacted");
        let line = Line::from(vec![
            Span::styled("  ◈ ", self.palette.accent),
            Span::styled(
                format!("Compacted conversation — {summary}"),
                self.palette.muted,
            ),
        ]);
        buf.set_line(area.left(), area.top(), &line, area.width);
    }
}

#[derive(Debug, Clone)]
pub struct FailureBlock {
    pub detail: String,
    pub reason: String,
    pub at_ms: Option<f64>,
}

impl FailureBlock {
    pub fn new(detail: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            detail: detail.into(),
            reason: reason.into(),
            at_ms: None,
        }
    }

    pub fn with_at_ms(mut self, at_ms: Option<f64>) -> Self {
        self.at_ms = at_ms;
        self
    }
}

pub struct FailureWidget<'a> {
    pub block: &'a FailureBlock,
    pub palette: WidgetPalette,
}

impl<'a> FailureWidget<'a> {
    pub fn new(block: &'a FailureBlock) -> Self {
        Self {
            block,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }
}

impl Widget for FailureWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }
        let mut spans = vec![Span::styled("  ■ ", self.palette.error)];
        if !self.block.reason.is_empty() {
            spans.push(Span::styled(self.block.reason.as_str(), self.palette.error));
            if !self.block.detail.is_empty() {
                spans.push(Span::styled(" — ", self.palette.whisper));
            }
        }
        if !self.block.detail.is_empty() {
            spans.push(Span::styled(
                self.block.detail.as_str(),
                self.palette.error_soft,
            ));
        }
        buf.set_line(area.left(), area.top(), &Line::from(spans), area.width);

        if let Some(ms) = self.block.at_ms {
            let clk = format_clock_12h(ms);
            let cw = clk.width() as u16;
            if !clk.is_empty() && cw + 4 < area.width {
                buf.set_stringn(
                    area.right().saturating_sub(cw),
                    area.top(),
                    &clk,
                    cw as usize,
                    self.palette.whisper,
                );
            }
        }
    }
}

pub fn format_duration_compact(ms: f64) -> String {
    if !ms.is_finite() || ms <= 0.0 {
        return "0s".to_string();
    }
    let secs = ms / 1000.0;
    if secs < 10.0 {
        format!("{secs:.1}s")
    } else if secs < 60.0 {
        format!("{}s", secs.round() as u64)
    } else {
        let mins = (secs / 60.0).floor() as u64;
        let rem = (secs % 60.0).round() as u64;
        format!("{mins}m {rem}s")
    }
}

pub fn format_clock_12h(ms: f64) -> String {
    if !ms.is_finite() || ms <= 0.0 {
        return String::new();
    }
    let total_secs = (ms / 1000.0).floor() as i64;
    let day_secs = total_secs.rem_euclid(86_400);
    let hour24 = day_secs / 3600;
    let minute = (day_secs % 3600) / 60;
    let am_pm = if hour24 >= 12 { "PM" } else { "AM" };
    let hour12 = match hour24 % 12 {
        0 => 12,
        h => h,
    };
    format!("{hour12}:{minute:02} {am_pm}")
}

pub(crate) fn parse_hex_color(hex: &str) -> Option<Color> {
    let s = hex.strip_prefix('#').unwrap_or(hex);
    if s.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&s[0..2], 16).ok()?;
    let g = u8::from_str_radix(&s[2..4], 16).ok()?;
    let b = u8::from_str_radix(&s[4..6], 16).ok()?;
    Some(Color::Rgb(r, g, b))
}

pub fn markdown_lines(text: &str, base_fg: Color) -> Vec<Line<'static>> {
    markdown_lines_with_palette(text, Some(base_fg), &WidgetPalette::default())
}

pub fn markdown_lines_with_palette(
    text: &str,
    base_fg: Option<Color>,
    palette: &WidgetPalette,
) -> Vec<Line<'static>> {
    if text.is_empty() {
        return Vec::new();
    }

    let normal_base = match base_fg {
        Some(c) if c != Color::Reset => Style::default().fg(c),
        _ => palette.fg,
    };
    let options =
        Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS;

    let mut out: Vec<Line<'static>> = Vec::new();
    let mut current: Vec<Span<'static>> = Vec::new();
    let mut quote_depth: usize = 0;
    let mut list_stack: Vec<Option<u64>> = Vec::new();
    let mut pending_prefix: Option<String> = None;
    let mut in_heading = false;
    let mut bold = 0usize;
    let mut italic = 0usize;
    let mut strike = 0usize;
    let mut in_link = false;
    let mut in_code_lang: Option<String> = None;
    let mut code_buf = String::new();
    let mut in_table = false;
    let mut in_table_head = false;
    let mut table_row: Vec<Vec<Span<'static>>> = Vec::new();
    let mut table_cell: Vec<Span<'static>> = Vec::new();
    let mut in_table_cell = false;

    let inline_style = |b: usize, it: usize, st: usize, heading: bool, link: bool| -> Style {
        let mut s = if heading {
            palette.accent
        } else if link {
            palette.accent.add_modifier(Modifier::UNDERLINED)
        } else {
            normal_base
        };
        if b > 0 || heading {
            s = s.add_modifier(Modifier::BOLD);
        }
        if it > 0 {
            s = s.add_modifier(Modifier::ITALIC);
        }
        if st > 0 {
            s = s.add_modifier(Modifier::CROSSED_OUT);
        }
        s
    };

    let build_prefix = |qdepth: usize, list_prefix: Option<&str>| -> Vec<Span<'static>> {
        let mut p = Vec::new();
        for _ in 0..qdepth {
            p.push(Span::styled("│ ", palette.border));
        }
        if let Some(lp) = list_prefix {
            if !lp.is_empty() {
                p.push(Span::styled(lp.to_string(), palette.accent));
            }
        }
        p
    };

    let flush_line = |out: &mut Vec<Line<'static>>,
                      current: &mut Vec<Span<'static>>,
                      qdepth: usize,
                      pending_prefix: &mut Option<String>| {
        if current.is_empty() && pending_prefix.is_none() {
            return;
        }
        let mut line_spans = build_prefix(qdepth, pending_prefix.take().as_deref());
        line_spans.append(current);
        out.push(Line::from(line_spans));
    };

    for ev in Parser::new_ext(text, options) {
        match ev {
            Event::Start(tag) => match tag {
                Tag::Paragraph => {}
                Tag::Heading { .. } => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                    in_heading = true;
                }
                Tag::BlockQuote(_) => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                    quote_depth += 1;
                }
                Tag::List(start) => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                    list_stack.push(start);
                }
                Tag::Item => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                    let indent = "  ".repeat(list_stack.len().saturating_sub(1));
                    let marker = match list_stack.last_mut() {
                        Some(Some(num)) => {
                            let label = format!("{indent}{num}. ");
                            *num += 1;
                            label
                        }
                        _ => format!("{indent}• "),
                    };
                    pending_prefix = Some(marker);
                }
                Tag::CodeBlock(kind) => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                    let lang = match kind {
                        CodeBlockKind::Fenced(l) => {
                            l.split_whitespace().next().unwrap_or("").to_string()
                        }
                        CodeBlockKind::Indented => String::new(),
                    };
                    in_code_lang = Some(lang);
                    code_buf.clear();
                }
                Tag::Table(_) => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                    in_table = true;
                }
                Tag::TableHead => {
                    in_table_head = true;
                    table_row.clear();
                }
                Tag::TableRow => {
                    table_row.clear();
                }
                Tag::TableCell => {
                    in_table_cell = true;
                    table_cell.clear();
                }
                Tag::Strong => bold += 1,
                Tag::Emphasis => italic += 1,
                Tag::Strikethrough => strike += 1,
                Tag::Link { .. } => in_link = true,
                _ => {}
            },
            Event::End(tag) => match tag {
                TagEnd::Paragraph => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                }
                TagEnd::Heading(_) => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                    in_heading = false;
                }
                TagEnd::BlockQuote(_) => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                    quote_depth = quote_depth.saturating_sub(1);
                }
                TagEnd::List(_) => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                    list_stack.pop();
                }
                TagEnd::Item => {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                }
                TagEnd::CodeBlock => {
                    let lang = in_code_lang.take().unwrap_or_default();
                    let code = code_buf.trim_end_matches('\n');
                    let token_lines = syntax::highlight(code, &lang);
                    if token_lines.is_empty() && !code.is_empty() {
                        for raw in code.lines() {
                            let mut spans = build_prefix(quote_depth, None);
                            spans.push(Span::styled("│ ", palette.border));
                            spans.push(Span::styled(raw.to_string(), palette.code));
                            out.push(Line::from(spans));
                        }
                    } else {
                        for tl in token_lines {
                            let mut spans = build_prefix(quote_depth, None);
                            spans.push(Span::styled("│ ", palette.border));
                            for tok in tl {
                                let mut st = tok
                                    .color
                                    .as_deref()
                                    .and_then(parse_hex_color)
                                    .map_or(palette.fg, |c| Style::default().fg(c));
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
                    code_buf.clear();
                }
                TagEnd::TableCell => {
                    in_table_cell = false;
                    table_row.push(std::mem::take(&mut table_cell));
                }
                TagEnd::TableRow | TagEnd::TableHead => {
                    let mut spans = build_prefix(quote_depth, None);
                    for (idx, mut cell) in table_row.drain(..).enumerate() {
                        if idx > 0 {
                            spans.push(Span::styled(" │ ", palette.border));
                        }
                        if in_table_head {
                            for sp in &mut cell {
                                sp.style = sp.style.add_modifier(Modifier::BOLD);
                            }
                        }
                        spans.append(&mut cell);
                    }
                    if !spans.is_empty() {
                        out.push(Line::from(spans));
                    }
                    if matches!(tag, TagEnd::TableHead) {
                        in_table_head = false;
                    }
                }
                TagEnd::Table => {
                    in_table = false;
                }
                TagEnd::Strong => bold = bold.saturating_sub(1),
                TagEnd::Emphasis => italic = italic.saturating_sub(1),
                TagEnd::Strikethrough => strike = strike.saturating_sub(1),
                TagEnd::Link => in_link = false,
                _ => {}
            },
            Event::Text(t) => {
                if in_code_lang.is_some() {
                    code_buf.push_str(&t);
                } else {
                    let st = inline_style(bold, italic, strike, in_heading, in_link);
                    let target = if in_table && in_table_cell {
                        &mut table_cell
                    } else {
                        &mut current
                    };
                    target.push(Span::styled(t.into_string(), st));
                }
            }
            Event::Code(c) => {
                let mut st = palette.code;
                if bold > 0 {
                    st = st.add_modifier(Modifier::BOLD);
                }
                if strike > 0 {
                    st = st.add_modifier(Modifier::CROSSED_OUT);
                }
                let target = if in_table && in_table_cell {
                    &mut table_cell
                } else {
                    &mut current
                };
                target.push(Span::styled(c.into_string(), st));
            }
            Event::TaskListMarker(checked) => {
                let (box_txt, st) = if checked {
                    ("[x] ", palette.success)
                } else {
                    ("[ ] ", palette.muted)
                };
                if let Some(prefix) = pending_prefix.take() {
                    current.push(Span::styled(prefix, palette.accent));
                }
                current.push(Span::styled(box_txt, st));
            }
            Event::SoftBreak => {
                if in_code_lang.is_some() {
                    code_buf.push('\n');
                } else {
                    let st = inline_style(bold, italic, strike, in_heading, in_link);
                    if in_table && in_table_cell {
                        table_cell.push(Span::styled(" ", st));
                    } else {
                        current.push(Span::styled(" ", st));
                    }
                }
            }
            Event::HardBreak => {
                if in_code_lang.is_some() {
                    code_buf.push('\n');
                } else {
                    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                }
            }
            Event::Rule => {
                flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
                let mut spans = build_prefix(quote_depth, None);
                spans.push(Span::styled("────────", palette.border));
                out.push(Line::from(spans));
            }
            Event::Html(h) | Event::InlineHtml(h) => {
                let trimmed = h.trim();
                if !trimmed.is_empty() {
                    current.push(Span::styled(trimmed.to_string(), palette.muted));
                }
            }
            _ => {}
        }
    }

    flush_line(&mut out, &mut current, quote_depth, &mut pending_prefix);
    out
}

/// Word/grapheme display-width wrapping for styled Ratatui lines.
pub fn wrap_styled_lines(lines: &[Line<'static>], max_width: u16) -> Vec<Line<'static>> {
    if max_width == 0 {
        return lines.to_vec();
    }
    let limit = max_width as usize;
    let mut wrapped = Vec::with_capacity(lines.len());

    for line in lines {
        if line.width() <= limit || line.spans.is_empty() {
            wrapped.push(line.clone());
            continue;
        }
        let mut cur_spans: Vec<Span<'static>> = Vec::new();
        let mut cur_w: usize = 0;

        let push_chunk = |cur_spans: &mut Vec<Span<'static>>, txt: &str, style: Style| {
            if txt.is_empty() {
                return;
            }
            if let Some(last) = cur_spans.last_mut() {
                if last.style == style {
                    last.content.to_mut().push_str(txt);
                    return;
                }
            }
            cur_spans.push(Span::styled(txt.to_string(), style));
        };

        for span in &line.spans {
            for word in span.content.split_inclusive(char::is_whitespace) {
                let word_w = word.width();
                if cur_w + word_w <= limit {
                    push_chunk(&mut cur_spans, word, span.style);
                    cur_w += word_w;
                    continue;
                }
                if word_w <= limit {
                    if !cur_spans.is_empty() {
                        wrapped.push(Line::from(std::mem::take(&mut cur_spans)));
                        cur_w = 0;
                    }
                    let trimmed = if cur_w == 0 { word.trim_start() } else { word };
                    let tw = trimmed.width();
                    push_chunk(&mut cur_spans, trimmed, span.style);
                    cur_w += tw;
                    continue;
                }
                for g in word.graphemes(true) {
                    let gw = g.width();
                    if cur_w > 0 && cur_w + gw > limit {
                        wrapped.push(Line::from(std::mem::take(&mut cur_spans)));
                        cur_w = 0;
                    }
                    push_chunk(&mut cur_spans, g, span.style);
                    cur_w += gw;
                }
            }
        }

        if !cur_spans.is_empty() {
            wrapped.push(Line::from(cur_spans));
        }
    }

    wrapped
}
