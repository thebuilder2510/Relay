# Relay V1 Database Specification

## 1. Database conventions

- PostgreSQL is the source of truth.
- Use PostgreSQL `uuid` identifiers.
- Use `timestamptz` for all timestamps and store UTC instants.
- Use `snake_case` table and column names.
- Use `pg` with parameterized raw SQL. No ORM or Prisma.
- Database migrations are ordered SQL files and are tracked in a `schema_migrations` table.
- Repository methods return mapped application objects; SQL remains inside repositories.
- All message content is trimmed and must be non-empty.

## 2. Entity model

```mermaid
erDiagram
  users ||--o{ messages : sends
  users ||--o{ messages : receives
  users ||--o{ group_members : joins
  groups ||--o{ group_members : contains
  users ||--o{ group_messages : sends
  groups ||--o{ group_messages : contains
  users ||--o{ direct_conversations : participates
  messages ||--o{ direct_conversations : "latest message"
```

Entities:
- `users`
- `messages` (direct messages)
- `direct_conversations`
- `groups`
- `group_members`
- `group_messages`

## 3. Proposed schema

The following is the V1 target schema. If existing migrations already exist, create forward migrations to reach this state. Do not edit migrations that have already been applied in shared environments.

### 3.1 users

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK, default `gen_random_uuid()` |
| name | text | NOT NULL, trimmed non-empty |
| number | varchar(16) | NOT NULL, UNIQUE, canonical E.164 |
| password_hash | text | NOT NULL |
| created_at | timestamptz | NOT NULL, default `now()` |
| updated_at | timestamptz | NOT NULL, default `now()` |

The application must parse international phone numbers with a maintained phone-number library, validate E.164 without a country allowlist, and normalize before insertion and lookup. Database uniqueness applies to the canonical stored value. E.164 allows at most 15 digits; the leading plus means `varchar(16)` is sufficient. Add an index on `(created_at, id)` for stable user-directory keyset pagination.

### 3.2 messages

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK, client-generated UUID |
| sender_id | uuid | NOT NULL, FK users(id) ON DELETE RESTRICT |
| receiver_id | uuid | NOT NULL, FK users(id) ON DELETE RESTRICT |
| content | varchar(4000) | NOT NULL, trimmed length 1..4000 |
| created_at | timestamptz | NOT NULL, default `now()` |
| delivered_at | timestamptz | NULL until delivery transition |
| read_at | timestamptz | NULL until read transition |

Constraints:
- `sender_id <> receiver_id`
- `length(trim(content)) BETWEEN 1 AND 4000`
- `read_at IS NULL OR delivered_at IS NOT NULL`
- `delivered_at IS NULL OR delivered_at >= created_at` (if application timestamp policy guarantees this; otherwise omit this check to avoid clock-skew problems)
- `read_at IS NULL OR read_at >= created_at` (same clock-skew caveat)

Indexes:
```sql
CREATE INDEX idx_messages_sender_receiver_created
ON messages (sender_id, receiver_id, created_at, id);

CREATE INDEX idx_messages_receiver_sender_created
ON messages (receiver_id, sender_id, created_at, id);

CREATE INDEX idx_messages_receiver_undelivered
ON messages (receiver_id, created_at)
WHERE delivered_at IS NULL;

CREATE INDEX idx_messages_sender_unread
ON messages (sender_id, created_at)
WHERE read_at IS NULL;
```

The first two support conversation history in both directions. The partial undelivered index supports reconnect delivery. The unread index is useful only if unread queries use this access pattern; retain it only if query plans and workload justify it.

### 3.3 groups

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK, default `gen_random_uuid()` |
| name | text | NOT NULL, trimmed non-empty |
| created_by | uuid | NOT NULL, FK users(id) ON DELETE RESTRICT |
| created_at | timestamptz | NOT NULL, default `now()` |
| updated_at | timestamptz | NOT NULL, default `now()` |

### 3.4 group_members

| Column | Type | Constraints |
|---|---|---|
| group_id | uuid | NOT NULL, FK groups(id) ON DELETE CASCADE |
| user_id | uuid | NOT NULL, FK users(id) ON DELETE RESTRICT |
| role | text | NOT NULL, `ADMIN` or `MEMBER` |
| joined_at | timestamptz | NOT NULL, default `now()` |

Constraints and indexes:
```sql
PRIMARY KEY (group_id, user_id);
CHECK (role IN ('ADMIN', 'MEMBER'));

CREATE INDEX idx_group_members_user_group
ON group_members (user_id, group_id);
```

The primary key supports group membership lookups by group. The secondary index supports a user's group list.

