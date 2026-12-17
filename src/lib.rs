//! Rust abstraction layer for Runtime Visualizer.
//!
//! Provides two interfaces with zero external dependencies:
//! - In-process tracing ([`Span`], [`enter`], [`enter_method`], [`trace_fn!`], [`trace_method!`])
//!   that writes Runtime Visualizer JSON Lines events to `RV_FILE`, `RV_FD`, or a chosen file.
//! - A [`Visualizer`] process builder for launching the `visualizer` CLI from Rust.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::env;
use std::fmt::Debug;
use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::io::FromRawFd;

pub use runtime_visualizer_macros::trace;

/// Classification of a traced call, matching the Runtime Visualizer UI badges.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallKind {
    Function,
    Method,
    Class,
    Module,
}

impl CallKind {
    pub fn as_str(self) -> &'static str {
        match self {
            CallKind::Function => "function",
            CallKind::Method => "method",
            CallKind::Class => "class",
            CallKind::Module => "module",
        }
    }
}

struct SinkState {
    writer: Option<BufWriter<File>>,
    start: Instant,
    last_flush: Instant,
    buffered: usize,
    buf: Vec<u8>,
    max_depth: usize,
    excludes: Vec<String>,
}

impl SinkState {
    fn new(file: Option<File>) -> Self {
        let now = Instant::now();
        let max_depth = env::var("RV_MAX_DEPTH")
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        let excludes = env::var("RV_EXCLUDE")
            .ok()
            .map(|s| {
                s.lines()
                    .filter(|l| !l.is_empty())
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        Self {
            writer: file.map(|f| BufWriter::with_capacity(65536, f)),
            start: now,
            last_flush: now,
            buffered: 0,
            buf: Vec::with_capacity(512),
            max_depth,
            excludes,
        }
    }

    fn is_excluded(&self, name: &str, file: &str) -> bool {
        self.excludes
            .iter()
            .any(|p| name.contains(p.as_str()) || file.contains(p.as_str()))
    }

    fn set_file(&mut self, file: File) {
        if let Some(mut old) = self.writer.take() {
            let _ = old.flush();
        }
        self.writer = Some(BufWriter::with_capacity(65536, file));
        self.buffered = 0;
        self.last_flush = Instant::now();
    }

    fn flush(&mut self) {
        if let Some(w) = self.writer.as_mut() {
            let _ = w.flush();
            self.buffered = 0;
            self.last_flush = Instant::now();
        }
    }

    fn write_line(&mut self, urgent: bool) {
        if let Some(w) = self.writer.as_mut() {
            if w.write_all(&self.buf).is_ok() {
                self.buffered += self.buf.len();
                if urgent
                    || self.buffered >= 32768
                    || self.last_flush.elapsed() >= Duration::from_millis(5)
                {
                    let _ = w.flush();
                    self.buffered = 0;
                    self.last_flush = Instant::now();
                }
            }
        }
    }
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static SINK: OnceLock<Mutex<SinkState>> = OnceLock::new();

thread_local! {
    static CALL_STACK: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };
}

fn open_env_sink() -> Option<File> {
    if let Ok(path) = env::var("RV_FILE") {
        if !path.is_empty() {
            env::remove_var("RV_FILE");
            return OpenOptions::new().create(true).append(true).open(path).ok();
        }
    }
    #[cfg(unix)]
    if let Ok(raw) = env::var("RV_FD") {
        if let Ok(fd) = raw.parse::<i32>() {
            env::remove_var("RV_FD");
            // SAFETY: RV_FD is an inherited writable pipe fd passed by the visualizer parent.
            return Some(unsafe { File::from_raw_fd(fd) });
        }
    }
    None
}

fn sink() -> &'static Mutex<SinkState> {
    SINK.get_or_init(|| Mutex::new(SinkState::new(open_env_sink())))
}

/// Directs trace events to a JSON Lines file at `path`.
pub fn init_file(path: impl AsRef<Path>) -> io::Result<()> {
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(path)?;
    let mut state = sink().lock().unwrap_or_else(|e| e.into_inner());
    state.set_file(file);
    Ok(())
}

/// Flushes any buffered trace events to the active output.
pub fn flush() {
    if let Some(m) = SINK.get() {
        let mut state = m.lock().unwrap_or_else(|e| e.into_inner());
        state.flush();
    }
}

/// Formats a value for trace previews, bounded to 180 characters.
pub fn preview<T: Debug>(value: &T) -> String {
    let s = format!("{value:?}");
    if s.chars().count() > 180 {
        let mut out: String = s.chars().take(179).collect();
        out.push('…');
        out
    } else {
        s
    }
}

fn append_json_str(dst: &mut Vec<u8>, s: &str) {
    dst.push(b'"');
    for &b in s.as_bytes() {
        match b {
            b'"' => dst.extend_from_slice(b"\\\""),
            b'\\' => dst.extend_from_slice(b"\\\\"),
            b'\n' => dst.extend_from_slice(b"\\n"),
            b'\r' => dst.extend_from_slice(b"\\r"),
            b'\t' => dst.extend_from_slice(b"\\t"),
            0x00..=0x1f => {
                const HEX: &[u8; 16] = b"0123456789abcdef";
                dst.extend_from_slice(&[b'\\', b'u', b'0', b'0', HEX[(b >> 4) as usize], HEX[(b & 0xf) as usize]]);
            }
            _ => dst.push(b),
        }
    }
    dst.push(b'"');
}

/// RAII trace guard representing an active call.
///
/// Dropping the guard emits the exit event. If the thread is unwinding from a panic,
/// the exit event is automatically marked with `"error": true`.
pub struct Span {
    id: u64,
    before: BTreeMap<String, String>,
    after: BTreeMap<String, String>,
    result: Option<String>,
    error: bool,
    finished: bool,
    skipped: bool,
}

impl Span {
    /// Starts a new traced call and emits its entry event.
    pub fn enter(
        name: &str,
        kind: CallKind,
        file: &str,
        line: u32,
        args: BTreeMap<String, String>,
    ) -> Self {
        let norm_file = file.replace('\\', "/");
        let cur_depth = CALL_STACK.with(|s| s.borrow().len());
        {
            let state = sink().lock().unwrap_or_else(|e| e.into_inner());
            if (state.max_depth > 0 && cur_depth + 1 > state.max_depth)
                || (!state.excludes.is_empty() && state.is_excluded(name, &norm_file))
            {
                return Self {
                    id: 0,
                    before: BTreeMap::new(),
                    after: BTreeMap::new(),
                    result: None,
                    error: false,
                    finished: true,
                    skipped: true,
                };
            }
        }

        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let parent = CALL_STACK.with(|stack| {
            let mut s = stack.borrow_mut();
            let p = s.last().copied().unwrap_or(0);
            s.push(id);
            p
        });

        {
            let mut state = sink().lock().unwrap_or_else(|e| e.into_inner());
            let t = state.start.elapsed().as_micros();
            state.buf.clear();
            let buf = &mut state.buf;
            let _ = write!(buf, "{{\"id\":{id},\"parent\":{parent},\"name\":");
            append_json_str(buf, name);
            buf.extend_from_slice(b",\"kind\":");
            append_json_str(buf, kind.as_str());
            buf.extend_from_slice(b",\"file\":");
            append_json_str(buf, &norm_file);
            let _ = write!(buf, ",\"line\":{line},\"args\":{{");
            for (i, (k, v)) in args.iter().enumerate() {
                if i > 0 {
                    buf.push(b',');
                }
                append_json_str(buf, k);
                buf.push(b':');
                append_json_str(buf, v);
            }
            let _ = write!(buf, "}},\"t\":{t}}}\n");
            state.write_line(id <= 16);
        }

        Self {
            id,
            before: args,
            after: BTreeMap::new(),
            result: None,
            error: false,
            finished: false,
            skipped: false,
        }
    }

