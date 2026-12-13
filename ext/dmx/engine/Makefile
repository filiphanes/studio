# dmx-host — the DMX extension's backend: the dmx-engine C core (src/) on
# zenoh-pico (host/). `node ext/dmx/install.mjs` fetches zenoh-pico and runs
# this Makefile; by hand:
#
#   make                 .build/dmx-host (needs .deps/zenoh-pico-$(ZP_VERSION)/, see install.mjs, and node
#                        for the description it carries, sdk/node/describe-bundle.mjs)
#   make test            the GDTF importer test (no zenoh-pico needed)
#   make clean           objects and binaries (keeps the downloaded zenoh-pico)
#
# Objects and binaries go to .build/, zenoh-pico's build and install prefix
# to .deps/ (both gitignored, both marked with CACHEDIR.TAG).

ifeq ($(origin CC),default)
  CC := clang
endif
# The core keeps dmx-engine's flags (-std=c99; it is also compiled to WASM).
CFLAGS  ?= -O2 -std=c99 -Wall -Wextra -Wpedantic -fno-math-errno
# The host uses zenoh-pico's C11 generic macros (z_move/z_loan/z_drop).
HOST_CFLAGS ?= -O2 -std=gnu11 -Wall -Wextra -fno-math-errno
LDLIBS  ?= -lm -lpthread
# Extra flags for every compile, link and the zenoh-pico build: install.mjs --target darwin-amd64 on an Apple
# Silicon Mac passes `-arch x86_64` (with B, ZP_BLD and ZP_PFX of that target's own, so the builds never mix).
ARCH_FLAGS ?=
CFLAGS      += $(ARCH_FLAGS)
HOST_CFLAGS += $(ARCH_FLAGS)

ZP_VERSION := 1.10.2
DEPS    := .deps
B       := .build
ZP_SRC  := $(DEPS)/zenoh-pico-$(ZP_VERSION)
ZP_BLD  := $(DEPS)/zenoh-pico-build
ZP_PFX  := $(DEPS)/zenoh-pico
ZP_LIB  := $(ZP_PFX)/lib/libzenohpico.a

UNAME := $(shell uname)
ifeq ($(UNAME),Darwin)
  ETCPAL_OS := macos
  ZP_OS     := -DZENOH_MACOS
  OS_LIBS   := -framework CoreFoundation -framework SystemConfiguration
else
  ETCPAL_OS := linux
  ZP_OS     := -DZENOH_LINUX
  OS_LIBS   :=
endif

I_CORE   := -Isrc -Isrc/dag -Isrc/common
I_SERVER := -Isrc/server -Isrc/server/deps $(I_CORE)

# ── vendored sACN stack (src/server/deps — see VENDOR_SACN.md) ─────────
SACN_DEPS := src/server/deps
SACN_INC  := -I$(SACN_DEPS)/sacn/include -I$(SACN_DEPS)/sacn/src \
             -I$(SACN_DEPS)/etcpal/src -I$(SACN_DEPS)/etcpal/include \
             -I$(SACN_DEPS)/etcpal/include/os/$(ETCPAL_OS)
SACN_SRC  := $(shell find $(SACN_DEPS)/sacn/src -name '*.c' | sort) \
             $(shell find $(SACN_DEPS)/etcpal/src/etcpal -name '*.c' | sort) \
             $(shell find $(SACN_DEPS)/etcpal/src/os/$(ETCPAL_OS) -name '*.c' | sort)
SACN_OBJ  := $(patsubst $(SACN_DEPS)/%.c,$(B)/deps/%.o,$(SACN_SRC))

CORE_OBJ   := $(B)/dmx_show.o $(B)/dag/dmxe.o
TREE_OBJ   := $(B)/server/tree_enums.o $(B)/server/tree_addr.o \
              $(B)/server/tree_leaf.o $(B)/server/tree_proto.o $(B)/server/tc_clock.o
GDTF_OBJ   := $(B)/server/gdtf_import.o $(B)/server/gdtf_media.o $(B)/server/media.o \
              $(B)/server/zipread.o $(B)/server/xmlread.o $(B)/server/deps/puff.o
