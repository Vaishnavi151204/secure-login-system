const express = require("express");
const bcrypt = require("bcrypt");
const rateLimit = require("express-rate-limit");
const { pool } = require("../db");
const { issueToken, revokeToken } = require("../utils/tokens");
const { getBearerToken } = require("../middleware/authenticate");

const router = express.Router();

const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
const MAX_FAILED_ATTEMPTS = Number(process.env.MAX_FAILED_LOGIN_ATTEMPTS || 5);
const LOCKOUT_MS = Number(process.env.LOCKOUT_MS || 60000);

const GENERIC_LOGIN_ERROR = { error: "Invalid email or password" };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Coarse network-level rate limit on top of the per-account lockout below.
// This blunts brute force / credential stuffing across many different
// emails from the same IP, which the per-account lockout alone doesn't stop.
const loginRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20, // 20 attempts/minute/IP across all emails
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Please slow down and try again shortly." },
});

const registerRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Please slow down and try again shortly." },
});

// -----------------------------------------------------------------------
// POST /register
// -----------------------------------------------------------------------
router.post("/register", registerRateLimiter, async (req, res) => {
  const { email, password } = req.body || {};

  if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
    return res.status(400).json({ error: "email and password are required" });
  }
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "email is not a valid email address" });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: "password must be at least 8 characters" });
  }

  try {
    const existing = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
    if (existing.rowCount > 0) {
      // Registration is allowed to reveal duplicate emails (that's normal,
      // expected UX for a signup form) - it's *login* that must stay generic.
      return res.status(409).json({ error: "An account with that email already exists" });
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const displayName = email.split("@")[0];

    const result = await pool.query(
      `INSERT INTO users (email, password_hash, display_name)
       VALUES ($1, $2, $3)
       RETURNING id, email`,
      [email, passwordHash, displayName]
    );

    return res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error("register error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// -----------------------------------------------------------------------
// POST /login
// -----------------------------------------------------------------------
router.post("/login", loginRateLimiter, async (req, res) => {
  const { email, password } = req.body || {};

  if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
    return res.status(400).json({ error: "email and password are required" });
  }

  try {
    // --- per-account lockout check (mirrors mock-api.js) ---
    const lockRow = await pool.query(
      "SELECT attempt_count, locked_until FROM failed_logins WHERE email = $1",
      [email]
    );
    const lock = lockRow.rows[0];
    if (lock && lock.locked_until && new Date(lock.locked_until) > new Date()) {
      return res.status(429).json({ error: "Too many failed attempts. Try again in a bit." });
    }

    const userRow = await pool.query(
      "SELECT id, email, password_hash FROM users WHERE email = $1",
      [email]
    );
    const user = userRow.rows[0];

    // Always run bcrypt.compare, even for a non-existent user (against a
    // dummy hash), so response timing doesn't leak whether the email exists.
    const dummyHash = "$2b$12$C6UzMDM.H6dfI/f/IKcEeO/gVAv/N6i8Rl9k8U9m8b1I8g0y3g0Zi";
    const valid = user
      ? await bcrypt.compare(password, user.password_hash)
      : await bcrypt.compare(password, dummyHash).then(() => false);

    if (!valid) {
      const nextCount = (lock?.attempt_count || 0) + 1;
      if (nextCount >= MAX_FAILED_ATTEMPTS) {
        await pool.query(
          `INSERT INTO failed_logins (email, attempt_count, locked_until)
           VALUES ($1, 0, $2)
           ON CONFLICT (email) DO UPDATE SET attempt_count = 0, locked_until = $2`,
          [email, new Date(Date.now() + LOCKOUT_MS)]
        );
      } else {
        await pool.query(
          `INSERT INTO failed_logins (email, attempt_count, locked_until)
           VALUES ($1, $2, NULL)
           ON CONFLICT (email) DO UPDATE SET attempt_count = $2`,
          [email, nextCount]
        );
      }
      // Same generic message whether the email doesn't exist or the password is wrong.
      return res.status(401).json(GENERIC_LOGIN_ERROR);
    }

    // success - clear any lockout state, issue a fresh token
    await pool.query("DELETE FROM failed_logins WHERE email = $1", [email]);
    const { token } = await issueToken(user.id);

    return res.status(200).json({ token, user: { id: user.id, email: user.email } });
  } catch (err) {
    console.error("login error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// -----------------------------------------------------------------------
// POST /logout
// Invalidates the session server-side (deletes the jti row) rather than
// relying on the client to simply discard the token. A replayed copy of
// the same JWT will be rejected by authenticate() after this.
// -----------------------------------------------------------------------
router.post("/logout", async (req, res) => {
  const token = getBearerToken(req);
  if (token) {
    await revokeToken(token);
  }
  return res.status(200).json({ message: "Logged out" });
});

module.exports = router;
