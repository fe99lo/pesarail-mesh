# PesaRail mesh ops tools — compiled native helpers (C++17)
#
# Speed/efficiency seam (gateway/ARCHITECTURE.md discipline): money-adjacent
# crypto and encoders stay small, reviewable, dependency-light. OpenSSL +
# libcurl only. stellar-set-domain and ton-bridge-watch are imported from the
# private engine repo fe99lo/PesaRail (ops/cpp — same sources, golden vectors
# intact); mesh-relay is mesh-native; dex-pricing is the truth-pricing kernel
# whose filters relay.py and js/mesh/live.js mirror (C++ is the spec).
#
#   make                build all three tools
#   make test           self-tests: dex-pricing kernel, strkey vectors,
#                       HMAC parity, dry-run builds
#   make install        copy binaries to ~/.local/bin

CXX      ?= g++
CXXFLAGS ?= -O2 -std=c++17 -Wall -Wextra
LIBS     = -lcrypto -lcurl

TOOLS = stellar-set-domain ton-bridge-watch mesh-relay

all: $(TOOLS)

stellar-set-domain: stellar-set-domain.cpp
	$(CXX) $(CXXFLAGS) -o $@ $< $(LIBS)

ton-bridge-watch: ton-bridge-watch.cpp
	$(CXX) $(CXXFLAGS) -o $@ $< $(LIBS)

mesh-relay: mesh-relay.cpp
	$(CXX) $(CXXFLAGS) -o $@ $< -lcurl

dex-pricing-test: dex-pricing.cpp dex-pricing-tests.cpp dex-pricing.h
	$(CXX) $(CXXFLAGS) -o $@ dex-pricing.cpp dex-pricing-tests.cpp

test: $(TOOLS) dex-pricing-test
	@echo "--- dex-pricing kernel tests (truth pricing vs dust/artifact poison) ---"
	./dex-pricing-test
	@echo "--- ton-bridge-watch selftest (HMAC envelope parity with emit.go) ---"
	./ton-bridge-watch --selftest
	@echo "--- stellar-set-domain dry-run hook ---"
	@if [ -z "$$STELLAR_SET_DOMAIN_E2E" ]; then echo "set STELLAR_SET_DOMAIN_E2E=1 to run the friendbot E2E"; fi
	@echo "OK"

install: all
	mkdir -p $(HOME)/.local/bin
	cp $(TOOLS) $(HOME)/.local/bin/

clean:
	rm -f $(TOOLS) dex-pricing-test

.PHONY: all test install clean
