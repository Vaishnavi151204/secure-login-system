# Secure Login System - Custom Backend & Appwrite, side by side

Two implementations of the same auth/profile/file-access contract defined by
the provided test client (`web-client/index.html`), so you can flip between
them with a single radio button and compare behavior directly.

```
.
├── web-client/            <- the provided test client, unmodified except
│   ├── index.html            uncommenting the Appwrite <script> tags it
│   ├── mock-api.js            already invited you to uncomment
│   ├── seed-data.json
│   └── appwrite-adapter.js  <- (added) the Appwrite-mode adapter
├── custom-backend/         <- Implementation 1: Node/Express + PostgreSQL
└── appwrite-backend/       <- Implementation 2: Appwrite (Function + scripts;
                                no long-running server of our own)
```

Both implementations satisfy the same contract:
`POST /register`, `POST /login`, `POST /logout`, `GET /me`, `GET /files`,
`GET /files/:id`, `GET /files/:id/download`.

---

## Quick start

### 1. Serve the test client

The test client must be served over `http://`, not opened via `file://`
(so `fetch("./seed-data.json")` and CORS work correctly):

```bash
cd web-client
python3 -m http.server 5500
# open http://localhost:5500/index.html
```

### 2. Custom backend (Node/Express + PostgreSQL)

```bash
cd custom-backend
cp .env.example .env        # edit DATABASE_URL / JWT_SECRET as needed
npm install
npm run db:schema           # creates tables in the configured Postgres DB
npm run db:seed             # inserts the 3 users from web-client/seed-data.json
npm run dev                 # http://localhost:3000
```

In the test client: select **"Custom REST backend"**, leave Base URL as
`http://localhost:3000`, leave the cookie checkbox unticked (this backend
uses Bearer tokens - see below), and use the quick-fill buttons to log in as
`alice@example.com` / `Password123!` (or bob / carol).

This implementation was run and verified end-to-end in development
(registration, login, logout-then-replay-rejected, `/me`, `/files`,
cross-user 403 vs 404 on `/files/:id`, account lockout after 5 failed
attempts) - see "What's been tested" below.

### 3. Appwrite backend

```bash
cd appwrite-backend
cp .env.example .env         # fill in APPWRITE_PROJECT_ID / APPWRITE_API_KEY
npm install
npm run provision-and-seed   # creates DB/collection/bucket + seeds 3 users
```

Then deploy the `checkFileAccess` Function (see
`appwrite-backend/scripts/setup.md` for exact steps) and fill in the
"Appwrite settings" panel in the test client (Endpoint, Project ID,
Database ID, Files collection ID, Bucket ID), select the **"Appwrite"**
radio button, and log in with the same seeded users.

Full setup - both the automated script and the equivalent manual
console steps - is in `appwrite-backend/scripts/setup.md`.

---

## Design decisions & reasoning

### JWT vs. session-based authentication

**Chosen for the custom backend: JWT (Bearer token), with a server-side
session table tracking each token's `jti`.**

The test client's UI signals that either is acceptable ("Session token (only
needed if backend is JWT/bearer, not cookies)" plus a "Backend uses cookie
sessions" checkbox), so this was a genuinely open choice. I picked JWT for
these reasons:

- It matches the test client's default assumption most directly: `doLogin()`
  auto-fills `token` from `result.body.token`, and every protected call
  attaches `Authorization: Bearer <token>` unless the cookie checkbox is
  ticked. Bearer is the path of least friction for the provided client.
- It keeps the API stateless-by-default and trivially usable from
  non-browser clients (curl, mobile apps, etc.) without cookie-jar/CORS
  credential complications.
- The classic objection to JWTs - "you can't revoke them before they
  expire" - is exactly why `sessions` table exists: every issued token's
  `jti` is recorded at login and deleted at logout, so `authenticate()`
  checks both the JWT's signature/expiry *and* that its `jti` is still an
  active row. This gets JWT's statelessness for verification cost, plus
  session-store's revocability, at the cost of one indexed lookup per
  request - a reasonable trade for this scale.

