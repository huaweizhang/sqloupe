# sqloupe — build, develop and test.
#
#   make            build the single binary into bin/sqloupe
#   make run        build and run bin/sqloupe
#   make dev        Go API + Vite dev server with hot reload (http://localhost:5173)
#   make test       unit tests (Go + TypeScript) and type checks
#   make test-db    also run the engine tests against real servers (see below)
#   make release    archives for every platform into dist/ (VERSION=v0.1.0)

DEV_DATA ?= $(or $(TMPDIR),/tmp/)sqloupe-dev
BIN      := bin/sqloupe

.PHONY: build run web deps dev test test-db release clean

VERSION  ?= dev

build: web
	go build -trimpath -ldflags "-s -w -X main.version=$(VERSION)" -o $(BIN) .

run: build
	exec ./$(BIN) $(ARGS)

web: deps
	cd web && npm run build

deps:
	@test -d web/node_modules || (cd web && npm ci)

dev: deps
	@echo "UI: http://localhost:5173   (dev data: $(DEV_DATA))"
	@trap 'kill 0' EXIT; \
	  go run . -data "$(DEV_DATA)" -key-store=file -open=false -allow-origin http://localhost:5173 & \
	  cd web && npx vite

test: deps
	go vet ./...
	go test ./...
	cd web && npx tsc --noEmit && npx vitest run

# Point these at disposable servers, e.g.
#   docker run -d -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=pw postgres:16
#   docker run -d -p 127.0.0.1:53306:3306 -e MYSQL_ROOT_PASSWORD=pw -e MYSQL_DATABASE=test mysql:8
SQLOUPE_TEST_POSTGRES ?= postgres://postgres:pw@127.0.0.1:55432/postgres
SQLOUPE_TEST_MYSQL    ?= mysql://root:pw@127.0.0.1:53306/test

test-db:
	SQLOUPE_TEST_POSTGRES=$(SQLOUPE_TEST_POSTGRES) SQLOUPE_TEST_MYSQL=$(SQLOUPE_TEST_MYSQL) \
	  go test -race -count=1 ./internal/engine/

# Archives for every platform into dist/, e.g. make release VERSION=v0.1.0.
# Pushing a v* tag does this on GitHub (.github/workflows/release.yml).
release: web
	scripts/release.sh $(VERSION)

clean:
	rm -rf bin dist web/dist/assets web/dist/index.html web/dist/favicon.svg
