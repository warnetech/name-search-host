-- Add address field to entities table
ALTER TABLE entities ADD COLUMN address TEXT;

-- Add index for address queries
CREATE INDEX IF NOT EXISTS idx_entities_address ON entities(address);
