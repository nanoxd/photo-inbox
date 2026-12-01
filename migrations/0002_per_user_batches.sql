-- Per-user ownership. Each batch belongs to exactly one user (their lowercased
-- Cloudflare Access email) and is private to them unless they add people to
-- batch_members. Existing batches keep their creator as owner.
ALTER TABLE batches RENAME COLUMN created_by TO owner_email;
UPDATE batches SET owner_email = lower(owner_email);
CREATE INDEX batches_owner ON batches (owner_email, updated_at);

-- People the owner explicitly shared a batch with. 'viewer' is the only role:
-- viewers can see the batch and its location-stripped photos but cannot change
-- anything, download originals, see other members, or manage agent links.
CREATE TABLE batch_members (
  batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer')),
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (batch_id, email)
);
CREATE INDEX batch_members_email ON batch_members (email);
