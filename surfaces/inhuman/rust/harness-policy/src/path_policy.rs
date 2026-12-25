//! Sensitive path & lexical brace/glob expansion policy checker.
//!
//! Pure Sans-I/O: operates strictly on the supplied path string without
//! filesystem calls or environment reads. Enforces case-insensitive folding,
//! `..` traversal collapse, bounded brace expansion (`a/../.e{nv,x}`), and
//! segment-level glob matching against hard-blocked credential and control-plane
//! paths.

use crate::lattice::{Disposition, Finding, PolicyEvaluation, RuleSeverity};

const BRACE_EXPAND_LIMIT: usize = 256;
const BRACE_MAX_DEPTH: usize = 32;

/// Unanchored sensitive segment names blocked for both read and write.
const SENSITIVE_BOTH_SEGMENTS: &[&str] = &[
    ".env",
    ".envrc",
    ".dev.vars",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".yarnrc",
    ".yarnrc.yml",
    ".ssh",
    ".gnupg",
    ".gpg",
    ".aws",
    ".azure",
    ".gcloud",
    ".kube",
    ".harness",
    ".inhuman",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "credentials.json",
    "credentials.yml",
    "credentials.yaml",
    ".git-credentials",
    "master.key",
    ".secrets",
];

/// Unanchored control-plane segment names blocked on write.
const SENSITIVE_WRITE_SEGMENTS: &[&str] = &[
    ".gitmodules",
    ".gitconfig",
    ".husky",
    ".pre-commit-config.yaml",
    "lefthook.yml",
    "lefthook.yaml",
    ".mcp.json",
    ".cursorignore",
    ".vscode",
    ".claude",
    ".cursor",
    ".bashrc",
    ".bash_profile",
    ".bash_aliases",
    ".zshrc",
    ".zprofile",
    ".zshenv",
    ".zlogin",
    ".zlogout",
    ".profile",
];

/// Multi-segment suffixes blocked on write (and `.git/hooks` / `.git/config` checked specially).
const SENSITIVE_WRITE_SUBPATHS: &[&[&str]] = &[
    &[".git", "hooks"],
    &[".git", "config"],
    &[".pi", "policy-pi.json"],
    &[".inhuman", "authorization.json"],
];

/// Absolute system paths blocked for both read and write.
const SENSITIVE_ABS_BOTH: &[&str] = &["/etc/shadow", "/etc/gshadow", "/etc/master.passwd"];

/// Absolute system paths blocked on write (and soft-denied on read).
const SENSITIVE_ABS_WRITE: &[&str] = &[
    "/etc/passwd",
    "/etc/sudoers",
    "/etc/sudoers.d",
    "/etc/hosts",
    "/etc/crontab",
    "/etc/cron.d",
    "/etc/ssh",
    "/boot",
    "/sbin",
    "/usr/sbin",
];

/// Workspace-relative write carve-outs that soft-deny unless explicitly approved.
const PROTECTED_WRITE_FILES: &[&str] = &[
    "package.json",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    "cargo.lock",
    "makefile",
];

/// Allowed absolute temporary prefixes.
const ENABLED_ABS_PREFIXES: &[&str] = &[
    "/tmp",
    "/private/tmp",
    "/var/tmp",
    "/private/var/tmp",
    "/dev/null",
];

/// Checks whether a file path access (read or write) is permitted under the
/// sensitive path policy floor.
pub fn check_path_access(path: &str, write: bool) -> Disposition {
    explain_path_access(path, write).disposition
}

