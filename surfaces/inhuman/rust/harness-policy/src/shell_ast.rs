//! Single-pass conservative POSIX `/bin/sh` lexer & parser into `ShellExpr`.
//!
//! Pure Sans-I/O. Preserves quoting and literal/inert word status, extracts
//! embedded command/process substitutions (`$(...)`, `` `...` ``, `<(...)`),
//! performs safe tail-filter peeling (mirroring `tirith-units.ts`), detects
//! `SEAL_NAMES` and `PATH`/`ENV`/`BASH_ENV` mutations, and provides
//! `is_read_only_shell_command`.

use serde::{Deserialize, Serialize};

use crate::path_policy::is_sensitive_path;

/// Commands whose trailing pipeline stage is proven pure (cannot execute LHS).
pub const SAFE_TAILS: &[&str] = &[
    "head", "tail", "wc", "uniq", "sort", "cut", "tr", "cat", "true", "false",
];

/// Shell builtins that can rebind command names or execute arbitrary code in the current shell.
pub const SEAL_NAMES: &[&str] = &["source", ".", "eval", "alias"];

/// Environment variables that alter command lookup or shell startup.
pub const IDENTITY_VARS: &[&str] = &["PATH", "ENV", "BASH_ENV"];

/// Parse error produced by the conservative POSIX shell parser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParseError {
    pub message: String,
    pub offset: usize,
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "shell parse error at byte {}: {}", self.offset, self.message)
    }
}

impl std::error::Error for ParseError {}

/// A single shell word with both raw source text and unquoted value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShellWord {
    pub raw: String,
    pub value: String,
    /// True if the word contains no variable expansion, command substitution, or unquoted glob/tilde.
    pub literal: bool,
    /// True if the word would be passed through unchanged by bash (no globs, braces, `$`, `` ` ``, `~`).
    pub inert: bool,
    /// Any nested command or process substitution bodies (`$(...)`, `` `...` ``, `<(...)`, `>(...)`).
    pub embedded_scripts: Vec<String>,
}

impl ShellWord {
    pub fn literal_word(s: impl Into<String>) -> Self {
        let s = s.into();
        Self {
            raw: s.clone(),
            value: s,
            literal: true,
            inert: true,
            embedded_scripts: Vec::new(),
        }
    }
}

/// Variable assignment prefix (`VAR=val`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Assignment {
    pub name: String,
    pub value: ShellWord,
}

/// Redirection operator kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RedirectOp {
    Read,
    Write,
    Append,
    Clobber,
    ReadWrite,
    WriteBoth,
    AppendBoth,
    DupOut,
    DupIn,
    HereDoc,
    HereString,
}

impl RedirectOp {
    pub const fn is_write(self) -> bool {
        matches!(
            self,
            Self::Write | Self::Append | Self::Clobber | Self::ReadWrite | Self::WriteBoth | Self::AppendBoth
        )
    }

    pub const fn is_read(self) -> bool {
        matches!(self, Self::Read | Self::ReadWrite)
    }
}

/// A single I/O redirection attached to a command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Redirect {
    pub fd: Option<u32>,
    pub op: RedirectOp,
    pub target: ShellWord,
}

/// A simple command (`[VAR=val ...] argv0 [args...] [redirects...]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SimpleCmd {
    pub assignments: Vec<Assignment>,
    pub words: Vec<ShellWord>,
    pub redirects: Vec<Redirect>,
    pub raw: String,
}

impl SimpleCmd {
    pub fn argv0(&self) -> Option<&ShellWord> {
        self.words.first()
    }

    pub fn args(&self) -> &[ShellWord] {
        if self.words.len() > 1 {
            &self.words[1..]
        } else {
            &[]
        }
    }
}

/// Logical list operator (`&&` or `||`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AndOrOp {
    And,
    Or,
}

/// Compound control-flow construct kinds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ControlKind {
    If {
        body: Vec<ShellExpr>,
        raw: String,
    },
    For {
        body: Vec<ShellExpr>,
        raw: String,
    },
    While {
        body: Vec<ShellExpr>,
        raw: String,
    },
    Case {
        body: Vec<ShellExpr>,
        raw: String,
    },
    Function {
        name: String,
        body: Vec<ShellExpr>,
        raw: String,
    },
    Coproc {
        body: Vec<ShellExpr>,
        raw: String,
    },
    Test {
        raw: String,
    },
    Arithmetic {
        raw: String,
    },
}

/// Algebraic representation of a parsed POSIX shell expression.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ShellExpr {
    Simple(SimpleCmd),
    Pipeline(Vec<ShellExpr>),
    AndOr {
        head: Box<ShellExpr>,
        rest: Vec<(AndOrOp, ShellExpr)>,
    },
    Subshell(Box<ShellExpr>),
    List(Vec<ShellExpr>),
    ControlFlow(ControlKind),
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum TokenKind {
    Word(ShellWord),
    Pipe,
    PipeBoth,
    And,
    Or,
    Semi,
    Amp,
    Newline,
    LParen,
    RParen,
    LBrace,
    RBrace,
    Redirect { fd: Option<u32>, op: RedirectOp },
}

#[derive(Debug, Clone)]
struct Token {
    kind: TokenKind,
    start: usize,
    end: usize,
}