### 3.5 group_messages

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK, client-generated UUID |
| group_id | uuid | NOT NULL, FK groups(id) ON DELETE CASCADE |
| sender_id | uuid | NOT NULL, FK users(id) ON DELETE RESTRICT |
| content | varchar(4000) | NOT NULL, trimmed length 1..4000 |
| created_at | timestamptz | NOT NULL, default `now()` |

Constraints:
- `length(trim(content)) BETWEEN 1 AND 4000`

Indexes:
```sql
CREATE INDEX idx_group_messages_group_created
ON group_messages (group_id, created_at, id);

CREATE INDEX idx_group_messages_sender_created
ON group_messages (sender_id, created_at);
```

### 3.6 direct_conversations

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK, default `gen_random_uuid()` |
| user1_id | uuid | NOT NULL, FK users(id) ON DELETE RESTRICT |
| user2_id | uuid | NOT NULL, FK users(id) ON DELETE RESTRICT |
| last_message_id | uuid | NOT NULL, FK messages(id) ON DELETE RESTRICT |
| last_message_at | timestamptz | NOT NULL |
| created_at | timestamptz | NOT NULL, default `now()` |
| updated_at | timestamptz | NOT NULL, default `now()` |

Constraints:
```sql
CONSTRAINT chk_direct_conversations_user_order CHECK (user1_id < user2_id);
CONSTRAINT uq_direct_conversations_users UNIQUE (user1_id, user2_id);
```

Indexes:
```sql
CREATE INDEX idx_direct_conversations_user1
ON direct_conversations (user1_id, last_message_at DESC, id DESC);

CREATE INDEX idx_direct_conversations_user2
ON direct_conversations (user2_id, last_message_at DESC, id DESC);
```

Canonical participant ordering (`user1_id < user2_id`) guarantees that exactly one row exists per pair. Composite indexes support efficient keyset pagination for either participant.

## 4. Message ID and idempotency contract

Message IDs are generated by the client as UUIDs before sending. This allows the client to retry the same logical send after a timeout or reconnect.

For direct messages:
- On first insert, persist `id`, `sender_id`, `receiver_id`, and normalized `content`.
- On primary-key conflict, load the existing row.
- If existing `sender_id`, `receiver_id`, and normalized `content` match the retry, return the existing row as an idempotent success.
- If any differ, return a conflict. Never overwrite the existing row.
- A retry must not create another row or republish `receive_message`.

For group messages, use the same rule with `sender_id`, `group_id`, and normalized `content`.

The primary key is the collision detector. The service decides whether a collision is a valid retry or a conflicting reuse.

## 5. Direct-message query patterns

### 5.1 Conversation history

The query must group the two participant directions before applying the cursor predicate. Use a derived conversation filter to avoid SQL precedence mistakes:

```sql
SELECT id, sender_id, receiver_id, content, created_at, delivered_at, read_at,
       to_char(created_at AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
FROM messages
WHERE (
  (sender_id = $1 AND receiver_id = $2)
  OR
  (sender_id = $2 AND receiver_id = $1)
)
AND (
  $3::timestamptz IS NULL
  OR (created_at, id) < ($3::timestamptz, $4::uuid)
)
ORDER BY created_at DESC, id DESC
LIMIT $5; -- requested limit + 1
```

The service trims the extra row, sets `hasMore`, creates `nextBefore` from the oldest returned row, and reverses the returned page into ascending chronological order. The cursor encodes both `created_at` and `id`; using both provides deterministic ordering when timestamps tie.

### 5.2 Group message history

```sql
SELECT id, group_id, sender_id, content, created_at,
       to_char(created_at AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
FROM group_messages
WHERE group_id = $1
  AND (
    $2::timestamptz IS NULL
    OR (created_at, id) < ($2::timestamptz, $3::uuid)
  )
ORDER BY created_at DESC, id DESC
LIMIT $4; -- requested limit + 1
```

Apply the same `limit + 1`, `hasMore`, `nextBefore`, and reverse-to-ascending response procedure.

### 5.2 Reconnect delivery

Within a short transaction:
```sql
UPDATE messages
SET delivered_at = COALESCE(delivered_at, now())
WHERE receiver_id = $1
  AND delivered_at IS NULL
RETURNING id, sender_id;
```

Group returned IDs by sender after the transaction commits, then publish `delivered_messages`. If the notification fails, the timestamp remains committed. Since V1 has no outbox, the sender can reconcile through history.

### 5.3 Read receipt and delivery transition

The read operation must identify which rows were newly delivered by this same operation. Use one transaction and a row-locking CTE (or equivalent single-statement design) so the `was_undelivered` flag is derived from database state, not client input:

