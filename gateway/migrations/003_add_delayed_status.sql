-- Migration: Add resume_at column for download throttle delay
-- The DELAYED status is implemented as a virtual status:
-- DB stores status='QUEUED' + resume_at IS NOT NULL, mapped to 'DELAYED' in the API layer.

ALTER TABLE jobs ADD COLUMN resume_at DATETIME;