fn lex(input: &str) -> Result<Vec<Token>, ParseError> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut tokens = Vec::new();

    while i < len {
        // Skip horizontal whitespace.
        while i < len && (bytes[i] == b' ' || bytes[i] == b'\t' || bytes[i] == b'\r') {
            i += 1;
        }
        if i >= len {
            break;
        }

        // Line continuation `\\\n`.
        if bytes[i] == b'\\' && i + 1 < len && bytes[i + 1] == b'\n' {
            i += 2;
            continue;
        }

        // Comment `# ... \n`.
        if bytes[i] == b'#' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        let start = i;

        // Newline.
        if bytes[i] == b'\n' {
            i += 1;
            tokens.push(Token {
                kind: TokenKind::Newline,
                start,
                end: i,
            });
            continue;
        }

        // Operators.
        match bytes[i] {
            b';' => {
                if i + 1 < len && bytes[i + 1] == b';' {
                    i += 2;
                } else {
                    i += 1;
                }
                tokens.push(Token {
                    kind: TokenKind::Semi,
                    start,
                    end: i,
                });
                continue;
            }
            b'(' => {
                // Arithmetic `(( ... ))`
                if i + 1 < len && bytes[i + 1] == b'(' {
                    let end = scan_double_paren(input, i)?;
                    let raw = input[start..end].to_string();
                    tokens.push(Token {
                        kind: TokenKind::Word(ShellWord {
                            raw: raw.clone(),
                            value: raw,
                            literal: false,
                            inert: false,
                            embedded_scripts: Vec::new(),
                        }),
                        start,
                        end,
                    });
                    i = end;
                    continue;
                }
                i += 1;
                tokens.push(Token {
                    kind: TokenKind::LParen,
                    start,
                    end: i,
                });
                continue;
            }
            b')' => {
                i += 1;
                tokens.push(Token {
                    kind: TokenKind::RParen,
                    start,
                    end: i,
                });
                continue;
            }
            b'|' => {
                if i + 1 < len && bytes[i + 1] == b'|' {
                    i += 2;
                    tokens.push(Token {
                        kind: TokenKind::Or,
                        start,
                        end: i,
                    });
                } else if i + 1 < len && bytes[i + 1] == b'&' {
                    i += 2;
                    tokens.push(Token {
                        kind: TokenKind::PipeBoth,
                        start,
                        end: i,
                    });
                } else {
                    i += 1;
                    tokens.push(Token {
                        kind: TokenKind::Pipe,
                        start,
                        end: i,
                    });
                }
                continue;
            }
            b'&' => {
                if i + 1 < len && bytes[i + 1] == b'&' {
                    i += 2;
                    tokens.push(Token {
                        kind: TokenKind::And,
                        start,
                        end: i,
                    });
                } else if i + 1 < len && bytes[i + 1] == b'>' {
                    if i + 2 < len && bytes[i + 2] == b'>' {
                        i += 3;
                        tokens.push(Token {
                            kind: TokenKind::Redirect {
                                fd: None,
                                op: RedirectOp::AppendBoth,
                            },
                            start,
                            end: i,
                        });
                    } else {
                        i += 2;
                        tokens.push(Token {
                            kind: TokenKind::Redirect {
                                fd: None,
                                op: RedirectOp::WriteBoth,
                            },
                            start,
                            end: i,
                        });
                    }
                } else {
                    i += 1;
                    tokens.push(Token {
                        kind: TokenKind::Amp,
                        start,
                        end: i,
                    });
                }
                continue;
            }
            b'>' | b'<' => {
                // Process substitution `<(...)` or `>(...)` is a word, not a redirect!
                if i + 1 < len && bytes[i + 1] == b'(' {
                    let (word, end) = lex_word(input, i)?;
                    tokens.push(Token {
                        kind: TokenKind::Word(word),
                        start,
                        end,
                    });
                    i = end;
                    continue;
                }
                let (op, end) = lex_redirect_op(bytes, i);
                i = end;
                tokens.push(Token {
                    kind: TokenKind::Redirect { fd: None, op },
                    start,
                    end: i,
                });
                continue;
            }
            _ => {}
        }

        // Check for fd-prefixed redirect like `2>` or `2>&1`.
        if bytes[i].is_ascii_digit() {
            let mut j = i;
            while j < len && bytes[j].is_ascii_digit() {
                j += 1;
            }
            if j < len && (bytes[j] == b'>' || bytes[j] == b'<') && !(j + 1 < len && bytes[j + 1] == b'(') {
                let fd = input[i..j].parse::<u32>().ok();
                let (op, end) = lex_redirect_op(bytes, j);
                i = end;
                tokens.push(Token {
                    kind: TokenKind::Redirect { fd, op },
                    start,
                    end: i,
                });
                continue;
            }
        }

        // Standalone `{` or `}` as reserved words.
        if (bytes[i] == b'{' || bytes[i] == b'}')
            && (i + 1 >= len || is_token_boundary(bytes[i + 1]))
        {
            let kind = if bytes[i] == b'{' {
                TokenKind::LBrace
            } else {
                TokenKind::RBrace
            };
            i += 1;
            tokens.push(Token { kind, start, end: i });
            continue;
        }

        // Word.
        let (word, end) = lex_word(input, i)?;
        tokens.push(Token {
            kind: TokenKind::Word(word),
            start,
            end,
        });
        i = end;
    }

    Ok(tokens)
}

fn is_token_boundary(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b';' | b'|' | b'&' | b'(' | b')' | b'<' | b'>')
}

fn lex_redirect_op(bytes: &[u8], i: usize) -> (RedirectOp, usize) {
    let len = bytes.len();
    if bytes[i] == b'>' {
        if i + 1 < len {
            match bytes[i + 1] {
                b'>' => return (RedirectOp::Append, i + 2),
                b'|' => return (RedirectOp::Clobber, i + 2),
                b'&' => return (RedirectOp::DupOut, i + 2),
                _ => {}
            }
        }
        (RedirectOp::Write, i + 1)
    } else {
        if i + 1 < len {
            match bytes[i + 1] {
                b'<' => {
                    if i + 2 < len && bytes[i + 2] == b'<' {
                        return (RedirectOp::HereString, i + 3);
                    }
                    if i + 2 < len && bytes[i + 2] == b'-' {
                        return (RedirectOp::HereDoc, i + 3);
                    }
                    return (RedirectOp::HereDoc, i + 2);
                }
                b'>' => return (RedirectOp::ReadWrite, i + 2),
                b'&' => return (RedirectOp::DupIn, i + 2),
                _ => {}
            }
        }
        (RedirectOp::Read, i + 1)
    }
}

