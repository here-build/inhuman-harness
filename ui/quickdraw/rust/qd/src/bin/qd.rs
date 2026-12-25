//! Terminal owner powered by `crossterm`, `ratatui::Terminal<CrosstermBackend>`, and `arboard`.
//!
//! `stdin` and `stdout` carry length-prefixed JSON frames to the TypeScript host.
//! The terminal screen and raw input come from `/dev/tty` via `crossterm` (`use-dev-tty`).
//! Signal handlers keep an async-signal-safe restore slot so `SIGTERM`/`SIGINT`/`SIGHUP`
//! leave focus reporting, mouse modes, and alternate screen cleanly disabled.

use std::cell::UnsafeCell;
use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Read, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, RawFd};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crossterm::event::{self, Event, KeyCode, KeyModifiers, MouseEventKind};
use crossterm::queue;
use crossterm::terminal::{
    enable_raw_mode, size as tty_size, BeginSynchronizedUpdate, EndSynchronizedUpdate,
};
use ratatui::backend::CrosstermBackend;
use ratatui::layout::Rect;
use ratatui::Terminal;
use serde::Serialize;

use qd::capabilities::{
    settle_probe, CapabilityEnv, ColorDepth, DetectResult, ProbeOutcome, SettleInput, ENTER_BYTES,
    EXIT_BYTES, PROBE_BATCH, THEME_REPORT_DISABLE,
};
use qd::input::{
    is_ctrl_c, key_event_to_wire, layout_table_enabled, normalize_cyrillic_chord, normalize_paste,
    InputEventsFrame, WireKeyEvent,
};
use qd::paint_replica::{PaintReplica, ReplicaNote};
use qd::stderr_hold::StderrHold;
use qd::syntax;

const FRAME_CAP: u32 = 32 * 1024 * 1024;
const PROBE_TIMEOUT_MS: u64 = 45;

struct PublishedRestore {
    claimed: AtomicBool,
    fd: AtomicI32,
    original: UnsafeCell<MaybeUninit<libc::termios>>,
}

// SAFETY: `original` is initialized on the main thread before `fd` is Release-stored
// and signal handlers are installed. `claim_published` reads `original` only on the
// single winner of `claimed.swap(true, AcqRel)` after Acquire-loading `fd`.
unsafe impl Sync for PublishedRestore {}

static RESTORE: PublishedRestore = PublishedRestore {
    claimed: AtomicBool::new(false),
    fd: AtomicI32::new(-1),
    original: UnsafeCell::new(MaybeUninit::uninit()),
};

static ARMED: AtomicBool = AtomicBool::new(false);

enum Claim {
    Wrote,
    Already,
    Unarmed,
}

fn signal_handler(handler: extern "C" fn(i32)) -> usize {
    handler as *const () as usize
}

extern "C" fn on_signal(signal: i32) {
    if matches!(claim_published(), Claim::Wrote) {
        // SAFETY: async-signal-safe cleanup completed; exit with conventional 128 + signal.
        unsafe { libc::_exit(128 + signal) }
    }
}

fn claim_published() -> Claim {
    let fd = RESTORE.fd.load(Ordering::Acquire);
    if fd < 0 {
        return Claim::Unarmed;
    }
    if RESTORE.claimed.swap(true, Ordering::AcqRel) {
        return Claim::Already;
    }
    // SAFETY: `claimed` swap won exclusive read access after `arm` initialized `original`.
    let original = unsafe { (*RESTORE.original.get()).assume_init_ref() };
    apply_reset(fd, original);
    Claim::Wrote
}

fn apply_reset(fd: i32, original: &libc::termios) {
    clear_nonblock(fd);
    write_all_raw(fd, THEME_REPORT_DISABLE.as_bytes());
    write_all_raw(fd, EXIT_BYTES.as_bytes());
    tcsetattr_retry(fd, original);
}

