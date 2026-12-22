-- Commit the reservation before APPEND. A lost acknowledgement must never cause a second append.
CREATE TABLE mail_drafts (
    parent_hash text PRIMARY KEY,
    request_hash text NOT NULL,
    saved boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE (saved) ON mail_drafts TO api_access;
