# opensac build system.
#
# `npm run` is the interface for day-to-day development; this Makefile is the
# interface for releases. A release is a single platform-independent npm package
# (plain JS, bundled with esbuild and run on Node), not per-platform compiled
# binaries: `node-build` produces $(NODE_DIR), `node-pack` inspects it,
# `node-verify` installs and drives the packed artifact, and the
# `node-publish-*` targets push it to a registry only after that verification.
#
# Publish targets are slow and hit a shared registry. Run them only when you
# intend to cut a release.

NODE ?= node
NPM ?= npm
DOCKER ?= docker
DOCKER_IMAGE ?= ghcr.io/startvibecoding/opensac
NPM_REGISTRY ?= https://registry.npmjs.org
NPM_REGISTRY_GITHUB ?= https://npm.pkg.github.com
DIST_DIR := dist
NODE_DIR := $(DIST_DIR)/node
DOCKER_TAG ?= local

# The package publishes unscoped as `opensac-installer` (the bare `opensac` is
# rejected by npm as too similar to `openai`). `NODE_SCOPE=@owner` is optional and
# publishes `@owner/opensac-installer` instead; GitHub Packages requires it.
NODE_SCOPE ?=

# The product version follows the newest `v*` git tag, falling back to the
# package.json version, and is embedded into the published package at build time.
VERSION := $(shell $(NODE) scripts/version.ts 2>/dev/null)

.PHONY: help node-build node-pack node-verify node-publish node-publish-pre \
        node-publish-github webui-bundle install run run-web test test-arch test-all \
        check lint fmt check-fmt fuzz version clean clean-all docker-build

help:
	@echo "opensac build system"
	@echo ""
	@echo "Release targets (npm, platform-independent JS):"
	@echo "  node-build            Build the Node package into $(NODE_DIR)/"
	@echo "  node-pack             Build and pack a tarball into $(DIST_DIR)/npm/"
	@echo "  node-verify           Build, pack, and black-box verify the installed package"
	@echo "  node-publish          Verify, then publish $(NODE_DIR) under the latest tag"
	@echo "  node-publish-pre      Publish $(NODE_DIR) under the next tag"
	@echo "  node-publish-github   Publish a scoped build to GitHub Packages (NODE_SCOPE=@owner)"
	@echo "  (npmjs publishes opensac-installer; the bare name 'opensac' collides with 'openai')"
	@echo ""
	@echo "Development targets:"
	@echo "  install          Build the Node package and install the CLI globally"
	@echo "  run              Start the TUI from source"
	@echo "  run-web          Start the WebUI from source (Core + WebUI on one origin)"
	@echo "  test             Run the test suite"
	@echo "  test-arch        Run the architecture guard tests"
	@echo "  test-all         Run the test suite and the architecture guards"
	@echo "  check            Type check src/, sdk/, examples/, and scripts/"
	@echo "  lint             Run the linter"
	@echo "  fmt              Format the repository"
	@echo "  check-fmt        Verify formatting without writing changes"
	@echo "  fuzz             Run the property-based tests"
	@echo "  version          Print the version a build would embed"
	@echo ""
	@echo "Other targets:"
	@echo "  docker-build    Build the local container image"
	@echo "  clean           Remove build output"
	@echo "  clean-all       Remove build output, including dist/ and packed tarballs"
	@echo "  help            Show this help"

# Release

node-build:
	$(NPM) run build:node
	@if [ -n "$(NODE_SCOPE)" ]; then \
		$(NODE) scripts/build_node.ts --scope=$(NODE_SCOPE); \
	fi

node-pack:
	$(NPM) run pack:node

# The WebUI bundle is shipped inside the Node package, so a release must build
# it before the package is assembled.
webui-bundle:
	$(NPM) run webui:storyboard

# What a release actually ships: the tarball is installed into a throwaway npm
# prefix and driven as a user would drive it (version, doctor, plugins, `web`,
# `acp`). A publish target cannot run until this passes.
node-verify: webui-bundle
	@if [ -n "$(NODE_SCOPE)" ]; then \
		$(NODE) scripts/build_node.ts --scope=$(NODE_SCOPE); \
	else \
		$(NPM) run build:node; \
	fi
	$(NODE) scripts/pack_node.ts
	$(NODE) scripts/smoke_installed.ts

node-publish: node-verify
	$(NODE) scripts/npm_publish_if_needed.ts \
		--tag latest --registry $(NPM_REGISTRY) $(NODE_DIR) \
		$(if $(NODE_SCOPE),-- --access public)

node-publish-pre: node-verify
	$(NODE) scripts/npm_publish_if_needed.ts \
		--tag next --registry $(NPM_REGISTRY) $(NODE_DIR) \
		$(if $(NODE_SCOPE),-- --access public)

node-publish-github: node-verify
	@if [ -z "$(NODE_SCOPE)" ]; then \
		echo "NODE_SCOPE is required, e.g. make node-publish-github NODE_SCOPE=@owner"; \
		exit 1; \
	fi
	$(NODE) scripts/npm_publish_if_needed.ts \
		--tag latest --registry $(NPM_REGISTRY_GITHUB) $(NODE_DIR)

# Development

# The root package.json is a private workspace without a `bin` entry, so
# `npm link` installs no command. Build the platform-independent package
# into $(NODE_DIR) and install that globally. `--install-links` makes npm
# copy the tree and fetch its declared dependencies instead of symlinking
# back into dist/, so the CLI survives `make clean` and repo changes.
install:
	$(NPM) run build:node
	$(NPM) install -g --install-links ./$(NODE_DIR)

run:
	$(NPM) start

run-web:
	$(NPM) start -- web

test:
	$(NPM) test

test-arch:
	$(NPM) run test:architecture

# `npm test` already includes src/architecture; this alias exists so a release
# checklist can name the guard explicitly.
test-all: test test-arch

check:
	$(NPM) run check

lint:
	$(NPM) run lint

fmt:
	$(NPM) run fmt

check-fmt:
	$(NPM) run fmt:check

fuzz:
	$(NPM) run fuzz

version:
	@echo $(VERSION)

# Container image

docker-build:
	$(DOCKER) build --build-arg VERSION=$(VERSION) \
		-t $(DOCKER_IMAGE):$(DOCKER_TAG) -t $(DOCKER_IMAGE):local .

# Clean

clean:
	rm -rf bin/ $(DIST_DIR)/node $(DIST_DIR)/npm

clean-all: clean
	rm -rf $(DIST_DIR)
