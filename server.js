/* ============================================================
 * AquaPulse — server.js
 * Lightweight Node/Express backend with a SQLite database.
 *
 * Purpose
 *   - Serves the static AquaPulse dashboard (index.html + css/js).
 *   - Provides a small REST API for auth, detection history and
 *     settings so data persists server-side instead of only in
 *     the browser's localStorage.
 *
 * SQLite driver
 *   - Prefers Node's built-in `node:sqlite` (Node >= 22.5) — zero
 *     native dependencies, nothing extra to install.
 *   - Falls back to `better-sqlite3` (npm install) on older Node.
 *
 * The front-end is fully functional WITHOUT this server (offline
 * demo mode using localStorage); this backend is an upgrade layer.
 *
 * Run:  npm install && npm start   →  http://localhost:3000
 * ============================================================ */
'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;                                    // project root (served statically)
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = path.join(DATA_DIR, 'aquapulse.db');
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;           // 30-day sessions
const HISTORY_LIMIT = 200;                                 // max rows returned per user
const DEFAULT_SETTINGS = {
    waterCostPerLiter: 0.05,
    simInterval: 2,
    sensitivity: 'medium',
    theme: 'dark',
    autoMonitor: true
};

/* ============================================================
 * DATABASE LAYER
 * ============================================================ */

/* Adapter around node:sqlite's DatabaseSync. */
function wrapNodeSqlite(db) {
    return {
        run(sql, ...params) {
            const r = db.prepare(sql).run(...params);
            return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) };
        },
        get(sql, ...params) { return db.prepare(sql).get(...params); },
        all(sql, ...params) { return db.prepare(sql).all(...params); },
        close() { db.close(); }
    };
}

/* Adapter around better-sqlite3. */
function wrapBetterSqlite(db) {
    return {
        run(sql, ...params) { return db.prepare(sql).run(...params); },
        get(sql, ...params) { return db.prepare(sql).get(...params); },
        all(sql, ...params) { return db.prepare(sql).all(...params); },
        close() { db.close(); }
    };
}

/* Open the database, trying built-in node:sqlite first. */
function openDatabase() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(DB_PATH);
        return { driver: 'node:sqlite (built-in)', db: wrapNodeSqlite(db) };
    } catch (err) {
        // node:sqlite unavailable or needs a flag on this Node → better-sqlite3
    }
    const Database = require('better-sqlite3');
    const db = new Database(DB_PATH);
    return { driver: 'better-sqlite3', db: wrapBetterSqlite(db) };
}

