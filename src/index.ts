import { Hono } from 'hono';
import { v4 as uuidv4 } from 'crypto';

// ====================
// Type Definitions
// ====================

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ENVIRONMENT: string;
}

interface Entity {
  id: string;
  type: 'name' | 'phone' | 'email' | 'alias' | 'domain' | 'handle';
  value: string;
  normalized_value: string;
  notes: string | null;
  created_at: number;
}

interface Connection {
  id: string;
  source_id: string;
  target_id: string;
  relation: string;
  confidence: number;
  created_at: number;
}

interface SearchResult {
  query: string;
  depth: number;
  matches: Entity[];
  nodes: Entity[];
  edges: Connection[];
}

// ====================
// Utility Functions
// ====================

function normalize(value: string, type: string): string {
  const trimmed = value.trim().toLowerCase();
  if (type === 'phone') {
    return trimmed.replace(/\D/g, '');
  }
  return trimmed;
}

function generateId(): string {
  return crypto.getRandomValues(new Uint8Array(16)).reduce((acc, byte) => {
    return acc + byte.toString(16).padStart(2, '0');
  }, '');
}

async function bidirectionalTraversal(
  db: D1Database,
  nodeIds: string[],
  depth: number,
  visitedIds: Set<string> = new Set()
): Promise<{ nodes: Entity[]; edges: Connection[] }> {
  if (depth === 0 || nodeIds.length === 0) {
    return { nodes: [], edges: [] };
  }

  const newNodes: Entity[] = [];
  const newEdges: Connection[] = [];
  const nextNodeIds: string[] = [];

  for (const nodeId of nodeIds) {
    if (visitedIds.has(nodeId)) continue;
    visitedIds.add(nodeId);

    const result = await db
      .prepare(
        `SELECT * FROM connections
         WHERE source_id = ? OR target_id = ?`
      )
      .bind(nodeId, nodeId)
      .all<Connection>();

    if (result.results) {
      newEdges.push(...result.results);

      for (const edge of result.results) {
        const connectedId = edge.source_id === nodeId ? edge.target_id : edge.source_id;
        if (!visitedIds.has(connectedId)) {
          nextNodeIds.push(connectedId);
        }
      }
    }
  }

  if (nextNodeIds.length > 0) {
    const placeholders = nextNodeIds.map(() => '?').join(',');
    const nodesResult = await db
      .prepare(`SELECT * FROM entities WHERE id IN (${placeholders})`)
      .bind(...nextNodeIds)
      .all<Entity>();

    if (nodesResult.results) {
      newNodes.push(...nodesResult.results);
    }

    const recursiveResult = await bidirectionalTraversal(db, nextNodeIds, depth - 1, visitedIds);
    newNodes.push(...recursiveResult.nodes);
    newEdges.push(...recursiveResult.edges);
  }

  return { nodes: newNodes, edges: newEdges };
}

// ====================
// Hono App Setup
// ====================

const app = new Hono<{ Bindings: Env }>();

// ====================
// Health Check
// ====================

app.get('/api/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'warnetech-name-search'
  });
});

// ====================
// Search Endpoint
// ====================

app.get('/api/search', async (c) => {
  const query = c.req.query('q');
  const depthRaw = c.req.query('depth');
  const depth = Math.min(parseInt(depthRaw || '1'), 2);

  if (!query) {
    return c.json(
      { error: 'query parameter required' },
      400
    );
  }

  const normalizedQuery = normalize(query, 'name');
  const db = c.env.DB;

  const matchesResult = await db
    .prepare(
      `SELECT * FROM entities
       WHERE normalized_value LIKE ?`
    )
    .bind(`%${normalizedQuery}%`)
    .all<Entity>();

  const matches = matchesResult.results || [];
  const matchIds = matches.map((m) => m.id);

  let nodes: Entity[] = [];
  let edges: Connection[] = [];

  if (matchIds.length > 0) {
    const { nodes: traversedNodes, edges: traversedEdges } = await bidirectionalTraversal(
      db,
      matchIds,
      depth
    );
    nodes = traversedNodes;
    edges = traversedEdges;
  }

  return c.json({
    query,
    depth,
    matches,
    nodes,
    edges
  } as SearchResult);
});

// ====================
// Create Entity Endpoint
// ====================