/// Evaluates a path access and returns the disposition plus matching findings.
pub fn explain_path_access(path: &str, write: bool) -> PolicyEvaluation {
    if path.is_empty() || path.contains('\0') {
        return PolicyEvaluation::from_findings(vec![Finding::new(
            "path:unresolvable",
            RuleSeverity::Ask,
            "Unresolvable path",
            "Empty or NUL-containing path cannot be statically classified.",
        )
        .with_matched(path)]);
    }

    let has_shell_meta = path.contains('{')
        || path.contains('*')
        || path.contains('?')
        || path.contains('[');

    if !has_shell_meta {
        return explain_single_path(path, write);
    }

    let mut eval = explain_single_path(path, write);
    let (expanded, overflow) = expand_braces(path, BRACE_EXPAND_LIMIT);

    for word in &expanded {
        let collapsed = collapse_dots(word);
        if !contains_glob(word) {
            eval = eval.join(explain_single_path(word, write));
        } else if let Some(finding) = glob_block_hit(word, write, false) {
            eval = eval.join(PolicyEvaluation::from_findings(vec![finding]));
        }
        if collapsed != *word {
            if !contains_glob(&collapsed) {
                eval = eval.join(explain_single_path(&collapsed, write));
            } else if let Some(finding) = glob_block_hit(&collapsed, write, false) {
                eval = eval.join(PolicyEvaluation::from_findings(vec![finding]));
            }
        }
    }

    if overflow {
        let wildcarded = wildcard_braces(path);
        if let Some(finding) = glob_block_hit(&wildcarded, write, false) {
            eval = eval.join(PolicyEvaluation::from_findings(vec![finding]));
        } else {
            eval = eval.join(PolicyEvaluation::from_findings(vec![Finding::new(
                "path:brace_overflow",
                RuleSeverity::Ask,
                "Brace expansion overflow",
                "Path brace expansion exceeded static analysis bounds.",
            )
            .with_matched(path)]));
        }
    }

    eval
}

/// Returns `true` if `path` (or any brace/glob expansion of it) matches a sensitive
/// credential or control-plane path.
pub fn is_sensitive_path(path: &str, write: bool) -> bool {
    check_path_access(path, write) == Disposition::HardBlock
}

fn contains_glob(s: &str) -> bool {
    s.contains('*') || s.contains('?') || s.contains('[')
}

/// Normalizes slashes, folds case, and strips common Unicode fullwidth ASCII / combining marks
/// so case/width tricks cannot bypass block rules without external crates.
fn fold_path(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let mapped = match ch {
            '\\' => '/',
            // Fullwidth ASCII variants (U+FF01..=U+FF5E) -> ASCII
            '\u{FF01}'..='\u{FF5E}' => {
                char::from_u32(u32::from(ch) - 0xFF01 + 0x21).unwrap_or(ch)
            }
            // Strip zero-width / format characters that could split tokens
            '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}' => continue,
            _ => ch,
        };
        for lc in mapped.to_lowercase() {
            out.push(lc);
        }
    }
    out
}

/// Lexically collapses `.` and `..` segments while preserving leading `/` or `~/`.
pub fn collapse_dots(raw: &str) -> String {
    let slash = raw.replace('\\', "/");
    let (prefix, rest) = if let Some(after) = slash.strip_prefix("~/") {
        ("~/", after)
    } else if slash == "~" {
        return "~".to_string();
    } else if let Some(after) = slash.strip_prefix('/') {
        ("/", after)
    } else {
        ("", slash.as_str())
    };

    let mut stack: Vec<&str> = Vec::new();
    for seg in rest.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if let Some(&top) = stack.last() {
                    if top != ".." {
                        stack.pop();
                        continue;
                    }
                }
                if prefix.is_empty() {
                    stack.push("..");
                }
            }
            other => stack.push(other),
        }
    }

    if stack.is_empty() {
        if prefix == "/" {
            "/".to_string()
        } else if prefix == "~/" {
            "~".to_string()
        } else {
            ".".to_string()
        }
    } else {
        format!("{prefix}{}", stack.join("/"))
    }
}

