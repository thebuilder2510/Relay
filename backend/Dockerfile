FROM node:22-alpine

# Set default development environment variables
ENV NODE_ENV=development \
    PORT=3000

WORKDIR /app

# Ensure non-root node user owns /app directory
RUN chown -R node:node /app

# Switch to non-root node user
USER node

# Copy package specifications with node:node ownership
COPY --chown=node:node package*.json ./

# Clean installation of production dependencies
RUN npm ci --omit=dev

# Copy application source and migrations with node:node ownership
COPY --chown=node:node src ./src
COPY --chown=node:node database ./database

# Expose HTTP/WebSocket port
EXPOSE 3000

# Default entrypoint for backend API
CMD ["node", "src/index.js"]
