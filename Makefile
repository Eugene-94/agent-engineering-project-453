start:
	node --env-file-if-exists=.env src/server.ts

setup:
	npm ci

test:
	npx vitest run

lint:
	npx tsc --noEmit
	npx oxlint

# make run INPUT=var/run-input.json — один проход workflow (вход как у POST /check run)
run:
	node --env-file-if-exists=.env src/cli.ts run $(INPUT)

# Манифест зависимостей incident-lab для хранилища pnpm в образе (Docker не видит ../incident-lab).
# Перезапустите после обновления шаблона и пересоберите образ
INCIDENT_LAB ?= ../incident-lab
app-deps:
	mkdir -p app-deps
	cp $(INCIDENT_LAB)/package.json $(INCIDENT_LAB)/pnpm-lock.yaml app-deps/

# Заполнить локальное хранилище var/pnpm-store (нужна сеть, один раз)
app-store: app-deps
	cd app-deps && pnpm_config_manage_package_manager_versions=false pnpm install --frozen-lockfile --ignore-scripts --store-dir $(CURDIR)/var/pnpm-store
	rm -rf app-deps/node_modules

.PHONY: setup start test lint run app-deps app-store