fn set_nonblock_raw(fd: RawFd, nonblock: bool) {
    // SAFETY: `fd` is an open file descriptor owned by this process.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return;
    }
    let next = if nonblock {
        flags | libc::O_NONBLOCK
    } else {
        flags & !libc::O_NONBLOCK
    };
    let _ = unsafe { libc::fcntl(fd, libc::F_SETFL, next) };
}

fn clear_nonblock(fd: RawFd) {
    set_nonblock_raw(fd, false);
}

fn write_all_raw(fd: i32, mut bytes: &[u8]) {
    while !bytes.is_empty() {
        // SAFETY: `fd` is the opened tty and `bytes` is valid memory.
        let n = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        let Ok(n) = usize::try_from(n) else {
            if last_errno() == libc::EINTR {
                continue;
            }
            break;
        };
        if n == 0 || n > bytes.len() {
            break;
        }
        bytes = &bytes[n..];
    }
}

fn tcsetattr_retry(fd: i32, original: &libc::termios) {
    for _ in 0..8 {
        // SAFETY: `original` was populated via `tcgetattr` on `fd`.
        let rc = unsafe { libc::tcsetattr(fd, libc::TCSANOW, original) };
        if rc == 0 || last_errno() != libc::EINTR {
            break;
        }
    }
}

fn last_errno() -> i32 {
    #[cfg(target_os = "macos")]
    unsafe {
        *libc::__error()
    }
    #[cfg(target_os = "linux")]
    unsafe {
        *libc::__errno_location()
    }
}

