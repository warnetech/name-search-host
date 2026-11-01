# Phase 1 build — Payphone & Entity Search Host

You are building **Phase 1** of `name-search-host`: a Cloudflare Worker (Hono + D1 + static Tailwind UI) that imports the Telstra payphone register and lets **anyone with the link search and browse it**, while only the owner can write.

**Before you start:** read `docs/PRD.md` on branch `claude/new-session-37idhx` of `warnetech/name-search-host`. It is the source of truth; this prompt summarises it. If they disagree, the PRD wins, except where this prompt gives an exact value.

Work on branch `claude/new-session-37idhx`. Commit in small, logical steps. Don't open a PR unless I ask.

## Placeholders (ask me if you can't proceed without them)
- `<DOMAIN>`: custom hostname, e.g. `payphones.example.com.au`
- `<OWNER_EMAIL>`: the only email allowed to write
- `<D1_DATABASE_ID>`: from `wrangler d1 create`
- The spreadsheet `payphone_register.xlsx` is attached to this project. Put it at `data/payphone_register.xlsx` and **add `data/` and `build/` to `.gitignore`** (don't commit the dataset or generated SQL).

## 1. Stack and layout
- TypeScript, `hono`, `zod`, `@hono/zod-validator`, `libphonenumber-js`, `wrangler` (dev dependency), `vitest` + `@cloudflare/vitest-pool-workers` for tests.
- Files:
  - `wrangler.toml`, `package.json`, `tsconfig.json`, `.gitignore`
  - `migrations/0001_init.sql`
  - `src/index.ts` (app + routes), `src/normalize.ts`, `src/auth.ts`, `src/db.ts`
  - `public/index.html` (single file, Tailwind CDN, vanilla JS)
  - `scripts/import_payphones.py` (or `.mjs`), which generates SQL into `build/`
  - `test/*.test.ts`
  - `README.md` (rewrite as a setup/deploy guide)

## 2. wrangler.toml
```toml
name = "name-search-host"
main = "src/index.ts"
compatibility_date = "2026-10-31"
compatibility_flags = ["nodejs_compat"]

[assets]
directory = "./public"
binding = "ASSETS"
run_worker_first = ["/api/*"]

[[d1_databases]]
binding = "DB"
database_name = "osint-db"
database_id = "<D1_DATABASE_ID>"
migrations_dir = "migrations"

[vars]
DEFAULT_PHONE_REGION = "AU"
LOCALE = "en-AU"
TIMEZONE = "Australia/Sydney"
ACCESS_TEAM_DOMAIN = ""   # e.g. https://<team>.cloudflareaccess.com
ACCESS_AUD = ""           # Access application AUD tag

[[routes]]
pattern = "<DOMAIN>"
custom_domain = true
```
Create the DB with: `npx wrangler d1 create osint-db --location=oc`. If any key above has changed in the current Wrangler, use the current equivalent and say so.

## 3. Migration `migrations/0001_init.sql` (forward-only, NO `DROP TABLE`)
```sql
CREATE TABLE entities (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL CHECK (type IN ('name','phone','email','payphone')),
  value            TEXT NOT NULL,
  value_normalized TEXT NOT NULL,
  search_text      TEXT,
  metadata         TEXT,
  source           TEXT,
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (type, value_normalized)
);
CREATE INDEX idx_entities_norm ON entities(value_normalized);
CREATE INDEX idx_entities_type ON entities(type);

CREATE TABLE connections (
  id            TEXT PRIMARY KEY,
  source_id     TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  target_id     TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL DEFAULT 'connected_to',
  metadata      TEXT,
  source        TEXT,
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (source_id, target_id, relation_type),
  CHECK (source_id <> target_id)
);
CREATE INDEX idx_conn_source ON connections(source_id);
CREATE INDEX idx_conn_target ON connections(target_id);
```

## 4. Normalisation (`src/normalize.ts`, reused by the import)
- **phone:** strip non-digits except a leading `+`. If it's 9 digits with no leading 0, prepend `0` (Excel lost it). Parse with libphonenumber-js, default region `AU`. `value_normalized` = E.164 (`+61889814684`), display `value` = national format (`08 8981 4684`). Reject invalid numbers with 400.
- **email:** trim + lowercase.
- **name:** trim, collapse whitespace, lowercase for `value_normalized`; keep original casing in `value`.
- **payphone:** `value_normalized` = uppercase `cab_id`.
- **search query:** also produce a phone-normalised variant when the query looks like a number, so `889814684`, `08 8981 4684` and `+61889814684` all match.
- `search_text` = lowercase of value + address + locality + state + postcode + extra info.

## 5. API (Hono, Zod-validated, JSON)
Public (no auth):
- `GET /api/search?q=` (1–100 chars). Match `value_normalized` (exact or prefix for phones) **or** `search_text LIKE %q%`; `LIMIT 50`. Return `{ query, entities, connections }`, including 1-hop connections and neighbour entities. **Don't bind long `IN (...)` lists** (D1 caps bound params at 100): pass IDs as one JSON string and use `IN (SELECT value FROM json_each(?))`.
- `GET /api/entity/:id` returns the entity, its connections (both directions) and neighbours.
- `GET /api/me` returns `{ canWrite: boolean }` (true only with a valid Access JWT).

Protected, all under `/api/admin/*` (valid Cloudflare Access JWT required; otherwise 401):
- `POST /api/admin/entity` `{type, value, metadata?, source?, linksTo?: [{targetId, relationType?}]}`. Upsert on `(type, value_normalized)`: return the existing id with `created:false` instead of duplicating. Verify the `linksTo` targets exist. Run all inserts in **one `db.batch()`**.
- `POST /api/admin/connection` `{sourceId, targetId, relationType, metadata?}`
- `DELETE /api/admin/entity/:id`, `DELETE /api/admin/connection/:id`

`src/auth.ts`: verify the `Cf-Access-Jwt-Assertion` header (RS256) against `${ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, checking `aud === ACCESS_AUD`, `exp`, and `iss`. Use WebCrypto or `jose`. Cache the JWKS in memory. Never trust the email header alone.

Errors are JSON `{error}` with the right status. Don't leak SQL errors.

## 6. UI (`public/index.html`)
- Dark Tailwind, phone-first, `lang="en-AU"`. Dates DD/MM/YYYY in Australia/Sydney time.
- Search bar (submit on Enter); state is kept in the URL (`?q=`) so links are shareable.
- **Payphone card:** cab_id; number in national format with a `tel:` link; title-cased address; state and postcode; badges for **TTY**, **Remote Indigenous Community**, **Wireless**; "Open in Maps" link (`https://www.google.com/maps?q=<lat>,<lng>`); nearest payphone with distance (clickable); other payphones sharing the number.
- Generic entity cards for name/phone/email; links shown as `A —relation→ B`. Tapping any entity pivots to `/api/entity/:id`.
- "Add entity / link" form lives at `/admin` (same single page, shown when the path is `/admin` **and** `/api/me` says `canWrite`). Link targets are picked from search results.
- **XSS-safe:** build the DOM with `createElement`/`textContent`; no `innerHTML` with data.
- Footer: "Source: Telstra payphone register 2024-25 Q1".

## 7. Payphone import (`scripts/import_payphones.*`)
Input: `data/payphone_register.xlsx`, sheet `payphone_register 2024-25 Q1`, 14,290 rows. **Trim header names** (they have stray spaces).

Columns: `cab_id, Telephone_Number, SUB_ADDR_TYP_CDE, SUB_ADDR_NR, ADD_ADDR_INFO, STREET_NR, STREET_NME, STREET_TYP_CDE, LOCALITY_NAME, STATE, Indigineous Sites, POST_CDE, ABS_AREA, SITE_LAT, SITE_LONGIT, payphones_at_site, NEAREST_PAYPHONE, DRV_PRIME_PROD_CDE, tty`

Rules:
- **payphone entity:** `value = cab_id`, `source = "Telstra payphone register 2024-25 Q1"`. `metadata` JSON: `address, sub_address, extra_info, locality, state, postcode, abs_area, lat, lng, payphones_at_site, product_code, wireless (code ends with W), tty (=="TTY"), remote_indigenous_community (=="RIC")`.
- **address:** `[SUB_ADDR_TYP_CDE SUB_ADDR_NR] [STREET_NR unless 0] STREET_NME STREET_TYP_CDE, LOCALITY STATE POSTCODE`, displayed in title case.
- **postcode:** zero-pad to 4 digits (`800` → `0800`; 597 rows are affected).
- **phone entity:** `"0" + 9 digits` → E.164 via the same normaliser. **Dedupe:** 14,288 unique numbers; `0428850401` and `0483224882` each belong to 2 cabinets.
- **`has_number`** connection: payphone → phone.
- **`nearest_payphone`** connection: parse `"<cab_id> <km> km"` (e.g. `08898153X2 .14 km`) and store `metadata {"distance_km": 0.14}`. **Skip the 91 rows whose target isn't in the file** (keep the raw text in metadata as `nearest_raw`).
- **Deterministic IDs** so reruns are idempotent: `pp:<cab_id>`, `ph:<E164>`, `cx:<source>:<rel>:<target>`. Use `INSERT ... ON CONFLICT DO NOTHING`.
- Output `build/import_001.sql`, `_002.sql`, …, each ≤ ~5,000 statements, using multi-row INSERTs (≤ 100 rows each). Entities go in before connections.
- Print a summary: payphones, phones, has_number, nearest_payphone, skipped.
- Include a `--max-files` / `--start` option so the import can be staged across days on the D1 free plan (100k rows written/day; index writes count too). Document both options: staged, or Workers Paid (one run).

Apply: `npx wrangler d1 execute osint-db --local --file=build/import_001.sql` (then `--remote`).

## 8. Tests (vitest, Workers pool, local D1) — all must pass
1. `0412 345 678` and `+61 412-345-678` produce **one** phone entity, `+61412345678`.
2. A name value `<script>alert(1)</script>` is stored and returned as plain text (UI uses textContent; add a DOM/string test where feasible).
3. Unauthenticated `GET /api/search?q=x` → 200; unauthenticated `POST /api/admin/entity` and `DELETE /api/admin/...` → 401.
4. A search matching 500 seeded entities returns ≤ 50 results without error.
5. `linksTo` with a non-existent target → 400 and **nothing** written (atomic).
6. Normaliser unit tests: payphone number padding, postcode padding, nearest-payphone parsing, address formatting.

After a **local full import**, check and report:
- 14,290 `payphone` entities, 14,288 `phone`, 14,290 `has_number`, 14,199 `nearest_payphone` (= 14,290 − 91; report the actual number if different, with the reason).
- Searching `889814684`, `08 8981 4684` and `+61889814684` each finds `08898157X2`.
- Searching `0800` returns Darwin City payphones.
- `0428 850 401` shows 2 linked payphones.

## 9. README (setup and deploy guide, for a phone/Termux user)
1. `npm i`, `npx wrangler login`
2. `npx wrangler d1 create osint-db --location=oc`, then paste the id into `wrangler.toml`
3. `npx wrangler d1 migrations apply osint-db --local` / `--remote`
4. Import: `python3 scripts/import_payphones.py data/payphone_register.xlsx` then the `execute --file` loop (local first, then remote; staged or paid)
5. Dev: note that local `wrangler dev` may not run on Android/Termux (no `workerd` build). Use `npx wrangler dev --remote`.
6. `npx wrangler deploy`; custom domain `<DOMAIN>` (the domain's zone must be on Cloudflare)
7. **Cloudflare Access (Zero Trust):** create a self-hosted app for `<DOMAIN>` scoped to the write paths, with policy "Allow emails = `<OWNER_EMAIL>`". Copy the team domain and AUD into `[vars]`. Note: `POST /api/*` and `DELETE /api/*` can't be split from public `GET` by path, so either (a) put the write UI and API under `/admin/*` and `/api/admin/*` and protect those paths, **or** (b) rely on the Worker's JWT check with a bypass/"everyone" policy on `/api/*`. **Use (a): protect `/admin*` and `/api/admin/*` with Access. The Worker still verifies the JWT on every admin route.**
8. **WAF rate limit** rule on `/api/*` (e.g. 60 requests/min per IP).

## 10. Definition of done
- All tests pass; `tsc --noEmit` clean.
- Local full import matches the counts in §8.
- Committed and pushed to `claude/new-session-37idhx`.
- Final message gives: what was built, test output, import counts, anything not done, and exact next commands for me to deploy (`wrangler d1 create`, migrate, import remote, deploy, Access, WAF).

## Out of scope for Phase 1 (don't build)
FTS5, graph view, map view, CSV import UI, edit-in-place, dedupe/merge, enrichment, MCP server.
