//! Pure Ratatui renderer for the closed 10-variant [`harness_core::ui::UiNode`] AST.
//!
//! All untrusted plugin text is sanitized against raw control/ANSI escape bytes
//! before entering the terminal [`Buffer`], and every write is bounded by the
//! target [`Rect`] so empty or tiny areas never panic.

use std::borrow::Cow;

use harness_core::ui::{
    validate_ui_slot, StackDirection, UiGap, UiNode, UiSlotPayload, UiStatus, UiTone,
    UiValidationError,
};
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Widget;
use unicode_width::UnicodeWidthStr;

use crate::widgets::WidgetPalette;

const MAX_BAR_CELLS: usize = 12;

/// Ratatui [`Widget`] wrapper around a borrowed [`UiNode`].
#[derive(Debug, Clone)]
pub struct UiNodeWidget<'a> {
    pub node: &'a UiNode,
    pub palette: WidgetPalette,
}

impl<'a> UiNodeWidget<'a> {
    pub fn new(node: &'a UiNode) -> Self {
        Self {
            node,
            palette: WidgetPalette::default(),
        }
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }
}

impl Widget for UiNodeWidget<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        render_ui_node(self.node, area, buf, &self.palette);
    }
}

/// Validate a [`UiSlotPayload`] with [`validate_ui_slot`] and render it only
/// when bounds and action targets pass the trust-boundary check.
pub fn render_ui_slot(
    payload: &UiSlotPayload,
    area: Rect,
    buf: &mut Buffer,
    palette: &WidgetPalette,
) -> Result<(), UiValidationError> {
    validate_ui_slot(payload)?;
    render_ui_node(&payload.node, area, buf, palette);
    Ok(())
}

/// Render a [`UiNode`] inside `area` without panicking on empty rects,
/// narrow widths, or untrusted plugin strings.
pub fn render_ui_node(node: &UiNode, area: Rect, buf: &mut Buffer, palette: &WidgetPalette) {
    if area.is_empty() {
        return;
    }
    let mut work: Vec<(&UiNode, Rect)> = vec![(node, area)];

    while let Some((current, rect)) = work.pop() {
        if rect.is_empty() {
            continue;
        }
        match current {
            UiNode::Empty => {}
            UiNode::Text { content, tone } => {
                render_text(content, *tone, rect, buf, palette);
            }
            UiNode::Badge { label, tone } => {
                render_badge(label, *tone, rect, buf, palette);
            }
            UiNode::StatusItem {
                label,
                status,
                detail,
            } => {
                render_status_item(label, *status, detail.as_deref(), rect, buf, palette);
            }
            UiNode::KeyValue { key, value, tone } => {
                render_key_value(key, value, *tone, rect, buf, palette);
            }
            UiNode::Progress {
                label,
                current,
                total,
                status,
            } => {
                render_progress(label, *current, *total, *status, rect, buf, palette);
            }
            UiNode::List { items, ordered } => {
                render_list(items, *ordered, rect, buf, palette, &mut work);
            }
            UiNode::Diff {
                before,
                after,
                label,
            } => {
                render_diff(before, after, label.as_deref(), rect, buf, palette);
            }
            UiNode::Action {
                label,
                target: _,
                tone,
                disabled,
            } => {
                render_action(label, *tone, *disabled, rect, buf, palette);
            }
            UiNode::Stack {
                direction,
                gap,
                children,
            } => {
                schedule_stack(*direction, *gap, children, rect, &mut work);
            }
        }
    }
}

