# dmx-host — the DMX extension's backend: the dmx-engine C core (src/) on
# zenoh-pico (host/). From the repository's root: `make -C ext/dmx/engine`; the
# release tool (core/release) runs it with TARGET for each macOS release.
#
#   make                 builds dmx-host and installs it into ../bin/<os>-<arch>/. The first build downloads the
#                        pinned sources of zenoh-pico and yyjson and builds them. Needs a C compiler (clang), make and node (for the
#                        manifest it carries, manifest-c.mjs); the first build also cmake, curl and tar
#   make check           only checks that those are there
#   make TARGET=darwin-amd64   the other architecture of a Mac (clang -arch)
#   make test            src/test_core.c (the core) and src/test_formula.c (the formula language, compared with
#                        public/formula.js), under AddressSanitizer; no zenoh-pico needed
#   make notices         the C libraries that dmx-host links, for the release's THIRD_PARTY_NOTICES.txt: name, licence,
#                        source and notice files, with tabs between them
#   make clean           objects and binaries (keeps the downloads)
#
# Objects and binaries go to .build/, the downloads and zenoh-pico's build and install prefix
# to .deps/ (both gitignored, both marked with CACHEDIR.TAG).

ifeq ($(origin CC),default)
  CC := clang
endif
# The core keeps dmx-engine's flags (-std=c99; it is also compiled to WASM).
CFLAGS  ?= -O2 -std=c99 -Wall -Wextra -Wpedantic -fno-math-errno
# The host uses zenoh-pico's C11 generic macros (z_move/z_loan/z_drop).
HOST_CFLAGS ?= -O2 -std=gnu11 -Wall -Wextra -fno-math-errno
LDLIBS  ?= -lm -lpthread

# ── target ────────────────────────────────────────────────────────────
# <os>-<arch> as in the manifest's backend.command. Clang cross-compiles between the macOS architectures; everything
# else builds on its own machine.
UNAME  := $(shell uname)
OS     := $(patsubst Darwin,darwin,$(patsubst Linux,linux,$(UNAME)))
HOST   := $(OS)-$(patsubst x86_64,amd64,$(patsubst aarch64,arm64,$(shell uname -m)))
TARGET ?= $(HOST)
ifneq ($(TARGET),$(HOST))
  ifeq ($(and $(filter darwin,$(OS)),$(filter darwin-arm64 darwin-amd64,$(TARGET))),)
    $(error dmx-host for "$(TARGET)" cannot be built on $(HOST): only a Mac builds for another architecture, darwin-arm64 or darwin-amd64)
  endif
  ARCH_FLAGS := -arch $(patsubst amd64,x86_64,$(patsubst darwin-%,%,$(TARGET)))
  FLAVOR := -$(TARGET)
endif
# A cross build, or one for a set oldest macOS (MACOSX_DEPLOYMENT_TARGET, which the release tool sets and clang and
# cmake read), gets build folders of its own: make tracks files, not flags, so objects of another build are never reused.
ifeq ($(OS),darwin)
  ifneq ($(MACOSX_DEPLOYMENT_TARGET),)
    FLAVOR := $(FLAVOR)-macos$(MACOSX_DEPLOYMENT_TARGET)
  endif
  HINT := xcode-select --install && brew install cmake node
else
  HINT := sudo apt install clang make cmake curl tar nodejs
endif
# $(call need,<tools>): fails naming the first one missing.
need = for t in $(1); do command -v $$t >/dev/null || { echo "✖ $$t is missing: $(HINT)" >&2; exit 1; }; done

CFLAGS      += $(ARCH_FLAGS)
HOST_CFLAGS += $(ARCH_FLAGS)

# zenoh-pico must speak the hub router's protocol: the router is Zenoh 1.10.2.
ZP_VERSION := 1.10.2
ZP_SHA256  := e862b5faecdc97c1c35de2c38fe4125887dccd582bd975352bf67e1a900fcb19
ZP_URL     := https://github.com/eclipse-zenoh/zenoh-pico/archive/refs/tags/$(ZP_VERSION).tar.gz
DEPS    := .deps
B       := .build$(patsubst -%,/%,$(FLAVOR))
ZP_SRC  := $(DEPS)/zenoh-pico-$(ZP_VERSION)
ZP_TGZ  := $(ZP_SRC).tar.gz
ZP_BLD  := $(DEPS)/zenoh-pico-build$(FLAVOR)
ZP_PFX  := $(DEPS)/zenoh-pico$(FLAVOR)
ZP_LIB  := $(ZP_PFX)/lib/libzenohpico.a

# yyjson, the host's JSON: a commit between the releases 0.12.0 and 0.13.0.
YY_VERSION := 5c8284f42cdeda5f0774b7c5efa5c654b9f26d12
YY_SHA256  := 9c08ccd591878fa7778827944691f794e759bd7bf3b4ca76e8fefe5acdd6d927
YY_URL     := https://github.com/ibireme/yyjson/archive/$(YY_VERSION).tar.gz
YY_SRC     := $(DEPS)/yyjson-$(YY_VERSION)
YY_TGZ     := $(YY_SRC).tar.gz