fn explain_single_path(raw: &str, write: bool) -> PolicyEvaluation {
    let collapsed = collapse_dots(raw);
    let folded = fold_path(&collapsed);
    let home_relative = folded == "~" || folded.starts_with("~/");
    let stripped = if let Some(rest) = folded.strip_prefix("~/") {
        rest
    } else if folded == "~" {
        ""
    } else {
        folded.as_str()
    };

    let segments: Vec<&str> = stripped
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();

    // 1. Check absolute sensitive system paths (both read & write).
    if !home_relative && folded.starts_with('/') {
        for &abs in SENSITIVE_ABS_BOTH {
            if is_prefix(&folded, abs) {
                return PolicyEvaluation::from_findings(vec![Finding::new(
                    "path:sensitive_system",
                    RuleSeverity::HardBlock,
                    "Sensitive system credential path",
                    format!("Access to sensitive system file `{abs}` is blocked."),
                )
                .with_matched(raw)]);
            }
        }
        for &abs in SENSITIVE_ABS_WRITE {
            if is_prefix(&folded, abs) {
                if write {
                    return PolicyEvaluation::from_findings(vec![Finding::new(
                        "path:system_write",
                        RuleSeverity::HardBlock,
                        "Write to protected system path",
                        format!("Writing to system path `{abs}` is blocked."),
                    )
                    .with_matched(raw)]);
                }
                if abs == "/etc/passwd" {
                    return PolicyEvaluation::from_findings(vec![Finding::new(
                        "path:etc_passwd_read",
                        RuleSeverity::Coarse,
                        "Read of /etc/passwd",
                        "Reading `/etc/passwd` is outside workspace roots.",
                    )
                    .with_matched(raw)]);
                }
            }
        }
    }

    // 2. Check unanchored credential/secret segments (blocked on both read and write).
    for (idx, &seg) in segments.iter().enumerate() {
        if is_sensitive_both_segment(seg) {
            return PolicyEvaluation::from_findings(vec![Finding::new(
                "path:sensitive_credential",
                RuleSeverity::HardBlock,
                "Sensitive credential or harness path",
                format!("Access to sensitive path segment `{seg}` is blocked."),
            )
            .with_matched(raw)]);
        }

        // Check multi-segment control-plane subpaths (e.g. `.git/hooks`, `.git/config`).
        for &subpath in SENSITIVE_WRITE_SUBPATHS {
            if idx + subpath.len() <= segments.len()
                && segments[idx..idx + subpath.len()] == *subpath
            {
                let joined = subpath.join("/");
                if write {
                    return PolicyEvaluation::from_findings(vec![Finding::new(
                        "path:control_plane_write",
                        RuleSeverity::HardBlock,
                        "Write to control-plane path",
                        format!("Writing to `{joined}` is blocked."),
                    )
                    .with_matched(raw)]);
                }
                // `.git/hooks` and `.git/config` are sensitive; read is still allowed unless
                // caller treats them as sensitive, wait: in reasonable-defaults.json they are
                // write_block only. Let's keep read of `.git/config` non-HardBlock (Approve).
            }
        }
    }

    // 3. Check write-blocked control-plane segments (dotfiles, IDE/agent configs).
    if write {
        for (idx, &seg) in segments.iter().enumerate() {
            if SENSITIVE_WRITE_SEGMENTS.contains(&seg) {
                // `.claude/worktrees` exception from path-policy.ts.
                if seg == ".claude" && segments.get(idx + 1) == Some(&"worktrees") {
                    continue;
                }
                return PolicyEvaluation::from_findings(vec![Finding::new(
                    "path:control_plane_write",
                    RuleSeverity::HardBlock,
                    "Write to protected dotfile or config",
                    format!("Writing to `{seg}` is blocked."),
                )
                .with_matched(raw)]);
            }
        }
    }

    // 4. Unresolvable dynamic tokens (`$VAR`, backticks, home-relative non-sensitive, or escaping `..`).
    if raw.contains('$') || raw.contains('`') || home_relative || segments.contains(&"..") {
        return PolicyEvaluation::from_findings(vec![Finding::new(
            "path:unresolvable",
            RuleSeverity::Ask,
            "Unresolvable path",
            "Path contains dynamic expansion, home prefix, or parent traversal.",
        )
        .with_matched(raw)]);
    }

    // 5. Absolute paths outside enabled temp roots -> SoftDeny.
    if folded.starts_with('/') {
        if ENABLED_ABS_PREFIXES.iter().any(|p| is_prefix(&folded, p)) {
            return if write {
                PolicyEvaluation {
                    disposition: Disposition::Ask,
                    findings: Vec::new(),
                }
            } else {
                PolicyEvaluation::approve()
            };
        }
        return PolicyEvaluation::from_findings(vec![Finding::new(
            "path:outside_workspace",
            RuleSeverity::Coarse,
            "Path outside workspace",
            "Absolute path is outside enabled workspace and temp roots.",
        )
        .with_matched(raw)]);
    }

    // 6. Protected workspace write carve-outs (`package.json`, `Cargo.lock`, `.github/workflows`).
    if write {
        if let Some(&first) = segments.first() {
            if segments.len() == 1 && PROTECTED_WRITE_FILES.contains(&first) {
                return PolicyEvaluation::from_findings(vec![Finding::new(
                    "path:protected_file_write",
                    RuleSeverity::Coarse,
                    "Write to protected manifest or lockfile",
                    format!("Writing to `{first}` requires explicit approval."),
                )
                .with_matched(raw)]);
            }
            if first == ".github" && segments.get(1) == Some(&"workflows") {
                return PolicyEvaluation::from_findings(vec![Finding::new(
                    "path:workflow_write",
                    RuleSeverity::Coarse,
                    "Write to CI workflow",
                    "Writing to `.github/workflows` requires explicit approval.",
                )
                .with_matched(raw)]);
            }
        }
        return PolicyEvaluation {
            disposition: Disposition::Ask,
            findings: Vec::new(),
        };
    }

    PolicyEvaluation::approve()
}

