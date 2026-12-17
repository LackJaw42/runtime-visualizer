"""Executed by GDB's embedded Python for unoptimized Rust and C++ programs."""
import gdb
import itertools
import json
import os
import subprocess
import time

trace_file = os.environ.pop('RV_FILE', None)
if trace_file:
    fd = os.open(trace_file, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
else:
    fd = int(os.environ.pop('RV_FD'))
os.set_inheritable(fd, False)
root = os.path.abspath(os.environ.pop('RV_ROOT'))
root_norm = os.path.normcase(root).rstrip(os.sep) + os.sep
rust = os.environ.pop('RV_LANGUAGE') == 'Rust'
max_depth = int(os.environ.pop('RV_MAX_DEPTH', '0') or '0')
excludes = tuple(p for p in os.environ.pop('RV_EXCLUDE', '').splitlines() if p)
ids = itertools.count(1)
stacks = {}
start = time.monotonic_ns()
_encode = json.JSONEncoder(separators=(',', ':')).encode
_out_buf = []
_out_bytes = 0
_last_flush = start


def flush():
    global _out_bytes, _last_flush
    if not _out_buf:
        return
    raw = ''.join(_out_buf).encode('utf8')
    _out_buf.clear()
    _out_bytes = 0
    _last_flush = time.monotonic_ns()
    view = memoryview(raw)
    written = 0
    total = len(raw)
    while written < total:
        written += os.write(fd, view[written:])


def send(event, urgent=False):
    global _out_bytes
    now = time.monotonic_ns()
    event['t'] = (now - start) // 1000
    line = _encode(event) + '\n'
    _out_buf.append(line)
    _out_bytes += len(line)
    if urgent or _out_bytes >= 32768 or (now - _last_flush) >= 5_000_000:
        flush()


def preview(value):
    if value is None:
        return '()' if rust else 'void'
    return value.format_string(raw=True, max_elements=6, max_depth=2)[:180]


def read_fields(watched):
    fields = {}
    for name, address in watched.items():
        try:
            value = address.dereference()
            if value.type.strip_typedefs().code == gdb.TYPE_CODE_STRUCT:
                for field in value.type.fields()[:16]:
                    if field.name and not field.is_base_class:
                        fields[name+'.'+field.name] = preview(value[field.name])
            else:
                fields[name] = preview(value)
        except (gdb.error, RuntimeError, TypeError):
            pass
    return fields


class Return(gdb.FinishBreakpoint):
    def __init__(self, frame, stack, ident, watched, before):
        super().__init__(frame, internal=True)
        self.stack, self.ident = stack, ident
        self.watched, self.before = watched, before
        self.silent = True

    def finish(self, error=False):
        if self.ident not in self.stack:
            return
        self.stack.remove(self.ident)
        after = read_fields(self.watched)
        changes = {k:[v,after[k]] for k,v in self.before.items() if k in after and v!=after[k]}
        try:
            result = 'Unwound' if error else preview(self.return_value)
        except (gdb.error, RuntimeError):
            result = 'unavailable'
        send({'id':self.ident,'result':result,'error':error,'changes':changes}, self.ident <= 16 or error)

    def stop(self):
        self.finish()
        return False

    def out_of_scope(self):
        self.finish(True)


class Entry(gdb.Breakpoint):
    def __init__(self, symbol, file):
        super().__init__(symbol.linkage_name, internal=True)
        self.silent = True
        self.file, self.line = file, symbol.line
        self.label = symbol.name.split('(')[0]
        if rust:
            self.label = self.label.partition('::')[2] or self.label
        self._arg_syms = None

    def stop(self):
        self.enter()
        return False

    def enter(self):
        frame = gdb.newest_frame()
        stack = stacks.setdefault(gdb.selected_thread().global_num, [])
        if max_depth and len(stack) + 1 > max_depth:
            return
        ident = next(ids)
        args, watched = {}, {}
        if self._arg_syms is None:
            block = frame.block()
            while block and not block.function:
                block = block.superblock
            self._arg_syms = [sym for sym in (block or ()) if sym.is_argument][:16]
        for sym in self._arg_syms:
            name = sym.name
            try:
                val = frame.read_var(sym)
                typ = val.type.strip_typedefs()
                if typ.code in (gdb.TYPE_CODE_REF, gdb.TYPE_CODE_RVALUE_REF):
                    val = val.referenced_value().address
                if val.type.code == gdb.TYPE_CODE_PTR:
                    watched[name] = val
                args[name] = preview(val)
            except (gdb.error, RuntimeError, TypeError):
                args[name] = 'unavailable'
        before = read_fields(watched) if watched else {}
        if before:
            args.update(before)
        kind = 'method' if 'self' in args or 'this' in args else 'function'
        send({'id':ident,'parent':stack[-1] if stack else 0,'name':self.label,'kind':kind,
              'file':self.file,'line':self.line or frame.find_sal().line,'args':args}, ident <= 16)
        try:
            Return(frame,stack,ident,watched,before)
            stack.append(ident)
        except (gdb.error, ValueError):
            send({'id':ident,'result':'unavailable','changes':{},'error':False}, ident <= 16)


def install():
    exe = gdb.current_progspace().filename
    symbols = subprocess.check_output(['nm','-n',exe],text=True)
    installed = set()
    for row in symbols.splitlines():
        fields = row.split(None,2)
        if len(fields)!=3 or fields[1] not in ('T','t','W'):
            continue
        address = int(fields[0],16)
        if address in installed:
            continue
        sal = gdb.find_pc_line(address)
        if not sal.symtab:
            continue
        file = sal.symtab.fullname()
        if not os.path.normcase(os.path.abspath(file)).startswith(root_norm):
            continue
        block = gdb.block_for_pc(address)
        if not block or not block.function:
            continue
        name = block.function.name
        if name.startswith(('_GLOBAL__','__static_initialization','std::','core::','alloc::')):
            continue
        rel = os.path.relpath(file, root).replace('\\', '/')
        if excludes and any(p in name or p in rel for p in excludes):
            continue
        try:
            Entry(block.function, rel)
            installed.add(address)
        except gdb.error:
            continue
    if not installed:
        raise RuntimeError('No debuggable functions found in the source directory')


def run():
    for setting in ('pagination off','confirm off','print thread-events off','print inferior-events off',
                    'backtrace past-main on','disable-randomization off'):
        try:
            gdb.execute('set '+setting)
        except gdb.error:
            pass
    install()
    # Start the target with the original terminal descriptors. Only then
    # silence GDB's own stdout (including its final inferior status line).
    gdb.execute('starti',to_string=True)
    with open(os.devnull,'w') as sink:
        os.dup2(sink.fileno(),1)
    stops = []
    gdb.events.stop.connect(stops.append)
    while True:
        stops.clear()
        gdb.execute('continue',to_string=True)
        if not gdb.selected_inferior().pid:
            code = gdb.convenience_variable('_exitcode')
            if code.type.code != gdb.TYPE_CODE_VOID:
                return int(code)
            return 128+int(gdb.convenience_variable('_exitsignal'))
        for event in stops:
            if isinstance(event,gdb.SignalEvent) and event.stop_signal=='SIGINT':
                return 130


try:
    status = run()
except KeyboardInterrupt:
    status = 130
except Exception:
    import traceback
    traceback.print_exc()
    status = 1
finally:
    flush()
gdb.execute('quit '+str(status))