fn scan_double_paren(input: &str, start: usize) -> Result<usize, ParseError> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = start + 2;
    let mut depth = 1usize;
    while i < len {
        if bytes[i] == b'(' && i + 1 < len && bytes[i + 1] == b'(' {
            depth += 1;
            i += 2;
            continue;
        }
        if bytes[i] == b')' && i + 1 < len && bytes[i + 1] == b')' {
            depth -= 1;
            i += 2;
            if depth == 0 {
                return Ok(i);
            }
            continue;
        }
        i += 1;
    }
    Err(ParseError {
        message: "unterminated arithmetic `((`".to_string(),
        offset: start,
    })
}

fn lex_word(input: &str, start: usize) -> Result<(ShellWord, usize), ParseError> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = start;
    let mut value = String::new();
    let mut literal = true;
    let mut inert = true;
    let mut embedded_scripts = Vec::new();
    let mut first_char = true;

    while i < len {
        let b = bytes[i];
        if is_token_boundary(b) {
            // Process substitution `<(...)` or `>(...)` at start or inside word.
            if (b == b'<' || b == b'>') && i + 1 < len && bytes[i + 1] == b'(' {
                literal = false;
                inert = false;
                let (inner, next_i) = scan_paren_sub(input, i + 2)?;
                embedded_scripts.push(inner.clone());
                value.push(b as char);
                value.push('(');
                value.push_str(&inner);
                value.push(')');
                i = next_i;
                first_char = false;
                continue;
            }
            break;
        }

        match b {
            b'\\' => {
                i += 1;
                if i < len {
                    let ch = input[i..].chars().next().unwrap_or('\\');
                    value.push(ch);
                    i += ch.len_utf8();
                } else {
                    value.push('\\');
                }
            }
            b'\'' => {
                i += 1;
                let quote_start = i;
                while i < len && bytes[i] != b'\'' {
                    i += 1;
                }
                if i >= len {
                    return Err(ParseError {
                        message: "unterminated single quote".to_string(),
                        offset: quote_start - 1,
                    });
                }
                value.push_str(&input[quote_start..i]);
                i += 1;
            }
            b'"' => {
                let quote_start = i;
                i += 1;
                while i < len && bytes[i] != b'"' {
                    match bytes[i] {
                        b'\\' if i + 1 < len => {
                            let next = bytes[i + 1];
                            if matches!(next, b'"' | b'\\' | b'$' | b'`' | b'\n') {
                                value.push(next as char);
                                i += 2;
                            } else {
                                value.push('\\');
                                i += 1;
                            }
                        }
                        b'$' => {
                            literal = false;
                            inert = false;
                            if i + 1 < len && bytes[i + 1] == b'(' {
                                let (inner, next_i) = scan_paren_sub(input, i + 2)?;
                                embedded_scripts.push(inner.clone());
                                value.push_str("$(");
                                value.push_str(&inner);
                                value.push(')');
                                i = next_i;
                            } else {
                                value.push('$');
                                i += 1;
                            }
                        }
                        b'`' => {
                            literal = false;
                            inert = false;
                            let (inner, next_i) = scan_backtick(input, i)?;
                            embedded_scripts.push(inner.clone());
                            value.push('`');
                            value.push_str(&inner);
                            value.push('`');
                            i = next_i;
                        }
                        _ => {
                            let ch = input[i..].chars().next().unwrap_or(' ');
                            value.push(ch);
                            i += ch.len_utf8();
                        }
                    }
                }
                if i >= len {
                    return Err(ParseError {
                        message: "unterminated double quote".to_string(),
                        offset: quote_start,
                    });
                }
                i += 1;
            }
            b'$' => {
                // ANSI-C quoting `$'...'`
                if i + 1 < len && bytes[i + 1] == b'\'' {
                    let quote_start = i;
                    i += 2;
                    while i < len && bytes[i] != b'\'' {
                        if bytes[i] == b'\\' && i + 1 < len {
                            let esc = match bytes[i + 1] {
                                b'n' => '\n',
                                b't' => '\t',
                                b'r' => '\r',
                                b'\\' => '\\',
                                b'\'' => '\'',
                                other => other as char,
                            };
                            value.push(esc);
                            i += 2;
                        } else {
                            let ch = input[i..].chars().next().unwrap_or(' ');
                            value.push(ch);
                            i += ch.len_utf8();
                        }
                    }
                    if i >= len {
                        return Err(ParseError {
                            message: "unterminated ANSI-C quote".to_string(),
                            offset: quote_start,
                        });
                    }
                    i += 1;
                } else if i + 1 < len && bytes[i + 1] == b'(' {
                    literal = false;
                    inert = false;
                    if i + 2 < len && bytes[i + 2] == b'(' {
                        let end = scan_double_paren(input, i + 1)?;
                        value.push_str(&input[i..end]);
                        i = end;
                    } else {
                        let (inner, next_i) = scan_paren_sub(input, i + 2)?;
                        embedded_scripts.push(inner.clone());
                        value.push_str("$(");
                        value.push_str(&inner);
                        value.push(')');
                        i = next_i;
                    }
                } else {
                    literal = false;
                    inert = false;
                    value.push('$');
                    i += 1;
                }
            }
            b'`' => {
                literal = false;
                inert = false;
                let (inner, next_i) = scan_backtick(input, i)?;
                embedded_scripts.push(inner.clone());
                value.push('`');
                value.push_str(&inner);
                value.push('`');
                i = next_i;
            }
            b'*' | b'?' | b'[' => {
                literal = false;
                inert = false;
                value.push(b as char);
                i += 1;
            }
            b'{' | b'}' => {
                inert = false;
                value.push(b as char);
                i += 1;
            }
            b'~' if first_char => {
                literal = false;
                inert = false;
                value.push('~');
                i += 1;
            }
            _ => {
                let ch = input[i..].chars().next().unwrap_or(' ');
                value.push(ch);
                i += ch.len_utf8();
            }
        }
        first_char = false;
    }

    Ok((
        ShellWord {
            raw: input[start..i].to_string(),
            value,
            literal,
            inert,
            embedded_scripts,
        },
        i,
    ))
}