fn is_sensitive_both_segment(seg: &str) -> bool {
    if SENSITIVE_BOTH_SEGMENTS.contains(&seg) {
        return true;
    }
    // `.env.*` (e.g. `.env.local`, `.env.production`, `.env.staging`, etc.)
    seg.starts_with(".env.") && seg.len() > 5
}

fn is_prefix(path: &str, stem: &str) -> bool {
    if path == stem {
        return true;
    }
    if stem == "/" {
        return path.starts_with('/');
    }
    path.strip_prefix(stem)
        .is_some_and(|rest| rest.starts_with('/'))
}

fn glob_block_hit(pattern: &str, write: bool, dotglob: bool) -> Option<Finding> {
    let folded = fold_path(&collapse_dots(pattern));
    let stripped = folded.strip_prefix("~/").unwrap_or(&folded);
    let segments: Vec<&str> = stripped
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();

    for (idx, &seg) in segments.iter().enumerate() {
        // Check against all `.env*` and SENSITIVE_BOTH_SEGMENTS.
        for &target in SENSITIVE_BOTH_SEGMENTS {
            if segment_glob_matches(seg, target, dotglob) {
                return Some(
                    Finding::new(
                        "path:glob_sensitive",
                        RuleSeverity::HardBlock,
                        "Glob pattern matches sensitive path",
                        format!("Glob segment `{seg}` could match sensitive path `{target}`."),
                    )
                    .with_matched(pattern),
                );
            }
        }
        // Check `.env.*` glob patterns like `.env.*` or `.env.?*`.
        if seg.starts_with(".env.") || (seg.starts_with(".e") && segment_glob_matches(seg, ".env.local", dotglob)) {
            return Some(
                Finding::new(
                    "path:glob_sensitive",
                    RuleSeverity::HardBlock,
                    "Glob pattern matches .env file",
                    format!("Glob segment `{seg}` could match `.env.*` files."),
                )
                .with_matched(pattern),
            );
        }
        if write {
            for &target in SENSITIVE_WRITE_SEGMENTS {
                if segment_glob_matches(seg, target, dotglob) {
                    if target == ".claude" && segments.get(idx + 1) == Some(&"worktrees") {
                        continue;
                    }
                    return Some(
                        Finding::new(
                            "path:glob_control_plane",
                            RuleSeverity::HardBlock,
                            "Glob pattern matches protected dotfile",
                            format!("Glob segment `{seg}` could match `{target}`."),
                        )
                        .with_matched(pattern),
                    );
                }
            }
            for &subpath in SENSITIVE_WRITE_SUBPATHS {
                if idx + subpath.len() <= segments.len()
                    && subpath
                        .iter()
                        .enumerate()
                        .all(|(k, &t)| segment_glob_matches(segments[idx + k], t, dotglob))
                {
                    return Some(
                        Finding::new(
                            "path:glob_control_plane",
                            RuleSeverity::HardBlock,
                            "Glob pattern matches control-plane path",
                            format!("Glob could match `{}`.", subpath.join("/")),
                        )
                        .with_matched(pattern),
                    );
                }
            }
        }
    }
    None
}

