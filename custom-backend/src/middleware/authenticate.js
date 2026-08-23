const { verifyToken } = require("../utils/tokens");

function getBearerToken(req) {
  const header = req.headers["authorization"] || "";
  const match = header.match(/^Bearer (.+)$/);
  return match ? match[1] : null;
}

/**
 * Applied to every protected route. Consistently:
 *  - requires an `Authorization: Bearer <token>` header (the test client's
 *    non-cookie mode, which is what our README recommends for this backend)
 *  - rejects missing/invalid/expired/revoked tokens with 401
 *  - attaches req.userId for downstream handlers to scope queries by
 */
async function authenticate(req, res, next) {
  const token = getBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: "Not authenticated" });
  }

  const session = await verifyToken(token);
  if (!session) {
    return res.status(401).json({ error: "Not authenticated" });
  }

  req.userId = session.userId;
  req.token = token;
  next();
}

module.exports = { authenticate, getBearerToken };