```sql
WITH eligible AS (
  SELECT id, (delivered_at IS NULL) AS was_undelivered
  FROM messages
  WHERE id = ANY($1::uuid[])
    AND sender_id = $2
    AND receiver_id = $3
    AND read_at IS NULL
  FOR UPDATE
), updated AS (
  UPDATE messages AS m
  SET read_at = now(),
      delivered_at = COALESCE(m.delivered_at, now())
  FROM eligible AS e
  WHERE m.id = e.id
  RETURNING m.id, m.sender_id, e.was_undelivered
)
SELECT id, sender_id, was_undelivered FROM updated;
```

Parameters: `$1` unique requested IDs (maximum 100), `$2` expected original sender (`to` from validated payload), `$3` authenticated recipient ID. After commit, send `delivered_messages` to the sender for only rows where `was_undelivered=true`, then send `read_messages` for all rows actually updated. Both event ID sets come exclusively from database `RETURNING` results. If no row was updated, emit no receipt. This closes the race where reading a pending message would otherwise set `delivered_at` and cause reconnect reconciliation to skip the sender's delivery notification.

### 5.4 Direct conversations listing

Direct conversations are retrieved by filtering on either participant column with keyset pagination:
```sql
SELECT
  c.id,
  c.user1_id,
  c.user2_id,
  c.last_message_id,
  c.last_message_at,
  c.created_at,
  c.updated_at,
  to_char(c.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_last_message_at,
  u.id AS other_user_id,
  u.name AS other_user_name,
  m.sender_id AS msg_sender_id,
  m.content AS msg_content,
  to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS msg_created_at
FROM direct_conversations c
JOIN users u ON u.id = CASE WHEN c.user1_id = $1 THEN c.user2_id ELSE c.user1_id END
JOIN messages m ON m.id = c.last_message_id
WHERE (c.user1_id = $1 OR c.user2_id = $1)
  AND (
    $2::timestamptz IS NULL
    OR (c.last_message_at, c.id) < ($2::timestamptz, $3::uuid)
  )
ORDER BY c.last_message_at DESC, c.id DESC
LIMIT $4; -- requested limit + 1
```

During message persistence, the conversation is atomically upserted using a monotonic update condition:
```sql
INSERT INTO direct_conversations (
  user1_id, user2_id, last_message_id, last_message_at, created_at, updated_at
)
VALUES ($1, $2, $3, $4, now(), now())
ON CONFLICT (user1_id, user2_id) DO UPDATE
SET
  last_message_id = EXCLUDED.last_message_id,
  last_message_at = EXCLUDED.last_message_at,
  updated_at = now()
WHERE
  direct_conversations.last_message_at < EXCLUDED.last_message_at
  OR (
    direct_conversations.last_message_at = EXCLUDED.last_message_at
    AND direct_conversations.last_message_id < EXCLUDED.last_message_id
  );
```

## 6. Group membership invariants

The database's unique membership key prevents duplicate membership rows. The service must enforce role authorization and the at-least-one-admin invariant inside a transaction.

For role-changing or member-removal operations:
1. Begin transaction.
2. Lock the group row (`SELECT ... FOR UPDATE`) to serialize membership administration for that group.
3. Verify caller is an admin.
4. Verify target membership exists.
5. If target is the last admin and the operation removes/demotes them, reject with `409 CONFLICT`. Promoting another member must be a separate, committed request before the last admin leaves, is removed, or is demoted. Explicit group deletion is a separate authorized operation.
6. Apply membership change.
7. Verify at least one admin remains.
8. Commit.

Do not rely on a non-transactional `COUNT(*)` check before the write. Concurrent admin removals could otherwise both pass.

## 7. Migration plan

Suggested clean-database migration sequence:
1. `001_create_users.sql`
2. `002_create_groups.sql`
3. `003_create_group_members.sql`
4. `004_create_messages.sql`
5. `005_create_group_messages.sql`
6. `006_add_integrity_constraints_and_indexes.sql`
7. `007_create_direct_conversations.sql`

Migration runner: `backend/database/migrate.js`.

- Run migrations as a one-shot Compose service, not automatically in every API process startup.
- Backend service starts only after the migration service exits successfully (`condition: service_completed_successfully`).
- The runner creates `schema_migrations` if absent, acquires a PostgreSQL advisory lock, reads applied filenames, and applies pending files in lexical order.
- Each migration runs in a transaction where PostgreSQL supports transactional DDL.
- Insert the migration filename into `schema_migrations` only after its SQL succeeds.
- On any error, roll back, release the advisory lock/client, exit non-zero, and prevent backend startup.
- Do not run the same migration concurrently from multiple backend replicas.
- Use forward-only migrations after deployment. Never edit an already-applied migration in a shared environment.

