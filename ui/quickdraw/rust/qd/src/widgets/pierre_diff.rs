//! PierreDiff widget rendering line-numbered syntax-highlighted diffs using `similar`.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::Widget;
use similar::{DiffOp, TextDiff};

use crate::widgets::WidgetPalette;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DiffBlock {
    Context { lines: Vec<String> },
    Change {
        deletions: Vec<String>,
        additions: Vec<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiffHunk {
    pub deletion_start: i64,
    pub deletion_count: i64,
    pub addition_start: i64,
    pub addition_count: i64,
    pub blocks: Vec<DiffBlock>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiffFile {
    pub name: String,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone)]
pub struct PierreDiffWidget {
    pub patch_text: String,
    pub(crate) files: Vec<DiffFile>,
    pub show_line_numbers: bool,
    pub palette: WidgetPalette,
}

impl PierreDiffWidget {
    pub fn new(patch_text: impl Into<String>) -> Self {
        let text = patch_text.into();
        let files = parse_unified_patch(&text);
        Self {
            patch_text: text,
            files,
            show_line_numbers: true,
            palette: WidgetPalette::default(),
        }
    }

    pub fn from_old_new(path: &str, old: &str, new: &str, line_start: usize) -> Self {
        let diff = TextDiff::from_lines(old, new);
        let old_slices = diff.old_slices();
        let new_slices = diff.new_slices();
        let base_offset = line_start.max(1).saturating_sub(1);

        let mut hunks = Vec::new();
        for group in diff.grouped_ops(2) {
            let (Some(first), Some(last)) = (group.first(), group.last()) else {
                continue;
            };
            let old_start = first.old_range().start;
            let old_end = last.old_range().end;
            let new_start = first.new_range().start;
            let new_end = last.new_range().end;

            let mut blocks: Vec<DiffBlock> = Vec::new();
            for op in &group {
                match *op {
                    DiffOp::Equal {
                        old_index, len, ..
                    } => {
                        let lines = old_slices[old_index..old_index + len]
                            .iter()
                            .map(|s| strip_line_end(s).to_string())
                            .collect();
                        push_context(&mut blocks, lines);
                    }
                    DiffOp::Delete {
                        old_index, old_len, ..
                    } => {
                        let deletions = old_slices[old_index..old_index + old_len]
                            .iter()
                            .map(|s| strip_line_end(s).to_string())
                            .collect();
                        push_change(&mut blocks, deletions, Vec::new());
                    }
                    DiffOp::Insert {
                        new_index, new_len, ..
                    } => {
                        let additions = new_slices[new_index..new_index + new_len]
                            .iter()
                            .map(|s| strip_line_end(s).to_string())
                            .collect();
                        push_change(&mut blocks, Vec::new(), additions);
                    }
                    DiffOp::Replace {
                        old_index,
                        old_len,
                        new_index,
                        new_len,
                    } => {
                        let deletions = old_slices[old_index..old_index + old_len]
                            .iter()
                            .map(|s| strip_line_end(s).to_string())
                            .collect();
                        let additions = new_slices[new_index..new_index + new_len]
                            .iter()
                            .map(|s| strip_line_end(s).to_string())
                            .collect();
                        push_change(&mut blocks, deletions, additions);
                    }
                }
            }

            hunks.push(DiffHunk {
                deletion_start: (base_offset + old_start + 1) as i64,
                deletion_count: (old_end.saturating_sub(old_start)) as i64,
                addition_start: (base_offset + new_start + 1) as i64,
                addition_count: (new_end.saturating_sub(new_start)) as i64,
                blocks,
            });
        }

        let file = DiffFile {
            name: if path.is_empty() {
                "diff".to_string()
            } else {
                path.to_string()
            },
            hunks,
        };

        Self {
            patch_text: String::new(),
            files: vec![file],
            show_line_numbers: true,
            palette: WidgetPalette::default(),
        }
    }

    pub fn show_line_numbers(mut self, show: bool) -> Self {
        self.show_line_numbers = show;
        self
    }

    pub fn with_palette(mut self, palette: WidgetPalette) -> Self {
        self.palette = palette;
        self
    }

    pub fn height(&self) -> u16 {
        let mut rows = 0usize;
        for file in &self.files {
            rows += 1;
            for hunk in &file.hunks {
                rows += 1;
                for block in &hunk.blocks {
                    match block {
                        DiffBlock::Context { lines } => rows += lines.len(),
                        DiffBlock::Change {
                            deletions,
                            additions,
                        } => rows += deletions.len() + additions.len(),
                    }
                }
            }
        }
        rows as u16
    }
}

fn strip_line_end(s: &str) -> &str {
    s.trim_end_matches('\n').trim_end_matches('\r')
}

fn push_context(blocks: &mut Vec<DiffBlock>, mut lines: Vec<String>) {
    if lines.is_empty() {
        return;
    }
    if let Some(DiffBlock::Context { lines: prev }) = blocks.last_mut() {
        prev.append(&mut lines);
    } else {
        blocks.push(DiffBlock::Context { lines });
    }
}

fn push_change(blocks: &mut Vec<DiffBlock>, mut deletions: Vec<String>, mut additions: Vec<String>) {
    if deletions.is_empty() && additions.is_empty() {
        return;
    }
    if let Some(DiffBlock::Change {
        deletions: prev_del,
        additions: prev_add,
    }) = blocks.last_mut()
    {
        prev_del.append(&mut deletions);
        prev_add.append(&mut additions);
    } else {
        blocks.push(DiffBlock::Change {
            deletions,
            additions,
        });
    }
}

fn parse_hunk_header(line: &str) -> Option<(i64, i64, i64, i64)> {
    let rest = line.strip_prefix("@@ -")?;
    let end_marker = rest.find(" @@")?;
    let range_spec = &rest[..end_marker];
    let (old_part, new_part) = range_spec.split_once(" +")?;
    let parse_span = |part: &str| -> Option<(i64, i64)> {
        if let Some((start, count)) = part.split_once(',') {
            Some((start.parse().ok()?, count.parse().ok()?))
        } else {
            Some((part.parse().ok()?, 1))
        }
    };
    let (deletion_start, deletion_count) = parse_span(old_part)?;
    let (addition_start, addition_count) = parse_span(new_part)?;
    Some((
        deletion_start,
        deletion_count,
        addition_start,
        addition_count,
    ))
}

fn parse_unified_patch(patch: &str) -> Vec<DiffFile> {
    let mut files: Vec<DiffFile> = Vec::new();
    let mut cur_file: Option<DiffFile> = None;
    let mut cur_hunk: Option<DiffHunk> = None;

    let flush_hunk = |file: &mut Option<DiffFile>, hunk: &mut Option<DiffHunk>| {
        if let Some(h) = hunk.take() {
            file.get_or_insert_with(|| DiffFile {
                name: "diff".to_string(),
                hunks: Vec::new(),
            })
            .hunks
            .push(h);
        }
    };

    for raw in patch.lines() {
        if let Some(rest) = raw.strip_prefix("diff --git ") {
            flush_hunk(&mut cur_file, &mut cur_hunk);
            if let Some(f) = cur_file.take() {
                files.push(f);
            }
            let name = rest
                .split_whitespace()
                .last()
                .map(|s| s.strip_prefix("b/").unwrap_or(s))
                .unwrap_or("diff")
                .to_string();
            cur_file = Some(DiffFile {
                name,
                hunks: Vec::new(),
            });
            continue;
        }
        if let Some(path) = raw.strip_prefix("+++ ") {
            let trimmed = path.trim();
            if trimmed != "/dev/null" {
                let clean = trimmed.strip_prefix("b/").unwrap_or(trimmed);
                cur_file
                    .get_or_insert_with(|| DiffFile {
                        name: String::new(),
                        hunks: Vec::new(),
                    })
                    .name = clean.to_string();
            }
            continue;
        }
        if raw.starts_with("--- ") {
            continue;
        }
        if let Some((ds, dc, as_, ac)) = parse_hunk_header(raw) {
            flush_hunk(&mut cur_file, &mut cur_hunk);
            cur_hunk = Some(DiffHunk {
                deletion_start: ds,
                deletion_count: dc,
                addition_start: as_,
                addition_count: ac,
                blocks: Vec::new(),
            });
            continue;
        }
        if let Some(hunk) = cur_hunk.as_mut() {
            if let Some(del) = raw.strip_prefix('-') {
                push_change(&mut hunk.blocks, vec![del.to_string()], Vec::new());
            } else if let Some(add) = raw.strip_prefix('+') {
                push_change(&mut hunk.blocks, Vec::new(), vec![add.to_string()]);
            } else if let Some(ctx) = raw.strip_prefix(' ') {
                push_context(&mut hunk.blocks, vec![ctx.to_string()]);
            }
        }
    }

    flush_hunk(&mut cur_file, &mut cur_hunk);
    if let Some(f) = cur_file.take() {
        files.push(f);
    }
    files
}

impl Widget for PierreDiffWidget {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.is_empty() {
            return;
        }

        let mut y = area.top();
        let header_style = self.palette.warning;
        let hunk_style = self.palette.accent;
        let gutter_style = self.palette.whisper;
        let context_style = self.palette.muted;
        let del_style: Style = self.palette.diff_del;
        let add_style: Style = self.palette.diff_add;

        for file in &self.files {
            if y >= area.bottom() {
                break;
            }

            let header = format!("diff: {}", file.name);
            buf.set_stringn(area.left(), y, header, area.width as usize, header_style);
            y += 1;

            for hunk in &file.hunks {
                if y >= area.bottom() {
                    break;
                }

                let hunk_hdr = format!(
                    "@@ -{},{} +{},{} @@",
                    hunk.deletion_start,
                    hunk.deletion_count,
                    hunk.addition_start,
                    hunk.addition_count
                );
                buf.set_stringn(area.left(), y, hunk_hdr, area.width as usize, hunk_style);
                y += 1;

                let mut old_num = hunk.deletion_start;
                let mut new_num = hunk.addition_start;

                for block in &hunk.blocks {
                    if y >= area.bottom() {
                        break;
                    }
                    match block {
                        DiffBlock::Context { lines } => {
                            for line in lines {
                                if y >= area.bottom() {
                                    break;
                                }
                                let gutter = if self.show_line_numbers {
                                    format!("{old_num:4} {new_num:4}   ")
                                } else {
                                    "  ".to_string()
                                };
                                let spans = vec![
                                    Span::styled(gutter, gutter_style),
                                    Span::styled(line.as_str(), context_style),
                                ];
                                buf.set_line(area.left(), y, &Line::from(spans), area.width);
                                old_num += 1;
                                new_num += 1;
                                y += 1;
                            }
                        }
                        DiffBlock::Change {
                            deletions,
                            additions,
                        } => {
                            for del in deletions {
                                if y >= area.bottom() {
                                    break;
                                }
                                let gutter = if self.show_line_numbers {
                                    format!("{old_num:4}      - ")
                                } else {
                                    "- ".to_string()
                                };
                                let spans = vec![
                                    Span::styled(gutter, del_style),
                                    Span::styled(del.as_str(), del_style),
                                ];
                                buf.set_line(area.left(), y, &Line::from(spans), area.width);
                                old_num += 1;
                                y += 1;
                            }
                            for add in additions {
                                if y >= area.bottom() {
                                    break;
                                }
                                let gutter = if self.show_line_numbers {
                                    format!("     {new_num:4} + ")
                                } else {
                                    "+ ".to_string()
                                };
                                let spans = vec![
                                    Span::styled(gutter, add_style),
                                    Span::styled(add.as_str(), add_style),
                                ];
                                buf.set_line(area.left(), y, &Line::from(spans), area.width);
                                new_num += 1;
                                y += 1;
                            }
                        }
                    }
                }
            }
        }
    }
}
