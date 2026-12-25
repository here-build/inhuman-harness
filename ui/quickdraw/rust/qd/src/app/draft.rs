//! Pure UTF-8 grapheme + visual soft-wrap draft editor state.

use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

use crate::widgets::composer::soft_wrap_draft;

#[derive(Debug, Clone, PartialEq, Eq)]
struct DraftSnapshot {
    text: String,
    cursor: usize,
    mark: Option<usize>,
}

/// Pure, I/O-free draft buffer with grapheme-aware cursor motion, visual soft-wrap
/// vertical navigation, selection mark, kill-line operations, and undo/redo history.
#[derive(Debug, Clone, Default)]
pub struct DraftState {
    text: String,
    cursor: usize,
    mark: Option<usize>,
    preferred_col: Option<usize>,
    undo_stack: Vec<DraftSnapshot>,
    redo_stack: Vec<DraftSnapshot>,
}

impl DraftState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_text(text: impl Into<String>) -> Self {
        let text = text.into();
        let cursor = text.len();
        Self {
            text,
            cursor,
            mark: None,
            preferred_col: None,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    /// Current cursor byte offset in `self.text` (always on a grapheme boundary).
    pub fn cursor(&self) -> usize {
        self.cursor
    }

    /// Current cursor offset measured in UTF-16 code units (for `ComposerReplicaFace`).
    pub fn cursor_utf16(&self) -> usize {
        self.text[..self.cursor].encode_utf16().count()
    }

    /// Active selection mark byte offset, if any.
    pub fn mark(&self) -> Option<usize> {
        self.mark
    }

    /// Active selection mark offset in UTF-16 code units.
    pub fn mark_utf16(&self) -> Option<usize> {
        self.mark.map(|m| self.text[..m].encode_utf16().count())
    }

    /// Ordered `(start, end)` byte range of the active selection, or `None` if empty.
    pub fn selection(&self) -> Option<(usize, usize)> {
        let m = self.mark?;
        if m < self.cursor {
            Some((m, self.cursor))
        } else if self.cursor < m {
            Some((self.cursor, m))
        } else {
            None
        }
    }

    pub fn selected_text(&self) -> Option<&str> {
        let (a, b) = self.selection()?;
        Some(&self.text[a..b])
    }

    pub fn set_mark(&mut self) {
        self.mark = Some(self.cursor);
    }

    pub fn clear_mark(&mut self) {
        self.mark = None;
    }

    pub fn select_all(&mut self) {
        self.preferred_col = None;
        if self.text.is_empty() {
            self.mark = None;
            self.cursor = 0;
        } else {
            self.mark = Some(0);
            self.cursor = self.text.len();
        }
    }

    pub fn clear(&mut self) {
        if self.text.is_empty() && self.mark.is_none() {
            return;
        }
        self.push_undo();
        self.text.clear();
        self.cursor = 0;
        self.mark = None;
        self.preferred_col = None;
    }

    pub fn insert_str(&mut self, s: &str) {
        if s.is_empty() && self.selection().is_none() {
            return;
        }
        self.push_undo();
        self.delete_selection_internal();
        self.text.insert_str(self.cursor, s);
        self.cursor += s.len();
        self.mark = None;
        self.preferred_col = None;
    }

    pub fn backspace(&mut self) -> bool {
        if self.selection().is_some() {
            self.push_undo();
            self.delete_selection_internal();
            self.preferred_col = None;
            return true;
        }
        if self.cursor == 0 {
            return false;
        }
        let prev = prev_grapheme_boundary(&self.text, self.cursor);
        self.push_undo();
        self.text.drain(prev..self.cursor);
        self.cursor = prev;
        self.mark = None;
        self.preferred_col = None;
        true
    }

    pub fn delete(&mut self) -> bool {
        if self.selection().is_some() {
            self.push_undo();
            self.delete_selection_internal();
            self.preferred_col = None;
            return true;
        }
        if self.cursor >= self.text.len() {
            return false;
        }
        let next = next_grapheme_boundary(&self.text, self.cursor);
        self.push_undo();
        self.text.drain(self.cursor..next);
        self.mark = None;
        self.preferred_col = None;
        true
    }

    pub fn move_left(&mut self, extend_selection: bool) {
        self.prepare_motion(extend_selection);
        self.preferred_col = None;
        if !extend_selection {
            if let Some((start, _)) = self.selection() {
                self.cursor = start;
                self.mark = None;
                return;
            }
        }
        self.cursor = prev_grapheme_boundary(&self.text, self.cursor);
    }

    pub fn move_right(&mut self, extend_selection: bool) {
        self.prepare_motion(extend_selection);
        self.preferred_col = None;
        if !extend_selection {
            if let Some((_, end)) = self.selection() {
                self.cursor = end;
                self.mark = None;
                return;
            }
        }
        self.cursor = next_grapheme_boundary(&self.text, self.cursor);
    }

    pub fn move_up(&mut self, max_width: usize, extend_selection: bool) {
        self.move_vertical(-1, max_width, extend_selection);
    }

    pub fn move_down(&mut self, max_width: usize, extend_selection: bool) {
        self.move_vertical(1, max_width, extend_selection);
    }

    fn move_vertical(&mut self, delta: isize, max_width: usize, extend_selection: bool) {
        self.prepare_motion(extend_selection);
        let rows = soft_wrap_draft(&self.text, max_width.max(1));
        if rows.is_empty() {
            return;
        }
        let cur_idx = rows
            .iter()
            .position(|r| {
                if r.soft_wrapped {
                    self.cursor >= r.byte_start && self.cursor < r.byte_end
                } else {
                    self.cursor >= r.byte_start && self.cursor <= r.byte_end
                }
            })
            .unwrap_or(rows.len() - 1);

        let cur_row = &rows[cur_idx];
        let cur_col = self.text[cur_row.byte_start..self.cursor].width();
        let target_col = self.preferred_col.unwrap_or(cur_col);
        self.preferred_col = Some(target_col);

        let next_idx = if delta < 0 {
            if cur_idx == 0 {
                self.cursor = 0;
                return;
            }
            cur_idx - 1
        } else {
            if cur_idx + 1 >= rows.len() {
                self.cursor = self.text.len();
                return;
            }
            cur_idx + 1
        };

        let target_row = &rows[next_idx];
        let slice = &self.text[target_row.byte_start..target_row.byte_end];
        self.cursor = target_row.byte_start + byte_offset_for_col(slice, target_col, target_row.soft_wrapped);
    }

    pub fn word_left(&mut self, extend_selection: bool) {
        self.prepare_motion(extend_selection);
        self.preferred_col = None;
        let prefix = &self.text[..self.cursor];
        let graphemes: Vec<(usize, &str)> = prefix.grapheme_indices(true).collect();
        let mut i = graphemes.len();
        while i > 0 && is_word_sep(graphemes[i - 1].1) {
            i -= 1;
        }
        while i > 0 && !is_word_sep(graphemes[i - 1].1) {
            i -= 1;
        }
        self.cursor = graphemes.get(i).map_or(0, |&(idx, _)| idx);
    }

    pub fn word_right(&mut self, extend_selection: bool) {
        self.prepare_motion(extend_selection);
        self.preferred_col = None;
        let suffix = &self.text[self.cursor..];
        let graphemes: Vec<(usize, &str)> = suffix.grapheme_indices(true).collect();
        let mut i = 0usize;
        while i < graphemes.len() && is_word_sep(graphemes[i].1) {
            i += 1;
        }
        while i < graphemes.len() && !is_word_sep(graphemes[i].1) {
            i += 1;
        }
        self.cursor = if i < graphemes.len() {
            self.cursor + graphemes[i].0
        } else {
            self.text.len()
        };
    }

    /// Delete from the start of the current logical line to the cursor; returns killed text.
    pub fn kill_line_start(&mut self) -> String {
        let line_start = self.text[..self.cursor]
            .rfind('\n')
            .map_or(0, |pos| pos + 1);
        if line_start == self.cursor {
            return String::new();
        }
        self.push_undo();
        let killed: String = self.text.drain(line_start..self.cursor).collect();
        self.cursor = line_start;
        self.mark = None;
        self.preferred_col = None;
        killed
    }

    /// Delete from the cursor to the end of the current logical line; returns killed text.
    pub fn kill_line_end(&mut self) -> String {
        let line_end = self.text[self.cursor..]
            .find('\n')
            .map_or(self.text.len(), |off| self.cursor + off);
        if line_end == self.cursor {
            return String::new();
        }
        self.push_undo();
        let killed: String = self.text.drain(self.cursor..line_end).collect();
        self.mark = None;
        self.preferred_col = None;
        killed
    }

    pub fn undo(&mut self) -> bool {
        let Some(prev) = self.undo_stack.pop() else {
            return false;
        };
        self.redo_stack.push(self.snapshot());
        self.restore(prev);
        true
    }

    pub fn redo(&mut self) -> bool {
        let Some(next) = self.redo_stack.pop() else {
            return false;
        };
        self.undo_stack.push(self.snapshot());
        self.restore(next);
        true
    }

    fn prepare_motion(&mut self, extend_selection: bool) {
        if extend_selection {
            if self.mark.is_none() {
                self.mark = Some(self.cursor);
            }
        } else {
            self.mark = None;
        }
    }

    fn delete_selection_internal(&mut self) {
        if let Some((a, b)) = self.selection() {
            self.text.drain(a..b);
            self.cursor = a;
            self.mark = None;
        }
    }

    fn snapshot(&self) -> DraftSnapshot {
        DraftSnapshot {
            text: self.text.clone(),
            cursor: self.cursor,
            mark: self.mark,
        }
    }

    fn restore(&mut self, snap: DraftSnapshot) {
        self.text = snap.text;
        self.cursor = snap.cursor.min(self.text.len());
        self.mark = snap.mark.map(|m| m.min(self.text.len()));
        self.preferred_col = None;
    }

    fn push_undo(&mut self) {
        self.undo_stack.push(self.snapshot());
        self.redo_stack.clear();
    }
}

fn prev_grapheme_boundary(s: &str, byte_idx: usize) -> usize {
    s[..byte_idx]
        .grapheme_indices(true)
        .next_back()
        .map_or(0, |(idx, _)| idx)
}

fn next_grapheme_boundary(s: &str, byte_idx: usize) -> usize {
    s[byte_idx..]
        .grapheme_indices(true)
        .next()
        .map_or(s.len(), |(_, g)| byte_idx + g.len())
}

fn is_word_sep(g: &str) -> bool {
    g.chars().all(|c| !c.is_alphanumeric() && c != '_')
}

fn byte_offset_for_col(row_slice: &str, target_col: usize, soft_wrapped: bool) -> usize {
    let mut col = 0usize;
    let mut last_idx = 0usize;
    for (idx, g) in row_slice.grapheme_indices(true) {
        let w = g.width();
        if col + w > target_col {
            return idx;
        }
        col += w;
        last_idx = idx;
    }
    if soft_wrapped && !row_slice.is_empty() {
        // Stay on this soft-wrapped row instead of jumping to byte_end (which starts next row).
        last_idx
    } else {
        row_slice.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insert_backspace_delete_and_undo_redo() {
        let mut d = DraftState::new();
        d.insert_str("hello ");
        d.insert_str("😀");
        assert_eq!(d.text(), "hello 😀");
        assert_eq!(d.cursor_utf16(), 8); // 6 ASCII + 2 UTF-16 units for 😀

        assert!(d.backspace());
        assert_eq!(d.text(), "hello ");

        assert!(d.undo());
        assert_eq!(d.text(), "hello 😀");

        assert!(d.redo());
        assert_eq!(d.text(), "hello ");

        d.move_left(false);
        assert!(d.delete());
        assert_eq!(d.text(), "hello");
    }

    #[test]
    fn soft_wrap_vertical_motion_preserves_preferred_column() {
        // Width 10 wraps into:
        // row 0: "alpha " (0..6)
        // row 1: "bravo " (6..12)
        // row 2: "charlie" (12..19)
        let mut d = DraftState::with_text("alpha bravo charlie");
        // Move cursor to column 3 of row 2 ('r' in "charlie", byte 15).
        d.cursor = 15;

        d.move_up(10, false);
        assert_eq!(d.cursor(), 9); // col 3 of "bravo " ('v')

        d.move_up(10, false);
        assert_eq!(d.cursor(), 3); // col 3 of "alpha " ('h')

        d.move_down(10, false);
        assert_eq!(d.cursor(), 9); // back to 'v'

        d.move_down(10, false);
        assert_eq!(d.cursor(), 15); // back to 'r'
    }

    #[test]
    fn word_motion_kill_line_and_select_all() {
        let mut d = DraftState::with_text("first line\nfoo bar baz");
        d.word_left(false);
        assert_eq!(&d.text()[d.cursor()..], "baz");

        d.word_left(false);
        assert_eq!(&d.text()[d.cursor()..], "bar baz");

        let killed_end = d.kill_line_end();
        assert_eq!(killed_end, "bar baz");
        assert_eq!(d.text(), "first line\nfoo ");

        let killed_start = d.kill_line_start();
        assert_eq!(killed_start, "foo ");
        assert_eq!(d.text(), "first line\n");

        d.select_all();
        assert_eq!(d.selected_text(), Some("first line\n"));
        d.insert_str("replaced");
        assert_eq!(d.text(), "replaced");
    }
}