Package script:
```json
{
  "scripts": {
    "start": "node src/index.js",
    "dev": "nodemon src/index.js",
    "migrate": "node database/migrate.js"
  }
}
```

## 8. Deletion policy

Foreign-key policy is explicit and consistent:

| Reference | `ON DELETE` |
|---|---|
| `messages.sender_id -> users.id` | `RESTRICT` |
| `messages.receiver_id -> users.id` | `RESTRICT` |
| `groups.created_by -> users.id` | `RESTRICT` |
| `group_members.user_id -> users.id` | `RESTRICT` |
| `group_messages.sender_id -> users.id` | `RESTRICT` |
| `group_members.group_id -> groups.id` | `CASCADE` |
| `group_messages.group_id -> groups.id` | `CASCADE` |

V1 does not hard-delete users. Account deactivation is a separate future feature. This preserves message history and avoids accidentally deleting group membership or message records when a user row is removed. Deleting a group explicitly cascades its memberships and group messages.

## 9. SQL safety and performance

- Use placeholders (`$1`, `$2`, ...) for all values.
- Never interpolate user-provided identifiers or sort expressions. Whitelist any dynamic SQL fragments.
- Select only columns needed by the caller.
- Avoid N+1 queries for group recipients and message history.
- Validate query plans with `EXPLAIN (ANALYZE, BUFFERS)` using representative data before adding redundant indexes.
- Indexes increase write cost; retain only indexes tied to actual query patterns.
- Use transaction clients consistently for every query participating in one invariant.


## 10. Cursor precision contract

Do not construct cursor timestamps from `pg`'s ordinary `timestamptz` result, because the default parser returns a JavaScript `Date` and loses PostgreSQL's sub-millisecond precision.

For every history query, select this additional expression:
```sql
to_char(created_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
```

Build the opaque base64url cursor from `cursor_created_at` (a string) and `id`. On the next request, pass that timestamp string unchanged and cast it in SQL:
```sql
(created_at, id) < ($cursorTimestamp::timestamptz, $cursorId::uuid)
```

The cursor timestamp retains all six fractional digits. The normal `created_at` field may still be returned as an ISO timestamp for display, but it MUST NOT be used to construct the pagination cursor. Apply this to both direct and group message history.

## 11. `read_messages` request bound

The WebSocket `read_messages` command accepts `1..100` IDs. Define `READ_IDS_MAX=100` in validated configuration. Reject a larger list with `VALIDATION_ERROR`; deduplicate IDs before the SQL update. The ACK contains only IDs actually updated, from `RETURNING`.

## 12. Presence global index and migration note

Presence scripts maintain:
- `relay:presence:user:<userId>:connections`: sorted set of connection IDs scored by lease expiry in Unix milliseconds.
- `relay:presence:connection:<connectionId>`: companion key containing the user ID, with TTL.
- `relay:presence:active_users`: global sorted set of user IDs scored by the maximum connection expiry for that user.

All three structures are updated atomically by Lua scripts. No presence sweeper or online snapshot may use `KEYS` or keyspace-wide `SCAN`.

When adding/refreshing a connection, prune expired connection members for that user, update its connection score and companion key, then set the global user's score to the maximum remaining connection expiry. When removing a connection or sweeping an expired user, prune expired members, recompute the maximum score, and remove the user from `active_users` only if no unexpired connection remains.

The sweeper queries `ZRANGEBYSCORE relay:presence:active_users -inf <now>` to obtain users whose latest lease has expired, then invokes the atomic sweep script per user. The `online_users` snapshot reads members from the global sorted set after removing expired users due for cleanup. This makes enumeration bounded to the global index rather than Redis keyspace scanning.


## 13. User-directory pagination and identity constraints

The `users.number` column stores canonical E.164 values. International numbers are supported without a country allowlist; application validation uses a maintained phone-number parsing library. Uniqueness is enforced on the normalized value. Password policy is application-level and does not require database password columns beyond the Argon2id hash.

The user-directory endpoint must never issue an unbounded query. Apply search filters before pagination and use stable keyset ordering `(created_at, id)`, with default page size 50 and maximum 100. The cursor must preserve exact timestamp precision and UUID tie-breaker, following the same SQL-generated timestamp-string principle as message-history cursors. The query excludes the authenticated user, applies optional search filters before the cursor predicate, and returns `nextCursor` only when another page exists. Search is case-insensitive name-prefix matching only. Do not search by phone number or any other account identifier. The directory response exposes only `id` and `name`; it never returns phone numbers or other account identifiers.
