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

.PHONY: setup start test lint run