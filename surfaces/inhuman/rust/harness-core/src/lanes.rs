//! Effect lanes, conservative POSIX read-only shell classification, prefix
//! overlap conflict detection, and mutation-only lane tainting.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum LaneKey {
    /// Normalized path segments. An absolute path carries `"/"` as its first segment
    /// so relative and absolute paths remain distinguishable during overlap checks.
    LocalPath(Vec<String>),
    /// Unscoped local workspace barrier (e.g. non-read-only `shell` or unknown local path).
    LocalRoot,
    Mcp(String),
    Plugin(String),
}

impl LaneKey {
    /// Normalize a raw path string into a [`LaneKey`]. Unknown, empty, or `~`-prefixed
    /// paths conservatively become [`LaneKey::LocalRoot`].
    pub fn local_path_from_str(raw: &str) -> Self {
        if raw.is_empty() || raw.starts_with('~') {
            return Self::LocalRoot;
        }
        let is_abs = raw.starts_with('/');
        let mut parts: Vec<String> = Vec::new();
        if is_abs {
            parts.push("/".to_owned());
        }
        let floor = usize::from(is_abs);
        for segment in raw.split('/') {
            if segment.is_empty() || segment == "." {
                continue;
            }
            if segment == ".." {
                if parts.len() > floor && parts.last().map(String::as_str) != Some("..") {
                    parts.pop();
                } else if !is_abs {
                    parts.push(segment.to_owned());
                }
            } else {
                parts.push(segment.to_owned());
            }
        }
        if parts.is_empty() || (is_abs && parts.len() == 1) {
            return Self::LocalRoot;
        }
        Self::LocalPath(parts)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccessKind {
    Read,
    Mutate,
    Destructive,
}

impl AccessKind {
    pub fn is_mutating(self) -> bool {
        matches!(self, Self::Mutate | Self::Destructive)
    }
}

/// Returns `true` when two lanes can touch overlapping state.
/// Relative vs absolute local paths and `LocalRoot` conservatively overlap.
pub fn lanes_overlap(a: &LaneKey, b: &LaneKey) -> bool {
    match (a, b) {
        (LaneKey::LocalRoot, LaneKey::LocalRoot)
        | (LaneKey::LocalRoot, LaneKey::LocalPath(_))
        | (LaneKey::LocalPath(_), LaneKey::LocalRoot) => true,
        (LaneKey::LocalPath(pa), LaneKey::LocalPath(pb)) => {
            if pa.is_empty() || pb.is_empty() {
                return true;
            }
            let abs_a = pa.first().map(String::as_str) == Some("/");
            let abs_b = pb.first().map(String::as_str) == Some("/");
            if abs_a != abs_b {
                return true;
            }
            if (abs_a && pa.len() == 1) || (abs_b && pb.len() == 1) {
                return true;
            }
            pa.starts_with(pb) || pb.starts_with(pa)
        }
        (LaneKey::Mcp(ma), LaneKey::Mcp(mb)) => ma == mb,
        (LaneKey::Plugin(pa), LaneKey::Plugin(pb)) => pa == pb,
        (LaneKey::LocalPath(_) | LaneKey::LocalRoot, LaneKey::Mcp(_) | LaneKey::Plugin(_))
        | (LaneKey::Mcp(_), LaneKey::LocalPath(_) | LaneKey::LocalRoot | LaneKey::Plugin(_))
        | (LaneKey::Plugin(_), LaneKey::LocalPath(_) | LaneKey::LocalRoot | LaneKey::Mcp(_)) => {
            false
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaneCall {
    pub tool: String,
    pub lane: Option<LaneKey>,
    pub access: AccessKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaintRecord {
    pub index: usize,
    pub tool: String,
    pub lane: LaneKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum LaneDecision {
    Run {
        deps: Vec<usize>,
    },
    LaneTainted {
        tainted_by_index: usize,
        tainted_by_tool: String,
        tainted_by_lane: LaneKey,
    },
}

#[derive(Debug, Clone, Default)]
pub struct LaneScheduler {
    scheduled: Vec<ScheduledCall>,
    taints: Vec<TaintRecord>,
}

#[derive(Debug, Clone)]
struct ScheduledCall {
    call: LaneCall,
    dispatched: bool,
}

impl LaneScheduler {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn taints(&self) -> &[TaintRecord] {
        &self.taints
    }

    /// Schedule the next call in wire order.
    ///
    /// - Mutating/destructive calls are blocked with [`LaneDecision::LaneTainted`]
    ///   if an earlier overlapping mutating/destructive call failed or was denied.
    /// - Read calls are never tainted and run concurrently with other reads, waiting
    ///   only on earlier overlapping mutating/destructive calls that were dispatched.
    pub fn schedule(&mut self, call: LaneCall) -> (usize, LaneDecision) {
        let index = self.scheduled.len();
        if let Some(lane) = &call.lane {
            if call.access.is_mutating() {
                if let Some(taint) = self.taints.iter().find(|t| lanes_overlap(&t.lane, lane)) {
                    let decision = LaneDecision::LaneTainted {
                        tainted_by_index: taint.index,
                        tainted_by_tool: taint.tool.clone(),
                        tainted_by_lane: taint.lane.clone(),
                    };
                    self.scheduled.push(ScheduledCall {
                        call,
                        dispatched: false,
                    });
                    return (index, decision);
                }
            }

            let mut deps = Vec::new();
            for (prior_idx, prior) in self.scheduled.iter().enumerate() {
                if !prior.dispatched {
                    continue;
                }
                let Some(prior_lane) = &prior.call.lane else {
                    continue;
                };
                if !lanes_overlap(prior_lane, lane) {
                    continue;
                }
                if call.access.is_mutating() || prior.call.access.is_mutating() {
                    deps.push(prior_idx);
                }
            }
            self.scheduled.push(ScheduledCall {
                call,
                dispatched: true,
            });
            return (index, LaneDecision::Run { deps });
        }

        self.scheduled.push(ScheduledCall {
            call,
            dispatched: true,
        });
        (index, LaneDecision::Run { deps: Vec::new() })
    }

    /// Record whether a dispatched call failed or was denied. Only `Mutate` and
    /// `Destructive` failures taint overlapping lanes; `Read` failures never taint.
    pub fn record_outcome(&mut self, call_index: usize, failed_or_denied: bool) {
        if !failed_or_denied {
            return;
        }
        let Some(entry) = self.scheduled.get(call_index) else {
            return;
        };
        if !entry.dispatched || !entry.call.access.is_mutating() {
            return;
        }
        if let Some(lane) = &entry.call.lane {
            self.taints.push(TaintRecord {
                index: call_index,
                tool: entry.call.tool.clone(),
                lane: lane.clone(),
            });
        }
    }

    /// Returns `true` if `call` is mutating/destructive and overlaps a tainted lane.
    /// Read calls are never tainted.
    pub fn is_tainted(&self, call: &LaneCall) -> bool {
        if !call.access.is_mutating() {
            return false;
        }
        let Some(lane) = &call.lane else {
            return false;
        };
        self.taints.iter().any(|t| lanes_overlap(&t.lane, lane))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanePlanInput {
    pub tool: String,
    pub lane: Option<LaneKey>,
    pub access: AccessKind,
    #[serde(default)]
    pub failed_or_denied: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanePlanEntry {
    pub index: usize,
    #[serde(flatten)]
    pub decision: LaneDecision,
}

/// Stateless batch planner for a round's calls and known failure outcomes.
pub fn plan_round_lanes(calls: &[LanePlanInput]) -> Vec<LanePlanEntry> {
    let mut scheduler = LaneScheduler::new();
    let mut out = Vec::with_capacity(calls.len());
    for item in calls {
        let (index, decision) = scheduler.schedule(LaneCall {
            tool: item.tool.clone(),
            lane: item.lane.clone(),
            access: item.access,
        });
        if matches!(decision, LaneDecision::Run { .. }) {
            scheduler.record_outcome(index, item.failed_or_denied);
        }
        out.push(LanePlanEntry { index, decision });
    }
    out
}

#[derive(Debug)]
enum ShellToken {
    Word { value: String, raw: String },
    Sep,
}

#[derive(Clone, Copy)]
enum Quote {
    Single,
    Double,
}

fn is_shell_boundary(ch: char) -> bool {
    ch.is_ascii_whitespace() || matches!(ch, ';' | '|' | '&')
}

/// Conservative POSIX tokenizer matching `tokenizeConservativeShell` in `effect-lanes.ts`.
/// Returns `None` if unquoted constructs could hide side effects.
fn tokenize_conservative_shell(command: &str) -> Option<Vec<ShellToken>> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut raw = String::new();
    let mut in_word = false;
    let mut quote: Option<Quote> = None;
    let mut chars = command.char_indices().peekable();

    let flush = |tokens: &mut Vec<ShellToken>,
                 current: &mut String,
                 raw: &mut String,
                 in_word: &mut bool| {
        if !*in_word {
            return;
        }
        tokens.push(ShellToken::Word {
            value: std::mem::take(current),
            raw: std::mem::take(raw),
        });
        *in_word = false;
    };

    while let Some((byte_idx, ch)) = chars.next() {
        match quote {
            Some(Quote::Single) => {
                if ch == '\'' {
                    quote = None;
                    raw.push(ch);
                } else {
                    current.push(ch);
                    raw.push(ch);
                }
            }
            Some(Quote::Double) => {
                if ch == '\\' {
                    let (_, next) = chars.next()?;
                    current.push(next);
                    raw.push(ch);
                    raw.push(next);
                } else if ch == '`' || (ch == '$' && chars.peek().is_some_and(|&(_, n)| n == '(')) {
                    return None;
                } else if ch == '"' {
                    quote = None;
                    raw.push(ch);
                } else {
                    current.push(ch);
                    raw.push(ch);
                }
            }
            None => match ch {
                ' ' | '\t' | '\r' => flush(&mut tokens, &mut current, &mut raw, &mut in_word),
                '\n' | ';' => {
                    flush(&mut tokens, &mut current, &mut raw, &mut in_word);
                    tokens.push(ShellToken::Sep);
                }
                '|' => {
                    flush(&mut tokens, &mut current, &mut raw, &mut in_word);
                    if chars.peek().is_some_and(|&(_, n)| n == '|') {
                        chars.next();
                    }
                    tokens.push(ShellToken::Sep);
                }
                '&' => {
                    if chars.peek().is_some_and(|&(_, n)| n == '&') {
                        flush(&mut tokens, &mut current, &mut raw, &mut in_word);
                        chars.next();
                        tokens.push(ShellToken::Sep);
                    } else {
                        return None;
                    }
                }
                '`' | '(' | ')' | '{' | '}' => return None,
                '$' if chars.peek().is_some_and(|&(_, n)| n == '(') => return None,
                '<' => {
                    if chars.peek().is_some_and(|&(_, n)| n == '(' || n == '>') {
                        return None;
                    }
                    flush(&mut tokens, &mut current, &mut raw, &mut in_word);
                }
                '>' => {
                    // Allow only harmless stderr merge/discard: `2>&1` or `2>/dev/null`.
                    if in_word && raw == "2" {
                        let rest = &command[byte_idx..];
                        if let Some(after) = rest.strip_prefix(">&1") {
                            if after.is_empty() || after.chars().next().is_some_and(is_shell_boundary)
                            {
                                current.clear();
                                raw.clear();
                                in_word = false;
                                chars.next();
                                chars.next();
                                continue;
                            }
                        }
                        if let Some(after) = rest.strip_prefix(">/dev/null") {
                            if after.is_empty() || after.chars().next().is_some_and(is_shell_boundary)
                            {
                                current.clear();
                                raw.clear();
                                in_word = false;
                                for _ in 0..9 {
                                    chars.next();
                                }
                                continue;
                            }
                        }
                    }
                    return None;
                }
                '\'' => {
                    quote = Some(Quote::Single);
                    in_word = true;
                    raw.push(ch);
                }
                '"' => {
                    quote = Some(Quote::Double);
                    in_word = true;
                    raw.push(ch);
                }
                '\\' => {
                    let (_, next) = chars.next()?;
                    in_word = true;
                    current.push(next);
                    raw.push(ch);
                    raw.push(next);
                }
                '#' if !in_word => {
                    for (_, c) in chars.by_ref() {
                        if c == '\n' {
                            break;
                        }
                    }
                }
                _ => {
                    in_word = true;
                    current.push(ch);
                    raw.push(ch);
                }
            },
        }
    }

    if quote.is_some() {
        return None;
    }
    flush(&mut tokens, &mut current, &mut raw, &mut in_word);
    Some(tokens)
}

fn is_env_assignment(word: &str) -> bool {
    let Some((name, _)) = word.split_once('=') else {
        return false;
    };
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn is_simple_readonly_cmd(cmd: &str) -> bool {
    matches!(
        cmd,
        "ls" | "pwd"
            | "cat"
            | "head"
            | "tail"
            | "wc"
            | "stat"
            | "file"
            | "which"
            | "whoami"
            | "id"
            | "uname"
            | "hostname"
            | "date"
            | "env"
            | "printenv"
            | "echo"
            | "printf"
            | "true"
            | "false"
            | "test"
            | "["
            | "rg"
            | "grep"
            | "egrep"
            | "fgrep"
            | "cut"
            | "uniq"
            | "tr"
            | "diff"
            | "cmp"
            | "comm"
            | "readlink"
            | "realpath"
            | "dirname"
            | "basename"
            | "du"
            | "df"
            | "ps"
            | "tree"
            | "jq"
            | "nl"
            | "rev"
            | "fold"
            | "fmt"
            | "column"
            | "hexdump"
            | "xxd"
            | "od"
            | "strings"
            | "md5"
            | "md5sum"
            | "shasum"
            | "sha256sum"
            | "sha1sum"
            | "cksum"
            | "lsblk"
            | "lscpu"
            | "uptime"
            | "free"
            | "nproc"
            | "arch"
            | "tty"
            | "groups"
    )
}

fn is_find_mutating_flag(arg: &str) -> bool {
    matches!(
        arg,
        "-delete"
            | "-exec"
            | "-execdir"
            | "-ok"
            | "-okdir"
            | "-fprint"
            | "-fprint0"
            | "-fprintf"
            | "-fls"
    )
}

fn is_read_only_git(args: &[&str]) -> bool {
    let mut i = 0;
    while i < args.len() {
        let arg = args[i];
        if matches!(arg, "-C" | "--git-dir" | "--work-tree") {
            if i + 1 >= args.len() {
                return false;
            }
            i += 2;
            continue;
        }
        if arg.starts_with("--git-dir=")
            || arg.starts_with("--work-tree=")
            || matches!(
                arg,
                "--no-pager" | "-P" | "--literal-pathspecs" | "--no-optional-locks"
            )
        {
            i += 1;
            continue;
        }
        if arg.starts_with('-') {
            return false;
        }
        break;
    }

    let Some(&sub) = args.get(i) else {
        return false;
    };
    let rest = &args[i + 1..];

    if matches!(
        sub,
        "status"
            | "log"
            | "diff"
            | "show"
            | "rev-parse"
            | "ls-files"
            | "ls-tree"
            | "cat-file"
            | "describe"
            | "shortlog"
            | "blame"
            | "grep"
            | "merge-base"
            | "rev-list"
            | "name-rev"
            | "check-ignore"
            | "for-each-ref"
            | "symbolic-ref"
            | "show-ref"
            | "count-objects"
            | "diff-files"
            | "diff-index"
            | "diff-tree"
            | "verify-commit"
            | "verify-tag"
    ) {
        return true;
    }

    match sub {
        "branch" => rest.iter().all(|arg| {
            matches!(
                *arg,
                "-a" | "--all"
                    | "-r"
                    | "--remotes"
                    | "-v"
                    | "-vv"
                    | "--verbose"
                    | "-l"
                    | "--list"
                    | "--show-current"
                    | "--merged"
                    | "--no-merged"
                    | "--contains"
                    | "--no-contains"
                    | "--points-at"
                    | "--color"
                    | "--no-color"
            ) || arg.starts_with("--sort=")
                || arg.starts_with("--format=")
                || arg.starts_with("--color=")
        }),
        "tag" => {
            if rest.is_empty() {
                return true;
            }
            if rest.iter().any(|arg| {
                matches!(
                    *arg,
                    "-d" | "--delete" | "-f" | "--force" | "-a" | "-s" | "-u" | "-m" | "-F"
                )
            }) {
                return false;
            }
            rest.iter().any(|arg| matches!(*arg, "-l" | "--list"))
        }
        "remote" => {
            if rest.is_empty() {
                return true;
            }
            if rest.len() == 1 && matches!(rest[0], "-v" | "--verbose") {
                return true;
            }
            matches!(rest[0], "show" | "get-url")
        }
        "config" => {
            if rest.iter().any(|arg| {
                matches!(
                    *arg,
                    "--unset"
                        | "--unset-all"
                        | "--add"
                        | "--replace-all"
                        | "--remove-section"
                        | "--rename-section"
                        | "--edit"
                        | "-e"
                )
            }) {
                return false;
            }
            rest.iter()
                .any(|arg| matches!(*arg, "--get" | "--get-all" | "--get-regexp" | "--list" | "-l"))
        }
        _ => false,
    }
}

fn is_read_only_segment(words: &[(&str, &str)]) -> bool {
    let mut idx = 0;
    while idx < words.len() && is_env_assignment(words[idx].0) && !words[idx].1.starts_with('\'') {
        idx += 1;
    }
    let Some(&(head, _)) = words.get(idx) else {
        return false;
    };
    if head.contains('$') {
        return false;
    }
    let cmd = head.rsplit('/').next().unwrap_or(head);
    let args: Vec<&str> = words[idx + 1..].iter().map(|(v, _)| *v).collect();

    if is_simple_readonly_cmd(cmd) {
        return true;
    }
    match cmd {
        "sort" => !args.iter().any(|arg| {
            *arg == "-o" || arg.starts_with("-o") || *arg == "--output" || arg.starts_with("--output=")
        }),
        "find" => !args.iter().any(|arg| is_find_mutating_flag(arg)),
        "git" => is_read_only_git(&args),
        _ => false,
    }
}

/// Conservative read-only check for POSIX `/bin/sh` commands.
/// Any unrecognized command, redirection, substitution, or shell metacharacter
/// returns `false` so mutating shell calls stay on [`LaneKey::LocalRoot`].
pub fn is_read_only_shell_command(command: &str) -> bool {
    if command.trim().is_empty() {
        return false;
    }
    let Some(tokens) = tokenize_conservative_shell(command) else {
        return false;
    };
    if tokens.is_empty() {
        return false;
    }

    let mut segments: Vec<Vec<(&str, &str)>> = Vec::new();
    let mut current: Vec<(&str, &str)> = Vec::new();
    for token in &tokens {
        match token {
            ShellToken::Sep => {
                if !current.is_empty() {
                    segments.push(std::mem::take(&mut current));
                }
            }
            ShellToken::Word { value, raw } => current.push((value.as_str(), raw.as_str())),
        }
    }
    if !current.is_empty() {
        segments.push(current);
    }
    !segments.is_empty() && segments.iter().all(|seg| is_read_only_segment(seg))
}