A pure cookie+server-session design would have been equally valid (and
arguably simpler to reason about for a browser-only client) - I'd lean that
way for a browser-first product with no API consumers. Bearer/JWT is the
better fit for the test client and for API-first designs, which is why I
made that call here.

### How logout is implemented under the hood

`POST /logout` reads the Bearer token, decodes it (no signature check
needed since we're deleting, not trusting it) to get its `jti`, and deletes
that row from the `sessions` table. `authenticate()` (used by every
protected route) re-checks the `sessions` table on every request, so:

- A token used after logout fails with `401`, even though the JWT itself is
  still cryptographically valid and unexpired - this is the "server-side
  invalidation, not just clearing it client-side" the task asks for. I
  verified this directly: log in, call `/me` (200), log out, replay the
  exact same token against `/me` again (401).
- Session rows also carry `expires_at`, so a background job (not
  implemented here, but trivial to add) could periodically purge expired
  rows; in the meantime `authenticate()`'s `WHERE expires_at > now()` clause
  means expired rows are already functionally inert even before cleanup.

For Appwrite, `account.deleteSession('current')` does the equivalent -
Appwrite deletes that session server-side; a token/cookie from a
already-ended session is rejected on the next call.

### How user data isolation is enforced

**Custom backend:** every protected route derives the acting user's ID
exclusively from the verified token (`req.userId`, set only by the
`authenticate` middleware) - never from any client-supplied field. `/files`
always queries `WHERE owner_id = $1` with that ID; there's no parameter
that can widen it. `/files/:id` deliberately looks the file up **without**
an owner filter first, then compares `file.owner_id !== req.userId` in
application code, specifically so it can return `403` (exists, not yours)
as distinct from `404` (doesn't exist), per the task's requirement. `/me`
similarly never accepts an id/email parameter - it only ever returns the
row matching the token's subject.

**Appwrite backend:** isolation is enforced by Appwrite itself, at the
database layer, via **document-level permissions** - each file's document
is created with `Permission.read(Role.user(<ownerId>))` and nothing else.
`databases.listDocuments` and `databases.getDocument` only ever return
documents the calling session actually has permission to read, independent
of any query filter the client sends; a `Query.equal('ownerId', ...)`
filter is included in `/files` for clarity/correctness, but it isn't the
security boundary - the permission is. The one place Appwrite's own
behavior doesn't quite match the task's requirements is `/files/:id`: by
design, Appwrite returns `404` both for "doesn't exist" and "exists but no
permission" (a deliberate choice to avoid confirming a resource exists to
someone who can't read it). Since the task explicitly wants those cases
told apart, I added a small server-side Function (`checkFileAccess`) that
runs with an API key, can see the full picture, and returns the correct
`403` vs `404`. It authenticates the caller via a short-lived JWT
(`account.createJWT()`) that it verifies itself, rather than trusting any
client-supplied user id.

### What Appwrite handled automatically vs. what I configured myself

**Handled automatically by Appwrite:**
- Password hashing/storage for Auth users (never touched or visible to us)
- Session issuance, expiry, and (via `deleteSession`) server-side
  revocation
- Basic abuse protection / rate limiting on auth endpoints (tunable, not
  replaced, in Auth > Security)
- Row-level (document-level) access control enforcement once permissions
  are set on a document - the actual "can this caller read this row" check
  happens inside Appwrite, not in adapter code
- Attribute typing/validation on collection documents

**Configured myself:**
- The database, collection schema (attributes + index), and bucket
  themselves - Appwrite doesn't know our data model until we define it
- Turning on `documentSecurity` for the collection and leaving its
  collection-level permissions empty, so that per-document permissions are
  the only path to read access (this is a deliberate choice, not a default)
- The exact per-document `Permission.read(Role.user(ownerId))` grant at
  seed/write time - Appwrite doesn't infer "ownership" from a field name; I
  had to set the real permission
- Storing extra profile fields (`fullName`, `displayName`, `bio`,
  `createdAt`, `role`) in account `prefs`, since Appwrite's Account object
  doesn't have arbitrary custom fields built in
- The `checkFileAccess` Function entirely - the 403-vs-404 distinction,
  JWT-based caller verification, and the download-via-Storage path are all
  bespoke code layered on top of Appwrite's primitives

### What I would improve given more time

- **Refresh tokens** for the custom backend: right now a JWT is a flat
  30-minute session with no renewal path short of logging in again; a
  refresh-token + short-lived-access-token pair would be the standard next
  step for a real product.
- **Distributed rate limiting**: `express-rate-limit`'s default in-memory
  store resets on restart and doesn't share state across multiple server
  instances - a Redis-backed store would be needed for a real multi-instance
  deployment.
- **Real file storage** for the custom backend instead of inline `bytea`
  content - fine for small demo files, but S3/GCS-backed storage with
  signed URLs would be the real-world choice at any meaningful file size.
- **Automated tests** (I verified the custom backend's behavior manually via
  curl during development - see below - but a real submission would have
  this as an actual Jest/Supertest suite, and equivalent scripted checks
  against a live Appwrite project for the second implementation).
- **Tighter password policy / email verification** - currently just a
  length check; a real system would add complexity requirements and an
  email-verification step before granting full access.
- **Consolidating the two backends' response shapes fully** - both match
  the test client's contract, but a production version of this project
  would probably standardize on one shared OpenAPI spec both implementations
  are checked against.

---

## What's been tested

The **custom backend** was actually run against a local PostgreSQL instance
during development, with the schema applied, the 3 users seeded, and the
server started, then exercised directly with curl:

- Login as two different seeded users (alice, bob), confirmed each gets
  their own distinct token and their own distinct `/me` data
- `/files` for alice returns only alice's 2 files
- Alice fetching her own file by ID -> `200`
- **Bob fetching alice's file ID -> `403`** (not 404 - confirmed distinct)
- A random nonexistent file ID -> `404` (confirmed distinct from the 403 case)
- Login with wrong password, and login with a nonexistent email, both
  return the identical generic `{"error":"Invalid email or password"}` at
  `401`
- 5 consecutive failed logins against one account triggers a `429` lockout
  on the 6th attempt, even with the correct password
- Logging out, then replaying the exact same (still cryptographically
  valid, unexpired) token against `/me` -> `401`, confirming server-side
  invalidation rather than only client-side token clearing
- Duplicate registration against an existing email -> `409`
- File download returns the correct `Content-Type` / `Content-Disposition`
  and streamed bytes

The **Appwrite implementation** is written and checked against the actual
`node-appwrite` SDK's type definitions (method signatures for
`Databases.createCollection`, `createDocument`, `Storage.createBucket`,
`Users.create`, `Permission`/`Role`/`Query` helpers, etc. were verified
directly against the installed package rather than assumed from memory),
but has not been exercised against a live Appwrite Cloud project in this
environment (no network path to Appwrite Cloud from the sandbox this was
built in, and it requires your own project/credentials regardless). Please
run through `appwrite-backend/scripts/setup.md` and the same manual test
sequence above against your own project before the interview.

---

## Notes on ambiguous decisions

- **File content**: the task allows "a simple upload endpoint, or seeded
  sample files." I went with seeded files (matching `seed-data.json`
  exactly) plus small real demo content behind each one, so
  `/files/:id/download` returns actual bytes rather than only metadata, in
  both implementations.
- **File IDs**: the custom backend uses Postgres-generated UUIDs rather
  than the `file_001`-style IDs in `seed-data.json`, since those aren't
  real primary keys - the seed script still uses the exact file *names* and
  metadata from `seed-data.json`, just with real generated IDs.
- **Registration doesn't auto-login** in either implementation, matching
  `mock-api.js`'s behavior (`/register` returns only `{id, email}`, not a
  token) - login is a separate, explicit step in the test client anyway.
- **`/logout` is idempotent**: calling it with no token, or a token from an
  already-ended session, still returns `200 {"message":"Logged out"}`
  rather than erroring, since "log me out" should never fail just because
  you were already logged out.
