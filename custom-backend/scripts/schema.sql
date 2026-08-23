-- Secure Login System - PostgreSQL schema
-- Run once against a fresh database (see README for `npm run db:schema`).

CREATE EXTENSION IF NOT EXISTS pgcrypto; -- gives us gen_random_uuid()

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email          TEXT NOT NULL UNIQUE,
    password_hash  TEXT NOT NULL,             -- bcrypt hash, NEVER plaintext/reversible
    full_name      TEXT NOT NULL DEFAULT '',
    display_name   TEXT NOT NULL DEFAULT '',
    bio            TEXT NOT NULL DEFAULT '',
    role           TEXT NOT NULL DEFAULT 'user',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- files - one row per file "belonging" to a user (metadata + small inline
-- content so /files/:id/download has something real to stream back).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS files (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    file_name     TEXT NOT NULL,
    mime_type     TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes    INTEGER NOT NULL DEFAULT 0,
    content       BYTEA NOT NULL DEFAULT ''::bytea,  -- demo content; a real system
                                                       -- would store an object-storage key instead
    uploaded_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_files_owner_id ON files(owner_id);

-- ---------------------------------------------------------------------------
-- sessions - tracks the jti (JWT ID) of every access token we have issued.
-- This is what lets us revoke a JWT server-side on logout, even though JWTs
-- are otherwise stateless/self-verifying. See README "JWT vs session" section.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
    jti         UUID PRIMARY KEY,
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at  TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

-- ---------------------------------------------------------------------------
-- failed_logins - simple per-email lockout counter, mirrors mock-api.js:
-- after MAX_FAILED_LOGIN_ATTEMPTS, lock that email out for LOCKOUT_MS.
-- Keyed by email (not user id) so it works even for emails that don't exist,
-- which is part of not revealing whether an email is registered.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS failed_logins (
    email          TEXT PRIMARY KEY,
    attempt_count  INTEGER NOT NULL DEFAULT 0,
    locked_until   TIMESTAMPTZ
);
