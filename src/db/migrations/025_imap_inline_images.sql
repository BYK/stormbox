CREATE TABLE attention_imap_inline_images (
  owner_account_id INTEGER NOT NULL,
  relay_id TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  uid_validity TEXT NOT NULL,
  uid INTEGER NOT NULL,
  part_id TEXT NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (owner_account_id, relay_id, mailbox, uid_validity, uid, part_id),
  FOREIGN KEY (owner_account_id, relay_id, mailbox, uid_validity, uid)
    REFERENCES attention_imap_bodies(owner_account_id, relay_id, mailbox, uid_validity, uid) ON DELETE CASCADE
);
