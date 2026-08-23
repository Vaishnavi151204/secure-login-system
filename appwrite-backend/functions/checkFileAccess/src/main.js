/**
 * checkFileAccess (Appwrite Function, Node.js runtime)
 * -----------------------------------------------------
 * Exists to solve one specific gap: Appwrite's client SDK, by design,
 * returns a 404 both when a document truly doesn't exist AND when it
 * exists but the caller lacks read permission on it (this is a deliberate
 * Appwrite security default - it avoids confirming a resource's existence
 * to someone who can't read it). This task's spec explicitly wants those
 * two cases told apart (404 vs 403), so this function runs server-side
 * with an API key, can see the full picture, and returns the right code.
 *
 * Request body (JSON): { fileId: string, mode: "metadata" | "download", jwt: string }
 *   - jwt: a short-lived Appwrite JWT for the caller's own session,
 *     obtained via `account.createJWT()` in appwrite-adapter.js. We verify
 *     it ourselves (Account.get() using it) to resolve the real caller's
 *     user id server-side - a caller cannot claim to be a different user
 *     by lying about a "userId" field, because this JWT is signed by
 *     Appwrite and scoped to one session.
 *
 * Required environment variables (set in the Appwrite console for this
 * function - see ../../scripts/setup.md):
 *   APPWRITE_ENDPOINT, APPWRITE_PROJECT_ID, APPWRITE_API_KEY
 *   FILES_DATABASE_ID, FILES_COLLECTION_ID, FILES_BUCKET_ID
 */

const { Client, Account, Databases, Storage } = require("node-appwrite");

module.exports = async ({ req, res, log, error }) => {
  let body;
  try {
    body = JSON.parse(req.bodyRaw || req.body || "{}");
  } catch (e) {
    return res.json({ error: "Malformed request body" }, 400);
  }

  const { fileId, mode, jwt } = body;
  if (!fileId || !jwt) {
    return res.json({ error: "fileId and jwt are required" }, 400);
  }

  const endpoint = process.env.APPWRITE_ENDPOINT || process.env.APPWRITE_FUNCTION_API_ENDPOINT;
  const projectId = process.env.APPWRITE_PROJECT_ID || process.env.APPWRITE_FUNCTION_PROJECT_ID;

  // --- Step 1: verify the caller's identity using their own JWT ---
  // (a plain per-session client, no API key - this only proves who is asking)
  const callerClient = new Client().setEndpoint(endpoint).setProject(projectId).setJWT(jwt);
  const callerAccount = new Account(callerClient);

  let caller;
  try {
    caller = await callerAccount.get();
  } catch (e) {
    return res.json({ error: "Not authenticated" }, 401);
  }

  // --- Step 2: use a privileged (API key) client to look up the file ---
  // regardless of the caller's own read permissions, so we can tell
  // "doesn't exist" apart from "exists, but isn't yours".
  const adminClient = new Client()
    .setEndpoint(endpoint)
    .setProject(projectId)
    .setKey(process.env.APPWRITE_API_KEY);
  const databases = new Databases(adminClient);
  const storage = new Storage(adminClient);

  const databaseId = process.env.FILES_DATABASE_ID;
  const collectionId = process.env.FILES_COLLECTION_ID;
  const bucketId = process.env.FILES_BUCKET_ID;

  let doc;
  try {
    doc = await databases.getDocument(databaseId, collectionId, fileId);
  } catch (e) {
    if (e.code === 404) return res.json({ error: "File not found" }, 404);
    error("getDocument failed: " + e.message);
    return res.json({ error: "Internal server error" }, 500);
  }

  if (doc.ownerId !== caller.$id) {
    return res.json({ error: "You do not have access to this file" }, 403);
  }

  if (mode === "download") {
    try {
      const bytes = await storage.getFileDownload(bucketId, doc.storageFileId);
      const base64 = Buffer.from(bytes).toString("base64");
      return res.json(
        { fileName: doc.fileName, mimeType: doc.mimeType, base64 },
        200
      );
    } catch (e) {
      error("storage download failed: " + e.message);
      return res.json({ error: "Internal server error" }, 500);
    }
  }

  // mode === "metadata" (default)
  return res.json(
    {
      file: {
        id: doc.$id,
        ownerId: doc.ownerId,
        fileName: doc.fileName,
        mimeType: doc.mimeType,
        sizeBytes: doc.sizeBytes,
        uploadedAt: doc.uploadedAt,
      },
    },
    200
  );
};