/// Compute the preferred row height for `node` before clipping to a container.
pub fn ui_node_height(node: &UiNode) -> u16 {
    match node {
        UiNode::Empty => 0,
        UiNode::Text { content, .. } => content.lines().count().max(1).min(u16::MAX as usize) as u16,
        UiNode::Badge { .. }
        | UiNode::StatusItem { .. }
        | UiNode::KeyValue { .. }
        | UiNode::Progress { .. }
        | UiNode::Action { .. } => 1,
        UiNode::List { items, .. } => items
            .iter()
            .fold(0u16, |acc, item| acc.saturating_add(ui_node_height(item))),
        UiNode::Diff {
            before,
            after,
            label,
        } => {
            let header = u16::from(label.as_deref().is_some_and(|l| !l.is_empty()));
            let del_lines = before.lines().count().min(u16::MAX as usize) as u16;
            let add_lines = after.lines().count().min(u16::MAX as usize) as u16;
            header.saturating_add(del_lines).saturating_add(add_lines)
        }
        UiNode::Stack {
            direction,
            gap,
            children,
        } => match direction {
            StackDirection::Horizontal => children
                .iter()
                .map(ui_node_height)
                .max()
                .unwrap_or(0),
            StackDirection::Vertical => {
                let row_gap = vertical_gap(*gap);
                let mut total = 0u16;
                let mut seen_non_empty = false;
                for child in children {
                    let h = ui_node_height(child);
                    if h == 0 {
                        continue;
                    }
                    if seen_non_empty {
                        total = total.saturating_add(row_gap);
                    }
                    total = total.saturating_add(h);
                    seen_non_empty = true;
                }
                total
            }
        },
    }
}

/// Compute the preferred column width for `node` in a single-row horizontal stack.
pub fn ui_node_width(node: &UiNode) -> u16 {
    let raw: usize = match node {
        UiNode::Empty => 0,
        UiNode::Text { content, .. } => content
            .lines()
            .map(|l| sanitize_single_line(l).width())
            .max()
            .unwrap_or(0),
        UiNode::Badge { label, .. } => sanitize_single_line(label).width().saturating_add(2),
        UiNode::StatusItem {
            label,
            status,
            detail,
        } => {
            let sigil = status_sigil(*status).width();
            let detail_w = detail
                .as_deref()
                .filter(|d| !d.is_empty())
                .map_or(0, |d| 3usize.saturating_add(sanitize_single_line(d).width()));
            sigil
                .saturating_add(1)
                .saturating_add(sanitize_single_line(label).width())
                .saturating_add(detail_w)
        }
        UiNode::KeyValue { key, value, .. } => sanitize_single_line(key)
            .width()
            .saturating_add(2)
            .saturating_add(sanitize_single_line(value).width()),
        UiNode::Progress {
            label,
            current,
            total,
            ..
        } => {
            let label_w = sanitize_single_line(label).width();
            match total {
                Some(t) => {
                    let counter = format!("{current}/{t}");
                    label_w
                        .saturating_add(1)
                        .saturating_add(MAX_BAR_CELLS + 2)
                        .saturating_add(1)
                        .saturating_add(counter.width())
                }
                None => {
                    let counter = format!("{current}");
                    label_w
                        .saturating_add(3)
                        .saturating_add(counter.width())
                }
            }
        }
        UiNode::List { items, ordered } => items
            .iter()
            .enumerate()
            .map(|(idx, item)| {
                let prefix_w = list_prefix_width(*ordered, idx);
                prefix_w.saturating_add(usize::from(ui_node_width(item)))
            })
            .max()
            .unwrap_or(0),
        UiNode::Diff {
            before,
            after,
            label,
        } => {
            let header_w = label
                .as_deref()
                .filter(|l| !l.is_empty())
                .map_or(0, |l| 6usize.saturating_add(sanitize_single_line(l).width()));
            let del_w = before
                .lines()
                .map(|l| 2usize.saturating_add(sanitize_single_line(l).width()))
                .max()
                .unwrap_or(0);
            let add_w = after
                .lines()
                .map(|l| 2usize.saturating_add(sanitize_single_line(l).width()))
                .max()
                .unwrap_or(0);
            header_w.max(del_w).max(add_w)
        }
        UiNode::Action { label, .. } => sanitize_single_line(label).width().saturating_add(2),
        UiNode::Stack {
            direction,
            gap,
            children,
        } => match direction {
            StackDirection::Horizontal => {
                let col_gap = usize::from(horizontal_gap(*gap));
                let mut total = 0usize;
                let mut seen_non_empty = false;
                for child in children {
                    let w = usize::from(ui_node_width(child));
                    if w == 0 {
                        continue;
                    }
                    if seen_non_empty {
                        total = total.saturating_add(col_gap);
                    }
                    total = total.saturating_add(w);
                    seen_non_empty = true;
                }
                total
            }
            StackDirection::Vertical => children
                .iter()
                .map(|c| usize::from(ui_node_width(c)))
                .max()
                .unwrap_or(0),
        },
    };
    raw.min(u16::MAX as usize) as u16
}

