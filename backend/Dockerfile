FROM node:22-alpine

WORKDIR /app

COPY package*.json ./

RUN npm install --omit=dev

COPY database ./database

CMD ["node", "database/migrate.js"]
