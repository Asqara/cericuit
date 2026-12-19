CREATE TABLE users (
    id uuid PRIMARY KEY,
    email text NOT NULL UNIQUE,
    name text NOT NULL,
    avatar text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE magic_links (
    token_hash text PRIMARY KEY,
    email text NOT NULL,
    destination text NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX magic_links_expiration ON magic_links(expires_at);
CREATE INDEX magic_links_email ON magic_links(email);

CREATE TABLE auth_sessions (
    token_hash text PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX auth_sessions_expiration ON auth_sessions(expires_at);
CREATE INDEX auth_sessions_user ON auth_sessions(user_id);

CREATE TABLE collections (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX collections_owner ON collections(owner_id, updated_at DESC);

CREATE TABLE collection_versions (
    collection_id uuid NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    version integer NOT NULL CHECK (version > 0),
    cards jsonb NOT NULL CHECK (jsonb_typeof(cards) = 'array' AND jsonb_array_length(cards) BETWEEN 1 AND 500),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(collection_id, version)
);

CREATE TABLE rooms (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    access text NOT NULL CHECK (access IN ('private', 'public')),
    collection_id uuid REFERENCES collections(id) ON DELETE SET NULL,
    saved boolean NOT NULL DEFAULT false,
    draft jsonb NOT NULL,
    revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rooms_owner ON rooms(owner_id, updated_at DESC);

CREATE TABLE sessions (
    id uuid PRIMARY KEY,
    room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    host_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    data jsonb NOT NULL,
    status text NOT NULL DEFAULT 'lobby' CHECK (status IN ('lobby', 'playing', 'closed')),
    created_at timestamptz NOT NULL DEFAULT now(),
    closed_at timestamptz
);
CREATE UNIQUE INDEX sessions_one_active_per_room ON sessions(room_id) WHERE status <> 'closed';
CREATE INDEX sessions_host ON sessions(host_user_id);
CREATE INDEX sessions_room ON sessions(room_id);
CREATE INDEX sessions_public_active ON sessions(created_at DESC, id DESC)
    WHERE status <> 'closed' AND (data->>'access') = 'public';
CREATE INDEX sessions_players ON sessions USING gin ((data->'players') jsonb_path_ops);

CREATE TABLE invite_codes (
    code text PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX invite_codes_active ON invite_codes(session_id) WHERE revoked_at IS NULL;
CREATE INDEX invite_codes_session ON invite_codes(session_id);

CREATE TABLE room_reports (
    id uuid PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    reporter_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    reporter_guest_id uuid,
    reason text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    reviewed_at timestamptz
);
CREATE INDEX room_reports_pending ON room_reports(created_at) WHERE reviewed_at IS NULL;
CREATE INDEX room_reports_session ON room_reports(session_id);
CREATE INDEX room_reports_user ON room_reports(reporter_user_id);
CREATE INDEX room_reports_guest ON room_reports(reporter_guest_id);
CREATE UNIQUE INDEX room_reports_one_user ON room_reports(session_id, reporter_user_id) WHERE reporter_user_id IS NOT NULL;
CREATE UNIQUE INDEX room_reports_one_guest ON room_reports(session_id, reporter_guest_id) WHERE reporter_guest_id IS NOT NULL;

CREATE TABLE request_limits (
    bucket text PRIMARY KEY,
    hits integer NOT NULL CHECK (hits > 0),
    expires_at timestamptz NOT NULL
);
CREATE INDEX request_limits_expiration ON request_limits(expires_at);