fn install_handler(signal: i32, handler: usize) -> io::Result<()> {
    // SAFETY: `sigaction` struct initialized with `sigfillset` before registration.
    let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
    action.sa_sigaction = handler;
    action.sa_flags = 0;
    if unsafe { libc::sigfillset(std::ptr::addr_of_mut!(action.sa_mask)) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::sigaction(signal, &action, std::ptr::null_mut()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn read_termios(fd: RawFd) -> io::Result<libc::termios> {
    // SAFETY: zeroed buffer filled by `tcgetattr` before return.
    let mut original = unsafe { std::mem::zeroed::<libc::termios>() };
    let rc = unsafe { libc::tcgetattr(fd, &mut original) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(original)
}

struct TerminalSession {
    tty: File,
    original: libc::termios,
    stderr_hold: StderrHold,
    restored: bool,
}

impl TerminalSession {
    fn open() -> io::Result<Self> {
        if ARMED.swap(true, Ordering::AcqRel) {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "terminal session already open",
            ));
        }
        let tty = OpenOptions::new().read(true).write(true).open("/dev/tty")?;
        let original = match read_termios(tty.as_raw_fd()) {
            Ok(t) => t,
            Err(err) => {
                ARMED.store(false, Ordering::Release);
                return Err(err);
            }
        };
        let mut stderr_hold = match StderrHold::install() {
            Ok(hold) => hold,
            Err(err) => {
                ARMED.store(false, Ordering::Release);
                return Err(err);
            }
        };
        if let Err(err) = enable_raw_mode() {
            ARMED.store(false, Ordering::Release);
            let _ = stderr_hold.release();
            return Err(err);
        }

        // SAFETY: signal handlers are not installed yet; published before `Release` store of `fd`.
        unsafe {
            (*RESTORE.original.get()).write(original);
        }
        RESTORE.fd.store(tty.as_raw_fd(), Ordering::Release);

        let installed = install_handler(libc::SIGTERM, signal_handler(on_signal))
            .and_then(|_| install_handler(libc::SIGINT, signal_handler(on_signal)))
            .and_then(|_| install_handler(libc::SIGHUP, signal_handler(on_signal)))
            .and_then(|_| install_handler(libc::SIGPIPE, libc::SIG_IGN));

        let session = Self {
            tty,
            original,
            stderr_hold,
            restored: false,
        };
        if let Err(err) = installed {
            return Err(err);
        }
        Ok(session)
    }

    fn finish(&mut self) {
        if self.restored {
            return;
        }
        self.restored = true;
        if matches!(claim_published(), Claim::Unarmed) {
            apply_reset(self.tty.as_raw_fd(), &self.original);
        }
    }

    fn set_title(&mut self, title: &str) -> io::Result<()> {
        let mut payload = String::from("\u{1b}]0;");
        for ch in title.chars() {
            if !ch.is_control() {
                payload.push(ch);
            }
        }
        payload.push('\u{7}');
        self.tty.write_all(payload.as_bytes())?;
        self.tty.flush()
    }
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        self.finish();
        let _ = self.stderr_hold.release();
    }
}

fn read_env_caps() -> CapabilityEnv {
    CapabilityEnv {
        no_color: std::env::var("NO_COLOR").ok(),
        colorterm: std::env::var("COLORTERM").ok(),
        term: std::env::var("TERM").ok(),
        term_program: std::env::var("TERM_PROGRAM").ok(),
        wt_session: std::env::var("WT_SESSION").ok(),
    }
}

fn run_startup_probe(tty: &mut File, env: &CapabilityEnv) -> DetectResult {
    let write_failed = tty
        .write_all(PROBE_BATCH.as_bytes())
        .and_then(|_| tty.flush())
        .is_err();
    if write_failed {
        return match settle_probe(SettleInput {
            tty: true,
            batch: true,
            env,
            received: "",
            timeout_ms: 0,
            elapsed_ms: 0,
            write_failed: true,
        }) {
            ProbeOutcome::Ready(r) => r,
            ProbeOutcome::Pending => DetectResult {
                caps: qd::capabilities::terminal_caps(true, env),
                leftover: String::new(),
            },
        };
    }

    let fd = tty.as_raw_fd();
    set_nonblock_raw(fd, true);
    let started = Instant::now();
    let mut buf = Vec::new();
    let mut chunk = [0u8; 512];

    let result = loop {
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let remain = PROBE_TIMEOUT_MS.saturating_sub(elapsed_ms).min(15) as i32;
        if remain > 0 {
            let mut pfd = [libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            }];
            // SAFETY: polling owned `fd` with valid slice of length 1.
            let _ = unsafe { libc::poll(pfd.as_mut_ptr(), 1, remain) };
        }
        loop {
            // SAFETY: reading from owned nonblocking `fd`.
            let n = unsafe { libc::read(fd, chunk.as_mut_ptr().cast(), chunk.len()) };
            if n <= 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n as usize]);
        }
        let received = String::from_utf8_lossy(&buf);
        let now_elapsed = started.elapsed().as_millis() as u64;
        match settle_probe(SettleInput {
            tty: true,
            batch: true,
            env,
            received: &received,
            timeout_ms: PROBE_TIMEOUT_MS,
            elapsed_ms: now_elapsed,
            write_failed: false,
        }) {
            ProbeOutcome::Ready(r) => break r,
            ProbeOutcome::Pending if now_elapsed >= PROBE_TIMEOUT_MS => {
                match settle_probe(SettleInput {
                    tty: true,
                    batch: true,
                    env,
                    received: &received,
                    timeout_ms: PROBE_TIMEOUT_MS,
                    elapsed_ms: PROBE_TIMEOUT_MS,
                    write_failed: false,
                }) {
                    ProbeOutcome::Ready(r) => break r,
                    ProbeOutcome::Pending => {
                        break DetectResult {
                            caps: qd::capabilities::terminal_caps(true, env),
                            leftover: received.into_owned(),
                        };
                    }
                }
            }
            ProbeOutcome::Pending => {}
        }
    };

    clear_nonblock(fd);
    result
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(error) => {
            let _ = writeln!(io::stderr(), "qd: {error}");
            ExitCode::from(1)
        }
    }
}

