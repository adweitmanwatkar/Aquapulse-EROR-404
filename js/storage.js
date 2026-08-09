/* ============================================================
 * AquaPulse — storage.js
 * Safe localStorage layer + settings/config persistence.
 *
 * Every read is defensive: if localStorage is unavailable or a
 * stored value is malformed JSON, we fall back to defaults or an
 * in-memory store instead of crashing the app.
 * ============================================================ */
(function (global) {
    'use strict';
    const FG = (global.AquaPulse = global.AquaPulse || {});

    const KEYS = {
        USERS: 'ap_users',
        SESSION: 'ap_session',
        SETTINGS: 'ap_settings',
        HISTORY: 'ap_history',
        LAST_RUN: 'ap_last_run'
    };

    /* ---------- low-level safe access ---------- */
    const mem = {};            // in-memory fallback when localStorage is blocked
    let available = true;
    try {
        const probe = '__fg_probe__';
        localStorage.setItem(probe, '1');
        localStorage.removeItem(probe);
    } catch (e) {
        available = false;
    }

    function rawGet(key) {
        if (!available) return mem[key] !== undefined ? mem[key] : null;
        try { return localStorage.getItem(key); } catch (e) { return mem[key] !== undefined ? mem[key] : null; }
    }
    function rawSet(key, value) {
        if (!available) { mem[key] = value; return true; }
        try { localStorage.setItem(key, value); return true; } catch (e) { mem[key] = value; return false; }
    }
    function rawRemove(key) {
        if (!available) { delete mem[key]; return; }
        try { localStorage.removeItem(key); } catch (e) { delete mem[key]; }
    }

    /* Safe JSON parse — never throws. */
    function getJSON(key, fallback) {
        const raw = rawGet(key);
        if (raw == null) return fallback;
        try {
            const parsed = JSON.parse(raw);
            return parsed == null ? fallback : parsed;
        } catch (e) {
            return fallback; // malformed JSON → use fallback
        }
    }
    function setJSON(key, value) {
        try { return rawSet(key, JSON.stringify(value)); }
        catch (e) { return false; }
    }

    /* ---------- users / auth ---------- */
    const DEFAULT_USERS = { admin: 'password123' }; // demo account

    /* Migrate from the original prototype key, and rename the previous
       fg_* keys to ap_* so existing sessions/settings survive the rename. */
    function migrateLegacy() {
        try {
            const legacy = getJSON('flowGuardUsers', null);
            if (legacy && typeof legacy === 'object') {
                const users = getJSON(KEYS.USERS, {});
                let changed = false;
                for (const u of Object.keys(legacy)) {
                    if (!users[u]) { users[u] = legacy[u]; changed = true; }
                }
                if (changed) setJSON(KEYS.USERS, users);
                rawRemove('flowGuardUsers');
            }
            const RENAME = {
                'fg_users': KEYS.USERS,
                'fg_session': KEYS.SESSION,
                'fg_settings': KEYS.SETTINGS,
                'fg_history': KEYS.HISTORY,
                'fg_last_run': KEYS.LAST_RUN
            };
            for (const oldKey of Object.keys(RENAME)) {
                const v = rawGet(oldKey);
                if (v != null) {
                    if (rawGet(RENAME[oldKey]) == null) rawSet(RENAME[oldKey], v);
                    rawRemove(oldKey);
                }
            }
        } catch (e) { /* ignore */ }
    }

    function getUsers() {
        const users = getJSON(KEYS.USERS, null);
        if (!users || typeof users !== 'object') return { ...DEFAULT_USERS };
        return { ...DEFAULT_USERS, ...users }; // demo account always available
    }

    function saveUser(username, password) {
        const users = getUsers();
        users[username] = password;
        return setJSON(KEYS.USERS, users);
    }

    function userExists(username) { return Object.prototype.hasOwnProperty.call(getUsers(), username); }
    function checkLogin(username, password) {
        const users = getUsers();
        return Object.prototype.hasOwnProperty.call(users, username) && users[username] === password;
    }

    function getSession() {
        const s = getJSON(KEYS.SESSION, null);
        return s && typeof s === 'string' ? s : null;
    }
    function setSession(username) { setJSON(KEYS.SESSION, username); }
    function clearSession() { rawRemove(KEYS.SESSION); }

    /* ---------- settings ---------- */
    const DEFAULT_SETTINGS = {
        waterCostPerLiter: 0.05,
        simInterval: 2,          // seconds between live sensor ticks
        sensitivity: 'medium',
        theme: 'dark',
        autoMonitor: true
    };

    function getSettings() {
        const s = getJSON(KEYS.SETTINGS, {});
        return { ...DEFAULT_SETTINGS, ...(s && typeof s === 'object' ? s : {}) };
    }
    function getSetting(key, fallback) {
        const s = getSettings();
        return Object.prototype.hasOwnProperty.call(s, key) ? s[key] : fallback;
    }
    function saveSettings(patch) {
        const s = getSettings();
        const next = { ...s, ...(patch || {}) };
        setJSON(KEYS.SETTINGS, next);
        return next;
    }
    function resetSettings() { setJSON(KEYS.SETTINGS, DEFAULT_SETTINGS); return { ...DEFAULT_SETTINGS }; }

    /* ---------- detection history ---------- */
    function getHistory() {
        const h = getJSON(KEYS.HISTORY, []);
        return Array.isArray(h) ? h : [];
    }
    function addHistory(entry) {
        const h = getHistory();
        h.unshift(entry);
        setJSON(KEYS.HISTORY, h.slice(0, 40)); // keep the last 40 runs
        return h;
    }
    function deleteHistory(id) {
        const h = getHistory().filter(e => e.id !== id);
        setJSON(KEYS.HISTORY, h);
        return h;
    }
    function clearHistory() { rawRemove(KEYS.HISTORY); }

    /* ---------- last dashboard run (survives refresh) ---------- */
    function getLastRun() { return getJSON(KEYS.LAST_RUN, null); }
    function saveLastRun(run) { setJSON(KEYS.LAST_RUN, run); }
    function clearLastRun() { rawRemove(KEYS.LAST_RUN); }

    FG.Storage = {
        available,
        migrateLegacy,
        getUsers,
        saveUser,
        userExists,
        checkLogin,
        getSession,
        setSession,
        clearSession,
        getSettings,
        getSetting,
        saveSettings,
        resetSettings,
        getHistory,
        addHistory,
        deleteHistory,
        clearHistory,
        getLastRun,
        saveLastRun,
        clearLastRun
    };
})(typeof window !== 'undefined' ? window : globalThis);
