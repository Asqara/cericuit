CREATE TABLE session_decks (
  session_id uuid PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  cards jsonb NOT NULL CHECK (jsonb_typeof(cards) = 'array' AND jsonb_array_length(cards) BETWEEN 1 AND 500)
);

INSERT INTO session_decks (session_id, cards)
SELECT id, data->'cards' FROM sessions
WHERE status = 'playing' AND jsonb_array_length(data->'cards') > 0;

UPDATE sessions SET data = data - 'cards' WHERE data ? 'cards';