fn tone_style(tone: Option<UiTone>, palette: &WidgetPalette) -> Style {
    match tone {
        None | Some(UiTone::Neutral) => palette.fg,
        Some(UiTone::Info) => palette.accent,
        Some(UiTone::Success) => palette.success,
        Some(UiTone::Warning) => palette.warning,
        Some(UiTone::Danger) => palette.error,
        Some(UiTone::Muted) => palette.muted,
    }
}

const fn status_sigil(status: UiStatus) -> &'static str {
    match status {
        UiStatus::Pending => "○",
        UiStatus::Active => "◐",
        UiStatus::Limbo => "?",
        UiStatus::Completed => "✓",
        UiStatus::Dropped => "·",
        UiStatus::Blocked => "⊘",
        UiStatus::Exhausted => "!",
        UiStatus::Failed => "■",
    }
}

fn status_style(status: UiStatus, palette: &WidgetPalette) -> Style {
    match status {
        UiStatus::Pending => palette.muted,
        UiStatus::Active => palette.running,
        UiStatus::Limbo => palette.warning,
        UiStatus::Completed => palette.success,
        UiStatus::Dropped => palette.whisper,
        UiStatus::Blocked => palette.warning,
        UiStatus::Exhausted => palette.error_soft,
        UiStatus::Failed => palette.error,
    }
}

const fn horizontal_gap(gap: Option<UiGap>) -> u16 {
    match gap {
        None | Some(UiGap::None) => 0,
        Some(UiGap::Tight) => 1,
        Some(UiGap::Normal) => 2,
    }
}

const fn vertical_gap(gap: Option<UiGap>) -> u16 {
    match gap {
        None | Some(UiGap::None) | Some(UiGap::Tight) => 0,
        Some(UiGap::Normal) => 1,
    }
}

fn list_prefix_width(ordered: bool, index: usize) -> usize {
    if ordered {
        let mut n = index.saturating_add(1);
        let mut digits = 1usize;
        while n >= 10 {
            n /= 10;
            digits += 1;
        }
        digits + 2
    } else {
        2
    }
}

/// Replace control characters (including ESC, CR, LF, TAB) so plugin text
/// cannot smuggle ANSI escape sequences or break row bounds.
fn sanitize_single_line(input: &str) -> Cow<'_, str> {
    if !input.chars().any(char::is_control) {
        return Cow::Borrowed(input);
    }
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch.is_control() {
            if matches!(ch, '\t' | '\n' | '\r') {
                out.push(' ');
            }
        } else {
            out.push(ch);
        }
    }
    Cow::Owned(out)
}

fn render_text(
    content: &str,
    tone: Option<UiTone>,
    area: Rect,
    buf: &mut Buffer,
    palette: &WidgetPalette,
) {
    let style = tone_style(tone, palette);
    for (offset, raw_line) in content.lines().enumerate() {
        let Ok(offset_u16) = u16::try_from(offset) else {
            break;
        };
        let y = area.top().saturating_add(offset_u16);
        if y >= area.bottom() {
            break;
        }
        let clean = sanitize_single_line(raw_line);
        buf.set_stringn(area.left(), y, clean.as_ref(), area.width as usize, style);
    }
}

fn render_badge(
    label: &str,
    tone: Option<UiTone>,
    area: Rect,
    buf: &mut Buffer,
    palette: &WidgetPalette,
) {
    let clean = sanitize_single_line(label);
    let inner_style = tone_style(tone, palette).add_modifier(Modifier::BOLD);
    let line = Line::from(vec![
        Span::styled("[", palette.whisper),
        Span::styled(clean.as_ref(), inner_style),
        Span::styled("]", palette.whisper),
    ]);
    buf.set_line(area.left(), area.top(), &line, area.width);
}

