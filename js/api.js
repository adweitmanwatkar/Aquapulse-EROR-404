/* ============================================================
 * AquaPulse — api.js
 * REST client for the optional Node/Express/SQLite backend
 * (server.js). The app is fully functional WITHOUT the backend —
 * this layer simply upgrades auth/history/settings to the server
 * when it is reachable and falls back to the localStorage cache
 * (storage.js) otherwise.
 *
 * Connectivity rules:
 *   - Only /api/health decides the online/offline state.
 *   - A request that reaches the server (4xx/5xx) never flips the
 *     state; the caller decides how to react (e.g. a 401 from
 *     login means "wrong credentials" and must NOT fall back).
 * ============================================================ */
(function (global) {
    'use strict';
    const FG = (global.AquaPulse = global.AquaPulse || {});

    let online = false;
    let checked = false;

    function getToken() {
        const S = FG.Storage;
        return S && typeof S.getSessionToken === 'function' ? S.getSessionToken() : null;
    }

    function authHeaders() {
        const token = getToken();
        return token ? { Authorization: 'Bearer ' + token } : {};
    }

    /* fetch with a short timeout so an unreachable backend never
       hangs the UI (also fails instantly from file:// pages) */
    async function request(path, opts) {
        opts = opts || {};
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 3000) : null;
        try {
            const res = await fetch(path, {
                method: opts.method || 'GET',
                headers: Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {}),
                body: opts.body != null ? JSON.stringify(opts.body) : undefined,
                signal: ctrl ? ctrl.signal : undefined
            });
            let data = null;
            try { data = await res.json(); } catch (e) { data = {}; }
            if (!res.ok) {
                const err = new Error((data && data.error) || ('Request failed (' + res.status + ')'));
                err.status = res.status;
                err.data = data;
                throw err;
            }
            return data;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    const API = {
        isOnline: () => online,
        hasChecked: () => checked,

        /* The only place that decides online/offline. */
        async health() {
            try {
                const data = await request('/api/health');
                online = !!(data && data.ok);
                checked = true;
                return data;
            } catch (err) {
                online = false;
                checked = true;
                throw err;
            }
        },

        register: (username, password) =>
            request('/api/register', { method: 'POST', body: { username, password } }),

        login: (username, password) =>
            request('/api/login', { method: 'POST', body: { username, password } }),

        logout: () => {
            const token = getToken();
            if (!token) return Promise.resolve({ ok: true });
            return request('/api/logout', { method: 'POST', headers: authHeaders() });
        },

        me: () => request('/api/me', { headers: authHeaders() }),

        getHistory: () => request('/api/history', { headers: authHeaders() }),
        addHistory: (entry) => request('/api/history', { method: 'POST', body: { entry }, headers: authHeaders() }),
        deleteHistory: (id) =>
            request('/api/history/' + encodeURIComponent(id), { method: 'DELETE', headers: authHeaders() }),
        clearHistory: () => request('/api/history', { method: 'DELETE', headers: authHeaders() }),

        getSettings: () => request('/api/settings', { headers: authHeaders() }),
        saveSettings: (settings) => request('/api/settings', { method: 'PUT', body: settings, headers: authHeaders() })
    };

    FG.API = API;
})(typeof window !== 'undefined' ? window : globalThis);