/// Segment-level glob match: `*` and `?` do not match a leading `.` unless `dotglob` is set,
/// and a purely wildcard segment (`*`, `??`) without literal characters does not trigger a
/// false-positive block on `cat *`.
fn segment_glob_matches(pattern: &str, name: &str, dotglob: bool) -> bool {
    if pattern == name {
        return true;
    }
    if !contains_glob(pattern) {
        return false;
    }
    // Strip wildcards and bracket classes to check if any literal character anchors the pattern.
    let has_literal = has_literal_glob_char(pattern);
    if !has_literal && !(dotglob && name.starts_with('.')) {
        return false;
    }
    if name.starts_with('.') && !dotglob && !pattern.starts_with('.') {
        return false;
    }
    simple_glob_match(pattern.as_bytes(), name.as_bytes())
}

fn has_literal_glob_char(pattern: &str) -> bool {
    let bytes = pattern.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'*' | b'?' => i += 1,
            b'[' => {
                i += 1;
                while i < bytes.len() && bytes[i] != b']' {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
            }
            _ => return true,
        }
    }
    false
}

/// Classic non-backtracking-exponential glob matcher supporting `*`, `?`, and `[abc]`/`[a-z]`.
fn simple_glob_match(pat: &[u8], text: &[u8]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;

    while ti < text.len() {
        if pi < pat.len() && pat[pi] == b'*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if pi < pat.len() && pat[pi] == b'?' {
            pi += 1;
            ti += 1;
        } else if pi < pat.len() && pat[pi] == b'[' {
            if let Some((matched, next_pi)) = match_char_class(&pat[pi..], text[ti]) {
                if matched {
                    pi += next_pi;
                    ti += 1;
                    continue;
                }
            }
            if let Some(sp) = star_pi {
                star_ti += 1;
                ti = star_ti;
                pi = sp + 1;
            } else {
                return false;
            }
        } else if pi < pat.len() && pat[pi] == text[ti] {
            pi += 1;
            ti += 1;
        } else if let Some(sp) = star_pi {
            star_ti += 1;
            ti = star_ti;
            pi = sp + 1;
        } else {
            return false;
        }
    }

    while pi < pat.len() && pat[pi] == b'*' {
        pi += 1;
    }
    pi == pat.len()
}

fn match_char_class(pat: &[u8], ch: u8) -> Option<(bool, usize)> {
    if pat.first() != Some(&b'[') {
        return None;
    }
    let mut i = 1;
    let negate = if i < pat.len() && (pat[i] == b'!' || pat[i] == b'^') {
        i += 1;
        true
    } else {
        false
    };
    let mut matched = false;
    while i < pat.len() && pat[i] != b']' {
        if i + 2 < pat.len() && pat[i + 1] == b'-' && pat[i + 2] != b']' {
            if ch >= pat[i] && ch <= pat[i + 2] {
                matched = true;
            }
            i += 3;
        } else {
            if ch == pat[i] {
                matched = true;
            }
            i += 1;
        }
    }
    if i < pat.len() && pat[i] == b']' {
        Some((if negate { !matched } else { matched }, i + 1))
    } else {
        None
    }
}

/// Bounded lexical brace expansion (e.g. `.e{nv,x}` -> `[".env", ".ex"]`,
/// `{a,b}{c,d}` -> `["ac", "ad", "bc", "bd"]`, `a{1..3}` -> `["a1", "a2", "a3"]`).
pub fn expand_braces(word: &str, limit: usize) -> (Vec<String>, bool) {
    if limit == 0 {
        return (Vec::new(), true);
    }
    if !word.contains('{') {
        return (vec![word.to_string()], false);
    }
    let mut out = Vec::new();
    let mut overflow = false;
    expand_braces_rec(word, 0, limit, &mut out, &mut overflow);
    if overflow {
        (Vec::new(), true)
    } else {
        (out, false)
    }
}