ifeq ($(OS),darwin)
  ZP_OS     := -DZENOH_MACOS
else
  ZP_OS     := -DZENOH_LINUX
  # -std=c99 makes glibc and musl hide everything beyond ISO C (posix_memalign, strcasecmp, clock_gettime,
  # CLOCK_MONOTONIC, sem_timedwait…), which macOS declares anyway. _DEFAULT_SOURCE asks for what gnu99 would see,
  # with the language still C99.
  OS_CFLAGS := -D_DEFAULT_SOURCE
endif
CFLAGS += $(OS_CFLAGS)

INC := -Isrc

CORE_OBJ   := $(B)/dmx_show.o $(B)/dmxe.o
TREE_OBJ   := $(B)/tree.o $(B)/tc_clock.o
OUT_OBJ    := $(B)/artnet.o $(B)/sacn.o
JSON_OBJ   := $(B)/yyjson.o
HOST_SRC   := $(wildcard host/*.c)
HOST_OBJ   := $(patsubst host/%.c,$(B)/host/%.o,$(HOST_SRC))
HOST_HDR   := $(wildcard host/*.h)
# manifest.json as C data (BUILTIN_MANIFEST, host/host.h): written only when it changed, so it recompiles only then.
MANIFEST_OBJ := $(B)/manifest.o

TREE_HDR := src/tree.h src/dmx_show.h src/dmx_show_internal.h src/tc_clock.h

BIN := ../bin/$(TARGET)/dmx-host

.PHONY: install check notices zenoh-pico test clean FORCE
# Copied as *.tmp and renamed, so the hub's extension watcher never sees a half-copied executable; the same program is
# left alone, so the hub does not restart it.
install: $(B)/dmx-host
	@if cmp -s $< $(BIN); then echo "bin/$(TARGET)/dmx-host is up to date"; else \
	  mkdir -p $(dir $(BIN)) && cp $< $(BIN).tmp && chmod 755 $(BIN).tmp && mv $(BIN).tmp $(BIN) && echo "installed bin/$(TARGET)/dmx-host"; fi

check:
	@$(call need,$(firstword $(CC)) node$(if $(wildcard $(ZP_LIB)),, cmake)$(if $(and $(wildcard $(ZP_LIB)),$(wildcard $(YY_SRC)/LICENSE)),, curl tar))

notices: | $(ZP_SRC)/CMakeLists.txt $(YY_SRC)/LICENSE
	@printf '%s\t%s\t%s\t%s\n' 'zenoh-pico $(ZP_VERSION)' 'EPL-2.0 OR Apache-2.0' 'https://github.com/eclipse-zenoh/zenoh-pico' '$(ZP_SRC)/LICENSE $(ZP_SRC)/NOTICE.md'
	@printf '%s\t%s\t%s\t%s\n' 'yyjson' 'MIT' 'https://github.com/ibireme/yyjson' '$(YY_SRC)/LICENSE'

$(B)/CACHEDIR.TAG:
	@$(call need,$(firstword $(CC)) node)
	@mkdir -p $(B)
	@printf 'Signature: 8a477f597d28d172789f06886806bc55\n# dmx-host build output (ext/dmx/engine/Makefile)\n' > $@

# ── zenoh-pico: static library, client only, no examples/tests ─────────
# FRAG_MAX_SIZE lifts the 4 KiB default cap on a fragmented message (show
# records, storage replies); the batch size matches the router's.
zenoh-pico: $(ZP_LIB)
$(ZP_LIB): | $(ZP_SRC)/CMakeLists.txt
	@$(call need,cmake)
	cmake -S $(ZP_SRC) -B $(ZP_BLD) -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_COMPILER=$(CC) -DCMAKE_C_FLAGS="$(ARCH_FLAGS)" \
	    -DBUILD_SHARED_LIBS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_TESTING=OFF -DBUILD_TOOLS=OFF \
	    -DBUILD_INTEGRATION=OFF -DZ_FEATURE_MULTI_THREAD=1 -DZ_FEATURE_LIVELINESS=1 \
	    -DZ_FEATURE_QUERY=1 -DZ_FEATURE_QUERYABLE=1 -DZ_FEATURE_LOCAL_SUBSCRIBER=0 \
	    -DFRAG_MAX_SIZE=16777216 -DBATCH_UNICAST_SIZE=65535 \
	    -DCMAKE_INSTALL_PREFIX=$(abspath $(ZP_PFX)) -DCMAKE_INSTALL_LIBDIR=lib
	cmake --build $(ZP_BLD) --config Release --parallel
	cmake --install $(ZP_BLD) --config Release

# $(call fetch,<name>,<url>,<sha256>,<archive>): downloads a pinned source, checked before it is unpacked into $(DEPS).
define fetch
	@$(call need,curl tar)
	@mkdir -p $(DEPS)
	@printf 'Signature: 8a477f597d28d172789f06886806bc55\n# downloaded sources and their builds (ext/dmx/engine/Makefile)\n' > $(DEPS)/CACHEDIR.TAG
	@pinned() { test "$$({ sha256sum "$$1" || shasum -a 256 "$$1"; } 2>/dev/null | cut -d ' ' -f 1)" = $(3); }; \
	if ! pinned $(4); then \
	  echo "downloading $(1)" >&2; \
	  curl -fsSL -o $(4).tmp $(2) || exit 1; \
	  pinned $(4).tmp || { echo "✖ $(2): not the pinned sha256" >&2; exit 1; }; \
	  mv $(4).tmp $(4); \
	fi
	@tar -xzf $(4) -C $(DEPS)
endef
$(ZP_SRC)/CMakeLists.txt:
	$(call fetch,zenoh-pico $(ZP_VERSION),$(ZP_URL),$(ZP_SHA256),$(ZP_TGZ))
$(YY_SRC)/LICENSE:
	$(call fetch,yyjson,$(YY_URL),$(YY_SHA256),$(YY_TGZ))

# ── dmx-host ──────────────────────────────────────────────────────────
$(B)/dmx-host: $(ZP_LIB) $(HOST_OBJ) $(MANIFEST_OBJ) $(CORE_OBJ) $(TREE_OBJ) $(OUT_OBJ) $(JSON_OBJ)
	@echo "LD $@"
	@$(CC) $(ARCH_FLAGS) -o $@ $(HOST_OBJ) $(MANIFEST_OBJ) $(CORE_OBJ) $(TREE_OBJ) $(OUT_OBJ) $(JSON_OBJ) $(ZP_LIB) $(LDLIBS)

$(B)/host/%.o: host/%.c $(HOST_HDR) $(TREE_HDR) $(ZP_LIB) | $(YY_SRC)/LICENSE $(B)/CACHEDIR.TAG
	@mkdir -p $(dir $@)
	$(CC) $(HOST_CFLAGS) -DZENOH_C_STANDARD=11 $(ZP_OS) -Ihost -I$(YY_SRC)/src $(INC) -I$(ZP_PFX)/include -c -o $@ $<

$(B)/manifest.c: FORCE | $(B)/CACHEDIR.TAG
	@node manifest-c.mjs ../manifest.json $@
$(B)/manifest.o: $(B)/manifest.c
	$(CC) $(HOST_CFLAGS) -c -o $@ $<

$(B)/dmx_show.o: src/dmx_show.c src/dmx_show.h src/dmx_show_internal.h src/dmxe.h | $(B)/CACHEDIR.TAG
	$(CC) $(CFLAGS) $(INC) -c -o $@ $<
$(B)/dmxe.o: src/dmxe.c src/dmxe.h src/dmxe_math.h | $(B)/CACHEDIR.TAG
	$(CC) $(CFLAGS) $(INC) -c -o $@ $<

$(TREE_OBJ): $(B)/%.o: src/%.c $(TREE_HDR) | $(B)/CACHEDIR.TAG
	$(CC) $(CFLAGS) $(INC) -c -o $@ $<

$(B)/yyjson.o: | $(YY_SRC)/LICENSE $(B)/CACHEDIR.TAG
	$(CC) $(CFLAGS) -c -o $@ $(YY_SRC)/src/yyjson.c

$(B)/artnet.o: src/artnet.c src/artnet.h | $(B)/CACHEDIR.TAG
	$(CC) $(CFLAGS) $(INC) -c -o $@ $<
$(B)/sacn.o: src/sacn.c src/sacn.h | $(B)/CACHEDIR.TAG
	$(CC) $(CFLAGS) $(INC) -c -o $@ $<

# ── tests ─────────────────────────────────────────────────────────────
# The core, the sACN encoder and the timecode clock, built from source with AddressSanitizer (and UBSan); exit code = failure count.
SAN := -fsanitize=address,undefined -fno-omit-frame-pointer -g
$(B)/test_core: src/test_core.c src/dmx_show.c src/dmxe.c src/sacn.c src/sacn.h src/tc_clock.c src/tree.c $(TREE_HDR) | $(B)/CACHEDIR.TAG
	$(CC) $(filter-out -O2,$(CFLAGS)) -O1 $(SAN) $(INC) -o $@ src/test_core.c src/dmx_show.c src/dmxe.c src/sacn.c src/tc_clock.c src/tree.c -lm
# The formula language against public/formula.js.
$(B)/test_formula: src/test_formula.c host/formula.c host/formula.h | $(YY_SRC)/LICENSE $(B)/CACHEDIR.TAG
	$(CC) $(filter-out -O2,$(HOST_CFLAGS)) -O1 $(SAN) -Ihost -I$(YY_SRC)/src -o $@ src/test_formula.c host/formula.c $(YY_SRC)/src/yyjson.c -lm
$(B)/formula-cases.json: formula-cases.mjs ../../../public/formula.js | $(B)/CACHEDIR.TAG
	node --import ../../../sdk/node/names.js formula-cases.mjs $@
test: $(B)/test_core $(B)/test_formula $(B)/formula-cases.json
	$(B)/test_core
	$(B)/test_formula $(B)/formula-cases.json

clean:
	rm -rf $(B)
