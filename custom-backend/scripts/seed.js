/**
 * Seeds the database with the 3 sample users/files from
 * web-client/seed-data.json, hashing each plaintext placeholder password
 * with bcrypt before it ever touches the database (per that file's own
 * `_note`, its passwords are placeholders meant to be hashed by this script).
 *
 * Safe to re-run: it upserts by email / clears + reinserts each user's files.
 */
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcrypt");
const { pool } = require("../src/db");

const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
const SEED_PATH = path.join(__dirname, "..", "..", "web-client", "seed-data.json");

async function main() {
  const raw = JSON.parse(fs.readFileSync(SEED_PATH, "utf8"));

  for (const u of raw.users) {
    const passwordHash = await bcrypt.hash(u.password, BCRYPT_ROUNDS);

    const userResult = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, display_name, bio, role, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (email) DO UPDATE SET
         password_hash = EXCLUDED.password_hash,
         full_name = EXCLUDED.full_name,
         display_name = EXCLUDED.display_name,
         bio = EXCLUDED.bio,
         role = EXCLUDED.role
       RETURNING id, email`,
      [
        u.email,
        passwordHash,
        u.profile.fullName,
        u.profile.displayName,
        u.profile.bio,
        u.profile.role,
        u.profile.createdAt,
      ]
    );
    const userId = userResult.rows[0].id;
    console.log(`Seeded user ${u.email} -> ${userId}`);

    // Wipe and reinsert this user's files so re-running the script is idempotent.
    await pool.query("DELETE FROM files WHERE owner_id = $1", [userId]);

    for (const f of u.files) {
      const demoContent = Buffer.from(
        `This is demo content standing in for "${f.fileName}" (${f.mimeType}, ${f.sizeBytes} bytes).\n` +
          `Owner: ${u.email}\nSeeded at: ${new Date().toISOString()}\n`
      );
      await pool.query(
        `INSERT INTO files (owner_id, file_name, mime_type, size_bytes, content, uploaded_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [userId, f.fileName, f.mimeType, f.sizeBytes, demoContent, f.uploadedAt]
      );
    }
    console.log(`  -> inserted ${u.files.length} file(s)`);
  }

  console.log("\nSeed complete. Test logins (see web-client/seed-data.json for the list):");
  for (const u of raw.users) {
    console.log(`  ${u.email} / ${u.password}`);
  }

  await pool.end();
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