fn read_system_clipboard() -> Option<String> {
    let mut clipboard = arboard::Clipboard::new().ok()?;
    clipboard.get_text().ok()
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[derive(Serialize)]
struct DeltaFrame {
    kind: &'static str,
    delta: i8,
}

enum Msg {
    Down(Vec<u8>),
    StdinEof,
    FrameError,
    Tty(Event),
}

enum DownResult {
    Shutdown,
    Paint,
    Phase,
    Ignore,
}

fn write_frame(out: &mut impl Write, payload: &[u8]) -> io::Result<()> {
    let len = u32::try_from(payload.len()).unwrap_or(FRAME_CAP);
    out.write_all(&len.to_le_bytes())?;
    out.write_all(payload)?;
    out.flush()
}

fn spawn_stdin_reader(tx: mpsc::Sender<Msg>) {
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut head = [0u8; 4];
        loop {
            match stdin.read_exact(&mut head) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => {
                    let _ = tx.send(Msg::StdinEof);
                    break;
                }
                Err(_) => {
                    let _ = tx.send(Msg::FrameError);
                    break;
                }
            }
            let len = u32::from_le_bytes(head);
            if len > FRAME_CAP {
                let _ = tx.send(Msg::FrameError);
                break;
            }
            let mut body = vec![0u8; len as usize];
            if stdin.read_exact(&mut body).is_err() {
                let _ = tx.send(Msg::FrameError);
                break;
            }
            if tx.send(Msg::Down(body)).is_err() {
                break;
            }
        }
    });
}

fn spawn_tty_reader(tx: mpsc::Sender<Msg>) {
    std::thread::spawn(move || {
        while let Ok(ev) = event::read() {
            if tx.send(Msg::Tty(ev)).is_err() {
                break;
            }
        }
    });
}

