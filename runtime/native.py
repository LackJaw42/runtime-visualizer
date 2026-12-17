"""Build isolated debug executables before starting the viewer."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

BASE = Path(__file__).resolve().parent
LANG = {'.rs':'Rust', '.go':'Go', **dict.fromkeys(('.cpp','.cc','.cxx','.C','.c++'),'C++')}


def _build_cargo(manifest, folder):
    if not shutil.which('cargo'):
        raise RuntimeError('Cargo support requires cargo on PATH')
    result = subprocess.run(
        ['cargo', 'build', '--manifest-path', str(manifest), '--target-dir', str(folder/'target'), '--message-format=json'],
        capture_output=True, text=True
    )
    if result.returncode != 0:
        if result.stderr:
            sys.stderr.write(result.stderr)
        raise subprocess.CalledProcessError(result.returncode, result.args)
    exe = None
    uses_crate = False
    for line in result.stdout.splitlines():
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if msg.get('reason') != 'compiler-artifact':
            continue
        if msg.get('target', {}).get('name') == 'runtime_visualizer':
            uses_crate = True
        if msg.get('executable') and 'bin' in msg.get('target', {}).get('kind', []):
            exe = msg['executable']
    if not exe:
        raise RuntimeError('No binary target found in Cargo.toml')
    if uses_crate:
        return [exe]
    if not shutil.which('gdb') or not shutil.which('nm'):
        raise RuntimeError('Tracing Cargo projects without the runtime-visualizer crate requires GDB with Python support and nm')
    return ['gdb','-nx','-q','-batch','-iex','set auto-load off',
            '-iex','set logging file '+os.devnull,'-iex','set logging redirect on','-iex','set logging enabled on',
            '-x',str(BASE/'trace_gdb.py'),'--args',exe]


def build(path, lang, folder, root):
    if path.name == 'Cargo.toml':
        return _build_cargo(path, folder)
    suffix = '.exe' if os.name == 'nt' else ''
    exe = str(folder/('program'+suffix))
    env = os.environ.copy()
    if lang == 'Go':
        go = shutil.which('go')
        if not go:
            tools = BASE.parent/'.tools'
            go = str(tools/'usr/lib/go-1.24/bin/go')
            if not Path(go).exists():
                raise RuntimeError('Go support requires the go compiler on PATH')
            env['GOCACHE'] = str(tools/'cache')
        helper = str(folder/('rewrite'+suffix))
        subprocess.run([go,'build','-o',helper,str(BASE/'rewrite.go')],env=env,check=True)
        copy = folder/'main.go'
        subprocess.run([helper,str(path),str(copy),path.relative_to(root).as_posix(),str(BASE/'trace_go.txt')],check=True)
        subprocess.run([go,'build','-o',exe,str(copy),str(folder/'trace.go')],cwd=path.parent,env=env,check=True)
        return [exe]

    uses_cpp_header = lang == 'C++' and 'runtime_visualizer.hpp' in path.read_text(encoding='utf8', errors='ignore')
    if not uses_cpp_header and (not shutil.which('gdb') or not shutil.which('nm')):
        raise RuntimeError('Rust and C++ tracing requires GDB with Python support and nm')
    if lang == 'Rust':
        cmd = ['rustc','--edition=2021','-g','-C','opt-level=0']
        if os.name != 'nt':
            cmd += ['-C','relocation-model=static']
    else:
        cmd = [os.environ.get('CXX','g++'),'-std=c++20','-g','-O0','-fno-inline','-pthread','-I',str(BASE.parent/'include')]
        if os.name != 'nt':
            cmd.append('-no-pie')
    if not shutil.which(cmd[0]):
        raise RuntimeError(f'{lang} support requires {cmd[0]} on PATH')
    subprocess.run([*cmd,str(path),'-o',exe],check=True)
    if uses_cpp_header:
        return [exe]
    # GDB opens the executable with auto-loaded project scripts disabled.
    return ['gdb','-nx','-q','-batch','-iex','set auto-load off',
            '-iex','set logging file '+os.devnull,'-iex','set logging redirect on','-iex','set logging enabled on',
            '-x',str(BASE/'trace_gdb.py'),'--args',exe]
