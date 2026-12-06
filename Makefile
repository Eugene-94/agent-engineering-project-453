start:
	node --env-file-if-exists=.env src/server.ts

setup:
	npm ci

test:
	npx vitest run

lint:
	npx tsc --noEmit
	npx oxlint

.PHONY:
	setup start test lint