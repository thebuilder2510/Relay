# TASK-002: Database Schema and Migrations Learning Record

## 1. Task outcome
- **Goal:** Implement the approved PostgreSQL relational schema, constraints, deletion policies, and indexes as ordered, forward-only SQL migrations using the migration runner established in TASK-001.
- **Final status:** Passed verification
- **Related specifications:** `DATABASE.md` (Sections 1–8), `PROJECT_SPEC.md`, `ARCHITECTURE.md` (Section 3), `STEP_1_CHANGELOG.md`, `TEST.md`.

## 2. Concepts learned

### Concept 1: Keyset Keyset Pagination vs Offset Pagination
- **Explanation in my own words:** Instead of skipping rows with `OFFSET 50`, keyset pagination seeks directly to a specific record using indexed tuple comparisons: `(created_at, id) < ($cursorTimestamp::timestamptz, $cursorId::uuid)` ordered by `created_at DESC, id DESC`.
- **Where Relay uses it:** In `users` directory search (`idx_users_created_id`), direct message history (`idx_messages_sender_receiver_created`), and group message history (`idx_group_messages_group_created`).
- **Why this approach was chosen:** Keyset pagination maintains $O(1)$ query complexity regardless of scroll depth and eliminates duplicate/skipped items caused by concurrent inserts during pagination ("page drift"). The UUID tie-breaker ensures strict determinism even if timestamps match.
- **Important trade-offs or alternatives:** `OFFSET / LIMIT` pagination is easier to jump to arbitrary pages (e.g. "Page 10"), but causes severe performance degradation and drift under real-time concurrent writes.