fn scan_paren_sub(input: &str, body_start: usize) -> Result<(String, usize), ParseError> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = body_start;
    let mut depth = 1usize;
    let mut in_single = false;
    let mut in_double = false;

    while i < len {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            if b == b'\\' && i + 1 < len {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'\\' if i + 1 < len => {
                i += 2;
                continue;
            }
            b'\'' => in_single = true,
            b'"' => in_double = true,
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Ok((input[body_start..i].to_string(), i + 1));
                }
            }
            _ => {}
        }
        i += 1;
    }

    Err(ParseError {
        message: "unterminated `$(` or process substitution".to_string(),
        offset: body_start.saturating_sub(2),
    })
}

fn scan_backtick(input: &str, start: usize) -> Result<(String, usize), ParseError> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = start + 1;
    let mut out = String::new();
    while i < len {
        if bytes[i] == b'\\' && i + 1 < len {
            let next = bytes[i + 1];
            if matches!(next, b'`' | b'$' | b'\\') {
                out.push(next as char);
                i += 2;
                continue;
            }
        }
        if bytes[i] == b'`' {
            return Ok((out, i + 1));
        }
        let ch = input[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    Err(ParseError {
        message: "unterminated backtick command substitution".to_string(),
        offset: start,
    })
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

struct Parser<'a> {
    source: &'a str,
    tokens: Vec<Token>,
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(source: &'a str, tokens: Vec<Token>) -> Self {
        Self {
            source,
            tokens,
            pos: 0,
        }
    }

    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn bump(&mut self) -> Option<Token> {
        if self.pos < self.tokens.len() {
            let tok = self.tokens[self.pos].clone();
            self.pos += 1;
            Some(tok)
        } else {
            None
        }
    }

    fn skip_newlines(&mut self) {
        while matches!(self.peek().map(|t| &t.kind), Some(TokenKind::Newline)) {
            self.pos += 1;
        }
    }

    fn parse_list(&mut self, stop_at_rparen: bool, stop_at_rbrace: bool) -> Result<ShellExpr, ParseError> {
        let mut items = Vec::new();
        loop {
            self.skip_newlines();
            match self.peek().map(|t| &t.kind) {
                None => break,
                Some(TokenKind::RParen) if stop_at_rparen => break,
                Some(TokenKind::RBrace) if stop_at_rbrace => break,
                Some(TokenKind::Semi | TokenKind::Amp) => {
                    self.pos += 1;
                    continue;
                }
                Some(TokenKind::Word(w))
                    if matches!(
                        w.value.as_str(),
                        "then" | "else" | "elif" | "fi" | "do" | "done" | "esac"
                    ) =>
                {
                    break;
                }
                _ => {}
            }

            let expr = self.parse_and_or()?;
            items.push(expr);

            match self.peek().map(|t| &t.kind) {
                Some(TokenKind::Semi | TokenKind::Amp | TokenKind::Newline) => {
                    self.pos += 1;
                }
                _ => {}
            }
        }

        match items.len() {
            0 => Ok(ShellExpr::List(Vec::new())),
            1 => Ok(items.pop().unwrap()),
            _ => Ok(ShellExpr::List(items)),
        }
    }

    fn parse_and_or(&mut self) -> Result<ShellExpr, ParseError> {
        let head = self.parse_pipeline()?;
        let mut rest = Vec::new();
        loop {
            let op = match self.peek().map(|t| &t.kind) {
                Some(TokenKind::And) => AndOrOp::And,
                Some(TokenKind::Or) => AndOrOp::Or,
                _ => break,
            };
            self.pos += 1;
            self.skip_newlines();
            let rhs = self.parse_pipeline()?;
            rest.push((op, rhs));
        }
        if rest.is_empty() {
            Ok(head)
        } else {
            Ok(ShellExpr::AndOr {
                head: Box::new(head),
                rest,
            })
        }
    }

    fn parse_pipeline(&mut self) -> Result<ShellExpr, ParseError> {
        // Optional `!` or `time` prefix.
        if let Some(Token {
            kind: TokenKind::Word(w),
            ..
        }) = self.peek()
        {
            if w.value == "!" && w.literal {
                self.pos += 1;
            }
        }

        let first = self.parse_command()?;
        let mut stages = vec![first];

        while matches!(
            self.peek().map(|t| &t.kind),
            Some(TokenKind::Pipe | TokenKind::PipeBoth)
        ) {
            self.pos += 1;
            self.skip_newlines();
            let next = self.parse_command()?;
            stages.push(next);
        }

        if stages.len() == 1 {
            Ok(stages.pop().unwrap())
        } else {
            Ok(ShellExpr::Pipeline(stages))
        }
    }

    fn parse_command(&mut self) -> Result<ShellExpr, ParseError> {
        let Some(tok) = self.peek() else {
            return Err(ParseError {
                message: "unexpected end of input".to_string(),
                offset: self.source.len(),
            });
        };

        match &tok.kind {
            TokenKind::LParen => {
                let open = tok.start;
                self.pos += 1;
                let inner = self.parse_list(true, false)?;
                match self.bump() {
                    Some(Token {
                        kind: TokenKind::RParen,
                        ..
                    }) => Ok(ShellExpr::Subshell(Box::new(inner))),
                    _ => Err(ParseError {
                        message: "unterminated subshell `(`".to_string(),
                        offset: open,
                    }),
                }
            }
            TokenKind::LBrace => {
                let open = tok.start;
                self.pos += 1;
                let inner = self.parse_list(false, true)?;
                match self.bump() {
                    Some(Token {
                        kind: TokenKind::RBrace,
                        ..
                    }) => Ok(ShellExpr::Subshell(Box::new(inner))),
                    _ => Err(ParseError {
                        message: "unterminated brace group `{`".to_string(),
                        offset: open,
                    }),
                }
            }
            TokenKind::Word(w) if w.literal => {
                let kw = w.value.as_str();
                match kw {
                    "if" => self.parse_if(),
                    "for" | "select" => self.parse_loop("done", true),
                    "while" | "until" => self.parse_loop("done", false),
                    "case" => self.parse_case(),
                    "function" => self.parse_function_keyword(),
                    "coproc" => self.parse_coproc(),
                    "[[" => self.parse_test_cmd(),
                    _ if w.raw.starts_with("((") => {
                        let raw = w.raw.clone();
                        self.pos += 1;
                        Ok(ShellExpr::ControlFlow(ControlKind::Arithmetic { raw }))
                    }
                    _ => self.parse_simple_or_fn(),
                }
            }
            TokenKind::Word(w) if w.raw.starts_with("((") => {
                let raw = w.raw.clone();
                self.pos += 1;
                Ok(ShellExpr::ControlFlow(ControlKind::Arithmetic { raw }))
            }
            _ => self.parse_simple_or_fn(),
        }
    }

    fn parse_if(&mut self) -> Result<ShellExpr, ParseError> {
        let start = self.peek().map_or(0, |t| t.start);
        self.pos += 1; // consume `if`
        let mut body = Vec::new();
        while let Some(tok) = self.peek() {
            if let TokenKind::Word(w) = &tok.kind {
                if w.literal && w.value == "fi" {
                    let end = tok.end;
                    self.pos += 1;
                    return Ok(ShellExpr::ControlFlow(ControlKind::If {
                        body,
                        raw: self.source[start..end].to_string(),
                    }));
                }
                if w.literal && matches!(w.value.as_str(), "then" | "else" | "elif") {
                    self.pos += 1;
                    continue;
                }
            }
            let part = self.parse_list(false, false)?;
            if !matches!(&part, ShellExpr::List(v) if v.is_empty()) {
                body.push(part);
            } else if self.peek().is_some() {
                self.pos += 1;
            }
        }
        Err(ParseError {
            message: "unterminated `if` block".to_string(),
            offset: start,
        })
    }

    fn parse_loop(&mut self, end_kw: &str, is_for: bool) -> Result<ShellExpr, ParseError> {
        let start = self.peek().map_or(0, |t| t.start);
        self.pos += 1; // consume `for` / `while` / `until`
        // Skip header until `do`.
        let mut body = Vec::new();
        while let Some(tok) = self.peek() {
            if let TokenKind::Word(w) = &tok.kind {
                if w.literal && w.value == "do" {
                    self.pos += 1;
                    break;
                }
                if w.literal && w.value == end_kw {
                    break;
                }
            }
            self.pos += 1;
        }
        while let Some(tok) = self.peek() {
            if let TokenKind::Word(w) = &tok.kind {
                if w.literal && w.value == end_kw {
                    let end = tok.end;
                    self.pos += 1;
                    let raw = self.source[start..end].to_string();
                    return Ok(ShellExpr::ControlFlow(if is_for {
                        ControlKind::For { body, raw }
                    } else {
                        ControlKind::While { body, raw }
                    }));
                }
            }
            let part = self.parse_list(false, false)?;
            if !matches!(&part, ShellExpr::List(v) if v.is_empty()) {
                body.push(part);
            } else if self.peek().is_some() {
                self.pos += 1;
            }
        }
        Err(ParseError {
            message: format!("unterminated loop (missing `{end_kw}`)"),
            offset: start,
        })
    }

    fn parse_case(&mut self) -> Result<ShellExpr, ParseError> {
        let start = self.peek().map_or(0, |t| t.start);
        self.pos += 1; // consume `case`
        // Advance past `word in`
        while let Some(tok) = self.peek() {
            if let TokenKind::Word(w) = &tok.kind {
                if w.literal && w.value == "in" {
                    self.pos += 1;
                    break;
                }
                if w.literal && w.value == "esac" {
                    let end = tok.end;
                    self.pos += 1;
                    return Ok(ShellExpr::ControlFlow(ControlKind::Case {
                        body: Vec::new(),
                        raw: self.source[start..end].to_string(),
                    }));
                }
            }
            self.pos += 1;
        }
        let mut body = Vec::new();
        while self.peek().is_some() {
            self.skip_newlines();
            let Some(tok) = self.peek() else { break };
            if let TokenKind::Word(w) = &tok.kind {
                if w.literal && w.value == "esac" {
                    let end = tok.end;
                    self.pos += 1;
                    return Ok(ShellExpr::ControlFlow(ControlKind::Case {
                        body,
                        raw: self.source[start..end].to_string(),
                    }));
                }
            }
            // Skip pattern until `)`.
            while let Some(t) = self.peek() {
                if matches!(t.kind, TokenKind::RParen) {
                    self.pos += 1;
                    break;
                }
                if let TokenKind::Word(w) = &t.kind {
                    if w.literal && w.value == "esac" {
                        break;
                    }
                }
                self.pos += 1;
            }
            let arm = self.parse_list(false, false)?;
            if !matches!(&arm, ShellExpr::List(v) if v.is_empty()) {
                body.push(arm);
            }
        }
        Err(ParseError {
            message: "unterminated `case` block".to_string(),
            offset: start,
        })
    }

    fn parse_function_keyword(&mut self) -> Result<ShellExpr, ParseError> {
        let start = self.peek().map_or(0, |t| t.start);
        self.pos += 1; // `function`
        let name = match self.bump() {
            Some(Token {
                kind: TokenKind::Word(w),
                ..
            }) => w.value,
            _ => "anonymous".to_string(),
        };
        // Optional `()`
        if matches!(self.peek().map(|t| &t.kind), Some(TokenKind::LParen)) {
            self.pos += 1;
            if matches!(self.peek().map(|t| &t.kind), Some(TokenKind::RParen)) {
                self.pos += 1;
            }
        }
        self.skip_newlines();
        let body_expr = self.parse_command()?;
        let end = self.tokens.get(self.pos.saturating_sub(1)).map_or(self.source.len(), |t| t.end);
        Ok(ShellExpr::ControlFlow(ControlKind::Function {
            name,
            body: vec![body_expr],
            raw: self.source[start..end].to_string(),
        }))
    }

    fn parse_coproc(&mut self) -> Result<ShellExpr, ParseError> {
        let start = self.peek().map_or(0, |t| t.start);
        self.pos += 1;
        let inner = self.parse_command()?;
        let end = self.tokens.get(self.pos.saturating_sub(1)).map_or(self.source.len(), |t| t.end);
        Ok(ShellExpr::ControlFlow(ControlKind::Coproc {
            body: vec![inner],
            raw: self.source[start..end].to_string(),
        }))
    }

    fn parse_test_cmd(&mut self) -> Result<ShellExpr, ParseError> {
        let start = self.peek().map_or(0, |t| t.start);
        self.pos += 1; // `[[`
        while let Some(tok) = self.peek() {
            if let TokenKind::Word(w) = &tok.kind {
                if w.literal && w.value == "]]" {
                    let end = tok.end;
                    self.pos += 1;
                    return Ok(ShellExpr::ControlFlow(ControlKind::Test {
                        raw: self.source[start..end].to_string(),
                    }));
                }
            }
            self.pos += 1;
        }
        Err(ParseError {
            message: "unterminated `[[` test command".to_string(),
            offset: start,
        })
    }

    fn parse_simple_or_fn(&mut self) -> Result<ShellExpr, ParseError> {
        // Detect POSIX function definition `name() { ... }`.
        if let (
            Some(Token {
                kind: TokenKind::Word(name_w),
                start,
                ..
            }),
            Some(Token {
                kind: TokenKind::LParen,
                ..
            }),
            Some(Token {
                kind: TokenKind::RParen,
                ..
            }),
        ) = (
            self.tokens.get(self.pos),
            self.tokens.get(self.pos + 1),
            self.tokens.get(self.pos + 2),
        ) {
            if name_w.literal {
                let start = *start;
                let name = name_w.value.clone();
                self.pos += 3;
                self.skip_newlines();
                let body_expr = self.parse_command()?;
                let end = self
                    .tokens
                    .get(self.pos.saturating_sub(1))
                    .map_or(self.source.len(), |t| t.end);
                return Ok(ShellExpr::ControlFlow(ControlKind::Function {
                    name,
                    body: vec![body_expr],
                    raw: self.source[start..end].to_string(),
                }));
            }
        }

        let start = self.peek().map_or(0, |t| t.start);
        let mut end = start;
        let mut assignments = Vec::new();
        let mut words = Vec::new();
        let mut redirects = Vec::new();

        while let Some(tok) = self.peek() {
            match &tok.kind {
                TokenKind::Word(w) => {
                    // Stop at shell closing keywords when words have not started.
                    if words.is_empty()
                        && assignments.is_empty()
                        && w.literal
                        && matches!(
                            w.value.as_str(),
                            "then" | "else" | "elif" | "fi" | "do" | "done" | "esac"
                        )
                    {
                        break;
                    }
                    let w = w.clone();
                    end = tok.end;
                    self.pos += 1;
                    if words.is_empty() {
                        if let Some(assign) = try_split_assignment(&w) {
                            assignments.push(assign);
                            continue;
                        }
                    }
                    words.push(w);
                }
                TokenKind::Redirect { fd, op } => {
                    let fd = *fd;
                    let op = *op;
                    end = tok.end;
                    self.pos += 1;
                    let target = match self.peek() {
                        Some(Token {
                            kind: TokenKind::Word(w),
                            end: tend,
                            ..
                        }) => {
                            let w = w.clone();
                            end = *tend;
                            self.pos += 1;
                            w
                        }
                        _ => {
                            return Err(ParseError {
                                message: "expected redirection target".to_string(),
                                offset: end,
                            });
                        }
                    };
                    redirects.push(Redirect { fd, op, target });
                }
                _ => break,
            }
        }

        Ok(ShellExpr::Simple(SimpleCmd {
            assignments,
            words,
            redirects,
            raw: self.source[start..end].to_string(),
        }))
    }
}

fn try_split_assignment(word: &ShellWord) -> Option<Assignment> {
    let eq = word.value.find('=')?;
    if eq == 0 {
        return None;
    }
    let name = &word.value[..eq];
    let mut chars = name.chars();
    let first = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    let val_str = word.value[eq + 1..].to_string();
    let val_raw = word.raw.split_once('=').map_or_else(|| val_str.clone(), |(_, r)| r.to_string());
    Some(Assignment {
        name: name.to_string(),
        value: ShellWord {
            raw: val_raw,
            value: val_str,
            literal: word.literal,
            inert: word.inert,
            embedded_scripts: word.embedded_scripts.clone(),
        },
    })
}

/// Parses a POSIX `/bin/sh` command string into a `ShellExpr`.
pub fn parse_shell(source: &str) -> Result<ShellExpr, ParseError> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Ok(ShellExpr::List(Vec::new()));
    }
    let tokens = lex(source)?;
    let mut parser = Parser::new(source, tokens);
    let expr = parser.parse_list(false, false)?;
    parser.skip_newlines();
    if let Some(leftover) = parser.peek() {
        return Err(ParseError {
            message: format!("unexpected token `{:?}`", leftover.kind),
            offset: leftover.start,
        });
    }
    Ok(expr)
}

