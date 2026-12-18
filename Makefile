.PHONY: install build up down test lint
compose = docker compose -p myrmivo-dev --env-file .env -f client/compose.yaml
install:
	npm ci
build:
	npm run build -w web
	npm run build -w client
	cd server && go build -o ../dist/myrmivo ./cmd/myrmivo
.env:
	umask 077 && echo MYRMIVO_DB_PASSWORD=$$(openssl rand -hex 32) > .env
up: .env
	@grep -q "^MYRMIVO_OWNER_TOKEN=" .env || (umask 077; echo MYRMIVO_OWNER_TOKEN=$$(openssl rand -hex 32) >> .env)
	@grep -q "^MYRMIVO_CONNECTOR_TOKEN=" .env || (umask 077; echo MYRMIVO_CONNECTOR_TOKEN=$$(openssl rand -hex 32) >> .env)
	docker build --target web -t myrmivo-web-dev:local .
	docker build -t myrmivo-dev:local .
	$(compose) up -d
	curl --silent --show-error --fail --retry 20 --retry-all-errors --retry-delay 1 http://127.0.0.1:17891/ready
down: .env
	$(compose) down
test: build
	cd server && go test ./...
	node --test client/test/*.mjs
lint: build
	npm run lint --workspaces
	cd server && go vet ./...

.PHONY: integration
integration:
	@set -e; trap 'docker compose -p myrmivo-integration -f tests.compose.yaml down' EXIT; docker compose -p myrmivo-integration -f tests.compose.yaml up --build --exit-code-from test

.PHONY: chat
chat:
	@node --env-file=.env -e 'require("child_process").execFileSync("open",["http://127.0.0.1:17891/#"+process.env.MYRMIVO_OWNER_TOKEN])'

.PHONY: demo demo-claude demo-codex demo-login-codex demo-status demo-stop
demo: up
	npm run build -w client
	node scripts/demo.mjs demo
demo-claude demo-codex demo-login-codex demo-status demo-stop:
	@node scripts/demo.mjs $@
