CREATE TABLE messages (
  id uuid PRIMARY KEY,
  sender_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  receiver_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  content varchar(4000) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz NULL,
  read_at timestamptz NULL,
  CONSTRAINT chk_messages_sender_not_receiver CHECK (sender_id <> receiver_id),
  CONSTRAINT chk_messages_content_length CHECK (length(trim(content)) BETWEEN 1 AND 4000),
  CONSTRAINT chk_messages_read_delivered CHECK (read_at IS NULL OR delivered_at IS NOT NULL)
);