// ---------------------------------------------------------------------------
// Sealing & pure tail-filter peeling (mirrors tirith-units.ts)
// ---------------------------------------------------------------------------

/// Returns `true` if the expression defines functions/coprocs, invokes `SEAL_NAMES`
/// (`source`, `.`, `eval`, `alias`), or mutates `PATH` / `ENV` / `BASH_ENV`.
pub fn seals_expr(expr: &ShellExpr) -> bool {
    match expr {
        ShellExpr::Simple(cmd) => command_seals(cmd),
        ShellExpr::Pipeline(stages) | ShellExpr::List(stages) => stages.iter().any(seals_expr),
        ShellExpr::AndOr { head, rest } => {
            seals_expr(head) || rest.iter().any(|(_, e)| seals_expr(e))
        }
        ShellExpr::Subshell(inner) => seals_expr(inner),
        ShellExpr::ControlFlow(kind) => match kind {
            ControlKind::Function { .. } | ControlKind::Coproc { .. } => true,
            ControlKind::If { body, .. }
            | ControlKind::For { body, .. }
            | ControlKind::While { body, .. }
            | ControlKind::Case { body, .. } => body.iter().any(seals_expr),
            ControlKind::Test { .. } | ControlKind::Arithmetic { .. } => false,
        },
    }
}