app.post('/api/entities', async (c) => {
  const body = await c.req.json<{
    type: string;
    value: string;
    notes?: string;
  }>();

  const { type, value, notes } = body;

  if (!type || !value) {
    return c.json(
      { error: 'type and value are required' },
      400
    );
  }

  const validTypes = ['name', 'phone', 'email', 'alias', 'domain', 'handle'];
  if (!validTypes.includes(type)) {
    return c.json(
      { error: `invalid type. must be one of: ${validTypes.join(', ')}` },
      400
    );
  }

  const normalizedValue = normalize(value, type);
  const id = generateId();
  const db = c.env.DB;

  const result = await db
    .prepare(
      `INSERT INTO entities (id, type, value, normalized_value, notes)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(type, normalized_value) DO UPDATE SET
       notes = COALESCE(excluded.notes, entities.notes)
       RETURNING *`
    )
    .bind(id, type, value, normalizedValue, notes || null)
    .first<Entity>();

  if (!result) {
    return c.json({ error: 'failed to create entity' }, 500);
  }

  return c.json(result, 201);
});

// ====================
// Create Link Endpoint
// ====================

app.post('/api/links', async (c) => {
  const body = await c.req.json<{
    source: { type: string; value: string; notes?: string };
    target: { type: string; value: string; notes?: string };
    relation?: string;
    confidence?: number;
  }>();

  const { source, target, relation = 'associated_with', confidence = 100 } = body;

  if (!source || !target) {
    return c.json(
      { error: 'source and target are required' },
      400
    );
  }

  if (confidence < 1 || confidence > 100) {
    return c.json(
      { error: 'confidence must be between 1 and 100' },
      400
    );
  }

  const db = c.env.DB;

  const batch = [
    db.prepare(
      `INSERT INTO entities (id, type, value, normalized_value, notes)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(type, normalized_value) DO UPDATE SET
       notes = COALESCE(excluded.notes, entities.notes)
       RETURNING *`
    ).bind(
      generateId(),
      source.type,
      source.value,
      normalize(source.value, source.type),
      source.notes || null
    ),
    db.prepare(
      `INSERT INTO entities (id, type, value, normalized_value, notes)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(type, normalized_value) DO UPDATE SET
       notes = COALESCE(excluded.notes, entities.notes)
       RETURNING *`
    ).bind(
      generateId(),
      target.type,
      target.value,
      normalize(target.value, target.type),
      target.notes || null
    )
  ];

  const batchResults = await db.batch<Entity>(batch);
  const sourceEntity = batchResults[0]?.results?.[0] as Entity | undefined;
  const targetEntity = batchResults[1]?.results?.[0] as Entity | undefined;

  if (!sourceEntity || !targetEntity) {
    return c.json({ error: 'failed to upsert entities' }, 500);
  }

  if (sourceEntity.id === targetEntity.id) {
    return c.json({ error: 'cannot create self-loop' }, 400);
  }

  const connectionId = generateId();
  const connectionResult = await db
    .prepare(
      `INSERT INTO connections (id, source_id, target_id, relation, confidence)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_id, target_id, relation) DO UPDATE SET
       confidence = excluded.confidence
       RETURNING *`
    )
    .bind(connectionId, sourceEntity.id, targetEntity.id, relation, confidence)
    .first<Connection>();

  if (!connectionResult) {
    return c.json({ error: 'failed to create connection' }, 500);
  }

  return c.json(
    {
      source: sourceEntity,
      target: targetEntity,
      connection: connectionResult
    },
    201
  );
});

// ====================
// Delete Entity Endpoint
// ====================

app.delete('/api/entities/:id', async (c) => {
  const id = c.req.param('id');
  const db = c.env.DB;

  const result = await db
    .prepare(`DELETE FROM entities WHERE id = ? RETURNING *`)
    .bind(id)
    .first<Entity>();

  if (!result) {
    return c.json({ error: 'entity not found' }, 404);
  }

  return c.json(result);
});

// ====================
// Static Assets Fallback
// ====================

app.all('*', async (c) => {
  if (c.req.path.startsWith('/api/')) {
    return c.json({ error: 'not found' }, 404);
  }

  try {
    return await c.env.ASSETS.fetch(c.req.raw);
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
});

export default app;
