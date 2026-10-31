# PRD: Name Search Host (Entity Search & Link Graph on Cloudflare)

| | |
|---|---|
| **Status** | Draft for review |
| **Date** | 2026-10-31 |
| **Repo** | `warnetech/name-search-host` |
| **Source** | *Cloudflare Worker Entity Search Host: Complete Blueprint* (PDF) + `README.md` |
| **Locale defaults** | Australia: phone region `AU` (+61), `en-AU`, DD/MM/YYYY, `Australia/Sydney` time zone, D1 in Oceania (`oc`) |

---

## 1. Summary

A private, self-hosted tool to **record people-related identifiers (names, phone numbers, emails) and the links between them**, then **search any identifier and see everything connected to it**. It runs entirely on Cloudflare's free/low-cost edge stack: Workers + Hono (API), D1/SQLite (storage), and a single-page Tailwind UI.

Think of it as a personal, lightweight "Maltego/Aleph for your own data": you put records in, and it finds connections for you. It does **not** scrape or buy data about people. That boundary keeps v1 simple and legally safe (see §9).

## 2. Goals and non-goals

**Goals**
- G1. Add an entity (name/phone/email) in under 10 seconds from a phone browser.
- G2. Search by partial value and see matching entities plus their direct links, in under 300 ms.
- G3. Keep it private: nobody but the owner can reach the app or the data.
- G4. Free to run on Cloudflare's free tier at personal scale (≤ 100k entities).
- G5. Grow in phases: graph view, smart matching, an MCP server for Claude, and imports.

**Non-goals (for now)**
- Automatic collection from people-search sites, social networks, or breach data.
- Multi-tenant SaaS, billing, public sign-up.
- Real-time collaboration.

## 3. Users and core use cases

Primary user: the owner, often on mobile (works from Termux and a phone browser).

| # | As the owner, I want to… | Phase |
|---|---|---|
| U1 | type a fragment ("0412 3", "jsmith@", "Smith") and see matches | 1 |
| U2 | see every entity directly linked to a match, with the relation type | 1 |
| U3 | add an entity and link it to existing ones in one form | 1 |
| U4 | avoid duplicates when the same phone is entered as "0412 345 678" and "+61412345678" | 1 |
| U5 | browse an interactive graph and expand nodes 2–3 hops out | 2 |
| U6 | edit, delete, and tag entities, and record *where* I learned a fact (source) | 2 |
| U7 | bulk import from CSV/vCard and export to CSV/JSON/GraphML | 2 |
| U8 | get "possible duplicate" suggestions (Jon Smith ≈ Jonathan Smith) and merge them | 3 |
| U9 | ask Claude "what's connected to this number?" through MCP | 4 |

---

## 4. Research: existing tools and what we reuse

You asked for a survey before building. The finding: **there's no off-the-shelf tool that is (a) serverless on Cloudflare, (b) mobile-friendly and lightweight, and (c) focused on hand-curated people/identifier graphs.** The existing tools are either heavy self-hosted stacks or scrapers. So we **build a thin app and borrow libraries, schemas, and ideas.**

### 4.1 Comparable products and open-source projects

