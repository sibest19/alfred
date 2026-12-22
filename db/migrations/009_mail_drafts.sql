-- One row per received mail that got a reply draft, committed before the IMAP APPEND so a retry never appends twice.
-- An unsaved row is a save in progress or one whose outcome is unknown: created_at says when it may be taken over.
CREATE TABLE mail_drafts (
    parent_hash text PRIMARY KEY,
    request_hash text NOT NULL,
    saved boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, DELETE, UPDATE (request_hash, saved, created_at) ON mail_drafts TO api_access;
