# Debian-based image: the local embedding model (onnxruntime) needs glibc, so not Alpine
FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
ENV MODEL_CACHE=/app/.cache/models
EXPOSE 8080
CMD ["node", "src/server.js"]
