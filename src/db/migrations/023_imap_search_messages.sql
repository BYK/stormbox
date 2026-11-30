CREATE TABLE imap_search_messages (
  owner_account_id INTEGER NOT NULL,
  relay_id TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  uid_validity TEXT NOT NULL,
  uid INTEGER NOT NULL,
  message_json TEXT NOT NULL,
  special_use TEXT,
  cached_at INTEGER NOT NULL,
  PRIMARY KEY (owner_account_id, relay_id, mailbox, uid_validity, uid),
  FOREIGN KEY (owner_account_id, relay_id)
    REFERENCES attention_imap_accounts(owner_account_id, relay_id) ON DELETE CASCADE
);
