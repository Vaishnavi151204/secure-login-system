/**
 * appwrite-adapter.js
 * -------------------
 * Makes index.html's fetch('/register' | '/login' | '/logout' | '/me' |
 * '/files' | '/files/:id' | '/files/:id/download') calls work against
 * Appwrite Cloud directly from the browser, using the Appwrite Web SDK -
 * no custom server in between for register/login/logout/me/list-files.
 *
 * How identity/session works here (documented further in README.md):
 *   - Register: account.create() then briefly logs in to save profile
 *     fields into account prefs, then logs back out (so /register itself
 *     doesn't leave the browser "logged in", matching the other backend).
 *   - Login: account.createEmailPasswordSession() - Appwrite's Web SDK
 *     manages this via an HttpOnly-ish session cookie under the hood.
 *     We also mint a short-lived account.createJWT() purely so the test
 *     client's "Token" field has something to display; it is NOT what
 *     subsequent Appwrite calls actually authenticate with (they ride on
 *     the session Appwrite already established).
 *   - Logout: account.deleteSession('current') - a real server-side
 *     invalidation of that session inside Appwrite, not just clearing a
 *     local variable.
 *   - /me and /files: use the Appwrite Account/Databases client SDK
 *     directly; document-level permissions (configured in the Appwrite
 *     console, see appwrite-backend/scripts/setup.md) are what actually
 *     stop one user from reading another's documents, independent of any
 *     query filter we write here.
 *   - /files/:id and /files/:id/download: Appwrite's client SDK collapses
 *     "doesn't exist" and "exists but I can't read it" into the same 404,
 *     by design (it avoids confirming a resource's existence to someone
 *     without access). Since this task wants those two cases distinguished
 *     (403 vs 404), those two routes are proxied through a small Appwrite
 *     Function (appwrite-backend/functions/checkFileAccess) that runs with
 *     an API key and can see the full picture.
 */

