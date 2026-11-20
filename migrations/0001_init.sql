-- Entities table: normalized storage of names, phones, emails, etc.
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('name', 'phone', 'email', 'alias', 'domain', 'handle')),
  value TEXT NOT NULL,
  normalized_value TEXT NOT NULL,
  notes TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(type, normalized_value)
);

-- Connections table: directed edges in the entity graph
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  relation TEXT NOT NULL DEFAULT 'associated_with',
  confidence INTEGER NOT NULL DEFAULT 100 CHECK(confidence BETWEEN 1 AND 100),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(source_id, target_id, relation)
);

-- Indexes for efficient queries
CREATE INDEX IF NOT EXISTS idx_entities_normalized_value ON entities(normalized_value);
CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type);
CREATE INDEX IF NOT EXISTS idx_connections_source_id ON connections(source_id);
CREATE INDEX IF NOT EXISTS idx_connections_target_id ON connections(target_id);