OUT_OBJ    := $(B)/artnet.o $(B)/sacn.o $(SACN_OBJ)
JSON_OBJ   := $(B)/server/deps/yyjson.o
HOST_SRC   := $(wildcard host/*.c)
HOST_OBJ   := $(patsubst host/%.c,$(B)/host/%.o,$(HOST_SRC))
HOST_HDR   := $(wildcard host/*.h)
# What the engine says it is (host/description.h): generated from the extension folder on every build, written only
# when it changed (sdk/node/describe-bundle.mjs), so it recompiles only then.
DESC_OBJ   := $(B)/description.o

TREE_HDR := src/server/tree.h src/server/tree_priv.h src/dmx_show.h src/dmx_show_internal.h src/server/tc_clock.h

.PHONY: all zenoh-pico test clean FORCE
all: $(B)/dmx-host

$(B)/CACHEDIR.TAG:
	@mkdir -p $(B)
	@printf 'Signature: 8a477f597d28d172789f06886806bc55\n# dmx-host build output (ext/dmx/engine/Makefile)\n' > $@

# ── zenoh-pico: static library, client only, no examples/tests ─────────
# FRAG_MAX_SIZE lifts the 4 KiB default cap on a fragmented message (show
# records, storage replies); the batch size matches the router's.
zenoh-pico: $(ZP_LIB)
$(ZP_LIB):
	@test -d $(ZP_SRC) || { echo "$(ZP_SRC) is missing: run node ext/dmx/install.mjs (it downloads zenoh-pico $(ZP_VERSION))"; exit 1; }
	@mkdir -p $(DEPS)
	@test -f $(DEPS)/CACHEDIR.TAG || printf 'Signature: 8a477f597d28d172789f06886806bc55\n# zenoh-pico download and build (ext/dmx/install.mjs)\n' > $(DEPS)/CACHEDIR.TAG
	cmake -S $(ZP_SRC) -B $(ZP_BLD) -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_COMPILER=$(CC) -DCMAKE_C_FLAGS="$(ARCH_FLAGS)" \
	    -DBUILD_SHARED_LIBS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_TESTING=OFF -DBUILD_TOOLS=OFF \
	    -DBUILD_INTEGRATION=OFF -DZ_FEATURE_MULTI_THREAD=1 -DZ_FEATURE_LIVELINESS=1 \
	    -DZ_FEATURE_QUERY=1 -DZ_FEATURE_QUERYABLE=1 -DZ_FEATURE_LOCAL_SUBSCRIBER=0 \
	    -DFRAG_MAX_SIZE=16777216 -DBATCH_UNICAST_SIZE=65535 \
	    -DCMAKE_INSTALL_PREFIX=$(abspath $(ZP_PFX)) -DCMAKE_INSTALL_LIBDIR=lib
	cmake --build $(ZP_BLD) --config Release --parallel
	cmake --install $(ZP_BLD) --config Release

# ── dmx-host ──────────────────────────────────────────────────────────
$(B)/dmx-host: $(ZP_LIB) $(HOST_OBJ) $(DESC_OBJ) $(CORE_OBJ) $(TREE_OBJ) $(GDTF_OBJ) $(OUT_OBJ) $(JSON_OBJ)
	@echo "LD $@"
	@$(CC) $(ARCH_FLAGS) -o $@ $(HOST_OBJ) $(DESC_OBJ) $(CORE_OBJ) $(TREE_OBJ) $(GDTF_OBJ) $(OUT_OBJ) $(JSON_OBJ) $(ZP_LIB) $(OS_LIBS) $(LDLIBS)

$(B)/host/%.o: host/%.c $(HOST_HDR) $(TREE_HDR) $(ZP_LIB) | $(B)/CACHEDIR.TAG
	@mkdir -p $(dir $@)
	$(CC) $(HOST_CFLAGS) -DZENOH_C_STANDARD=11 $(ZP_OS) -Ihost $(I_SERVER) -I$(ZP_PFX)/include -c -o $@ $<

$(B)/description.c: FORCE | $(B)/CACHEDIR.TAG
	@node ../../../sdk/node/describe-bundle.mjs .. --c $@
$(B)/description.o: $(B)/description.c host/description.h
	$(CC) $(HOST_CFLAGS) -Ihost -c -o $@ $<

$(B)/dmx_show.o: src/dmx_show.c src/dmx_show.h src/dmx_show_internal.h src/dag/dmxe.h | $(B)/CACHEDIR.TAG
	$(CC) $(CFLAGS) $(I_CORE) -c -o $@ $<
$(B)/dag/dmxe.o: src/dag/dmxe.c src/dag/dmxe.h src/common/dmxe_math.h | $(B)/CACHEDIR.TAG
	@mkdir -p $(dir $@)
	$(CC) $(CFLAGS) $(I_CORE) -c -o $@ $<

$(B)/server/%.o: src/server/%.c $(TREE_HDR) | $(B)/CACHEDIR.TAG
	@mkdir -p $(dir $@)
	$(CC) $(CFLAGS) $(I_SERVER) -c -o $@ $<

# third-party code: warnings relaxed
$(B)/server/deps/puff.o: src/server/deps/puff.c src/server/deps/puff.h | $(B)/CACHEDIR.TAG
	@mkdir -p $(dir $@)
	$(CC) $(CFLAGS) -w -c -o $@ $<
$(B)/server/deps/yyjson.o: src/server/deps/yyjson.c src/server/deps/yyjson.h | $(B)/CACHEDIR.TAG
	@mkdir -p $(dir $@)
	$(CC) $(CFLAGS) -c -o $@ $<

$(B)/artnet.o: src/artnet.c src/artnet.h | $(B)/CACHEDIR.TAG
	$(CC) $(CFLAGS) $(I_SERVER) -c -o $@ $<
$(B)/sacn.o: src/sacn.c src/sacn.h | $(B)/CACHEDIR.TAG
	$(CC) $(CFLAGS) $(I_SERVER) $(SACN_INC) -c -o $@ $<
$(B)/deps/%.o: $(SACN_DEPS)/%.c | $(B)/CACHEDIR.TAG
	@mkdir -p $(dir $@)
	$(CC) -O2 -std=c99 -w $(ARCH_FLAGS) $(SACN_INC) -c -o $@ $<

# ── tests ─────────────────────────────────────────────────────────────
# GDTF fixture-type importer: synthetic in-memory .gdtf zips → dmx_show
# fixture types; exit code = failure count.
$(B)/test_gdtf: src/server/test_gdtf.c $(GDTF_OBJ) $(CORE_OBJ)
	$(CC) $(CFLAGS) $(I_SERVER) -o $@ src/server/test_gdtf.c $(GDTF_OBJ) $(CORE_OBJ) -lm
test: $(B)/test_gdtf
	cd $(B) && ./test_gdtf

clean:
	rm -rf $(B)