(function () {
  const CHECK_FILE_ACCESS_FUNCTION_ID = "check-file-access"; // must match the Function ID you create in Appwrite (see setup.md)

  function appwriteModeEnabled() {
    const radio = document.querySelector('input[name="backendMode"][value="appwrite"]');
    return !!(radio && radio.checked);
  }

  function readConfig() {
    return {
      endpoint: document.getElementById("awEndpoint").value.trim(),
      projectId: document.getElementById("awProjectId").value.trim(),
      databaseId: document.getElementById("awDatabaseId").value.trim(),
      filesCollectionId: document.getElementById("awFilesCollectionId").value.trim(),
      bucketId: document.getElementById("awBucketId").value.trim(),
    };
  }

  function getClient() {
    const cfg = readConfig();
    const client = new Appwrite.Client().setEndpoint(cfg.endpoint).setProject(cfg.projectId);
    return { client, cfg };
  }

  function json(status, body) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  function toFileDTO(doc) {
    return {
      id: doc.$id,
      ownerId: doc.ownerId,
      fileName: doc.fileName,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      uploadedAt: doc.uploadedAt,
    };
  }

  // Never leak Appwrite's internal error text for auth failures - always generic.
  function genericAuthError() {
    return json(401, { error: "Invalid email or password" });
  }

  function mapAppwriteError(err, opts) {
    opts = opts || {};
    const code = err && err.code ? err.code : 500;
    if (code === 409 && opts.conflictMessage) {
      return json(409, { error: opts.conflictMessage });
    }
    if (code === 401) return json(401, { error: "Not authenticated" });
    if (code === 404) return json(404, { error: "Not found" });
    return json(code >= 400 && code < 600 ? code : 500, {
      error: (err && err.message) || "Internal server error",
    });
  }

  // ---- route handlers -----------------------------------------------------

  async function handleRegister(req) {
    const { email, password } = await req.json();
    if (!email || !password) return json(400, { error: "email and password are required" });

    const { client } = getClient();
    const account = new Appwrite.Account(client);

    try {
      const user = await account.create(Appwrite.ID.unique(), email, password);

      // Log in momentarily so we can attach profile fields via prefs (prefs
      // can only be written by the authenticated user themself), then log
      // back out - /register should not leave the browser session logged in.
      await account.createEmailPasswordSession(email, password);
      await account.updatePrefs({
        fullName: "",
        displayName: email.split("@")[0],
        bio: "",
        createdAt: new Date().toISOString(),
        role: "user",
      });
      await account.deleteSession("current");

      return json(201, { id: user.$id, email: user.email });
    } catch (err) {
      return mapAppwriteError(err, { conflictMessage: "An account with that email already exists" });
    }
  }

  async function handleLogin(req) {
    const { email, password } = await req.json();
    if (!email || !password) return json(400, { error: "email and password are required" });

    const { client } = getClient();
    const account = new Appwrite.Account(client);

    try {
      await account.createEmailPasswordSession(email, password);
    } catch (err) {
      // Appwrite's own rate limiting/abuse protection may also surface here
      // as a 429 for repeated failures - pass that through, otherwise stay generic.
      if (err && err.code === 429) {
        return json(429, { error: "Too many failed attempts. Try again in a bit." });
      }
      return genericAuthError();
    }

    let jwt = null;
    try {
      jwt = (await account.createJWT()).jwt;
    } catch (_) {
      /* non-fatal - token field is informational only in this mode */
    }

    const me = await account.get();
    return json(200, { token: jwt, user: { id: me.$id, email: me.email } });
  }

  async function handleLogout(req) {
    const { client } = getClient();
    const account = new Appwrite.Account(client);
    try {
      await account.deleteSession("current"); // real server-side session invalidation
    } catch (_) {
      /* already logged out - logout should be idempotent, not an error */
    }
    return json(200, { message: "Logged out" });
  }

  async function handleMe(req) {
    const { client } = getClient();
    const account = new Appwrite.Account(client);
    try {
      const me = await account.get();
      const prefs = me.prefs || {};
      return json(200, {
        id: me.$id,
        email: me.email,
        profile: {
          fullName: prefs.fullName || "",
          displayName: prefs.displayName || "",
          bio: prefs.bio || "",
          createdAt: prefs.createdAt || me.registration,
          role: prefs.role || "user",
        },
      });
    } catch (err) {
      return json(401, { error: "Not authenticated" });
    }
  }

  async function handleFiles(req) {
    const { client, cfg } = getClient();
    const account = new Appwrite.Account(client);
    const databases = new Appwrite.Databases(client);

    let me;
    try {
      me = await account.get();
    } catch (err) {
      return json(401, { error: "Not authenticated" });
    }

    try {
      // The Query.equal below is a convenience filter, NOT the security
      // boundary: document-level read permissions (set at write time, see
      // setup.md) mean Appwrite would only return this user's documents
      // even without it.
      const result = await databases.listDocuments(cfg.databaseId, cfg.filesCollectionId, [
        Appwrite.Query.equal("ownerId", me.$id),
      ]);
      return json(200, { files: result.documents.map(toFileDTO) });
    } catch (err) {
      return mapAppwriteError(err);
    }
  }

  // /files/:id and /files/:id/download are proxied through the
  // checkFileAccess Appwrite Function so we can correctly distinguish
  // "file doesn't exist" (404) from "file exists but isn't yours" (403) -
  // see the long comment at the top of this file for why.
  async function callCheckFileAccessFunction(fileId, mode) {
    const { client } = getClient();
    const account = new Appwrite.Account(client);
    const functions = new Appwrite.Functions(client);

    await account.get(); // throws if not authenticated - let caller catch it

    // We hand the function a fresh, short-lived JWT for *this* session
    // rather than trusting a client-supplied user id. The function verifies
    // this JWT itself (Account.get() with it) to resolve the real caller -
    // it cannot be spoofed into acting as a different user.
    const { jwt } = await account.createJWT();

    const execution = await functions.createExecution(
      CHECK_FILE_ACCESS_FUNCTION_ID,
      JSON.stringify({ fileId, mode, jwt }),
      false, // synchronous execution - we need the result immediately
      "/",
      Appwrite.ExecutionMethod ? Appwrite.ExecutionMethod.POST : "POST"
    );

    let payload = {};
    try {
      payload = JSON.parse(execution.responseBody || "{}");
    } catch (_) {
      payload = { error: "Malformed function response" };
    }
    const status = execution.responseStatusCode || 500;
    return { status, payload };
  }

  async function handleFileById(req, fileId) {
    try {
      const { status, payload } = await callCheckFileAccessFunction(fileId, "metadata");
      return json(status, payload);
    } catch (err) {
      if (err && err.code === 401) return json(401, { error: "Not authenticated" });
      return json(500, { error: "Internal server error" });
    }
  }

  async function handleFileDownload(req, fileId) {
    try {
      const { status, payload } = await callCheckFileAccessFunction(fileId, "download");
      if (status !== 200) {
        return json(status, payload);
      }
      const bytes = Uint8Array.from(atob(payload.base64), (c) => c.charCodeAt(0));
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": payload.mimeType || "application/octet-stream",
          "Content-Disposition": `attachment; filename="${payload.fileName}"`,
        },
      });
    } catch (err) {
      if (err && err.code === 401) return new Response("Not authenticated", { status: 401 });
      return new Response("Internal server error", { status: 500 });
    }
  }

  // ---- patch window.fetch, only when Appwrite mode is selected -----------
  // This runs AFTER mock-api.js has already wrapped window.fetch, so when
  // Appwrite mode is off we fall through to that (mock, or real network for
  // custom-backend mode) unchanged.
  const previousFetch = window.fetch.bind(window);

  window.fetch = async function (input, init) {
    if (!appwriteModeEnabled()) return previousFetch(input, init);

    const url = typeof input === "string" ? input : input.url;
    const { pathname } = new URL(url, window.location.href);
    const req = new Request(url, init);

    if (pathname === "/register" && req.method === "POST") return handleRegister(req);
    if (pathname === "/login" && req.method === "POST") return handleLogin(req);
    if (pathname === "/logout" && req.method === "POST") return handleLogout(req);
    if (pathname === "/me" && req.method === "GET") return handleMe(req);
    if (pathname === "/files" && req.method === "GET") return handleFiles(req);

    let m = pathname.match(/^\/files\/([^/]+)\/download$/);
    if (m && req.method === "GET") return handleFileDownload(req, m[1]);

    m = pathname.match(/^\/files\/([^/]+)$/);
    if (m && req.method === "GET") return handleFileById(req, m[1]);

    return json(404, { error: "No route for " + req.method + " " + pathname });
  };

  console.info("[appwrite-adapter] ready - select the 'Appwrite' radio button and fill in your project settings to use it");
})();