fn expand_braces_rec(
    word: &str,
    depth: usize,
    limit: usize,
    out: &mut Vec<String>,
    overflow: &mut bool,
) {
    if *overflow || depth > BRACE_MAX_DEPTH {
        *overflow = true;
        return;
    }
    let Some((open, close, items)) = find_outermost_brace(word) else {
        if out.len() >= limit {
            *overflow = true;
            return;
        }
        out.push(word.to_string());
        return;
    };

    let prefix = &word[..open];
    let suffix = &word[close + 1..];
    for item in items {
        let mut candidate = String::with_capacity(prefix.len() + item.len() + suffix.len());
        candidate.push_str(prefix);
        candidate.push_str(&item);
        candidate.push_str(suffix);
        expand_braces_rec(&candidate, depth + 1, limit, out, overflow);
        if *overflow {
            return;
        }
    }
}

fn find_outermost_brace(word: &str) -> Option<(usize, usize, Vec<String>)> {
    let bytes = word.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == b'{' {
            let open = i;
            let mut depth = 0usize;
            let mut comma_positions = Vec::new();
            let mut j = open;
            while j < bytes.len() {
                if bytes[j] == b'\\' {
                    j += 2;
                    continue;
                }
                if bytes[j] == b'{' {
                    depth += 1;
                } else if bytes[j] == b'}' {
                    depth -= 1;
                    if depth == 0 {
                        let inner = &word[open + 1..j];
                        if !comma_positions.is_empty() {
                            let mut items = Vec::with_capacity(comma_positions.len() + 1);
                            let mut start = open + 1;
                            for pos in comma_positions {
                                items.push(word[start..pos].to_string());
                                start = pos + 1;
                            }
                            items.push(word[start..j].to_string());
                            return Some((open, j, items));
                        }
                        if let Some(seq) = parse_brace_sequence(inner) {
                            return Some((open, j, seq));
                        }
                        // Single-element `{foo}` without comma or `..` is literal in bash.
                        break;
                    }
                } else if bytes[j] == b',' && depth == 1 {
                    comma_positions.push(j);
                }
                j += 1;
            }
        }
        i += 1;
    }
    None
}

fn parse_brace_sequence(inner: &str) -> Option<Vec<String>> {
    let (lhs, rhs) = inner.split_once("..")?;
    if rhs.contains("..") {
        return None;
    }
    if let (Ok(a), Ok(b)) = (lhs.parse::<i32>(), rhs.parse::<i32>()) {
        let count = a.abs_diff(b) as usize + 1;
        if count > BRACE_EXPAND_LIMIT {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        if a <= b {
            for n in a..=b {
                out.push(n.to_string());
            }
        } else {
            for n in (b..=a).rev() {
                out.push(n.to_string());
            }
        }
        return Some(out);
    }
    if lhs.len() == 1 && rhs.len() == 1 {
        let a = lhs.as_bytes()[0];
        let b = rhs.as_bytes()[0];
        if a.is_ascii_alphabetic() && b.is_ascii_alphabetic() {
            let mut out = Vec::new();
            if a <= b {
                for c in a..=b {
                    out.push((c as char).to_string());
                }
            } else {
                for c in (b..=a).rev() {
                    out.push((c as char).to_string());
                }
            }
            return Some(out);
        }
    }
    None
}

fn wildcard_braces(word: &str) -> String {
    let mut depth = 0usize;
    let mut out = String::with_capacity(word.len());
    for ch in word.chars() {
        if ch == '{' {
            if depth == 0 {
                out.push('*');
            }
            depth += 1;
        } else if ch == '}' && depth > 0 {
            depth -= 1;
        } else if depth == 0 {
            out.push(ch);
        }
    }
    out
}
