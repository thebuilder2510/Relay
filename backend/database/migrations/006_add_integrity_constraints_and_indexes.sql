-- Direct message history indexes (bidirectional conversation history)
CREATE INDEX idx_messages_sender_receiver_created
ON messages (sender_id, receiver_id, created_at, id);

CREATE INDEX idx_messages_receiver_sender_created
ON messages (receiver_id, sender_id, created_at, id);

-- Reconnect delivery partial index (undelivered messages for recipient)
CREATE INDEX idx_messages_receiver_undelivered
ON messages (receiver_id, created_at)
WHERE delivered_at IS NULL;

-- Sender unread messages index
CREATE INDEX idx_messages_sender_unread
ON messages (sender_id, created_at)
WHERE read_at IS NULL;

-- Group message history indexes
CREATE INDEX idx_group_messages_group_created
ON group_messages (group_id, created_at, id);

CREATE INDEX idx_group_messages_sender_created
ON group_messages (sender_id, created_at);
