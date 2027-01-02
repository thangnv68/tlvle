FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js ./
COPY public ./public

# Tạo thư mục data để mount volume lưu dữ liệu ngày
RUN mkdir -p /app/data && chown -R node:node /app

USER node

EXPOSE 8080

ENV PORT=8080
ENV UUID=d342d11e-d424-4583-b36e-524ab1f0afa4
ENV WSPATH=/vless
ENV ADMIN_USER=admin
ENV ADMIN_PASS=admin888

CMD ["node", "server.js"]