### Concept 2: Sub-millisecond Microsecond Timestamps in PostgreSQL
- **Explanation in my own words:** PostgreSQL `timestamptz` records 6 digits of fractional precision (microseconds, $10^{-6}$s). JavaScript `Date` truncates timestamps to 3 fractional digits (milliseconds, $10^{-3}$s).
- **Where Relay uses it:** All message history and directory queries format cursor strings with `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.
- **Why this approach was chosen:** When high-volume messages arrive within the same millisecond, truncated timestamps cause keyset comparisons (`< $cursorTimestamp`) to skip messages sent within the remaining microseconds of that millisecond.
- **Important trade-offs or alternatives:** Truncated JavaScript ISO strings lose precision; encoding PostgreSQL's exact microsecond string into the cursor ensures zero message loss.

### Concept 3: Database Check Constraints as Enforced Invariants
- **Explanation in my own words:** Invariants defined directly within the database DDL to guarantee that no client, script, or bug can ever persist invalid relational data.
- **Where Relay uses it:**
  - `chk_messages_sender_not_receiver`: Prevents self-messaging (`sender_id <> receiver_id`).
  - `chk_messages_content_length`: Requires message content to have a trimmed length between 1 and 4000 characters.
  - `chk_messages_read_delivered`: Prevents a message from being marked read (`read_at IS NOT NULL`) if it has not been marked delivered (`delivered_at IS NOT NULL`).
  - `chk_group_members_role`: Restricts membership roles strictly to `ADMIN` or `MEMBER`.
- **Why this approach was chosen:** Express/Zod validations catch errors at the HTTP boundary, but database constraints provide unconditional consistency guarantees at the persistence layer.
- **Important trade-offs or alternatives:** Relying solely on application code allows bugs or race conditions to silently pollute database state.

### Concept 4: Deletion Policies (`RESTRICT` vs `CASCADE`)
- **Explanation in my own words:** Rules governing how foreign key references behave when a referenced row is deleted.
- **Where Relay uses it:**
  - `ON DELETE RESTRICT` for all `users(id)` foreign keys: Prevents hard-deleting users to preserve audit history and avoid accidentally dropping message archives.
  - `ON DELETE CASCADE` for all `groups(id)` foreign keys: When a group is explicitly deleted by an admin, its memberships (`group_members`) and messages (`group_messages`) are deleted transactionally.
- **Why this approach was chosen:** Matches the approved business specification: users are never deleted in V1 (account deactivation is a future feature), while group deletion is a clean, cascading cleanup.

### Concept 5: Partial Indexes for State Reconnection
- **Explanation in my own words:** An index containing only a filtered subset of rows specified by a `WHERE` predicate.
- **Where Relay uses it:** `idx_messages_receiver_undelivered` on `(receiver_id, created_at) WHERE delivered_at IS NULL`.
- **Why this approach was chosen:** Reconnecting clients query only undelivered messages. Over time, the overwhelming majority of messages will be delivered; a partial index remains tiny and cached in RAM.

## 3. Architecture and execution flow
- **Entry point:** `backend/database/migrate.js` executed via Node.js or Docker Compose.
- **Execution flow:**
  1. Runner connects to database and acquires advisory lock `847291847`.
  2. Reads `backend/database/migrations/*.sql` sorted lexically (`001` through `006`).
  3. Checks `schema_migrations` table for applied files.
  4. Applies each pending migration within its own transaction block (`BEGIN ... COMMIT`).
  5. Inserts file name into `schema_migrations` upon commit.
  6. Releases advisory lock and disconnects.
- **Modules and their responsibilities:**
  - `001_create_users.sql`: User identity, canonical E.164 phone number, keyset index.
  - `002_create_groups.sql`: Group entity and creator foreign key.
  - `003_create_group_members.sql`: Composite membership relation, admin/member role check, cascade on group delete.
  - `004_create_messages.sql`: Direct messaging schema, UUID PK, self-DM restriction, length check, read-delivered dependency check.
  - `005_create_group_messages.sql`: Group messaging schema, UUID PK, cascade on group delete.
  - `006_add_integrity_constraints_and_indexes.sql`: Bidirectional history indexes, reconnect partial index, unread index, group history indexes.
- **Important invariants:**
  - No `conversations` table exists; direct conversations are derived from `(sender_id, receiver_id)`.
  - Direct message IDs and group message IDs are client-generated UUIDs without server default generation (enabling client idempotency).

## 4. Implementation decisions
| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| Split into 6 modular migration files | Follows `DATABASE.md` Section 7 explicit migration sequence. | Single monolithic `schema.sql`. | Allows deterministic, granular migration tracking and clean rollback isolation. |
| Omit `delivered_at >= created_at` check constraint | Explicitly advised in `DATABASE.md` Section 3.2 to prevent clock-skew edge cases between distributed servers/clients. | Strict timestamp inequality check. | Prevents spurious insert/update failures when database and application server clocks experience minor skew. |
| Client-generated UUIDs on messages (`id uuid PRIMARY KEY`) | Enables client idempotency retries on network reconnect without duplicate row creation. | `DEFAULT gen_random_uuid()` on messages. | The client assigns the UUID before sending; duplicate retries with the same UUID trigger the documented idempotency check rather than duplicate inserts. |

## 5. Debugging journal
- **Issue 1:** Multiple statements in a single transaction during negative testing.
  - *Symptom:* `current transaction is aborted, commands ignored until end of transaction block` when testing foreign key cascade right after an expected restrict error.
  - *Root cause:* PostgreSQL marks an entire transaction aborted (code `25P02`) when any constraint violation occurs.
  - *Fix:* Isolated each negative test case into its own independent transaction block (`BEGIN ... ROLLBACK`).
  - *Verification:* All 6 negative checks executed and reported expected constraint names cleanly.

## 6. Phase 1 verification evidence
| Check | Command / Action | Expected Result | Actual Result | Status |
|---|---|---|---|---|
| Initial Migration Execution | `node backend/database/migrate.js` | Applies 001–006 in order | Applied all 6 migrations successfully | Passed |
| Migration Idempotency | `node backend/database/migrate.js` | 0 pending migrations | `[migrate] 0 pending migrations. Database is up to date.` | Passed |
| Schema Table Inventory | `docker compose exec -T postgres psql -U postgres -d relay -c "\dt"` | Exactly 6 tables (5 domain + `schema_migrations`) | `users`, `groups`, `group_members`, `messages`, `group_messages`, `schema_migrations` | Passed |
| Absence of Conversations Table | Inspected `\dt` relations list | No `conversations` table | Confirmed no `conversations` table exists | Passed |
| Index Inventory & Definitions | `docker compose exec -T postgres psql -U postgres -d relay -c "\di"` | All composite & partial indexes exist | 17 indexes verified, including `idx_messages_receiver_undelivered` | Passed |
| Self-Messaging Rejection | Insert message where `sender_id = receiver_id` | Check violation | Rejected with `chk_messages_sender_not_receiver` | Passed |
| Whitespace Message Rejection | Insert message with content `'   '` | Check violation | Rejected with `chk_messages_content_length` | Passed |
| Read Before Delivered Rejection | Insert message with `read_at != NULL` and `delivered_at = NULL` | Check violation | Rejected with `chk_messages_read_delivered` | Passed |
| Invalid Role Rejection | Insert member with `role = 'SUPERUSER'` | Check violation | Rejected with `chk_group_members_role` | Passed |
| User Deletion Restriction | Delete user with existing group / message | Foreign key violation | Rejected with `groups_created_by_fkey` (`RESTRICT`) | Passed |
| Group Deletion Cascade | Delete group with members and messages | Cascade delete children | Cascaded cleanly (0 members, 0 messages left) | Passed |
| Cumulative Smoke | `npm run smoke` | Created in TASK-003 | Not available yet | Not available yet |

## 7. Knowledge gaps, questions, and next targets
- **Knowledge gaps:** None.
- **Next learning targets:** TASK-003: Backend Foundation (Express modular monolith, environment validation, Pino logging, Zod validation, shared rate-limiter primitive, liveness/readiness probes, and creating `scripts/smoke.js`).

## 8. Final reflection
TASK-002 completed the full relational foundation for Relay V1 without introducing unapproved schema entities. The migration runner verified forward-only execution and idempotency. All database-level constraints—preventing self-messaging, invalid roles, blank content, and un-delivered reads—were tested and verified with actual constraint violation evidence.
