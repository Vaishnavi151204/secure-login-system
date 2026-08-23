const express = require("express");
const { pool } = require("../db");
const { authenticate } = require("../middleware/authenticate");

const router = express.Router();

// GET /me - returns ONLY the authenticated user's own profile.
// Note there is deliberately no way to pass an id/email in the query string
// here: the identity comes exclusively from the verified token
// (req.userId, set by the authenticate middleware), so a client can't ask
// for someone else's profile by supplying a different identifier.
router.get("/me", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, email, full_name, display_name, bio, role, created_at
       FROM users WHERE id = $1`,
      [req.userId]
    );
    const user = result.rows[0];
    if (!user) {
      // Token was valid but the user row is gone (e.g. deleted) - treat as unauthenticated.
      return res.status(401).json({ error: "Not authenticated" });
    }

    return res.status(200).json({
      id: user.id,
      email: user.email,
      profile: {
        fullName: user.full_name,
        displayName: user.display_name,
        bio: user.bio,
        createdAt: user.created_at,
        role: user.role,
      },
    });
  } catch (err) {
    console.error("me error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

module.exports = router;
