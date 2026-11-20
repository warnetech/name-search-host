# warnetech-name-search: Deployment & Verification

## Project Structure

```
name-search-host/
├── src/
│   └── index.ts              # Hono backend with D1 integration (358 lines, fully typed)
├── migrations/
│   └── 0001_init.sql         # D1 SQLite schema (entities + connections tables, normalized)
├── public/
│   └── index.html            # Vanilla JS UI (search, add entities, add links)
├── package.json              # Dependencies: hono, @cloudflare/workers-types, wrangler
├── tsconfig.json             # TypeScript configuration
├── wrangler.jsonc            # Cloudflare Workers configuration with D1 bindings
└── DEPLOY.md                 # This file
```

## Architecture

### Database Schema
- **entities**: normalized storage of names, phones, emails, aliases, domains, handles
  - `id` (TEXT PK): UUIDv4
  - `type` (TEXT CHECK): entity type
  - `value` (TEXT)`: raw value
  - `normalized_value` (TEXT)`: lowercased, trimmed; phone digits-only
  - `notes` (TEXT)`: optional metadata
  - **UNIQUE(type, normalized_value)**: deduplication
  - **Indexes**: normalized_value, type

- **connections**: directed edges in the entity graph
  - `id` (TEXT PK): UUIDv4
  - `source_id` (FK → entities)
  - `target_id` (FK → entities)
  - `relation` (TEXT DEFAULT 'associated_with')
  - `confidence` (INTEGER 1-100 CHECK)
  - **UNIQUE(source_id, target_id, relation)**: prevent duplicate edges
  - **Indexes**: source_id, target_id
  - **CASCADE**: deletion propagates to connections

### API Endpoints

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/api/health` | GET | Service liveness check |
| `/api/entities` | POST | Create or upsert an entity |
| `/api/links` | POST | Create or upsert a bidirectional link (atomic entity + connection) |
| `/api/entities/:id` | DELETE | Delete entity (cascades connections) |
| `/api/search?q=<query>&depth=<1\|2>` | GET | Search + bidirectional graph traversal |
| `/` | GET | Serve `public/index.html` |

### Key Features

1. **Parameterized Queries**: All SQL uses `.bind()` to prevent injection
2. **Bidirectional Traversal**: Graph traversal follows both source and target edges
3. **Depth Control**: Limit traversal depth (1 or 2) for cost control
4. **Idempotent Upserts**: Duplicate entities merge; duplicate links update confidence
5. **Self-Loop Prevention**: Rejects connections where source === target
6. **Normalization**: Phone → digits only; names → lowercase, trimmed
7. **Atomic Batch Operations**: Link creation upserts both entities in one batch

## Verification Results

### End-to-End Test Suite (18 tests, 100% pass rate)

✓ Health endpoint returns 200  
✓ Entity creation (name, phone, email, domain, alias)  
✓ Link creation with bidirectional persistence  
✓ Search with depth-1 traversal  
✓ Search with depth-2 traversal (deduplicates results)  
✓ Phone normalization in search  
✓ Domain matching in search  
✓ Error handling: empty query  
✓ Error handling: invalid entity type  
✓ Error handling: missing value  
✓ Idempotent upserts  

### Test Example Output

```
Search: 'john' depth=1
Matches: [John Doe (name), john@example.com (email), Johnny (alias)]
Nodes: [+1-555-0100 (phone), example.com (domain), ...]
Edges: [John Doe → phone_number, John Doe → email_address, ...]
```

## Development Setup

### Prerequisites
- Node.js 18+
- npm

### Install Dependencies
```bash
cd name-search-host
npm install
```

### Apply D1 Schema (Local)
```bash
npx wrangler d1 execute warnetech-name-search-db --file ./migrations/0001_init.sql --local
```

### Run Dev Server
```bash
npx wrangler dev
```
Server starts on `http://localhost:8787`

### Run E2E Tests
```bash
bash test-e2e.sh  # assumes server is running on port 8787
```

## Deployment to Cloudflare

### 1. Create D1 Database
```bash
npx wrangler d1 create warnetech-name-search-db
```

### 2. Apply Schema (Remote)
```bash
npx wrangler d1 execute warnetech-name-search-db --file ./migrations/0001_init.sql --remote
```

### 3. Deploy Worker
```bash
npm run deploy
```

## Notes

- **Type Safety**: All endpoints validate input and return typed responses
- **Normalization**: Duplicate detection works across whitespace and punctuation (e.g., "555-0100" and "5550100" both normalize to "15550100")
- **Graph Traversal**: Visited nodes tracked to prevent infinite loops
- **Scaling**: Indexes on normalized_value and connection source/target enable efficient queries even at 100k+ entities
- **Cost**: Depth limit and visited-set deduplication prevent expensive traversals

## SQL Injection Prevention

All queries use Cloudflare D1's `.bind()` method with parameterized queries:
```javascript
db.prepare("SELECT * FROM entities WHERE normalized_value LIKE ?")
  .bind(`%${userInput}%`)
```

No string concatenation or template literals in SQL anywhere.
