FROM node:26-alpine
WORKDIR /app
RUN npm install --global pnpm@12.11.2
COPY package.json package-lock.json Makefile ./
RUN apk add --no-cache make git
RUN make setup
COPY . .
ENV HOST=0.0.0.0 PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=2s --timeout=2s --retries=15 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["make", "start"]
