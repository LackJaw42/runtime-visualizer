# Runtime Visualizer (v2.0.0)

Runs a Python, JavaScript, TypeScript, Rust, C++, or Go program (or opens a recorded `.jsonl` trace) and displays its call tree, call graph, flamegraph, source preview, arguments, return values, and state changes in a local desktop window. You can assign colors to classes and files per program and edit the default colorscheme.

In the age of AI where no one cares about code anymore at least see your code visually.

## Screenshots

### Tree view
![Tree view](docs/tree.png)

### Graph view
![Graph view](docs/graph.png)

### Flamegraph view
![Flamegraph view](docs/flamegraph.png)

### Color settings
![Color settings](docs/colors.png)

## Dependencies

Required:
- Python 3.11+
- Desktop window: PyGObject, GTK 3, WebKitGTK 4.1 (Linux) or `pywebview` (Windows / macOS)

Optional (install only what you need):
- JavaScript / TypeScript: Node.js 20.19+ and npm (`npm install` for Babel)
- Rust: `rustc` / `cargo` (plus `gdb` with Python support and `nm` for standalone `.rs` files)
- C++: `g++` (plus `gdb` with Python support and `nm` when not using `runtime_visualizer.hpp`)
- Go: `go`

### Debian / Ubuntu

```sh
sudo apt update
sudo apt install python3 python3-gi gir1.2-gtk-3.0 gir1.2-webkit2-4.1
# Optional language toolchains:
sudo apt install nodejs npm g++ gdb binutils golang-go
```

For Rust, install `rustc` and `cargo` via [rustup](https://rustup.rs/).

### Arch Linux

```sh
sudo pacman -S python python-gobject gtk3 webkit2gtk-4.1
# Optional language toolchains:
sudo pacman -S nodejs npm gcc gdb binutils rust go
```

### Fedora

```sh
sudo dnf install python3 python3-gobject gtk3 webkit2gtk4.1
# Optional language toolchains:
sudo dnf install nodejs npm gcc-c++ gdb binutils rust go
```

### Windows

```powershell
winget install Python.Python.3.12
pip install pywebview
# Optional language toolchains:
winget install OpenJS.NodeJS.LTS
winget install Rustlang.Rustup
winget install GoLang.Go
winget install MSYS2.MSYS2
```

For C++ and Rust GDB tracing on Windows, install `g++`, `gdb`, and `nm` in MSYS2 (`pacman -S mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-gdb mingw-w64-ucrt-x86_64-binutils`) and add `C:\msys64\ucrt64\bin` to `PATH`.

## Install

```sh
git clone git@github.com:LackJaw42/runtime-visualizer.git
cd runtime-visualizer
npm install   # only needed for JavaScript / TypeScript
```

Add `visualizer` to `PATH`:

- **Linux**:
  ```sh
  mkdir -p ~/.local/bin
  ln -s "$PWD/visualizer" ~/.local/bin/visualizer
  ```
- **Windows (PowerShell)**:
  Add the repository folder to your user `PATH` so `visualizer.cmd` is available, or run `python visualizer ...`.

## Run

```sh
visualizer examples/checkout.py
visualizer examples/checkout.js
visualizer examples/checkout.ts
visualizer examples/checkout.rs
visualizer examples/checkout.cpp
visualizer examples/checkout.go
visualizer path/to/Cargo.toml
visualizer trace.jsonl
```

Options go before the script; script arguments go after:

```sh
visualizer --root . src/main.py --arg value
visualizer --exit examples/checkout.py
visualizer --max-depth 8 --exclude helper examples/checkout.py
visualizer --no-ui --record trace.jsonl examples/checkout.py
```

## Rust Cargo package

Add the crate to `Cargo.toml`:

```toml
[dependencies]
runtime-visualizer = { git = "https://github.com/LackJaw42/runtime-visualizer.git" }
```

Use `#[trace]` (or `trace_fn!`, `trace_method!`, `Span`, `Visualizer`) in Rust code (see `examples/cargo_checkout.rs`):

```rust
use runtime_visualizer::{flush, trace};

struct Cart { total: i32 }
impl Cart {
    #[trace(Cart, total)]
    fn add(&mut self, price: i32) -> i32 {
        self.total += price;
        self.total
    }
}

#[trace]
fn main() {
    Cart { total: 0 }.add(12);
    flush();
}
```

Run your Cargo project with `visualizer Cargo.toml`.

## C++ header-only tracer

Include `include/runtime_visualizer.hpp` to trace C++ at native speed without GDB (see `examples/header_checkout.cpp`):

```cpp
#include "runtime_visualizer.hpp"

int subtotal(int price, int quantity) {
    RV_TRACE_FN("subtotal", {{"price", rv::preview(price)}});
    return __rv_span.set_result(price * quantity);
}
```
