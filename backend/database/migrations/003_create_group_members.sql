CREATE TABLE group_members (
  group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role text NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id),
  CONSTRAINT chk_group_members_role CHECK (role IN ('ADMIN', 'MEMBER'))
);

CREATE INDEX idx_group_members_user_group ON group_members (user_id, group_id);
