# Relay V1 Local Infrastructure Guide

This guide describes how to manage the local Docker Compose infrastructure for Relay V1 (PostgreSQL 16, Redis 7, and the one-shot migration runner).

---

## 1. Prerequisites

- Docker Desktop (running)
- Node.js v22+
- npm v10+

---

## 2. Environment Configuration

Copy the template configuration before starting:

```bash
cp .env.example .env
```

The default values are pre-configured for local containerized development.

---

## 3. Starting the Services

To start PostgreSQL and Redis in detached mode:

```bash
docker compose up -d postgres redis
```

To view service status and health:

```bash
docker compose ps
```

Both `postgres` and `redis` services should show `(healthy)`.

---

## 4. Running Migrations

Database migrations are executed as a separate, one-shot operation. They are **not** run inside the API application process.

### Running via Docker Compose (Isolated Container)

```bash
docker compose run --rm migration
```

### Running Locally (Host Node Process)

```bash
npm run migrate
```
*(or `npm run --prefix backend migrate`)*

---

## 5. Viewing Logs

To stream logs from all running services:

```bash
docker compose logs -f
```

To stream logs from PostgreSQL or Redis specifically:

```bash
docker compose logs -f postgres
docker compose logs -f redis
```

---

## 6. Accessing Containers via Shell & psql

### Access PostgreSQL via psql CLI

```bash
docker compose exec postgres psql -U postgres -d relay
```

Useful psql commands:
- `\dt`: List all tables in the current database.
- `SELECT * FROM schema_migrations;`: View applied migrations history.
- `\q`: Exit psql.

### Access Redis via redis-cli

```bash
docker compose exec redis redis-cli ping
```

---

## 7. Stopping the Services and Persistence

### Stopping Containers (Preserving Database State)

```bash
docker compose down
```

PostgreSQL data is stored in the Docker named volume `postgres_data`. Stopping or removing containers with `docker compose down` **preserves** all database tables, rows, and migration history.

### Destroying Containers and Volumes (Clean Reset)

> **Warning:** This destroys all local database data and volumes.

```bash
docker compose down -v
```
