const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const { pool } = require("../db");

const JWT_SECRET = process.env.JWT_SECRET;
const EXPIRES_IN_SECONDS = Number(process.env.JWT_EXPIRES_IN_SECONDS || 1800);

if (!JWT_SECRET) {
  // Fail loudly rather than silently signing tokens with `undefined`.
  throw new Error("JWT_SECRET is not set. Copy .env.example to .env and set a real secret.");
}

/**
 * Issue a new access token for a user AND record its jti server-side.
 * Recording the jti is what makes logout a *real* server-side invalidation
 * instead of only telling the client to forget the token: even if a copy of
 * this exact JWT is replayed after logout, `authenticate()` below will reject
 * it because the jti row is gone.
 */
async function issueToken(userId) {
  const jti = uuidv4();
  const expiresAt = new Date(Date.now() + EXPIRES_IN_SECONDS * 1000);

  await pool.query(
    `INSERT INTO sessions (jti, user_id, expires_at) VALUES ($1, $2, $3)`,
    [jti, userId, expiresAt]
  );

  const token = jwt.sign({ sub: userId, jti }, JWT_SECRET, {
    expiresIn: EXPIRES_IN_SECONDS,
  });

  return { token, jti, expiresAt };
}

/**
 * Verify a JWT's signature/expiry AND confirm its jti is still an active,
 * non-expired session in the database. Returns { userId, jti } or null.
 */
async function verifyToken(token) {
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return null; // bad signature, malformed, or expired JWT
  }

  const { sub: userId, jti } = payload;
  if (!userId || !jti) return null;

  const result = await pool.query(
    `SELECT jti FROM sessions WHERE jti = $1 AND user_id = $2 AND expires_at > now()`,
    [jti, userId]
  );

  if (result.rowCount === 0) return null; // revoked (logged out) or expired session row

  return { userId, jti };
}

/** Revoke a single session (used by /logout). Safe to call with an invalid/expired token. */
async function revokeToken(token) {
  let payload;
  try {
    payload = jwt.decode(token); // decode only, no signature check needed to just delete by jti
  } catch (err) {
    return;
  }
  if (!payload || !payload.jti) return;
  await pool.query(`DELETE FROM sessions WHERE jti = $1`, [payload.jti]);
}

module.exports = { issueToken, verifyToken, revokeToken };
