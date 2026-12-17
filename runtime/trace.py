import atexit
import dis
import inspect
import itertools
import json
import os
import sys
import threading
import time
import types

trace_file = os.environ.pop('RV_FILE', None)
if trace_file:
    fd = os.open(trace_file, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
else:
    fd = int(os.environ.pop('RV_FD'))
os.set_inheritable(fd, False)
root_dir = os.path.abspath(os.environ.pop('RV_ROOT'))
root = os.path.normcase(root_dir) + os.sep
self_file = os.path.normcase(os.path.abspath(__file__))
start = time.monotonic_ns()
ids = itertools.count(1)
active = {}
lock = threading.Lock()
_encode = json.JSONEncoder(separators=(',', ':')).encode
_out_buf = []
_out_bytes = 0
_last_flush = start
_PRIMITIVES = (int, float, str, bool, type(None), bytes)
_SKIP_PARTS = frozenset(('.venv', 'venv', 'site-packages', 'node_modules'))
_SKIP_NAMES = frozenset(('<listcomp>', '<dictcomp>', '<setcomp>', '<genexpr>'))
_file_cache = {}
_code_cache = {}
_max_depth = int(os.environ.pop('RV_MAX_DEPTH', '0') or '0')
_excludes = tuple(p for p in os.environ.pop('RV_EXCLUDE', '').splitlines() if p)


def _flush_unlocked():
    global _out_bytes, _last_flush
    if not _out_buf:
        return
    data = ''.join(_out_buf).encode('utf8')
    _out_buf.clear()
    _out_bytes = 0
    _last_flush = time.monotonic_ns()
    view = memoryview(data)
    written = 0
    total = len(data)
    while written < total:
        written += os.write(fd, view[written:])


def flush():
    with lock:
        _flush_unlocked()


atexit.register(flush)


def send(event, urgent=False):
    global _out_bytes
    now = time.monotonic_ns()
    event['t'] = (now - start) // 1000
    line = _encode(event) + '\n'
    with lock:
        _out_buf.append(line)
        _out_bytes += len(line)
        if urgent or _out_bytes >= 32768 or (now - _last_flush) >= 5_000_000:
            _flush_unlocked()


def preview(value, depth=0):
    kind = type(value)
    if kind is int:
        return '<large int>' if value.bit_length() > 400 else str(value)
    if kind is str:
        return repr(value[:90]) + '…' if len(value) > 90 else repr(value)
    if kind is float or kind is bool or kind is type(None):
        return repr(value)
    if kind is bytes:
        return repr(value[:90]) + '…' if len(value) > 90 else repr(value)
    if depth < 2:
        if kind is list:
            items = [preview(v, depth + 1) for v in value[:5]]
            return ('[' + ', '.join(items) + ('…' if len(value) > 5 else '') + ']')[:180]
        if kind is tuple:
            items = [preview(v, depth + 1) for v in value[:5]]
            return ('(' + ', '.join(items) + ('…' if len(value) > 5 else '') + ')')[:180]
        if kind is dict:
            items = [preview(k, 2) + ': ' + preview(v, depth + 1) for k, v in itertools.islice(value.items(), 5)]
            return ('{' + ', '.join(items) + ('…' if len(value) > 5 else '') + '}')[:180]
    return '<' + kind.__name__ + '>'


def snapshot(args):
    result = {}
    for name, value in args.items():
        result[name] = preview(value)
        kind = type(value)
        if kind not in _PRIMITIVES and not isinstance(value, (types.ModuleType, types.FunctionType, type)):
            try:
                fields = object.__getattribute__(value, '__dict__')
                n = 0
                for key, item in fields.items():
                    if type(key) is str:
                        result[name + '.' + key] = preview(item)
                        n += 1
                        if n >= 16:
                            break
            except Exception:
                pass
    return result


def local(frame, event, value):
    if event == 'exception':
        active[frame][3] = value[0].__name__
    elif event == 'return':
        ident, args, before, exception, _ = active.pop(frame)
        try:
            after = snapshot(args) if args else {}
            if before == after:
                changes = {}
            else:
                changes = {k: [before.get(k), after.get(k)] for k in before.keys() | after.keys() if before.get(k) != after.get(k)}
            failed = frame.f_code.co_code[frame.f_lasti] not in RETURN_OPS
            send({'id': ident, 'result': exception if failed else preview(value), 'changes': changes, 'error': failed}, ident <= 16)
        except Exception:
            send({'id': ident, 'result': 'unavailable', 'changes': {}, 'error': False}, ident <= 16)
    return local


def _resolve_code(code):
    file = code.co_filename
    relative = _file_cache.get(file, False)
    if relative is False:
        file_norm = os.path.normcase(os.path.abspath(file))
        if not file_norm.startswith(root) or file_norm == self_file:
            relative = None
        else:
            rel = os.path.relpath(file, root_dir).replace('\\', '/')
            relative = None if any(part in _SKIP_PARTS for part in rel.split('/')) else rel
        _file_cache[file] = relative
    if relative is None or code.co_name in _SKIP_NAMES:
        _code_cache[code] = None
        return None
    n = (code.co_argcount + code.co_kwonlyargcount
         + bool(code.co_flags & inspect.CO_VARARGS)
         + bool(code.co_flags & inspect.CO_VARKEYWORDS))
    arg_names = code.co_varnames[:min(n, 16)]
    name = code.co_qualname.replace('.<locals>.', '.')
    if name == '<module>':
        name = relative
    kind = 'function'
    if code.co_name == '<module>':
        kind = 'module'
    elif not code.co_flags & inspect.CO_OPTIMIZED:
        kind = 'class'
    elif '.' in code.co_qualname and not code.co_qualname.endswith('.<locals>.' + code.co_name):
        kind = 'method'
    if _excludes and any(p in name or p in relative for p in _excludes):
        _code_cache[code] = None
        return None
    meta = (name, kind, relative, code.co_firstlineno, arg_names)
    _code_cache[code] = meta
    return meta


def trace(frame, event, value):
    if event != 'call':
        return
    code = frame.f_code
    meta = _code_cache.get(code, False)
    if meta is False:
        meta = _resolve_code(code)
    if meta is None:
        return
    name, kind, relative, firstlineno, arg_names = meta
    parent = frame.f_back
    while parent and parent not in active:
        parent = parent.f_back
    depth = active[parent][4] + 1 if parent else 1
    if _max_depth and depth > _max_depth:
        return
    ident = next(ids)
    if arg_names:
        flocals = frame.f_locals
        args = {k: flocals[k] for k in arg_names if k in flocals}
        try:
            before = snapshot(args)
        except Exception:
            before = {}
    else:
        args = {}
        before = {}
    active[frame] = [ident, args, before, 'Exception', depth]
    send({
        'id': ident,
        'parent': active[parent][0] if parent else 0,
        'name': name,
        'kind': kind,
        'file': relative,
        'line': firstlineno,
        'args': before,
    }, ident <= 16)
    frame.f_trace_lines = False
    return local


RETURN_OPS = frozenset(v for k, v in dis.opmap.items() if k.startswith(('RETURN_', 'YIELD_')))
sys.argv.pop(0)
entry = sys.argv[0]
sys.path[0] = os.path.dirname(entry)
module = sys.modules['__main__'] = types.ModuleType('__main__')
module.__file__ = entry
module.__package__ = None
module.__spec__ = None
with open(entry, 'rb') as source:
    program = compile(source.read(), entry, 'exec')
threading.settrace(trace)
sys.settrace(trace)
try:
    exec(program, module.__dict__)
finally:
    flush()
