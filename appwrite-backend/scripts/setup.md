# Appwrite setup

There are two ways to get this running: the automated script (recommended,
below), or doing the same steps by hand in the Appwrite console. Both are
documented here so you can sanity-check the script against what it should
have done, or fall back to manual steps if you'd rather not hand a script
an API key.

## Option A - automated (recommended)

```bash
cd appwrite-backend
cp .env.example .env
# Edit .env: set APPWRITE_PROJECT_ID and APPWRITE_API_KEY from your Appwrite
# Cloud project (Console > your project > Overview > Integrations > API keys).
# The key needs scopes: databases.read/write, documents.read/write,
# users.read/write, files.read/write, buckets.read/write.
npm install
npm run provision-and-seed
```

This creates (idempotently - safe to re-run):
- a database (`DATABASE_ID`, default `secure_login_db`)
- a `files` collection inside it, with `documentSecurity` enabled and
  attributes `ownerId`, `fileName`, `mimeType`, `sizeBytes`, `storageFileId`,
  `uploadedAt`, plus an index on `ownerId`
- a storage bucket (`BUCKET_ID`, default `user-files`) with no public/user
  permissions (only the Function, using an API key, ever reads it)
- the 3 seeded users from `web-client/seed-data.json`, with their profile
  fields stored in Appwrite's per-account `prefs`, and 2 files each - each
  file's document is written with `Permission.read(Role.user(<ownerId>))`,
  which is what actually enforces "only the owner can read this row"

## Option B - manual, via the Appwrite console

1. **Create a project** in Appwrite Cloud (or self-hosted). Note its
   Project ID and Endpoint.
2. **Auth > Settings**: email/password auth is enabled by default - leave
   it on. Appwrite's built-in abuse protection (rate limiting on
   auth-related endpoints) is on by default too; you can tune limits under
   Auth > Security if you want stricter/looser lockout behavior than the
   defaults.
3. **Databases > Create database** - name it anything, note its ID.
4. **Create a collection** named `files` inside that database.
   - Enable **Document security** for this collection. This is the setting
     that makes per-document permissions (below) the actual access-control
     mechanism, instead of the collection's own blanket permissions.
   - Leave the collection's own Permissions list **empty** - no role should
     get blanket read access; access is granted per-document instead.
   - Add attributes: `ownerId` (string, required), `fileName` (string,
     required), `mimeType` (string, required), `sizeBytes` (integer,
     required), `storageFileId` (string, required), `uploadedAt` (datetime,
     required).
   - Add an index on `ownerId` (type: key) for efficient lookups.
5. **Storage > Create bucket** named `user-files`.
   - Leave its permissions empty / disable public access. End users never
     talk to Storage directly in this design - only the Function below
     does, using an API key, after it has confirmed ownership.
6. **Create the 3 seed users** under Auth > Users (or let people register
   through the test client) and set each one's Prefs (Auth > Users > [user]
   > Preferences) to something like:
   ```json
   { "fullName": "Alice Nakamura", "displayName": "alice", "bio": "...", "createdAt": "2025-01-14T09:32:00Z", "role": "user" }
   ```
7. **Upload each user's files** to the `user-files` bucket, then create a
   matching document in the `files` collection with `ownerId` set to that
   user's Appwrite user ID and `storageFileId` set to the uploaded file's
   ID - and critically, set that document's **Permissions** to
   `read("user:<that user's ID>")` only. That single permission is what
   isolates one user's files from another's at the database level.

## Deploying the `checkFileAccess` Function

The client SDK alone can't cleanly tell "file doesn't exist" apart from
"file exists but isn't yours" (Appwrite returns 404 for both, by design -
see the comment at the top of `functions/checkFileAccess/src/main.js`).
This Function runs server-side with an API key to make that distinction,
and backs `GET /files/:id` and `GET /files/:id/download`.

1. **Functions > Create function**, Node.js runtime (18+), name it whatever
   you like, but set its **Function ID** to `check-file-access` (or update
   the `CHECK_FILE_ACCESS_FUNCTION_ID` constant at the top of
   `web-client/appwrite-adapter.js` to match whatever ID you used).
2. Deploy `appwrite-backend/functions/checkFileAccess` as its code (zip the
   folder, or connect it via the Appwrite CLI / Git integration - either
   works, since it's a plain Node.js entrypoint at `src/main.js`).
3. Set the function's **Execute access** to `Any` (the function does its
   own auth via the caller's JWT - see the file's top comment - rather than
   relying on Appwrite's execute-permission gate).
4. Set these **environment variables** on the function:
   - `APPWRITE_ENDPOINT`, `APPWRITE_PROJECT_ID` - same as your project
   - `APPWRITE_API_KEY` - a server API key with `databases.read` and
     `files.read` scopes (can be the same key used for provisioning, or a
     narrower one - narrower is better in a real deployment)
   - `FILES_DATABASE_ID`, `FILES_COLLECTION_ID`, `FILES_BUCKET_ID` - matching
     whatever you used above

## Wiring up the test client

In `web-client/index.html`, select the **Appwrite** radio button and fill
in Endpoint / Project ID / Database ID / Files collection ID / Storage
bucket ID to match what you created above. Login/register/logout/me/files
then all route through `appwrite-adapter.js` (loaded via the Appwrite Web
SDK from a CDN - already un-commented in `index.html`).
