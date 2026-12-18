FROM node:22-slim

# tar / unzip 用来解压 3x-ui 与 EasyTier 的发布包；iproute2 供 EasyTier 的 TUN 模式使用
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tar unzip iproute2 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .

ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
EXPOSE 8080
CMD ["node", "container.js"]