fn command_seals(cmd: &SimpleCmd) -> bool {
    if cmd
        .assignments
        .iter()
        .any(|a| IDENTITY_VARS.contains(&a.name.as_str()))
    {
        return true;
    }
    let Some(argv0) = cmd.argv0() else {
        return false;
    };
    if !argv0.literal {
        return false;
    }
    if SEAL_NAMES.contains(&argv0.value.as_str()) {
        return true;
    }
    if argv0.value == "export" {
        return cmd.args().iter().any(|w| {
            w.value
                .split_once('=')
                .is_some_and(|(k, _)| IDENTITY_VARS.contains(&k))
        });
    }
    false
}

/// Returns `true` if `expr` is a proven-pure tail filter stage (`head`, `tail`, `wc`,
/// `uniq`, `sort` without `-o`/`--output`, `cut`, `tr`, `cat`, `true`, `false`).
pub fn is_safe_tail(expr: &ShellExpr) -> bool {
    let ShellExpr::Simple(cmd) = expr else {
        return false;
    };
    if !cmd.redirects.is_empty() || !cmd.assignments.is_empty() {
        return false;
    }
    let Some(argv0) = cmd.argv0() else {
        return false;
    };
    if !argv0.literal || argv0.value.contains('/') {
        return false;
    }
    if !SAFE_TAILS.contains(&argv0.value.as_str()) {
        return false;
    }
    if argv0.value == "sort" {
        return !sort_writes(cmd);
    }
    true
}

