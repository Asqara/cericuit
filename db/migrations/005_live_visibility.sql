DROP INDEX sessions_public_active;
CREATE INDEX sessions_active_created ON sessions(created_at DESC, id DESC) WHERE status <> 'closed';
CREATE INDEX rooms_public_ids ON rooms(id) WHERE access = 'public';
