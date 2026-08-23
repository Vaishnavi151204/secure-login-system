const express = require("express");
const { pool } = require("../db");
const { authenticate } = require("../middleware/authenticate");

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toFileDTO(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    uploadedAt: row.uploaded_at,
  };
}

// GET /files - only ever queries WHERE owner_id = req.userId. There is no
// path/query parameter that lets the caller widen this to another user.
router.get("/files", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, owner_id, file_name, mime_type, size_bytes, uploaded_at
       FROM files WHERE owner_id = $1 ORDER BY uploaded_at DESC`,
      [req.userId]
    );
    return res.status(200).json({ files: result.rows.map(toFileDTO) });
  } catch (err) {
    console.error("files list error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// GET /files/:id - deliberately distinguishes:
//   404 - no file with this id exists at all
//   403 - the file exists, but belongs to a different user
// This distinction is fetched by looking the file up WITHOUT an owner
// filter first, then comparing owner_id in application code, rather than
// folding "not mine" and "doesn't exist" into a single 404 (which would be
// more private but the task explicitly wants them distinguished).
router.get("/files/:id", authenticate, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "File not found" });
  }

  try {
    const result = await pool.query(
      `SELECT id, owner_id, file_name, mime_type, size_bytes, uploaded_at
       FROM files WHERE id = $1`,
      [id]
    );
    const file = result.rows[0];
    if (!file) {
      return res.status(404).json({ error: "File not found" });
    }
    if (String(file.owner_id) !== String(req.userId)) {
      return res.status(403).json({ error: "You do not have access to this file" });
    }
    return res.status(200).json({ file: toFileDTO(file) });
  } catch (err) {
    console.error("file get error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// GET /files/:id/download - same ownership check, then streams the actual bytes.
router.get("/files/:id/download", authenticate, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "File not found" });
  }

  try {
    const result = await pool.query(
      `SELECT id, owner_id, file_name, mime_type, size_bytes, content
       FROM files WHERE id = $1`,
      [id]
    );
    const file = result.rows[0];
    if (!file) {
      return res.status(404).json({ error: "File not found" });
    }
    if (file.owner_id !== req.userId) {
      return res.status(403).json({ error: "You do not have access to this file" });
    }

    res.setHeader("Content-Type", file.mime_type || "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${file.file_name}"`);
    return res.status(200).send(file.content);
  } catch (err) {
    console.error("file download error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

module.exports = router;
