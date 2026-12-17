"""Persistent per-program class/file colors and customizable default colorscheme."""
import json
import os
from pathlib import Path
import re
import tempfile

DEFAULT_SCHEME = {
    'bg': '#191b1b',
    'panel': '#222625',
    'accent': '#F4CE14',
    'method': '#495E57',
    'border': '#45474B',
    'text': '#F5F7F8',
    'dim': '#bbc4c1',
}

_HEX = re.compile(r'^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$')


def normalize_color(value):
    if not isinstance(value, str):
        return None
    value = value.strip()
    match = _HEX.match(value)
    if not match:
        return None
    digits = match.group(1)
    if len(digits) == 3:
        digits = ''.join(ch * 2 for ch in digits)
    return '#' + digits.lower()


def config_path():
    override = os.environ.get('RV_CONFIG')
    if override:
        return Path(override)
    if os.name == 'nt':
        base = Path(os.environ.get('APPDATA') or Path.home())
    else:
        base = Path(os.environ.get('XDG_CONFIG_HOME') or (Path.home() / '.config'))
    return base / 'runtime-visualizer' / 'colors.json'


def _clean_map(raw):
    clean = {}
    if not isinstance(raw, dict):
        return clean
    for name, value in raw.items():
        color = normalize_color(value)
        if isinstance(name, str) and name.strip() and color:
            clean[name.strip()] = color
    return clean


class ColorStore:
    def __init__(self, program_key, path=None):
        self.program_key = str(program_key)
        self.path = Path(path) if path else config_path()
        self.scheme = {}
        self.programs = {}
        self.files = {}
        self._load()

    def _load(self):
        try:
            data = json.loads(self.path.read_text(encoding='utf8'))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict):
            return
        raw_scheme = data.get('scheme')
        if isinstance(raw_scheme, dict):
            for key, value in raw_scheme.items():
                color = normalize_color(value)
                if key in DEFAULT_SCHEME and color:
                    self.scheme[key] = color
        for field, target in (('programs', self.programs), ('files', self.files)):
            raw_progs = data.get(field)
            if isinstance(raw_progs, dict):
                for prog, mapping in raw_progs.items():
                    if not isinstance(prog, str):
                        continue
                    clean = _clean_map(mapping)
                    if clean:
                        target[prog] = clean

    def _save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {'scheme': self.scheme, 'programs': self.programs, 'files': self.files}
        fd, temp = tempfile.mkstemp(prefix='.colors-', suffix='.tmp', dir=self.path.parent)
        try:
            with os.fdopen(fd, 'w', encoding='utf8') as handle:
                json.dump(payload, handle, indent=2, sort_keys=True)
                handle.write('\n')
            os.replace(temp, self.path)
        except OSError:
            try:
                os.unlink(temp)
            except OSError:
                pass
            raise

    def state(self):
        scheme = dict(DEFAULT_SCHEME)
        scheme.update(self.scheme)
        return {
            'scheme': scheme,
            'defaults': dict(DEFAULT_SCHEME),
            'classes': dict(self.programs.get(self.program_key, {})),
            'files': dict(self.files.get(self.program_key, {})),
        }

    def update(self, payload):
        if not isinstance(payload, dict):
            return self.state()
        if 'scheme' in payload:
            raw_scheme = payload['scheme']
            if raw_scheme is None:
                self.scheme = {}
            elif isinstance(raw_scheme, dict):
                for key, value in raw_scheme.items():
                    if key not in DEFAULT_SCHEME:
                        continue
                    if value in (None, ''):
                        self.scheme.pop(key, None)
                    else:
                        color = normalize_color(value)
                        if color:
                            self.scheme[key] = color
        for key, target in (('classes', self.programs), ('files', self.files)):
            if key in payload:
                raw = payload[key]
                if raw is None:
                    target.pop(self.program_key, None)
                elif isinstance(raw, dict):
                    clean = _clean_map(raw)
                    if clean:
                        target[self.program_key] = clean
                    else:
                        target.pop(self.program_key, None)
        try:
            self._save()
        except OSError:
            pass
        return self.state()