fn render_status_item(
    label: &str,
    status: UiStatus,
    detail: Option<&str>,
    area: Rect,
    buf: &mut Buffer,
    palette: &WidgetPalette,
) {
    let sigil = status_sigil(status);
    let sigil_style = status_style(status, palette);
    let clean_label = sanitize_single_line(label);
    let mut spans = vec![
        Span::styled(sigil, sigil_style),
        Span::styled(" ", palette.whisper),
        Span::styled(clean_label.as_ref(), palette.fg),
    ];
    let clean_detail = detail.filter(|d| !d.is_empty()).map(sanitize_single_line);
    if let Some(ref d) = clean_detail {
        spans.push(Span::styled(" · ", palette.whisper));
        spans.push(Span::styled(d.as_ref(), palette.muted));
    }
    buf.set_line(area.left(), area.top(), &Line::from(spans), area.width);
}

fn render_key_value(
    key: &str,
    value: &str,
    tone: Option<UiTone>,
    area: Rect,
    buf: &mut Buffer,
    palette: &WidgetPalette,
) {
    let clean_key = sanitize_single_line(key);
    let clean_value = sanitize_single_line(value);
    let line = Line::from(vec![
        Span::styled(clean_key.as_ref(), palette.muted),
        Span::styled(": ", palette.whisper),
        Span::styled(clean_value.as_ref(), tone_style(tone, palette)),
    ]);
    buf.set_line(area.left(), area.top(), &line, area.width);
}

fn render_progress(
    label: &str,
    current: u64,
    total: Option<u64>,
    status: Option<UiStatus>,
    area: Rect,
    buf: &mut Buffer,
    palette: &WidgetPalette,
) {
    let clean_label = sanitize_single_line(label);
    let accent_style = status_style(status.unwrap_or(UiStatus::Active), palette);
    let sigil = status.map(status_sigil);

    let mut spans: Vec<Span<'_>> = Vec::with_capacity(8);
    if let Some(s) = sigil {
        spans.push(Span::styled(s, accent_style));
        spans.push(Span::styled(" ", palette.whisper));
    }
    spans.push(Span::styled(clean_label.as_ref(), palette.fg));

    let counter = match total {
        Some(t) => format!(" {current}/{t}"),
        None => format!(" {current}"),
    };

    match total {
        Some(t) => {
            let used_w = spans
                .iter()
                .map(|s| s.content.width())
                .sum::<usize>()
                .saturating_add(counter.width());
            let avail_for_bar = usize::from(area.width).saturating_sub(used_w + 3);
            let bar_cells = avail_for_bar.min(MAX_BAR_CELLS);
            if bar_cells > 0 {
                let filled = if t == 0 {
                    0
                } else {
                    let scaled = u128::from(current).min(u128::from(t)) * (bar_cells as u128);
                    (scaled / u128::from(t)) as usize
                };
                let empty = bar_cells.saturating_sub(filled);
                spans.push(Span::styled(" [", palette.whisper));
                if filled > 0 {
                    spans.push(Span::styled("█".repeat(filled), accent_style));
                }
                if empty > 0 {
                    spans.push(Span::styled("░".repeat(empty), palette.whisper));
                }
                spans.push(Span::styled("]", palette.whisper));
            }
            spans.push(Span::styled(counter, palette.muted));
        }
        None => {
            spans.push(Span::styled(" …", accent_style));
            spans.push(Span::styled(counter, palette.muted));
        }
    }

    buf.set_line(area.left(), area.top(), &Line::from(spans), area.width);
}

fn render_list<'a>(
    items: &'a [UiNode],
    ordered: bool,
    area: Rect,
    buf: &mut Buffer,
    palette: &WidgetPalette,
    work: &mut Vec<(&'a UiNode, Rect)>,
) {
    let mut y = area.top();
    let mut scheduled: Vec<(&'a UiNode, Rect)> = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        if y >= area.bottom() {
            break;
        }
        let h = ui_node_height(item);
        if h == 0 {
            continue;
        }
        let prefix = if ordered {
            format!("{}. ", idx.saturating_add(1))
        } else {
            "• ".to_owned()
        };
        let prefix_w = prefix.width().min(u16::MAX as usize) as u16;
        let row_h = h.min(area.bottom().saturating_sub(y));
        buf.set_stringn(area.left(), y, &prefix, area.width as usize, palette.whisper);
        let child_x = area.left().saturating_add(prefix_w);
        let child_w = area.right().saturating_sub(child_x);
        if child_w > 0 {
            scheduled.push((item, Rect::new(child_x, y, child_w, row_h)));
        }
        y = y.saturating_add(row_h);
    }
    work.extend(scheduled.into_iter().rev());
}

