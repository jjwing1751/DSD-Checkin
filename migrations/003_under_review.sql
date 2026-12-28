-- New vendors may check in while HQ reviews them. A visit records what was still under review when it happened.
ALTER TABLE visits ADD COLUMN review_flags text[] NOT NULL DEFAULT '{}';  -- any of: identity, company, insurance
CREATE INDEX visits_under_review ON visits(requested_at) WHERE cardinality(review_flags) > 0;

-- Who decided each review and how. review_method is 'manual' today; an automated reviewer would record 'auto'.
ALTER TABLE vendor_companies ADD COLUMN reviewed_at timestamptz;
ALTER TABLE vendor_companies ADD COLUMN reviewed_by integer REFERENCES users(id);
ALTER TABLE vendor_companies ADD COLUMN review_method text CHECK (review_method IN ('manual','auto'));
ALTER TABLE vendor_companies ADD COLUMN review_note text;
ALTER TABLE users ADD COLUMN identity_review_method text CHECK (identity_review_method IN ('manual','auto'));

INSERT INTO settings(key, value) VALUES
  ('under_review_checkin', 'true'),          -- let new reps / companies check in while under review
  ('under_review_insurance', '"none"')        -- verified | submitted | none: what insurance a company under review needs
ON CONFLICT (key) DO NOTHING;
