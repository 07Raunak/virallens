FROM node:22-alpine AS base
WORKDIR /app
COPY package.json package-lock.json* ./
COPY apps/api/package.json apps/api/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN npm install --workspaces --include-workspace-root
COPY . .
RUN npm run build --workspace apps/api
EXPOSE 4000
CMD ["sh", "-c", "npm run migrate --workspace apps/api && npm run start --workspace apps/api"]
