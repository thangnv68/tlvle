# Sử dụng base image Node.js Alpine nhẹ và ổn định
FROM node:20-alpine

# Thiết lập thư mục làm việc
WORKDIR /app

# Sao chép file cấu hình và cài đặt dependencies
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Sao chép mã nguồn và thư mục public
COPY server.js ./
COPY public ./public

# Chạy với quyền non-root user (Bảo mật container)
USER node

# Cổng mặc định
EXPOSE 8080

# Thiết lập biến môi trường mặc định
ENV PORT=8080
ENV UUID=d342d11e-d424-4583-b36e-524ab1f0afa4

# Lệnh khởi chạy
CMD ["node", "server.js"]