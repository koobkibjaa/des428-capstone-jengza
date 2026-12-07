FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY index.js otel.cjs ./
EXPOSE 4001
CMD ["node", "--require", "./otel.cjs", "index.js"]