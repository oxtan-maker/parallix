-- Keep a reconciled observation when a later branch move supersedes the approval.
ALTER TABLE mission_review_rounds ADD COLUMN prior_supersessions TEXT;