fn sort_writes(cmd: &SimpleCmd) -> bool {
    cmd.args().iter().any(|w| {
        !w.literal
            || w.value.starts_with("-o")
            || w.value == "--output"
            || w.value.starts_with("--output=")
    })
}

/// Peels proven-pure tail filters from pipelines when the script does not seal.
pub fn peel_safe_tail_filters(expr: &ShellExpr) -> ShellExpr {
    if seals_expr(expr) {
        return expr.clone();
    }
    peel_expr_rec(expr)
}

fn peel_expr_rec(expr: &ShellExpr) -> ShellExpr {
    match expr {
        ShellExpr::Simple(c) => ShellExpr::Simple(c.clone()),
        ShellExpr::Pipeline(stages) => {
            let mut keep = stages.len();
            while keep > 1 && is_safe_tail(&stages[keep - 1]) {
                keep -= 1;
            }
            if keep == 1 {
                peel_expr_rec(&stages[0])
            } else {
                ShellExpr::Pipeline(stages[..keep].iter().map(peel_expr_rec).collect())
            }
        }
        ShellExpr::AndOr { head, rest } => ShellExpr::AndOr {
            head: Box::new(peel_expr_rec(head)),
            rest: rest.iter().map(|(op, e)| (*op, peel_expr_rec(e))).collect(),
        },
        ShellExpr::Subshell(inner) => ShellExpr::Subshell(Box::new(peel_expr_rec(inner))),
        ShellExpr::List(items) => ShellExpr::List(items.iter().map(peel_expr_rec).collect()),
        ShellExpr::ControlFlow(kind) => ShellExpr::ControlFlow(kind.clone()),
    }
}

/// Splits a shell script into peeled statement units (mirrors `tirithUnits`).
pub fn split_tirith_units(source: &str) -> Vec<String> {
    let Ok(ast) = parse_shell(source) else {
        return vec![source.to_string()];
    };
    if seals_expr(&ast) {
        return vec![source.to_string()];
    }
    let peeled = peel_safe_tail_filters(&ast);
    let mut units = Vec::new();
    collect_unit_strings(&peeled, &mut units);
    if units.is_empty() {
        vec![source.to_string()]
    } else {
        units
    }
}

fn collect_unit_strings(expr: &ShellExpr, out: &mut Vec<String>) {
    match expr {
        ShellExpr::Simple(cmd) => {
            if !cmd.raw.trim().is_empty() {
                out.push(cmd.raw.clone());
            }
        }
        ShellExpr::Pipeline(stages) => {
            let joined: Vec<String> = stages.iter().map(expr_to_raw).collect();
            let s = joined.join(" | ");
            if !s.trim().is_empty() {
                out.push(s);
            }
        }
        ShellExpr::AndOr { head, rest } => {
            collect_unit_strings(head, out);
            for (_, rhs) in rest {
                collect_unit_strings(rhs, out);
            }
        }
        ShellExpr::Subshell(inner) => collect_unit_strings(inner, out),
        ShellExpr::List(items) => {
            for item in items {
                collect_unit_strings(item, out);
            }
        }
        ShellExpr::ControlFlow(kind) => match kind {
            ControlKind::If { body, .. }
            | ControlKind::For { body, .. }
            | ControlKind::While { body, .. }
            | ControlKind::Case { body, .. } => {
                for item in body {
                    collect_unit_strings(item, out);
                }
            }
            ControlKind::Function { raw, .. }
            | ControlKind::Coproc { raw, .. }
            | ControlKind::Test { raw }
            | ControlKind::Arithmetic { raw } => {
                if !raw.trim().is_empty() {
                    out.push(raw.clone());
                }
            }
        },
    }
}

