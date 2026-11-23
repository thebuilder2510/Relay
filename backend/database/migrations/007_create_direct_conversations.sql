CREATE TABLE direct_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user1_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  user2_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  last_message_id uuid NOT NULL REFERENCES messages(id) ON DELETE RESTRICT,
  last_message_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_direct_conversations_user_order CHECK (user1_id < user2_id),
  CONSTRAINT uq_direct_conversations_users UNIQUE (user1_id, user2_id)
);

CREATE INDEX idx_direct_conversations_user1
  ON direct_conversations (user1_id, last_message_at DESC, id DESC);

CREATE INDEX idx_direct_conversations_user2
  ON direct_conversations (user2_id, last_message_at DESC, id DESC);

-- Historical direct messages backfill
INSERT INTO direct_conversations (
  user1_id,
  user2_id,
  last_message_id,
  last_message_at,
  created_at,
  updated_at
)
SELECT DISTINCT ON (LEAST(m.sender_id, m.receiver_id), GREATEST(m.sender_id, m.receiver_id))
  LEAST(m.sender_id, m.receiver_id) AS user1_id,
  GREATEST(m.sender_id, m.receiver_id) AS user2_id,
  m.id AS last_message_id,
  m.created_at AS last_message_at,
  MIN(m.created_at) OVER (PARTITION BY LEAST(m.sender_id, m.receiver_id), GREATEST(m.sender_id, m.receiver_id)) AS created_at,
  m.created_at AS updated_at
FROM messages m
ORDER BY
  LEAST(m.sender_id, m.receiver_id),
  GREATEST(m.sender_id, m.receiver_id),
  m.created_at DESC,
  m.id DESC
ON CONFLICT (user1_id, user2_id) DO NOTHING;
