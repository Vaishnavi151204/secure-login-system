/**
 * Idempotently provisions the Appwrite resources this implementation needs
 * (database, "files" collection + attributes/index, storage bucket) and
 * seeds the same 3 sample users/files as web-client/seed-data.json.
 *
 * Requires an Appwrite server API key (see appwrite-backend/.env.example)
 * with scopes: databases.read/write, documents.read/write, users.read/write,
 * files.read/write, buckets.read/write.
 *
 * Usage:
 *   cd appwrite-backend
 *   cp .env.example .env   # fill in APPWRITE_PROJECT_ID / APPWRITE_API_KEY
 *   npm install
 *   npm run provision-and-seed
 */
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const {
  Client,
  Databases,
  Users,
  Storage,
  ID,
  Permission,
  Role,
  IndexType,
  Query,
} = require("node-appwrite");

const ENDPOINT = process.env.APPWRITE_ENDPOINT;
const PROJECT_ID = process.env.APPWRITE_PROJECT_ID;
const API_KEY = process.env.APPWRITE_API_KEY;
const DATABASE_ID = process.env.DATABASE_ID || "secure_login_db";
const FILES_COLLECTION_ID = process.env.FILES_COLLECTION_ID || "files";
const BUCKET_ID = process.env.BUCKET_ID || "user-files";

const SEED_PATH = path.join(__dirname, "..", "..", "web-client", "seed-data.json");

if (!ENDPOINT || !PROJECT_ID || !API_KEY) {
  console.error("Missing APPWRITE_ENDPOINT / APPWRITE_PROJECT_ID / APPWRITE_API_KEY. Copy .env.example to .env first.");
  process.exit(1);
}

const client = new Client().setEndpoint(ENDPOINT).setProject(PROJECT_ID).setKey(API_KEY);
const databases = new Databases(client);
const users = new Users(client);
const storage = new Storage(client);

async function ignoreIfExists(promise) {
  try {
    return await promise;
  } catch (err) {
    if (err && err.code === 409) return null; // already exists - fine, script is idempotent
    throw err;
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function ensureDatabase() {
  try {
    await databases.get(DATABASE_ID);
    console.log(`Database already exists: ${DATABASE_ID}`);
  } catch (err) {
    if (err && err.code === 404) {
      await databases.create(DATABASE_ID, "Secure Login DB");
      console.log(`Database created: ${DATABASE_ID}`);
    } else {
      throw err;
    }
  }
}

async function ensureFilesCollection() {
  // documentSecurity: true is what makes per-document Permission.read(Role.user(id))
  // calls (used below, per file) the actual enforcement boundary. No blanket
  // collection-level read permission is granted to `users()` - each user only
  // ever gets access to the specific documents they own.
  await ignoreIfExists(
    databases.createCollection(DATABASE_ID, FILES_COLLECTION_ID, "Files", [], true, true)
  );

  const attrs = [
    () => databases.createStringAttribute(DATABASE_ID, FILES_COLLECTION_ID, "ownerId", 64, true),
    () => databases.createStringAttribute(DATABASE_ID, FILES_COLLECTION_ID, "fileName", 512, true),
    () => databases.createStringAttribute(DATABASE_ID, FILES_COLLECTION_ID, "mimeType", 256, true),
    () => databases.createIntegerAttribute(DATABASE_ID, FILES_COLLECTION_ID, "sizeBytes", true, 0),
    () => databases.createStringAttribute(DATABASE_ID, FILES_COLLECTION_ID, "storageFileId", 64, true),
    () => databases.createDatetimeAttribute(DATABASE_ID, FILES_COLLECTION_ID, "uploadedAt", true),
  ];
  for (const make of attrs) {
    await ignoreIfExists(make());
  }

  // Attribute creation is asynchronous in Appwrite; give it a moment before
  // creating an index that depends on the "ownerId" attribute existing.
  await sleep(3000);

  await ignoreIfExists(
    databases.createIndex(DATABASE_ID, FILES_COLLECTION_ID, "idx_owner", IndexType.Key, ["ownerId"])
  );

  console.log(`Collection ready: ${FILES_COLLECTION_ID}`);
}

async function ensureBucket() {
  // No `users()`-level read permission here on purpose: end users never talk
  // to Storage directly in this design. Only the checkFileAccess Function
  // (using its own API key) reads from this bucket, after it has verified
  // ownership. See appwrite-backend/functions/checkFileAccess.
  await ignoreIfExists(storage.createBucket(BUCKET_ID, "User files", [], false));
  console.log(`Bucket ready: ${BUCKET_ID}`);
}

async function seedUsersAndFiles() {
  const seed = JSON.parse(fs.readFileSync(SEED_PATH, "utf8"));

  for (const u of seed.users) {
    let user;
    try {
      user = await users.create(ID.unique(), u.email, undefined, u.password, u.profile.fullName);
      console.log(`Created user ${u.email} -> ${user.$id}`);
    } catch (err) {
      if (err && err.code === 409) {
        const list = await users.list([Query.equal("email", [u.email])]);
        user = list.users[0];
        console.log(`User ${u.email} already exists -> ${user.$id}`);
      } else {
        throw err;
      }
    }

    await users.updatePrefs(user.$id, {
      fullName: u.profile.fullName,
      displayName: u.profile.displayName,
      bio: u.profile.bio,
      createdAt: u.profile.createdAt,
      role: u.profile.role,
    });

    for (const f of u.files) {
      const demoContent =
        `This is demo content standing in for "${f.fileName}" (${f.mimeType}, ${f.sizeBytes} bytes).\n` +
        `Owner: ${u.email}\nSeeded at: ${new Date().toISOString()}\n`;

      const uploaded = await storage.createFile(
        BUCKET_ID,
        ID.unique(),
        Buffer.from(demoContent)
      );

      await databases.createDocument(
        DATABASE_ID,
        FILES_COLLECTION_ID,
        ID.unique(),
        {
          ownerId: user.$id,
          fileName: f.fileName,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          storageFileId: uploaded.$id,
          uploadedAt: f.uploadedAt,
        },
        // The security boundary: ONLY this user may read this document.
        [Permission.read(Role.user(user.$id))]
      );
    }
    console.log(`  -> seeded ${u.files.length} file(s) for ${u.email}`);
  }

  console.log("\nSeed complete. Test logins (see web-client/seed-data.json for the list):");
  for (const u of seed.users) {
    console.log(`  ${u.email} / ${u.password}`);
  }
}

async function main() {
  await ensureDatabase();
  await ensureFilesCollection();
  await ensureBucket();
  await seedUsersAndFiles();
}

main().catch((err) => {
  console.error("Provisioning/seed failed:", err);
  process.exit(1);
});
