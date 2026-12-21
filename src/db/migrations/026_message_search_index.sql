-- Contentless trigram index over downloaded mail, keyed by messages.id.
-- detail=none keeps it small; it can only propose candidates, so every
-- match is confirmed against the stored text.
CREATE VIRTUAL TABLE message_search USING fts5(
  text, content='', contentless_delete=1, detail=none, tokenize='trigram'
);

-- Messages whose stored text is newer than their index entry. Search always
-- checks these rows directly, so the index can be filled in the background.
CREATE TABLE message_search_pending (
  message_id INTEGER PRIMARY KEY
);

INSERT INTO message_search_pending(message_id) SELECT id FROM messages;

-- An upsert's conflict policy replaces OR IGNORE inside a trigger, so each
-- trigger checks for the pending row itself.
CREATE TRIGGER message_search_message_insert AFTER INSERT ON messages BEGIN
  INSERT INTO message_search_pending(message_id) SELECT new.id
    WHERE NOT EXISTS (SELECT 1 FROM message_search_pending WHERE message_id = new.id);
END;

CREATE TRIGGER message_search_message_update
AFTER UPDATE OF subject, preview, from_text, to_text ON messages
WHEN old.subject IS NOT new.subject OR old.preview IS NOT new.preview
  OR old.from_text IS NOT new.from_text OR old.to_text IS NOT new.to_text
BEGIN
  INSERT INTO message_search_pending(message_id) SELECT new.id
    WHERE NOT EXISTS (SELECT 1 FROM message_search_pending WHERE message_id = new.id);
END;

CREATE TRIGGER message_search_message_delete AFTER DELETE ON messages BEGIN
  INSERT INTO message_search_pending(message_id) SELECT old.id
    WHERE NOT EXISTS (SELECT 1 FROM message_search_pending WHERE message_id = old.id);
END;

CREATE TRIGGER message_search_body_insert AFTER INSERT ON body_values BEGIN
  INSERT INTO message_search_pending(message_id) SELECT new.message_id
    WHERE NOT EXISTS (SELECT 1 FROM message_search_pending WHERE message_id = new.message_id);
END;

CREATE TRIGGER message_search_body_update AFTER UPDATE OF value ON body_values
WHEN old.value IS NOT new.value
BEGIN
  INSERT INTO message_search_pending(message_id) SELECT new.message_id
    WHERE NOT EXISTS (SELECT 1 FROM message_search_pending WHERE message_id = new.message_id);
END;

CREATE TRIGGER message_search_body_delete AFTER DELETE ON body_values BEGIN
  INSERT INTO message_search_pending(message_id) SELECT old.message_id
    WHERE NOT EXISTS (SELECT 1 FROM message_search_pending WHERE message_id = old.message_id);
END;
