FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
ENV PORT=3000
ENV CLOUD_MODE=true
EXPOSE 3000
CMD ["node", "server.js"]
