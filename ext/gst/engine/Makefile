# gst-host — the gst extension's backend: the GStreamer engine. From the repository's root: `make -C ext/gst/engine`; the
# release tool (core/release) runs it with TARGET for the Apple Silicon release. On Windows in Git Bash.
#
#   make         checks what it needs, builds gst-host and installs it into ../bin/<os>-<arch>/
#   make check   only checks: GStreamer 1.24+ with its development files, and the elements that most graphs use
#   make test    lint and unit tests
#   make clean   the build
#
# Needs Rust (rust-version in Cargo.toml), GStreamer, and node for the description the engine carries (build.rs). The
# build goes to .target/ (gitignored). The browser source is a program of its own: page/Makefile.

# ── target ────────────────────────────────────────────────────────────
# <os>-<arch> as in the manifest's backend.command. Not named OS: Windows has a variable of that name.
GOOS   := $(patsubst MINGW%,windows,$(patsubst Darwin,darwin,$(patsubst Linux,linux,$(shell uname -s))))
HOST   := $(GOOS)-$(patsubst x86_64,amd64,$(patsubst aarch64,arm64,$(shell uname -m)))
TARGET ?= $(HOST)
ifneq ($(TARGET),$(HOST))
  $(error gst-host for "$(TARGET)" is built on a $(TARGET) machine, this one is $(HOST))
endif

ifeq ($(GOOS),darwin)
  # Homebrew's rustup is not on PATH by itself.
  export PATH := $(PATH):$(HOME)/.cargo/bin:/opt/homebrew/opt/rustup/bin
  HINT := brew install gstreamer pkgconf rustup && rustup default stable
else ifeq ($(GOOS),windows)
  EXE  := .exe
  HINT := install the GStreamer MSVC runtime and devel MSI, set PKG_CONFIG_PATH to its lib/pkgconfig, and rustup (https://rustup.rs)
else
  HINT := sudo apt install build-essential libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev libgstreamer-plugins-bad1.0-dev libgstrtspserver-1.0-dev gstreamer1.0-tools gstreamer1.0-plugins-{base,good,bad,ugly} gstreamer1.0-libav gstreamer1.0-nice mesa-vulkan-drivers, and rustup (https://rustup.rs)
endif
# Apple's make 3.81 looks for a command on the PATH it was started with; env looks on the one above.
CARGO := env cargo

BUILT := .target/release/gst-host$(EXE)
BIN   := ../bin/$(TARGET)/gst-host$(EXE)
# The engine reports every element it knows of (gst/status); these are the ones that hardly any show does without.
ELEMENTS := glvideomixer glshader videoconvert audioconvert audioresample level jpegenc srtsink rtph264pay

.PHONY: install check test clean
# Copied as *.tmp and renamed, so the hub's extension watcher never sees a half-copied executable; the same program is
# left alone, so the hub does not restart it.
install: check
	@$(CARGO) build --release --locked
	@if cmp -s $(BUILT) $(BIN); then echo "bin/$(TARGET)/gst-host is up to date"; else \
	  mkdir -p $(dir $(BIN)) && cp $(BUILT) $(BIN).tmp && mv $(BIN).tmp $(BIN) && echo "installed bin/$(TARGET)/gst-host"; fi

check:
	@for t in cargo pkg-config $(if $(EXE),,cc); do command -v $$t >/dev/null || { echo "✖ $$t is missing: $(HINT)" >&2; exit 1; }; done
	@pkg-config --atleast-version=1.24 gstreamer-1.0 || { echo "✖ GStreamer 1.24 or newer with its development files is missing: $(HINT)" >&2; exit 1; }
	@echo "GStreamer $$(pkg-config --modversion gstreamer-1.0)"
	@if command -v gst-inspect-1.0 >/dev/null; then \
	  for e in $(ELEMENTS); do gst-inspect-1.0 --exists $$e || echo "⚠ no GStreamer element $$e: graphs that use it fail"; done; \
	else echo "⚠ no gst-inspect-1.0: GStreamer's elements are not checked"; fi

test: check
	$(CARGO) clippy --locked --all-targets -- -D warnings
	$(CARGO) test --locked

clean:
	$(CARGO) clean