pub(crate) fn expr_to_raw(expr: &ShellExpr) -> String {
    match expr {
        ShellExpr::Simple(cmd) => cmd.raw.clone(),
        ShellExpr::Pipeline(stages) => stages.iter().map(expr_to_raw).collect::<Vec<_>>().join(" | "),
        ShellExpr::AndOr { head, rest } => {
            let mut s = expr_to_raw(head);
            for (op, rhs) in rest {
                let sym = match op {
                    AndOrOp::And => " && ",
                    AndOrOp::Or => " || ",
                };
                s.push_str(sym);
                s.push_str(&expr_to_raw(rhs));
            }
            s
        }
        ShellExpr::Subshell(inner) => format!("({})", expr_to_raw(inner)),
        ShellExpr::List(items) => items.iter().map(expr_to_raw).collect::<Vec<_>>().join("; "),
        ShellExpr::ControlFlow(kind) => match kind {
            ControlKind::If { raw, .. }
            | ControlKind::For { raw, .. }
            | ControlKind::While { raw, .. }
            | ControlKind::Case { raw, .. }
            | ControlKind::Function { raw, .. }
            | ControlKind::Coproc { raw, .. }
            | ControlKind::Test { raw }
            | ControlKind::Arithmetic { raw } => raw.clone(),
        },
    }
}

// ---------------------------------------------------------------------------
// Conservative read-only shell command classifier
// ---------------------------------------------------------------------------

const READ_ONLY_COMMANDS: &[&str] = &[
    "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "uniq", "cut", "tr",
    "diff", "cmp", "comm", "pwd", "echo", "printf", "which", "type", "uname", "whoami", "id",
    "date", "stat", "file", "du", "df", "basename", "dirname", "realpath", "readlink", "true",
    "false", "test", "[", "tree", "ps", "uptime", "free", "jq", "nl", "rev", "fold", "fmt",
    "column", "strings", "hexdump", "xxd", "od", "sha256sum", "shasum", "md5sum", "cksum",
];

const READ_ONLY_GIT_SUBCOMMANDS: &[&str] = &[
    "status", "diff", "log", "show", "rev-parse", "branch", "tag", "describe", "ls-files",
    "ls-tree", "blame", "shortlog", "reflog", "remote",
];

/// Conservatively returns `true` only when `cmd` parses cleanly, performs no writes,
/// no privilege elevation, no sealing, no sensitive-path reads, and every command is a
/// known read-only utility.
pub fn is_read_only_shell_command(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return true;
    }
    let Ok(ast) = parse_shell(trimmed) else {
        return false;
    };
    if seals_expr(&ast) {
        return false;
    }
    expr_is_read_only(&ast)
}

fn expr_is_read_only(expr: &ShellExpr) -> bool {
    match expr {
        ShellExpr::Simple(cmd) => simple_is_read_only(cmd),
        ShellExpr::Pipeline(stages) | ShellExpr::List(stages) => {
            !stages.is_empty() && stages.iter().all(expr_is_read_only)
        }
        ShellExpr::AndOr { head, rest } => {
            expr_is_read_only(head) && rest.iter().all(|(_, e)| expr_is_read_only(e))
        }
        ShellExpr::Subshell(inner) => expr_is_read_only(inner),
        ShellExpr::ControlFlow(_) => false,
    }
}

fn simple_is_read_only(cmd: &SimpleCmd) -> bool {
    if !cmd.assignments.is_empty() {
        return false;
    }
    // Any write redirect or sensitive read redirect disqualifies read-only.
    for redir in &cmd.redirects {
        if redir.op.is_write() {
            return false;
        }
        if redir.op.is_read() && is_sensitive_path(&redir.target.value, false) {
            return false;
        }
    }
    // Embedded command substitutions must also be read-only.
    for word in &cmd.words {
        for sub in &word.embedded_scripts {
            if !is_read_only_shell_command(sub) {
                return false;
            }
        }
    }

    let Some(argv0) = cmd.argv0() else {
        return false;
    };
    if !argv0.literal || argv0.value.contains('/') {
        return false;
    }

    let name = argv0.value.as_str();
    let args = cmd.args();

    // Check that no positional argument reads a sensitive credential path.
    for arg in args {
        if !arg.value.starts_with('-') && is_sensitive_path(&arg.value, false) {
            return false;
        }
    }

    if READ_ONLY_COMMANDS.contains(&name) {
        return true;
    }
    if name == "sort" {
        return !sort_writes(cmd);
    }
    if name == "find" {
        return !args.iter().any(|w| {
            matches!(
                w.value.as_str(),
                "-delete" | "-exec" | "-execdir" | "-ok" | "-okdir" | "-fprint" | "-fprintf" | "-fls"
            )
        });
    }
    if name == "git" {
        // Skip global flags like `-C dir`? Conservative: first non-flag must be read-only subcommand,
        // and no `-c`, `--output`, `-D`, `-d`, `-f`, `--delete`, `--force`.
        if args.iter().any(|w| {
            w.value == "-c"
                || w.value.starts_with("--output")
                || w.value == "-D"
                || w.value == "-d"
                || w.value == "--delete"
                || w.value == "--force"
                || w.value == "-f"
        }) {
            return false;
        }
        let sub = args.iter().find(|w| !w.value.starts_with('-'));
        return sub.is_some_and(|w| READ_ONLY_GIT_SUBCOMMANDS.contains(&w.value.as_str()));
    }

    false
}
