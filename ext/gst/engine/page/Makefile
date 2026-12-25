# gst-page — the gst engine's browser source: a web page in a process of its own, drawn by Chromium (CEF).
# From the repository's root: `make -C ext/gst/engine/page`. On Windows in Git Bash.
#
#   make         builds gst-page and installs it with Chromium into ../../bin/page/<os>-<arch>/, where the engine looks
#                for it. The first build downloads Chromium (about 150 MB); the installed folder takes 350 to 470 MB
#   make test    lint and unit tests (ext/gst/test/gst-page.test.mjs drives the installed program)
#   make clean   the build (keeps the downloaded Chromium)
#
# Optional: without it the engine runs, and page inputs say that there is no browser source. Restart the engine after
# the first install (turn the extension off and on). Needs Rust, cmake, ninja and a C++ compiler, not GStreamer.
# The build goes to .target/, Chromium to .cef/ (both gitignored).

# ── this machine ──────────────────────────────────────────────────────
# <os>-<arch> as in the manifest's backend.command. Not named OS: Windows has a variable of that name.
GOOS := $(patsubst MINGW%,windows,$(patsubst Darwin,darwin,$(patsubst Linux,linux,$(shell uname -s))))
ARCH := $(patsubst arm64,aarch64,$(shell uname -m))
HOST := $(GOOS)-$(patsubst x86_64,amd64,$(patsubst aarch64,arm64,$(ARCH)))

ifeq ($(GOOS),darwin)
  # Homebrew's rustup is not on PATH by itself.
  export PATH := $(PATH):$(HOME)/.cargo/bin:/opt/homebrew/opt/rustup/bin
  HINT := xcode-select --install && brew install rustup cmake ninja && rustup default stable
else ifeq ($(GOOS),windows)
  EXE  := .exe
  HINT := winget install Rustlang.Rustup Kitware.CMake Ninja-build.Ninja, and the Visual Studio C++ build tools
else
  HINT := sudo apt install build-essential cmake ninja-build libnss3 libatk-bridge2.0-0 libcups2 libgbm1 libxkbcommon0 libasound2t64 libxdamage1 libxrandr2 libxcomposite1 libxfixes3 libpango-1.0-0 libcairo2, and rustup (https://rustup.rs)
endif

# Apple's make 3.81 looks for a command on the PATH it was started with; env looks on the one above.
CARGO := env cargo

# ── files ─────────────────────────────────────────────────────────────
BUILT := .target/release/gst-page$(EXE)
DEST  := ../../bin/page/$(HOST)
# The build of the crate cef-dll-sys downloads CEF; the crate's version names it after the "+".
CEF   := .cef/$(shell sed -n '/^name = "cef-dll-sys"/{n;s/.*+\(.*\)".*/\1/p;}' Cargo.lock)/cef_$(patsubst darwin,macos,$(GOOS))_$(ARCH)
# In CEF's folder and not needed to run it: its sources, import libraries and the setuid sandbox helper. Linux's
# library carries 1 GB of symbols and is copied without them.
SKIP  := include libcef_dll cmake CMakeLists.txt archive.json chrome-sandbox *.lib
ifeq ($(GOOS),linux)
  SKIP += libcef.so
endif

.PHONY: install cef test clean FORCE
install: $(DEST)/gst-page$(EXE)

# Cargo knows whether there is anything to build, and leaves the program as it is when there is not.
$(BUILT): FORCE
	@for t in cargo cmake ninja; do command -v $$t >/dev/null || { echo "✖ $$t is missing: $(HINT)" >&2; exit 1; }; done
	@$(CARGO) build --release --locked

# Each file replaces the old one by name, so a page on air keeps what it has open. The program comes last, and only when
# it starts: without arguments it loads Chromium, says how it is used and ends with 2.
$(DEST)/gst-page$(EXE): $(BUILT)
	@mkdir -p $(DEST)
	@tar -C $(CEF) $(foreach name,$(SKIP),--exclude='./$(name)') -cf - . | tar -C $(DEST) -xf -
	@if [ $(GOOS) = linux ]; then strip --strip-unneeded -o $(DEST)/libcef.so $(CEF)/libcef.so; fi
	@cp $(BUILT) $(DEST)/next-gst-page$(EXE)
	@said=$$($(DEST)/next-gst-page$(EXE) 2>&1); [ $$? -eq 2 ] || { echo "✖ gst-page does not start here: $$said"; echo "  $(HINT)"; exit 1; } >&2
	@mv $(DEST)/next-gst-page$(EXE) $@
	@echo "installed $(DEST)/gst-page$(EXE)"

# Where the downloaded CEF is, for the package of the release tool (core/release/src/page.rs).
cef:
	@echo '$(CEF)'

test:
	$(CARGO) clippy --release --locked --all-targets -- -D warnings
	$(CARGO) test --release --locked

clean:
	$(CARGO) clean