function initSchema(db) {
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        username   TEXT NOT NULL UNIQUE,
        salt       TEXT NOT NULL,
        hash       TEXT NOT NULL,
        created_at INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS sessions (
        token      TEXT PRIMARY KEY,
        user_id    INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS history (
        id         TEXT PRIMARY KEY,
        user_id    INTEGER NOT NULL,
        entry_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS settings (
        user_id       INTEGER PRIMARY KEY,
        settings_json TEXT NOT NULL,
        updated_at    INTEGER NOT NULL
    )`);
    // drop expired sessions on every boot
    db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
}

/* ---------- password hashing (scrypt — no extra deps) ---------- */
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return { salt, hash };
}

function verifyPassword(password, salt, hash) {
    try {
        const candidate = crypto.scryptSync(password, String(salt), 64);
        const expected = Buffer.from(String(hash), 'hex');
        return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
    } catch (e) {
        return false;
    }
}

/* ---------- sessions ---------- */
function createSession(db, userId) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    db.run('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
        token, userId, now, now + SESSION_TTL_MS);
    return token;
}

function getUserFromToken(db, token) {
    if (!token) return null;
    const row = db.get(
        `SELECT s.user_id, u.username, s.expires_at
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token = ?`, token);
    if (!row) return null;
    if (row.expires_at < Date.now()) {
        db.run('DELETE FROM sessions WHERE token = ?', token);
        return null;
    }
    return { userId: row.user_id, username: row.username };
}

/* Seed the demo account so `admin / password123` works on the server too. */
function seedDemoUser(db) {
    const existing = db.get('SELECT id FROM users WHERE username = ?', 'admin');
    if (existing) return;
    const { salt, hash } = hashPassword('password123');
    db.run('INSERT INTO users (username, salt, hash, created_at) VALUES (?, ?, ?, ?)',
        'admin', salt, hash, Date.now());
    console.log('   Seeded demo account: admin / password123');
}

/* ============================================================
 * APP
 * ============================================================ */
let db, driver;
try {
    const opened = openDatabase();
    db = opened.db;
    driver = opened.driver;
    initSchema(db);
    seedDemoUser(db);
} catch (err) {
    console.error('[AquaPulse] Database init failed: ' + (err && err.message));
    console.error('Run `npm install` in the project folder (needs better-sqlite3), or use Node 22.5+ which has built-in SQLite.');
    process.exit(1);
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

/* Never expose the database or dependencies over HTTP. */
app.use('/node_modules', (req, res) => res.status(404).end());
app.use('/data', (req, res) => res.status(404).end());
app.use(express.static(ROOT, { index: 'index.html', dotfiles: 'ignore' }));

/* ---------- auth middleware ---------- */
function authRequired(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
    const user = getUserFromToken(db, token);
    if (!user) {
        return res.status(401).json({ ok: false, error: 'Unauthorized — please sign in again.' });
    }
    req.user = user;
    next();
}

/* ---------- API routes ---------- */
app.get('/api/health', (req, res) => {
    res.json({ ok: true, service: 'AquaPulse', db: driver, time: Date.now() });
});

app.post('/api/register', (req, res) => {
    const username = String((req.body || {}).username || '').trim();
    const password = String((req.body || {}).password || '');
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
        return res.status(400).json({ ok: false, error: 'Username must be 3–20 characters (letters, numbers, underscores only).' });
    }
    if (password.length < 6 || password.length > 72) {
        return res.status(400).json({ ok: false, error: 'Password must be between 6 and 72 characters.' });
    }
    if (db.get('SELECT id FROM users WHERE username = ?', username)) {
        return res.status(409).json({ ok: false, error: 'That username is already taken. Please choose another.' });
    }
    const { salt, hash } = hashPassword(password);
    db.run('INSERT INTO users (username, salt, hash, created_at) VALUES (?, ?, ?, ?)',
        username, salt, hash, Date.now());
    res.status(201).json({ ok: true });
});

app.post('/api/login', (req, res) => {
    const username = String((req.body || {}).username || '').trim();
    const password = String((req.body || {}).password || '');
    const row = db.get('SELECT id, salt, hash FROM users WHERE username = ?', username);
    if (!row || !verifyPassword(password, row.salt, row.hash)) {
        return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
    }
    const token = createSession(db, row.id);
    res.json({ ok: true, token, username });
});

app.post('/api/logout', authRequired, (req, res) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    db.run('DELETE FROM sessions WHERE token = ?', token);
    res.json({ ok: true });
});

app.get('/api/me', authRequired, (req, res) => {
    res.json({ ok: true, username: req.user.username });
});

/* ---------- detection history ---------- */
app.get('/api/history', authRequired, (req, res) => {
    const rows = db.all(
        'SELECT entry_json FROM history WHERE user_id = ? ORDER BY created_at DESC LIMIT ?',
        req.user.userId, HISTORY_LIMIT);
    const history = rows
        .map(r => { try { return JSON.parse(r.entry_json); } catch (e) { return null; } })
        .filter(Boolean);
    res.json({ ok: true, history });
});

app.post('/api/history', authRequired, (req, res) => {
    // accept both { entry: {...} } (api.js) and the bare entry object
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const entry = (body && body.entry) || body;
    if (!entry || typeof entry !== 'object' || !entry.id) {
        return res.status(400).json({ ok: false, error: 'Invalid history entry.' });
    }
    // INSERT OR REPLACE keyed by the client-generated id → idempotent
    db.run('INSERT OR REPLACE INTO history (id, user_id, entry_json, created_at) VALUES (?, ?, ?, ?)',
        String(entry.id), req.user.userId, JSON.stringify(entry), Date.now());
    res.json({ ok: true });
});

app.delete('/api/history/:id', authRequired, (req, res) => {
    db.run('DELETE FROM history WHERE id = ? AND user_id = ?',
        String(req.params.id), req.user.userId);
    res.json({ ok: true });
});

app.delete('/api/history', authRequired, (req, res) => {
    db.run('DELETE FROM history WHERE user_id = ?', req.user.userId);
    res.json({ ok: true });
});

/* ---------- settings ---------- */
app.get('/api/settings', authRequired, (req, res) => {
    const row = db.get('SELECT settings_json FROM settings WHERE user_id = ?', req.user.userId);
    let settings = {};
    if (row) {
        try { settings = JSON.parse(row.settings_json); } catch (e) { settings = {}; }
    }
    res.json({
        ok: true,
        settings: { ...DEFAULT_SETTINGS, ...(settings && typeof settings === 'object' ? settings : {}) }
    });
});

app.put('/api/settings', authRequired, (req, res) => {
    const patch = req.body && typeof req.body === 'object' ? req.body : {};
    const sanitized = {};
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) sanitized[key] = patch[key];
    }
    const next = { ...DEFAULT_SETTINGS, ...sanitized };
    db.run(
        `INSERT INTO settings (user_id, settings_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
        req.user.userId, JSON.stringify(next), Date.now());
    res.json({ ok: true, settings: next });
});

/* ---------- SPA fallback + error handling ---------- */
app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api/')) {
        return res.sendFile(path.join(ROOT, 'index.html'));
    }
    next();
});
app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'API endpoint not found.' }));
app.use((err, req, res, next) => {   // eslint-disable-line no-unused-vars
    console.error('[AquaPulse] Server error:', err && err.stack ? err.stack : err);
    res.status(500).json({ ok: false, error: 'Internal server error.' });
});

app.listen(PORT, () => {
    console.log('');
    console.log('  💧 AquaPulse backend running');
    console.log('  ─────────────────────────────');
    console.log(`     URL:      http://localhost:${PORT}`);
    console.log(`     Database: ${DB_PATH}`);
    console.log(`     Driver:   ${driver}`);
    console.log('     Demo:     admin / password123');
    console.log('');
});
