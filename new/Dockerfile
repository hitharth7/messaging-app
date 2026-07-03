# Switch to a Debian-based slim image to resolve ARM64/OpenSSL conflicts
FROM node:20-slim

# Install OpenSSL required by Prisma
RUN apt-get update && apt-get install -y openssl

WORKDIR /usr/src/app

COPY package*.json ./
RUN npm install

COPY . .

# Generate Prisma client for the Debian architecture
RUN npx prisma generate

EXPOSE 3000

CMD ["node", "server.js"]