| Project | What it is | License / hosting | Overlap with our app | Verdict |
|---|---|---|---|---|
| **[Flowsint](https://github.com/reconurge/flowsint)** | Open-source OSINT graph explorer with "enrichers" that add nodes to a Neo4j graph. FastAPI + React. | Apache-2.0, Docker (Neo4j, Postgres, Redis) | Very high: entity graph, link analysis, enrichers | **Closest match, but too heavy.** Needs a server with Docker and Neo4j, and doesn't fit Workers or Termux. Borrow the UX ideas: canvas, expand-node, and the enricher plug-in model. |
| **Maltego** | Commercial link-analysis standard ("transforms") | Proprietary, desktop. Pro is about $999/yr ([source](https://maxintel.org/maltego-alternatives-2026.html)) | High | Use as UX reference only. Phase 4 could add a CSV/GraphML export it can import. |
| **OCCRP Aleph / OpenAleph + [FollowTheMoney](https://github.com/alephdata/followthemoney) (FtM)** | Investigative data platform; FtM is its entity schema (Person, Email, Phone, Ownership, and so on) with a Python library | MIT, self-hosted (Elasticsearch, Postgres) | Medium-high: the data model | **Borrow the schema vocabulary** so our types and relations map cleanly to FtM. Phase 4: FtM JSON export/import for interop. |
| **SpiderFoot** | Automated OSINT collector with 200+ modules | MIT, Python | Medium: enrichment | Out of scope (collection, not curation). It could feed us through import later. |
| **Gephi** | Desktop graph visualization and analysis | GPL, desktop | Low-medium: visualization | Phase 2 GraphML export lets you analyze in Gephi. |
| **OpenCTI** | Threat-intel knowledge graph (STIX) | Apache-2.0, heavy | Low (cyber-threat focus) | Not a fit. |
| **Sherlock / Maigret / Holehe / PhoneInfoga / theHarvester** | Python CLIs that check usernames, emails, and phone numbers against websites | MIT/GPL, Python CLIs | Enrichment only | **Not used in v1–v3.** They can't run inside Workers, and they raise ToS and legal issues (§9). Option: run them yourself locally and import the CSV output. |

### 4.2 Libraries and platform features we will use

| Need | Pick | Why |
|---|---|---|
| HTTP routing on Workers | **Hono** | Already in the blueprint. Tiny, first-class on Workers, has `hono/validator` and a JWT/Access helper. |
| Input validation | **Zod** (+ `@hono/zod-validator`) | Type-safe request bodies. Replaces the blueprint's unchecked `c.req.json()`. |
| Phone normalization | **libphonenumber-js** | Google's phone metadata in JS. Parses to E.164 (`+61412345678`), with default region `AU` so local numbers like `0412 345 678` or `(02) 9876 5432` resolve to +61, validates, and gives country and line type. This alone fixes most duplicates (U4). |
| Email normalization | Small custom function | Lowercase, trim, optional Gmail dot/`+tag` folding. No dependency needed. |
| Full-text / partial search | **D1 + SQLite FTS5** (trigram tokenizer) | D1 supports FTS5 virtual tables ([D1 product page](https://www.cloudflare.com/en-ca/developer-platform/d1/), [community notes](https://zenn.dev/cybozu_frontend/articles/cloudflare-d1-fts)). The trigram tokenizer gives fast substring search, which replaces `LIKE '%q%'` table scans. Caveat: D1 *export* doesn't support virtual tables, so we rebuild FTS after restore. |
| Multi-hop traversal | **SQLite recursive CTEs** in D1 | 2–3-hop expansion in one query with a depth cap. No graph DB needed at this scale. |
| Graph visualization | **Cytoscape.js** (alternatives: vis-network, Sigma.js + graphology) | Mature, works on mobile with touch, handles thousands of nodes, easy expand-on-tap. Loaded from a CDN, no build step. |
| Fuzzy name matching | **Jaro-Winkler / Levenshtein** in JS (for example `fastest-levenshtein`, or a 20-line Jaro-Winkler) + phonetic key (Double Metaphone) | For "possible duplicate" suggestions (Phase 3). The Python equivalents (Splink, dedupe, recordlinkage) are overkill here. |
| Semantic / alias matching (optional) | **Workers AI embeddings + Vectorize** | Phase 3+, only if fuzzy matching isn't enough. |
| Background jobs | **Cloudflare Queues** / Cron Triggers | Phase 3 enrichment and dedupe scans. |
| Auth | **Cloudflare Access (Zero Trust)** | Free for small teams. Puts a login (email OTP / Google / GitHub) in front of the Worker with **zero code**. The Worker verifies the `Cf-Access-Jwt-Assertion` header. |
| MCP server for Claude | **Cloudflare Agents SDK `McpAgent`** | Official remote-MCP support on Workers ([changelog](https://developers.cloudflare.com/changelog/post/2025-04-07-mcp-servers-agents-sdk-updates/index.md)). Exposes `search_entities`, `get_neighbors`, `add_entity` as tools over the same D1. Can live in the same Worker. |
| Existing MCPs useful during dev | **Cloudflare MCP server** (D1 query, Workers list/logs) | Lets Claude inspect your D1 data and deployments while building. Already connected in this environment. |

---

## 5. Review of the current blueprint

The blueprint is a solid starting point. I found **8 issues** to fix in Phase 1, three of them security-relevant:

| # | Issue in blueprint | Impact | Fix |
|---|---|---|---|
| B1 | `public/index.html` is never served. `wrangler.toml` has no `[assets]` block. | The UI 404s | Add `[assets] directory = "./public"` (Workers Static Assets) |
| B2 | Frontend builds HTML with `innerHTML` from stored values | **Stored XSS**: a "name" like `<img onerror=…>` runs script | Render with `textContent` / DOM nodes |
| B3 | No authentication | **All PII is public** to anyone with the URL | Cloudflare Access + JWT check in the Worker |
| B4 | Migration starts with `DROP TABLE` | Re-running it **wipes all data** | Remove the drops; use forward-only migrations |
| B5 | Search query binds every match ID twice in `IN (…)` | D1 caps bound parameters per query (100), so broad searches crash | `LIMIT` results; pass IDs as one JSON param with `json_each(?)` |
| B6 | No normalization and no uniqueness | "0412 345 678" and "+61 412 345 678" become two entities | `value_normalized` column + `UNIQUE(type, value_normalized)` |
| B7 | Entity + links inserted in separate awaits, links not validated | Partial writes and dangling links | `db.batch([...])` (atomic), check target IDs exist |
| B8 | `PRAGMA foreign_keys` assumptions, no `updated_at`, no source field | Weak data hygiene | D1 enforces FKs by default. Add `updated_at` and `source` |

**Mobile/Termux note:** `wrangler dev` runs the local `workerd` runtime, and Cloudflare doesn't ship that binary for Android, so local dev will likely fail in Termux. Plan: use `wrangler dev --remote` (runs on Cloudflare's edge against a preview D1) or develop in a cloud session like this one. `wrangler deploy` and `wrangler d1 migrations apply --remote` work from Termux. *(Verify on your device in step 1.)*

---

## 6. Phased plan

### Phase 1 — "Quick Win" MVP (target: 1–2 days)
**Outcome:** a private URL where you can add records, link them, and search, from your phone.

**Scope**
1. Project scaffold: `wrangler.toml` (D1 binding + `[assets]` + `[vars]` locale defaults), `package.json`, `tsconfig`, Hono app. Create D1 with `--location=oc` (Oceania) so data sits close to you.
   - Locale defaults: `DEFAULT_PHONE_REGION=AU`, `LOCALE=en-AU`, `TIMEZONE=Australia/Sydney`. Timestamps stored in UTC and displayed in DD/MM/YYYY, Sydney time.
2. Migration `0001_init.sql` (no drops):
   - `entities(id, type CHECK IN ('name','phone','email'), value, value_normalized, metadata JSON, source, created_at, updated_at)` with `UNIQUE(type, value_normalized)`
   - `connections(id, source_id, target_id, relation_type, source, created_at)` with `UNIQUE(source_id, target_id, relation_type)` and FKs `ON DELETE CASCADE`
3. API (Zod-validated):
   - `GET /api/search?q=` returns matches (normalized query against `value_normalized`, `LIKE`, `LIMIT 50`) plus 1-hop connections and neighbor entities
   - `GET /api/entity/:id` returns the entity and its 1-hop neighbors
   - `POST /api/entity` creates an entity with optional `linksTo[]`. Atomic. If the entity already exists, returns the existing ID (upsert) instead of a duplicate.
   - `POST /api/connection` links two existing entities
   - `DELETE /api/entity/:id`, `DELETE /api/connection/:id`
4. Normalization: phone via `libphonenumber-js` (default region `AU`, configurable through a `DEFAULT_PHONE_REGION` var; numbers starting with `+` keep their own country), email lowercase/trim, name casefold/whitespace-collapse.
5. UI (`public/index.html`, Tailwind CDN, dark theme, phone-first):
   - Search bar with results: entity cards with type badges, and links shown as `A —relation→ B`
   - Tap an entity to pivot the search to it (cheap "graph walking" without a graph view)
   - "Add entity" form: type, value, optional notes, and link-to-existing (pick from search) with relation
   - All rendering XSS-safe
6. Security: Cloudflare Access app on the Worker's domain, plus JWT verification middleware (reject if header missing/invalid).
7. Seed script with ~20 fake demo records; README deploy guide (create D1, apply migrations, deploy, set up Access).

**Acceptance criteria**
- AC1: Adding `0412 345 678` then `+61 412-345-678` gives **one** phone entity, stored as `+61412345678`.
- AC2: Searching `0412 345` (or `412345`) finds the phone; its linked name and email show with relation labels.
- AC3: A name value of `<script>alert(1)</script>` renders as text.
- AC4: An unauthenticated `curl` to `/api/search` returns 401/403 (or is blocked by Access).
- AC5: A search that matches 500 entities returns 50 results without error.
- AC6: Deployed and usable from a phone browser; p95 search < 300 ms at 10k entities.

### Phase 2 — Real search and an interactive graph (≈ 1 week)
- FTS5 trigram index (`entities_fts`) with triggers that keep it in sync. Ranked substring search across all types.
- `GET /api/graph/:id?depth=1..3` using a recursive CTE with a node cap (e.g. 300).
- **Cytoscape.js graph view**: tap to expand, color by type, filter by relation, focus/hide nodes.
- More entity types: `username`, `address` (Australian format: street, suburb, state, postcode), `domain`, `organization` (optional ABN/ACN), `note`. Free-form `tags`.
- Provenance: every entity and link carries `source` + `observed_at`, shown in the UI ("where did I learn this?").
- Edit-in-place, a relation-type picklist (aligned with FtM: `owns`, `uses`, `alias_of`, `associate_of`, `family_of`, `employed_by`, `communicates_with`).
- CSV / vCard import (preview + dedupe on import); CSV / JSON / **GraphML** export (opens in Gephi, yEd, Maltego).
- Audit log table: who/what/when for every write.

### Phase 3 — Smart matching and light enrichment (≈ 1–2 weeks)
- **Duplicate suggestions:** a nightly Cron job scores name pairs (Jaro-Winkler + Double Metaphone + shared neighbors). A review queue in the UI with **Merge** (re-points links, keeps aliases).
- **"Shared connector" insights:** "these 2 names share 1 phone and 1 email" (2-hop overlap query).
- **Safe, offline/first-party enrichment** (via Queues), no people-data brokers:
  - Phone: country, carrier type (mobile/landline/VoIP) from libphonenumber metadata
  - Email: domain, MX-record existence via DNS-over-HTTPS (1.1.1.1), disposable-domain flag
- Optional: Workers AI embeddings + Vectorize for alias matching across transliterations (only if Phase 3 fuzzy matching misses too much).

### Phase 4 — Claude/MCP and interoperability (≈ 1 week)
- **Remote MCP server** at `/mcp` (Agents SDK `McpAgent`, behind the same Access/OAuth): tools `search_entities`, `get_entity`, `get_graph`, `add_entity`, `link_entities`, `find_duplicates`. Lets you say "Claude, log this number and link it to Jane" from any Claude client.
- FollowTheMoney JSON import/export (interop with Aleph/OpenAleph).
- Optional "bring your own collector": an import format for SpiderFoot/Maigret CSV output that you produce yourself, tagged with the source.
- Workspaces/cases (separate investigations), read-only share links (Access-protected).

---

## 7. Architecture

```
 Phone / Browser ──► Cloudflare Access (login) ──► Worker "name-search-host"
                                                    ├─ Static assets: public/index.html (Tailwind, Cytoscape in P2)
                                                    ├─ Hono API /api/*  ──► D1 "osint-db" (entities, connections, FTS5 in P2)
                                                    ├─ Cron + Queues (P3: dedupe, enrichment)
                                                    └─ McpAgent /mcp (P4) ──► same D1
```
- Single Worker, single D1 database. No servers to manage.
- Cost at personal scale: **$0** on the Workers Free plan + D1 free tier + Access free tier (≤ 50 users).

## 8. Data model (Phase 1)

```sql
CREATE TABLE entities (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL CHECK (type IN ('name','phone','email')),
  value            TEXT NOT NULL,           -- as entered / display form
  value_normalized TEXT NOT NULL,           -- E.164, lowercased email, casefolded name
  metadata         TEXT,                    -- JSON (notes, country, etc.)
  source           TEXT,                    -- where this came from
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (type, value_normalized)
);
CREATE INDEX idx_entities_norm ON entities(value_normalized);

CREATE TABLE connections (
  id            TEXT PRIMARY KEY,
  source_id     TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  target_id     TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL DEFAULT 'connected_to',
  source        TEXT,
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (source_id, target_id, relation_type),
  CHECK (source_id <> target_id)
);
CREATE INDEX idx_conn_source ON connections(source_id);
CREATE INDEX idx_conn_target ON connections(target_id);
```

## 9. Privacy, legal, and safety requirements

This app stores personal data about third parties, so these are **requirements, not nice-to-haves**:
- **R1 Private by default:** Cloudflare Access on every route (UI, API, MCP). No public endpoints.
- **R2 Lawful sourcing:** data is entered by you or imported from sources you have the right to use. No automated scraping of people-search sites, social networks, or breach dumps (ToS violations and legal exposure).
- **R3 Australian Privacy Act 1988 / Australian Privacy Principles (APPs):** follow the APPs even if a small-business exemption might apply: collect only what you need (APP 3), keep it secure (APP 11), keep it accurate (APP 10). If the data is ever breached, the Notifiable Data Breaches scheme may apply.
- **R3a Not for eligibility decisions:** don't use the tool for employment, tenancy, credit, or insurance screening (credit reporting falls under Part IIIA of the Privacy Act).
- **R4 Access and correction:** hard delete for an entity and its links, edit/correct (APP 12/13), and full export.
- **R4a Data residency:** D1 created with location hint `oc` (Oceania). Note: a location hint only places the primary; it isn't a legal residency guarantee.
- **R5 Provenance and audit** (Phase 2): every fact records its source; every write is logged.
- **R6 Secrets:** no API keys in the repo; use `wrangler secret`.

## 10. Success metrics
- Phase 1 shipped and used from a phone within 48 hours of approval.
- 0 duplicate phone/email entities after normalization (spot-check).
- Search p95 < 300 ms; graph (depth 2) p95 < 800 ms at 10k entities.
- Stays within free-tier limits.

## 11. Risks

| Risk | Mitigation |
|---|---|
| Local `wrangler dev` doesn't run on Android/Termux | Use `--remote` dev or cloud sessions; deploy works from Termux |
| `LIKE '%q%'` slows past ~50k rows | FTS5 trigram in Phase 2 |
| D1 limits (bound params, row/response size) | Result caps, `json_each`, pagination |
| Scope creep toward a scraping/OSINT collector | Non-goal; §9 R2; import-only path |
| Location hint isn't a residency guarantee | Acceptable for personal use; revisit if storing data for clients |
| Data loss | D1 Time Travel (point-in-time restore) + periodic JSON export |

## 12. Open questions for you
1. **Users:** just you, or a few teammates (Access allow-list)?
2. **Domain:** a `*.workers.dev` URL, or a custom domain you own (Access works best on a custom domain/zone)?
3. **Existing data:** do you have a CSV/contacts file to import? If so, pull CSV import into Phase 1.
4. **Graph view:** OK to wait until Phase 2, or do you want a basic graph in the quick win?
5. **Relation types:** is the FtM-style list in Phase 2 good, or do you have your own vocabulary?

---

### Sources
- Flowsint: https://github.com/reconurge/flowsint · overview: https://pasqualepillitteri.it/en/news/7009/flowsint-open-source-osint-graph-tool
- Maltego alternatives survey: https://maxintel.org/maltego-alternatives-2026.html · https://www.alternativeto.net/software/maltego/
- Cloudflare D1 (FTS support): https://www.cloudflare.com/en-ca/developer-platform/d1/ · D1 FTS5 notes: https://zenn.dev/cybozu_frontend/articles/cloudflare-d1-fts · https://github.com/neverinfamous/d1-manager/wiki/FTS5-API-Reference
- Cloudflare Agents SDK / remote MCP: https://developers.cloudflare.com/changelog/post/2025-04-07-mcp-servers-agents-sdk-updates/index.md · guide: https://mcpplaygroundonline.com/blog/build-mcp-server-cloudflare-workers-guide
- FollowTheMoney schema: https://github.com/alephdata/followthemoney
