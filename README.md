# DevRoom Messaging Application

DevRoom is a premium, real-time developer collaboration and chat platform designed for modern tech teams. It features direct messages, role-based group rooms, contest rooms, custom code snippet syntax highlighting, and an integrated system architecture powered by Socket.io, Redis, Apache Kafka, and PostgreSQL.

---

## 🏗️ System Architecture

The following diagram illustrates how the frontend client, backend nodes, message brokers, caching layer, and relational database interact:

```mermaid
graph TD
    Client["React Frontend (Vite)"] <-->|Socket.io / HTTP| Nginx["Nginx Reverse Proxy (Docker)"]
    Nginx <--> Express["Express Server Node"]
    Express <-->|Prisma ORM| Postgres[("PostgreSQL Database")]
    Express <-->|Pub/Sub Message Sync| Redis[("Redis Cache & Pub/Sub")]
    Express <-->|Message Stream Logging| Kafka[("Apache Kafka + Zookeeper")]
```

---

## ✨ Features

*   **💬 Real-Time Messaging**: Dynamic duplex communication powered by `socket.io-client` on the frontend and `socket.io` on the server.
*   **🔐 End-to-End Encryption (E2EE) Foundation**: Built-in cryptographic foundation using the native browser Web Crypto API:
    *   **ECDH** key generation (P-256 curve) and public key sharing/exchange via database.
    *   **AES-GCM (256-bit)** encryption and decryption of messages on the client-side.
    *   *Note: Encryption is wired up but currently bypassed to allow immediate message viewing without persistent client key store dependencies. The framework is ready to be locked down.*
*   **💻 Code Snippet Highlighting**: Parse and render code blocks inline using a custom markup syntax:
    *   Format: `[javascript] console.log("Hello, DevRoom!"); [/javascript]`
    *   Syntax highlighting powered by `highlight.js` (using GitHub Dark aesthetics).
*   **👥 Role-Based Group Rooms**: Create rooms, select members, and manage roles dynamically:
    *   Roles: `OWNER`, `ADMIN`, `MEMBER`.
*   **🏆 Contest Rooms**: Specialized rooms created for coding contests. Features include a pinned problem description URL (`pinnedProblemUrl`) and automated expiry timers (`expiresAt`).
*   **✔️ Delivery & Read Receipts**: Track message states (`SENT`, `DELIVERED`, `READ`) in real-time across conversations.
*   **🚀 Scalable Infrastructure**:
    *   **Redis Pub/Sub**: Synthesizes and synchronizes message distribution across multiple horizontally scaled Express nodes.
    *   **Apache Kafka**: Streams message payloads to ensure logs are stored reliably and asynchronously.
*   **🔒 Security & Rate Limiting**:
    *   PBKDF2 password hashing with cryptographically secure random salts.
    *   `express-rate-limit` configurations to prevent brute-forcing and spam on Auth and API endpoints.

---

## 📁 Project Structure

```text
messaging_app/
├── devroom-client/         # React + Vite Frontend App
│   ├── src/
│   │   ├── App.jsx         # Core app interface & socket handlers
│   │   ├── App.css         # Custom premium styling
│   │   ├── crypto.js       # Client WebCrypto API wrappers (E2EE)
│   │   └── main.jsx        # App entry point
│   ├── package.json
│   └── vite.config.js
│
├── new/                    # Node.js + Express Backend Server
│   ├── server.js           # Core backend web server & WebSocket handlers
│   ├── client.js           # Internal client/agent scripts
│   ├── crypto.js           # Server-side helper cryptographic routines
│   ├── prisma/
│   │   └── schema.prisma   # PostgreSQL Prisma Schema
│   ├── tests/              # Jest API & WebSocket tests
│   │   └── server.test.js
│   ├── Dockerfile          # Server Docker containerization
│   └── package.json
│
├── docker-compose.yml      # Local dev stack (Postgres, Redis, Kafka, Zookeeper)
├── docker-compose.prod.yml # Production multi-service stack (adds Nginx proxy)
├── nginx.conf              # Nginx configurations for reverse-proxy routing
└── README.md               # Main project documentation
```

---

## 🛠️ Local Development Setup

To run DevRoom locally on your machine, follow these steps:

### 1. Prerequisites
Ensure you have the following installed:
*   [Node.js](https://nodejs.org/) (v18+ recommended)
*   [Docker Desktop](https://www.docker.com/products/docker-desktop/) (for running Postgres, Redis, and Kafka)

### 2. Launch Local Infrastructure Services
Start the required database and brokers using the docker-compose file:
```bash
docker-compose up -d postgres redis zookeeper kafka
```

### 3. Backend Setup
1.  Navigate to the `new` directory:
    ```bash
    cd new
    ```
2.  Install dependencies:
    ```bash
    npm install
    ```
3.  Configure Environment Variables:
    Copy the example configuration file:
    ```bash
    cp .env.example .env
    ```
    *(Adjust ports or connection credentials inside `.env` if necessary).*
4.  Generate Prisma Client & Apply Database Migrations:
    ```bash
    npx prisma migrate dev --name init
    ```
5.  Start the Server:
    ```bash
    node server.js
    ```
    The server will start listening at `http://localhost:8080`.

### 4. Frontend Setup
1.  Navigate to the `devroom-client` directory:
    ```bash
    cd ../devroom-client
    ```
2.  Install dependencies:
    ```bash
    npm install
    ```
3.  Start the Vite Dev Server:
    ```bash
    npm run dev
    ```
    Open your browser and navigate to the local address displayed in your terminal (typically `http://localhost:5173`).

---

## 🐳 Docker Deployment Setup (Production)

To deploy the entire production stack (including Nginx reverse proxy, client build server, Express servers, and databases) in a containerized environment:

1.  Run the production compose build:
    ```bash
    docker-compose -f docker-compose.prod.yml up --build -d
    ```
2.  This command runs Nginx routing traffic dynamically to the correct ports:
    *   Frontend builds are served through Nginx.
    *   Backend endpoints and WebSocket sockets are proxied through `/api` and `/socket.io`.

---

## 🧪 Running Tests
To run unit and integration tests for the server endpoints, run the following in the `new` directory:
```bash
npm run test
```

---

## 📤 Publishing to GitHub

To securely upload this project to your GitHub account:

### Step 1: Initialize Git
Run these commands in the root of the project (`messaging_app/` folder):
```bash
# Initialize git repository
git init

# Verify that the ignored files (.env, node_modules) do not appear in the untracked list
git status
```

### Step 2: Add Files and Commit
```bash
# Add all files to staging
git add .

# Create the initial commit
git commit -m "feat: initial commit for DevRoom messaging app with github preparation"
```

### Step 3: Add Remote and Push
Create a **new public or private repository** on [GitHub](https://github.com/new). Do not check any initialize checkboxes (like adding README or .gitignore) to prevent conflict. Then execute:
```bash
# Add remote origin
git remote add origin https://github.com/YOUR_GITHUB_USERNAME/YOUR_REPOSITORY_NAME.git

# Rename main branch (optional, recommended by GitHub)
git branch -M main

# Push code to GitHub
git push -u origin main
```
