.PHONY: help install build typecheck lint lint-fix format test test-integration audit clean all

help: ## Show this help message
	@echo "Available commands:"
	@awk 'BEGIN {FS = ":.*?## "} /^[a-zA-Z_-]+:.*?## / {printf "  %-16s %s\n", $$1, $$2}' $(MAKEFILE_LIST) | sort

install: ## Install dependencies and pre-commit hooks
	npm install
	pre-commit install

build: ## Build the plugin
	npm run build

typecheck: ## Type-check the sources
	npm run typecheck

lint: ## Lint sources, tests and scripts
	npm run lint

lint-fix: ## Lint with auto-fix
	npx biome check --write src tests scripts

format: ## Format sources, tests and scripts
	npm run format

test: ## Run unit tests
	npm test

test-integration: ## Run integration tests
	npm run test:integration

audit: ## Check dependencies for known vulnerabilities
	npm audit --audit-level=high

clean: ## Remove build artifacts
	rm -rf dist node_modules/.cache

all: lint typecheck build test ## Run every check
