FROM node:26-alpine
WORKDIR /app
RUN apk add --no-cache make git
RUN npm install --global pnpm@12.11.2
# Хранилище pnpm с пакетами incident-lab. Заполняется здесь, на сборке, пока сеть есть:
# у проверки сети нет, и установка в рабочей копии берёт пакеты отсюда (src/app-setup.ts).
# app-deps/ — копия package.json и pnpm-lock.yaml из incident-lab (make app-deps)
ENV APP_PNPM_STORE=/opt/incident-pnpm-store
COPY app-deps/package.json app-deps/pnpm-lock.yaml /tmp/app-deps/
RUN cd /tmp/app-deps \
    && pnpm install --frozen-lockfile --ignore-scripts --store-dir "$APP_PNPM_STORE" \
    && rm -rf /tmp/app-deps
COPY package.json package-lock.json Makefile ./
RUN make setup
COPY . .
ENV HOST=0.0.0.0 PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=2s --timeout=2s --retries=15 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["make", "start"]
