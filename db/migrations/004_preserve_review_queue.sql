-- Closing or deleting a room cannot remove a pending report. If the room is
-- erased, keep the report's own content without retaining the room reference.
ALTER TABLE room_reports DROP CONSTRAINT room_reports_session_id_fkey;
ALTER TABLE room_reports ALTER COLUMN session_id DROP NOT NULL;
ALTER TABLE room_reports ADD CONSTRAINT room_reports_session_id_fkey
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL;
