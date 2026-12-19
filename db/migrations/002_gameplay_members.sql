CREATE TABLE session_members (
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  identity text NOT NULL,
  player_id uuid NOT NULL,
  name text NOT NULL,
  avatar text NOT NULL,
  status text NOT NULL CHECK (status IN ('member', 'left', 'kicked')),
  PRIMARY KEY (session_id, identity),
  UNIQUE (session_id, player_id)
);

CREATE INDEX session_members_identity_idx ON session_members(identity);

CREATE TABLE session_commands (
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  command_id text NOT NULL,
  seq bigint NOT NULL,
  PRIMARY KEY (session_id, actor_id, command_id)
);

CREATE INDEX session_commands_cleanup_idx ON session_commands(session_id, seq);