fn handle_down(frame: &[u8], replica: &mut PaintReplica, terminal: &mut TerminalSession) -> io::Result<DownResult> {
    let text = std::str::from_utf8(frame)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let Ok(val) = serde_json::from_str::<serde_json::Value>(text) else {
        return Ok(DownResult::Ignore);
    };
    match val.get("kind").and_then(|v| v.as_str()) {
        Some("shutdown") => return Ok(DownResult::Shutdown),
        Some("title") => {
            if let Some(title) = val.get("text").and_then(|v| v.as_str()) {
                terminal.set_title(title)?;
            }
            return Ok(DownResult::Ignore);
        }
        Some("phase") => {
            if let Some(phase) = val.get("text").and_then(|v| v.as_str()) {
                replica.set_phase(phase);
                return Ok(DownResult::Phase);
            }
            return Ok(DownResult::Ignore);
        }
        Some("paint_init") | Some("paint_patch") => {
            replica.set_phase("");
        }
        _ => return Ok(DownResult::Ignore),
    }
    let init = val.get("kind").and_then(|v| v.as_str()) == Some("paint_init");
    if replica.apply(frame).is_err() {
        let reason = serde_json::to_string("paint apply failed")
            .unwrap_or_else(|_| "\"paint apply failed\"".to_string());
        write_frame(
            &mut io::stdout(),
            format!(r#"{{"kind":"failed","reason":{reason}}}"#).as_bytes(),
        )?;
        return Ok(DownResult::Shutdown);
    }
    replica.note_replica(if init {
        ReplicaNote::Init
    } else {
        ReplicaNote::Patch
    });
    Ok(DownResult::Paint)
}

fn run() -> io::Result<ExitCode> {
    let mut session = TerminalSession::open()?;
    session.tty.write_all(ENTER_BYTES.as_bytes())?;
    session.tty.flush()?;

    let env_caps = read_env_caps();
    let probe = run_startup_probe(&mut session.tty, &env_caps);

    let (mut cols, mut rows) = tty_size().unwrap_or((80, 24));
    cols = cols.max(1);
    rows = rows.max(1);

    let tty_writer = session.tty.try_clone()?;
    let mut ratatui_terminal = Terminal::new(CrosstermBackend::new(BufWriter::new(tty_writer)))?;
    ratatui_terminal.resize(Rect::new(0, 0, cols, rows))?;

    let layout_enabled = layout_table_enabled();
    let mut replica = PaintReplica::new();
    let color_depth: ColorDepth = probe.caps.color_depth;
    replica.set_color_depth(color_depth);
    if let Some(rgb) = probe.caps.ground_rgb {
        replica.set_ground_rgb(qd::theme::Rgb {
            r: rgb.r,
            g: rgb.g,
            b: rgb.b,
        });
    }
    let sync_2026 = probe.caps.sync_2026.unwrap_or(true);

    let mut queued_events: Vec<WireKeyEvent> = Vec::new();
    for ch in probe.leftover.chars() {
        if !ch.is_control() {
            queued_events.push(WireKeyEvent::bare(ch.to_string()));
        }
    }

    let (tx, rx) = mpsc::channel();
    spawn_stdin_reader(tx.clone());
    spawn_tty_reader(tx);

    let mut up = io::stdout();
    let mut saw_paint = false;
    let mut grammars = false;
    let mut paint_dirty = false;
    let mut quit_armed = false;

    loop {
        let msg = match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(m) => Some(m),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(ExitCode::SUCCESS),
        };
        session.stderr_hold.drain()?;

        let mut batch_msgs = Vec::new();
        if let Some(first) = msg {
            batch_msgs.push(first);
            while let Ok(next) = rx.try_recv() {
                batch_msgs.push(next);
            }
        }

        let mut quit_now = false;
        for m in batch_msgs {
            match m {
                Msg::FrameError => {
                    session.finish();
                    return Ok(ExitCode::from(1));
                }
                Msg::StdinEof => {
                    session.finish();
                    return Ok(ExitCode::SUCCESS);
                }
                Msg::Down(frame) => match handle_down(&frame, &mut replica, &mut session)? {
                    DownResult::Shutdown => {
                        session.finish();
                        return Ok(ExitCode::SUCCESS);
                    }
                    DownResult::Paint => {
                        saw_paint = true;
                        paint_dirty = true;
                    }
                    DownResult::Phase => {
                        paint_dirty = true;
                    }
                    DownResult::Ignore => {}
                },
                Msg::Tty(ev) => match ev {
                    Event::Resize(nc, nr) => {
                        let nc = nc.max(1);
                        let nr = nr.max(1);
                        if nc != cols || nr != rows {
                            cols = nc;
                            rows = nr;
                            ratatui_terminal.resize(Rect::new(0, 0, cols, rows))?;
                            paint_dirty = true;
                            if saw_paint {
                                let msg = format!(r#"{{"kind":"resize","cols":{cols},"rows":{rows}}}"#);
                                write_frame(&mut up, msg.as_bytes())?;
                            }
                        }
                    }
                    Event::FocusGained => {
                        paint_dirty = true;
                        queued_events.push(WireKeyEvent::bare("FocusIn"));
                    }
                    Event::FocusLost => {
                        queued_events.push(WireKeyEvent::bare("FocusOut"));
                    }
                    Event::Paste(text) => {
                        let norm = normalize_paste(&text);
                        if !norm.is_empty() {
                            if let Ok(encoded) = serde_json::to_string(&norm) {
                                queued_events.push(WireKeyEvent::bare(format!("Paste:{encoded}")));
                            }
                        }
                    }
                    Event::Mouse(me) => match me.kind {
                        MouseEventKind::ScrollUp => {
                            if replica.agents_open() {
                                let payload = serde_json::to_string(&DeltaFrame {
                                    kind: "agents_scroll",
                                    delta: -1,
                                })
                                .expect("DeltaFrame serializes");
                                write_frame(&mut up, payload.as_bytes())?;
                            } else if replica.composer_scrollable() {
                                let payload = serde_json::to_string(&DeltaFrame {
                                    kind: "picker_scroll",
                                    delta: -1,
                                })
                                .expect("DeltaFrame serializes");
                                write_frame(&mut up, payload.as_bytes())?;
                            } else {
                                replica.scroll_tape_up(3);
                                paint_dirty = true;
                            }
                        }
                        MouseEventKind::ScrollDown => {
                            if replica.agents_open() {
                                let payload = serde_json::to_string(&DeltaFrame {
                                    kind: "agents_scroll",
                                    delta: 1,
                                })
                                .expect("DeltaFrame serializes");
                                write_frame(&mut up, payload.as_bytes())?;
                            } else if replica.composer_scrollable() {
                                let payload = serde_json::to_string(&DeltaFrame {
                                    kind: "picker_scroll",
                                    delta: 1,
                                })
                                .expect("DeltaFrame serializes");
                                write_frame(&mut up, payload.as_bytes())?;
                            } else {
                                replica.scroll_tape_down(3);
                                paint_dirty = true;
                            }
                        }
                        _ => {}
                    },
                    Event::Key(ke) => {
                        if matches!(ke.kind, crossterm::event::KeyEventKind::Release) {
                            continue;
                        }
                        let norm = normalize_cyrillic_chord(ke, layout_enabled);
                        if is_ctrl_c(&norm) {
                            if quit_armed {
                                quit_now = true;
                            } else {
                                quit_armed = true;
                            }
                            continue;
                        }
                        quit_armed = false;
                        if !replica.has_modal_or_picker() {
                            let no_ctrl_alt = !ke
                                .modifiers
                                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
                            match ke.code {
                                KeyCode::PageUp if no_ctrl_alt => {
                                    replica.scroll_tape_up((rows as usize / 2).max(1));
                                    paint_dirty = true;
                                    continue;
                                }
                                KeyCode::PageDown if no_ctrl_alt => {
                                    replica.scroll_tape_down((rows as usize / 2).max(1));
                                    paint_dirty = true;
                                    continue;
                                }
                                KeyCode::Home
                                    if no_ctrl_alt && ke.modifiers.contains(KeyModifiers::SHIFT) =>
                                {
                                    replica.scroll_tape_to_top();
                                    paint_dirty = true;
                                    continue;
                                }
                                KeyCode::End
                                    if no_ctrl_alt && ke.modifiers.contains(KeyModifiers::SHIFT) =>
                                {
                                    replica.reset_tape_scroll();
                                    paint_dirty = true;
                                    continue;
                                }
                                _ => {}
                            }
                        }
                        if let Some(wire) =
                            key_event_to_wire(ke, layout_enabled, read_system_clipboard)
                        {
                            queued_events.push(wire);
                        }
                    }
                },
            }
        }

        if quit_now {
            write_frame(&mut up, br#"{"kind":"quit"}"#)?;
            session.finish();
            return Ok(ExitCode::SUCCESS);
        }

        if saw_paint && !queued_events.is_empty() {
            let batch = std::mem::take(&mut queued_events);
            let payload = serde_json::to_string(&InputEventsFrame {
                kind: "input_events",
                events: &batch,
            })
            .expect("InputEventsFrame serializes");
            write_frame(&mut up, payload.as_bytes())?;
        }

        if saw_paint && paint_dirty {
            let now = unix_now_ms() as f64;
            if sync_2026 {
                let _ = queue!(ratatui_terminal.backend_mut(), BeginSynchronizedUpdate);
            }
            ratatui_terminal.draw(|frame| {
                replica.render_ratatui(frame.area(), frame.buffer_mut(), now);
                PaintReplica::fix_two_column_mates(frame.buffer_mut());
            })?;
            if sync_2026 {
                let _ = queue!(ratatui_terminal.backend_mut(), EndSynchronizedUpdate);
                ratatui_terminal.backend_mut().flush()?;
            }
            paint_dirty = false;
        }

        if saw_paint && !grammars {
            grammars = true;
            if syntax::warm() {
                replica.note_syntax_warm();
                paint_dirty = true;
            }
        }
    }
}