    /// Records the post-call value of a tracked field so state diffs are emitted on exit.
    pub fn record_after(&mut self, field: impl Into<String>, value: String) {
        if !self.skipped {
            self.after.insert(field.into(), value);
        }
    }

    /// Sets the return value preview for this call.
    pub fn set_result<T: Debug>(&mut self, value: &T) {
        if !self.skipped {
            self.result = Some(preview(value));
        }
    }

    /// Marks this call as having failed with an error message.
    pub fn set_error(&mut self, message: impl Into<String>) {
        if !self.skipped {
            self.error = true;
            self.result = Some(message.into());
        }
    }

    fn emit_exit(&mut self) {
        if self.finished {
            return;
        }
        self.finished = true;

        let depth_after = CALL_STACK.with(|stack| {
            let mut s = stack.borrow_mut();
            if let Some(pos) = s.iter().rposition(|&x| x == self.id) {
                s.remove(pos);
            }
            s.len()
        });

        let panicking = std::thread::panicking();
        let error = self.error || panicking;
        let result = if panicking && self.result.is_none() {
            "panic".to_string()
        } else {
            self.result.take().unwrap_or_else(|| "()".to_string())
        };

        let mut state = sink().lock().unwrap_or_else(|e| e.into_inner());
        let t = state.start.elapsed().as_micros();
        state.buf.clear();
        let buf = &mut state.buf;
        let _ = write!(buf, "{{\"id\":{},\"changes\":{{", self.id);
        let mut first = true;
        for (k, after_val) in &self.after {
            let before_val = self.before.get(k);
            if before_val != Some(after_val) {
                if !first {
                    buf.push(b',');
                }
                first = false;
                append_json_str(buf, k);
                buf.push(b':');
                buf.push(b'[');
                match before_val {
                    Some(bv) => append_json_str(buf, bv),
                    None => buf.extend_from_slice(b"null"),
                }
                buf.push(b',');
                append_json_str(buf, after_val);
                buf.push(b']');
            }
        }
        buf.extend_from_slice(b"},\"result\":");
        append_json_str(buf, &result);
        let err_str = if error { "true" } else { "false" };
        let _ = write!(buf, ",\"error\":{err_str},\"t\":{t}}}\n");
        state.write_line(self.id <= 16 || depth_after == 0 || error);
    }
}

impl Drop for Span {
    fn drop(&mut self) {
        self.emit_exit();
    }
}

/// Convenience helper to start a function span with no arguments.
pub fn enter(name: &str, file: &str, line: u32) -> Span {
    Span::enter(name, CallKind::Function, file, line, BTreeMap::new())
}

/// Convenience helper to start a method span (`Type::method`) with no arguments.
pub fn enter_method(type_name: &str, method_name: &str, file: &str, line: u32) -> Span {
    let full = format!("{type_name}::{method_name}");
    Span::enter(&full, CallKind::Method, file, line, BTreeMap::new())
}

/// Traces a function body with arguments and captures its return value (and panics).
///
/// ```
/// use runtime_visualizer::trace_fn;
/// fn subtotal(price: i32, quantity: i32) -> i32 {
///     trace_fn!("subtotal", (price, quantity), { price * quantity })
/// }
/// assert_eq!(subtotal(12, 2), 24);
/// ```
#[macro_export]
macro_rules! trace_fn {
    ($name:expr, ($($arg:ident),* $(,)?), $body:block) => {{
        let mut __rv_args = ::std::collections::BTreeMap::new();
        $(
            __rv_args.insert(::std::stringify!($arg).to_string(), $crate::preview(&$arg));
        )*
        let mut __rv_span = $crate::Span::enter(
            $name,
            $crate::CallKind::Function,
            ::std::file!(),
            ::std::line!(),
            __rv_args,
        );
        let __rv_ret = (|| $body)();
        __rv_span.set_result(&__rv_ret);
        __rv_ret
    }};
    ($name:expr, $body:block) => {
        $crate::trace_fn!($name, (), $body)
    };
}

/// Traces a method body (`Type::method`), tracking `self.<field>` before/after changes.
///
/// ```
/// use runtime_visualizer::trace_method;
/// struct Cart { total: i32 }
/// impl Cart {
///     fn add(&mut self, price: i32) -> i32 {
///         trace_method!("Cart", "add", self, [total], (price), {
///             self.total += price;
///             self.total
///         })
///     }
/// }
/// let mut c = Cart { total: 0 };
/// assert_eq!(c.add(10), 10);
/// ```
#[macro_export]
macro_rules! trace_method {
    ($ty:expr, $method:expr, $self:ident, [$($field:ident),* $(,)?], ($($arg:ident),* $(,)?), $body:block) => {{
        let mut __rv_args = ::std::collections::BTreeMap::new();
        $(
            __rv_args.insert(::std::stringify!($arg).to_string(), $crate::preview(&$arg));
        )*
        $(
            __rv_args.insert(
                ::std::concat!("self.", ::std::stringify!($field)).to_string(),
                $crate::preview(&$self.$field),
            );
        )*
        let __rv_name = ::std::format!("{}::{}", $ty, $method);
        let mut __rv_span = $crate::Span::enter(
            &__rv_name,
            $crate::CallKind::Method,
            ::std::file!(),
            ::std::line!(),
            __rv_args,
        );
        let __rv_ret = { $body };
        $(
            __rv_span.record_after(
                ::std::concat!("self.", ::std::stringify!($field)),
                $crate::preview(&$self.$field),
            );
        )*
        __rv_span.set_result(&__rv_ret);
        __rv_ret
    }};
}

/// Builder for launching the `visualizer` CLI from Rust code.
#[derive(Debug, Clone)]
pub struct Visualizer {
    program: PathBuf,
    root: Option<PathBuf>,
    record: Option<PathBuf>,
    no_ui: bool,
    exit_on_finish: bool,
    args: Vec<String>,
    bin: Option<PathBuf>,
}

impl Visualizer {
    /// Creates a new launcher targeting `program` (a `.py`, `.js`, `.ts`, `.rs`, `.cpp`, `.go`, or `Cargo.toml` file).
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            root: None,
            record: None,
            no_ui: false,
            exit_on_finish: false,
            args: Vec::new(),
            bin: None,
        }
    }

    /// Sets a custom path to the `visualizer` executable.
    pub fn visualizer_bin(mut self, path: impl Into<PathBuf>) -> Self {
        self.bin = Some(path.into());
        self
    }

    /// Sets the `--root` source directory.
    pub fn root(mut self, dir: impl Into<PathBuf>) -> Self {
        self.root = Some(dir.into());
        self
    }

    /// Records the JSON Lines event stream to `path`.
    pub fn record(mut self, path: impl Into<PathBuf>) -> Self {
        self.record = Some(path.into());
        self
    }

    /// Runs without opening the desktop window (`--no-ui`).
    pub fn no_ui(mut self, enabled: bool) -> Self {
        self.no_ui = enabled;
        self
    }

    /// Closes the desktop window when the target exits (`--exit`).
    pub fn exit_on_finish(mut self, enabled: bool) -> Self {
        self.exit_on_finish = enabled;
        self
    }

    /// Appends an argument forwarded to the target program.
    pub fn arg(mut self, arg: impl Into<String>) -> Self {
        self.args.push(arg.into());
        self
    }

    /// Appends multiple arguments forwarded to the target program.
    pub fn args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.args.extend(args.into_iter().map(Into::into));
        self
    }

    /// Runs the visualizer and returns its exit status.
    pub fn run(&self) -> io::Result<ExitStatus> {
        let exe = self.bin.clone().unwrap_or_else(|| {
            if cfg!(windows) {
                PathBuf::from("visualizer.cmd")
            } else {
                PathBuf::from("visualizer")
            }
        });
        let mut cmd = Command::new(exe);
        if self.no_ui {
            cmd.arg("--no-ui");
        }
        if self.exit_on_finish {
            cmd.arg("--exit");
        }
        if let Some(ref root) = self.root {
            cmd.arg("--root").arg(root);
        }
        if let Some(ref record) = self.record {
            cmd.arg("--record").arg(record);
        }
        cmd.arg(&self.program);
        cmd.args(&self.args);
        cmd.status()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::panic;
    use std::thread;

    struct Cart {
        total: i32,
    }

    impl Cart {
        fn add(&mut self, price: i32) -> i32 {
            trace_method!("Cart", "add", self, [total], (price), {
                self.total += subtotal(price, 2);
                self.total
            })
        }
    }

    fn subtotal(price: i32, quantity: i32) -> i32 {
        trace_fn!("subtotal", (price, quantity), { price * quantity })
    }

    #[test]
    fn traces_methods_state_changes_panics_and_threads() {
        let path = env::temp_dir().join(format!("rv-rust-test-{}.jsonl", std::process::id()));
        init_file(&path).unwrap();

        let mut cart = Cart { total: 0 };
        assert_eq!(cart.add(12), 24);
        assert_eq!(cart.add(8), 40);

        let panicked = panic::catch_unwind(|| {
            trace_fn!("will_panic", {
                panic!("boom");
            });
        });
        assert!(panicked.is_err());

        let h1 = thread::spawn(|| trace_fn!("worker", { 1 + 1 }));
        let h2 = thread::spawn(|| trace_fn!("worker", { 2 + 2 }));
        assert_eq!(h1.join().unwrap(), 2);
        assert_eq!(h2.join().unwrap(), 4);

        flush();
        let content = fs::read_to_string(&path).unwrap();
        let _ = fs::remove_file(&path);

        assert!(content.contains("\"name\":\"Cart::add\""));
        assert!(content.contains("\"kind\":\"method\""));
        assert!(content.contains("\"self.total\":[\"0\",\"24\"]"));
        assert!(content.contains("\"self.total\":[\"24\",\"40\"]"));
        assert!(content.contains("\"name\":\"subtotal\""));
        assert!(content.contains("\"result\":\"24\""));
        assert!(content.contains("\"name\":\"will_panic\""));
        assert!(content.contains("\"error\":true"));
        assert!(content.contains("\"result\":\"panic\""));
        assert_eq!(content.matches("\"name\":\"worker\"").count(), 2);
    }
}