fn render_diff(
    before: &str,
    after: &str,
    label: Option<&str>,
    area: Rect,
    buf: &mut Buffer,
    palette: &WidgetPalette,
) {
    let mut y = area.top();
    if let Some(l) = label.filter(|l| !l.is_empty()) {
        if y < area.bottom() {
            let clean = sanitize_single_line(l);
            let line = Line::from(vec![
                Span::styled("diff: ", palette.warning),
                Span::styled(clean.as_ref(), palette.warning),
            ]);
            buf.set_line(area.left(), y, &line, area.width);
            y = y.saturating_add(1);
        }
    }
    for raw in before.lines() {
        if y >= area.bottom() {
            return;
        }
        let clean = sanitize_single_line(raw);
        let line = Line::from(vec![
            Span::styled("- ", palette.diff_del),
            Span::styled(clean.as_ref(), palette.diff_del),
        ]);
        buf.set_line(area.left(), y, &line, area.width);
        y = y.saturating_add(1);
    }
    for raw in after.lines() {
        if y >= area.bottom() {
            return;
        }
        let clean = sanitize_single_line(raw);
        let line = Line::from(vec![
            Span::styled("+ ", palette.diff_add),
            Span::styled(clean.as_ref(), palette.diff_add),
        ]);
        buf.set_line(area.left(), y, &line, area.width);
        y = y.saturating_add(1);
    }
}

fn render_action(
    label: &str,
    tone: Option<UiTone>,
    disabled: bool,
    area: Rect,
    buf: &mut Buffer,
    palette: &WidgetPalette,
) {
    let clean = sanitize_single_line(label);
    let (bracket_style, label_style) = if disabled {
        (palette.whisper, palette.whisper)
    } else {
        let base = match tone {
            None => palette.accent,
            some_tone => tone_style(some_tone, palette),
        };
        (base, base.add_modifier(Modifier::BOLD))
    };
    let line = Line::from(vec![
        Span::styled("[", bracket_style),
        Span::styled(clean.as_ref(), label_style),
        Span::styled("]", bracket_style),
    ]);
    buf.set_line(area.left(), area.top(), &line, area.width);
}

fn schedule_stack<'a>(
    direction: StackDirection,
    gap: Option<UiGap>,
    children: &'a [UiNode],
    area: Rect,
    work: &mut Vec<(&'a UiNode, Rect)>,
) {
    let mut scheduled: Vec<(&'a UiNode, Rect)> = Vec::new();
    match direction {
        StackDirection::Horizontal => {
            let col_gap = horizontal_gap(gap);
            let mut x = area.left();
            let mut seen_non_empty = false;
            for child in children {
                let desired_w = ui_node_width(child);
                if desired_w == 0 {
                    continue;
                }
                if seen_non_empty {
                    x = x.saturating_add(col_gap);
                }
                if x >= area.right() {
                    break;
                }
                let w = desired_w.min(area.right().saturating_sub(x));
                scheduled.push((child, Rect::new(x, area.top(), w, area.height)));
                x = x.saturating_add(w);
                seen_non_empty = true;
            }
        }
        StackDirection::Vertical => {
            let row_gap = vertical_gap(gap);
            let mut y = area.top();
            let mut seen_non_empty = false;
            for child in children {
                let desired_h = ui_node_height(child);
                if desired_h == 0 {
                    continue;
                }
                if seen_non_empty {
                    y = y.saturating_add(row_gap);
                }
                if y >= area.bottom() {
                    break;
                }
                let h = desired_h.min(area.bottom().saturating_sub(y));
                scheduled.push((child, Rect::new(area.left(), y, area.width, h)));
                y = y.saturating_add(h);
                seen_non_empty = true;
            }
        }
    }
    work.extend(scheduled.into_iter().rev());
}
