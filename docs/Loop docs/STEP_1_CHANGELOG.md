# Relay V1 canonical specification corrections: Step 1

This folder contains corrected copies of the canonical specifications. Original files in `/mnt/data` were not modified.

Updated: PROJECT_SPEC.md, ARCHITECTURE.md, API_SPEC.md, WEBSOCKET_SPEC.md, DATABASE.md.

- User directory: case-insensitive name-prefix search only; response fields are `id` and `name`; no phone-number search or exposure.
- Last-admin leave/removal/demotion requires a separate committed promotion first; otherwise `409`. Explicit group deletion remains available.
- New group members default to `MEMBER`; promotion uses the dedicated role endpoint.
- Handshake IP bucket is charged before JWT verification; user bucket only after successful verification. Unverified subjects are never rate-limit keys.
- Membership cache stores `groupId -> Set<userId>`; bounded by 30-second TTL and 10,000 group entries; whole-group invalidation uses `{ groupId }`, including deletion.
- All recipient notifications use Redis Pub/Sub subscriber routing, including same-instance recipients; sender ACK remains direct.
- `receive_message` is independent of which path wins `delivered_at`; `delivered_messages` is emitted only by the transition winner. Duplicate retries do not republish.
- Presence uses native WebSocket ping/pong; lease refresh occurs only on pong; missing pong triggers socket termination and cleanup.
- TASK-016 owns snapshot construction and gateway wiring after lease creation.

Existing `users.created_at` indexing and group foreign-key cascades were already correct and were not changed.
