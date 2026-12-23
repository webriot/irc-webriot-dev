-- How often someone asked Ember lately to email each address, counted separately for each kind of email
-- (joining by email domain, resetting a password, a Memberful sign-in code, or a Memberful connection
-- code), kept by the Workspace (scope "workspace" in src/migrations.ts): an address is emailed at most
-- so many times an hour per kind, so exhausting one kind never blocks another, and spending a code
-- forgives its slot. `email_link_requests` stays intact for rollback compatibility.
CREATE TABLE IF NOT EXISTS email_request_buckets (
  kind TEXT NOT NULL,
  email_address TEXT NOT NULL,
  counted_since TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (kind, email_address)
);
CREATE INDEX IF NOT EXISTS index_email_request_buckets_on_counted_since ON email_request_buckets (counted_since);
