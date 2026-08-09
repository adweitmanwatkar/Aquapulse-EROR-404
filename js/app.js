/* ============================================================
 * AquaPulse — app.js
 * UI / dashboard controller. Owns no data logic — it orchestrates
 * the modules: Data (simulation), Detect (anomalies), Cost
 * (finances), Storage (persistence), Demo (pitch sequence).
 * ============================================================ */
(function (global) {
    'use strict';
    const FG = (global.AquaPulse = global.AquaPulse || {});
    const Data = FG.Data, Detect = FG.Detect, Cost = FG.Cost,
          Storage = FG.Storage, Demo = FG.Demo;

    const $ = (id) => document.getElementById(id);

    /* ---------------- state ---------------- */
    const state = {
        user: null,
        scenarioId: 'normal',
        series: null,        // { points, totalConsumption, expectedTotal, scenario }
        points: null,        // reference to series.points
        analysis: null,
        impact: null,
        alerts: [],
        buckets: null,
        chart: null,
        view: 24,
        monitoring: false,
        monitorTimer: null,
        replayMinute: 0,
        sensorBattery: 87,
        lastTickAt: 0,
        presentation: false
    };

    /* ---------------- tiny helpers ---------------- */
    const round1 = (n) => Math.round(n * 10) / 10;
    const pad = (n) => String(n).padStart(2, '0');
    const fmtMinute = (m) => `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`;
    const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

    function hexToRgba(hex, alpha) {
        if (hex && hex.startsWith('#')) {
            const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
            return `rgba(${r}, ${g}, ${b}, ${alpha})`;
        }
        return hex || 'rgba(59,130,246,0.12)';
    }

    function toast(msg, type) {
        const box = $('toast-container');
        if (!box) return;
        const t = document.createElement('div');
        t.className = 'toast ' + (type || 'info');
        t.textContent = msg;
        box.appendChild(t);
        setTimeout(() => {
            t.style.transition = 'opacity .35s';
            t.style.opacity = '0';
            setTimeout(() => t.remove(), 380);
        }, 3400);
    }

    /* Animated counter — eases from the previous value to the new one. */
    function animate(el, to, fmt) {
        if (!el) return;
        const from = parseFloat(el.dataset.v || '0');
        const dur = 700;
        const start = performance.now();
        el.dataset.v = String(to);
        function frame(t) {
            const k = Math.min(1, (t - start) / dur);
            const eased = 1 - Math.pow(1 - k, 3);
            el.innerHTML = fmt(from + (to - from) * eased);
            if (k < 1) requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
    }

    const SEV_COLOR = {
        CRITICAL: () => cssVar('--danger'),
        HIGH: () => '#f97316',
        MEDIUM: () => cssVar('--warning'),
        LOW: () => cssVar('--accent')
    };
    const SEV_EMOJI = { CRITICAL: '🔴', HIGH: '🟠', MEDIUM: '🟡', LOW: '🔵' };

    function applyTheme(theme) {
        document.body.classList.toggle('light', theme === 'light');
    }

    /* ============================================================
     * AUTH
     * ============================================================ */
    function showAuth() {
        $('dashboard-section').classList.add('hidden');
        $('auth-section').classList.remove('hidden');
    }

    function showDashboard(user) {
        state.user = user;
        $('auth-section').classList.add('hidden');
        $('dashboard-section').classList.remove('hidden');
        $('display-username').textContent = user;
        renderHistory();

        const lr = Storage.getLastRun();
        if (lr && lr.scenarioId) restoreFromLastRun(lr);
        else runScenario('normal', { silent: true });

        if (Storage.getSetting('autoMonitor', true)) {
            setTimeout(() => startMonitor(), 900);
        }
    }

    function toggleAuth(showLogin) {
        $('login-card').classList.toggle('hidden', !showLogin);
        $('register-card').classList.toggle('hidden', showLogin);
        $('login-error').classList.add('hidden');
        $('login-success').classList.add('hidden');
        $('register-error').classList.add('hidden');
    }

    function handleLogin(e) {
        e.preventDefault();
        const user = $('login-user').value.trim();
        const pass = $('login-pass').value;
        const err = $('login-error');
        err.classList.add('hidden');

        if (!user || !pass) { err.textContent = 'Please enter both username and password.'; err.classList.remove('hidden'); return; }
        if (!Storage.checkLogin(user, pass)) {
            err.textContent = 'Invalid username or password. Try the demo account: admin / password123.';
            err.classList.remove('hidden');
            return;
        }
        Storage.setSession(user);
        $('login-user').value = '';
        $('login-pass').value = '';
        showDashboard(user);
        toast(`Welcome back, ${user}! 💧`, 'success');
    }

    function handleRegister(e) {
        e.preventDefault();
        const user = $('reg-user').value.trim();
        const pass = $('reg-pass').value;
        const confirm = $('reg-pass-confirm').value;
        const err = $('register-error');
        err.classList.add('hidden');

        if (!/^[A-Za-z0-9_]{3,20}$/.test(user)) {
            err.textContent = 'Username must be 3–20 characters (letters, numbers, underscores only).';
            err.classList.remove('hidden'); return;
        }
        if (pass.length < 6) {
            err.textContent = 'Password must be at least 6 characters long.';
            err.classList.remove('hidden'); return;
        }
        if (pass !== confirm) {
            err.textContent = 'Passwords do not match.';
            err.classList.remove('hidden'); return;
        }
        if (Storage.userExists(user)) {
            err.textContent = 'That username is already taken. Please choose another.';
            err.classList.remove('hidden'); return;
        }

        Storage.saveUser(user, pass);
        $('reg-user').value = ''; $('reg-pass').value = ''; $('reg-pass-confirm').value = '';
        toggleAuth(true);
        $('login-success').classList.remove('hidden');
        toast('Account created — you can now sign in.', 'success');
    }

    function logout() {
        stopMonitor(false);
        Storage.clearSession();
        if (state.chart) { state.chart.destroy(); state.chart = null; }
        state.alerts = [];
        showAuth();
        toast('You have been logged out.', 'info');
    }

    /* ============================================================
     * CORE: run a scenario through the full pipeline
     * ============================================================ */
    function runScenario(scenarioId, opts) {
        opts = opts || {};
        try {
            const seed = opts.seed != null ? opts.seed : Math.floor(Math.random() * 1e9);
            const series = Data.generateSeries(scenarioId, { seed });
            const settings = Storage.getSettings();
            const analysis = Detect.detectLeaks(series, { sensitivity: settings.sensitivity });
            const impact = Cost.impact(analysis.totalWasted);

            stopMonitor(false);
            state.scenarioId = scenarioId;
            state.series = series;
            state.points = series.points;
            state.analysis = analysis;
            state.impact = impact;
            state.alerts = analysis.anomalies.map(a => Object.assign({}, a));
            state.replayMinute = 0;
            state.sensorBattery = 87;

            renderAll();

            Storage.saveLastRun({
                scenarioId, seed,
                alerts: state.alerts.map(a => ({ id: a.id, acknowledged: a.acknowledged })),
                alertsCleared: false,
                savedAt: Date.now()
            });

            if (!opts.silent) {
                addHistoryEntry(series, analysis, impact, scenarioId);
                toast(`Scenario "${series.scenario.label}" simulated & analysed.`, 'success');
            }
            if (opts.demo || opts.autoMonitor) startMonitor();
        } catch (err) {
            console.error('[AquaPulse] runScenario failed:', err);
            toast('Something went wrong while running the simulation. Please try again.', 'error');
        }
    }

    /* Rebuild the exact last dashboard (same deterministic series via seed). */
    function restoreFromLastRun(lr) {
        try {
            const settings = Storage.getSettings();
            state.scenarioId = lr.scenarioId;
            const series = Data.generateSeries(lr.scenarioId, { seed: lr.seed });
            state.series = series;
            state.points = series.points;
            state.analysis = Detect.detectLeaks(series, { sensitivity: settings.sensitivity });
            state.impact = Cost.impact(state.analysis.totalWasted);
            // restore acknowledgement state from the stored run
            const ackMap = {};
            (lr.alerts || []).forEach(a => { if (a && a.id) ackMap[a.id] = !!a.acknowledged; });
            state.alerts = state.analysis.anomalies.map(a => Object.assign({}, a, { acknowledged: !!ackMap[a.id] }));
            if (lr.alertsCleared) state.alerts = [];
            state.replayMinute = 0;
            renderAll();
        } catch (err) {
            console.error('[AquaPulse] restore failed:', err);
            runScenario('normal', { silent: true });
        }
    }

    function renderAll() {
        renderMetrics();
        renderChart();
        renderAlerts();
        renderConservation();
        renderAIInsight();
        renderHistory();
        renderNotifications();
        setLiveStatus('', 'IDLE');
    }

    /* ============================================================
     * METRICS
     * ============================================================ */
    function renderMetrics() {
        const imp = state.impact;
        const rate = Cost.getRate();
        const an = state.analysis;

        // Current flow: show the reading at the current wall-clock minute
        // of the simulated day (live ticks override this while monitoring).
        const now = new Date();
        const m = (now.getHours() * 60 + now.getMinutes()) % 1440;
        const pt = state.points[Math.min(m, 1439)];
        animate($('metric-flow'), pt.flow, v => `${Cost.formatLiters(v)} <small>L/h</small>`);
        $('metric-flow-sub').textContent = `Reading at ${pt.label} (simulated)`;

        animate($('metric-consumption'), state.series.totalConsumption, v => `${Cost.formatLiters(v)} <small>L</small>`);
        animate($('metric-wasted'), an.totalWasted, v => `${Cost.formatLiters(v)} <small>L</small>`);
        animate($('metric-anomalies'), state.alerts.length, v => `${Math.round(v)}`);
        animate($('metric-loss'), imp.financialLoss, v => Cost.formatINR(v));
        animate($('metric-saved'), imp.waterSaved, v => `${Cost.formatLiters(v)} <small>L</small>`);

        $('metric-loss-sub').textContent = `At ${Cost.formatINR(rate)} / liter`;
        const sevs = [...new Set(state.alerts.map(x => x.severity))];
        $('metric-anomalies-sub').textContent = sevs.length ? `Highest severity: ${sevs[0]}` : 'No anomalies today';
    }

    /* ============================================================
     * CHART (Chart.js — linear time axis, night band, live cursor)
     * ============================================================ */
    function chartPlugins() {
        return [
            {
                /* Translucent band for the low-usage window 00:00–06:00. */
                id: 'nightBand',
                beforeDatasetsDraw(chart) {
                    const { ctx, chartArea, scales } = chart;
                    if (!chartArea || state.view !== 24) return;
                    const x0 = scales.x.getPixelForValue(Data.NIGHT_WINDOW[0]);
                    const x1 = scales.x.getPixelForValue(Data.NIGHT_WINDOW[1]);
                    if (x1 < chartArea.left || x0 > chartArea.right) return;
                    const left = Math.max(x0, chartArea.left);
                    const right = Math.min(x1, chartArea.right);
                    ctx.save();
                    ctx.fillStyle = hexToRgba(cssVar('--accent'), 0.07);
                    ctx.fillRect(left, chartArea.top, right - left, chartArea.bottom - chartArea.top);
                    ctx.restore();
                }
            },
            {
                /* Green "now" cursor while live monitoring is replaying. */
                id: 'nowLine',
                afterDatasetsDraw(chart) {
                    if (!state.monitoring || !chart.chartArea) return;
                    const { ctx, chartArea, scales } = chart;
                    const x = scales.x.getPixelForValue(state.replayMinute);
                    if (x < chartArea.left || x > chartArea.right) return;
                    ctx.save();
                    ctx.strokeStyle = 'rgba(16,185,129,0.9)';
                    ctx.lineWidth = 2;
                    ctx.setLineDash([5, 4]);
                    ctx.beginPath();
                    ctx.moveTo(x, chartArea.top);
                    ctx.lineTo(x, chartArea.bottom);
                    ctx.stroke();
                    ctx.setLineDash([]);
                    ctx.restore();
                }
            }
        ];
    }

    function renderChart() {
        if (typeof Chart === 'undefined') return;
        if (!state.points && !state.buckets) return;

        state.buckets = state.points ? Data.viewBuckets(state.points, state.view) : state.buckets;
        const canvas = $('waterChart');
        if (!canvas) return;
        if (state.chart) { state.chart.destroy(); state.chart = null; }

        const accent = cssVar('--accent');
        const danger = cssVar('--danger');
        const muted = cssVar('--muted');
        const text = cssVar('--text');
        const border = cssVar('--border');
        const windowStart = 1440 - state.view * 60;

        Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
        Chart.defaults.color = muted;

        const ctx = canvas.getContext('2d');
        state.chart = new Chart(ctx, {
            type: 'line',
            data: {
                datasets: [{
                    label: 'Flow (L/h)',
                    data: state.buckets.map(b => ({
                        x: b.minute, y: b.flow,
                        label: b.label,
                        status: b.anomaly ? b.type.replace(/_/g, ' ') : 'Normal',
                        wasted: b.wasted
                    })),
                    borderColor: accent,
                    backgroundColor: hexToRgba(accent, 0.1),
                    borderWidth: 2,
                    tension: 0.35,
                    fill: true,
                    pointRadius: (c) => (c.raw && c.raw.status !== 'Normal') ? 7 : 2.5,
                    pointBackgroundColor: (c) => (c.raw && c.raw.status !== 'Normal') ? danger : accent,
                    pointBorderColor: (c) => (c.raw && c.raw.status !== 'Normal') ? danger : accent,
                    pointHoverRadius: 9
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: { mode: 'index', intersect: false },
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        backgroundColor: cssVar('--card-solid'),
                        titleColor: text,
                        bodyColor: text,
                        borderColor: border,
                        borderWidth: 1,
                        padding: 10,
                        callbacks: {
                            title: (items) => items.length ? items[0].raw.label : '',
                            label: (c) => `Flow: ${Cost.formatLiters(c.parsed.y)} L/h`,
                            afterLabel: (c) => {
                                const r = c.raw;
                                return [
                                    `Status: ${r.status === 'Normal' ? 'Normal' : '⚠ ' + r.status}`,
                                    `Est. waste: ${Cost.formatLiters(r.wasted)} L`
                                ];
                            }
                        }
                    }
                },
                scales: {
                    x: {
                        type: 'linear',
                        min: windowStart,
                        max: 1440,
                        grid: { display: false },
                        ticks: {
                            color: muted,
                            maxTicksLimit: 12,
                            callback: (v) => fmtMinute(v)
                        }
                    },
                    y: {
                        beginAtZero: true,
                        grid: { color: border },
                        border: { display: false },
                        ticks: { color: muted, maxTicksLimit: 7 }
                    }
                }
            },
            plugins: chartPlugins()
        });
    }

    function setView(hours) {
        state.view = hours;
        document.querySelectorAll('.view-btn').forEach(b =>
            b.classList.toggle('active', parseInt(b.dataset.view, 10) === hours));
        if (!state.chart) return;
        if (state.points) state.buckets = Data.viewBuckets(state.points, hours);
        const ds = state.chart.data.datasets[0];
        ds.data = state.buckets.map(b => ({
            x: b.minute, y: b.flow,
            label: b.label,
            status: b.anomaly ? b.type.replace(/_/g, ' ') : 'Normal',
            wasted: b.wasted
        }));
        state.chart.options.scales.x.min = 1440 - hours * 60;
        state.chart.options.scales.x.max = 1440;
        state.chart.update('none');
    }

    /* ============================================================
     * ALERTS
     * ============================================================ */
    function alertCardHTML(a) {
        const sev = a.severity;
        const ackBtn = a.acknowledged
            ? '<button class="btn btn-mini" disabled>✓ Acknowledged</button>'
            : `<button class="btn btn-mini" data-ack="${a.id}">Acknowledge</button>`;
        return `
        <div class="alert-card sev-${sev} ${a.acknowledged ? 'acked' : ''}" id="alert-${a.id}">
            <div class="alert-sev">${SEV_EMOJI[sev] || ''} ${sev}</div>
            <div class="alert-body">
                <div class="alert-title">${a.typeLabel}</div>
                <div class="alert-meta">
                    <span>🕐 <b>${a.label}</b></span>
                    <span>💧 Flow: <b>${Cost.formatLiters(a.flow)} L/h</b></span>
                    <span>🚰 Est. waste: <b>${Cost.formatLiters(a.wastedLiters)} L</b></span>
                </div>
                <div class="alert-explain">${a.explanation}</div>
                <div class="alert-action">✅ Recommended action: ${a.action}</div>
                <div class="alert-conf"><span>Confidence ${a.confidence}%</span>
                    <div class="alert-conf-bar"><i style="width:${a.confidence}%"></i></div>
                </div>
            </div>
            <div class="alert-actions">${ackBtn}</div>
        </div>`;
    }

    function renderAlerts() {
        const list = $('alerts-list');
        const empty = $('alerts-empty');
        const ackAllBtn = $('btn-ack-all');
        const clearBtn = $('btn-clear-alerts');

        if (!state.alerts.length) {
            list.innerHTML = '';
            empty.classList.remove('hidden');
            ackAllBtn.disabled = true;
            clearBtn.disabled = true;
        } else {
            empty.classList.add('hidden');
            ackAllBtn.disabled = !state.alerts.some(a => !a.acknowledged);
            clearBtn.disabled = false;
            list.innerHTML = state.alerts.map(alertCardHTML).join('');
        }
        renderNotifications();
    }

    function ackAlert(id) {
        const a = state.alerts.find(x => x.id === id);
        if (!a) return;
        a.acknowledged = true;
        renderAlerts();
        saveAckState();
        toast(`Alert acknowledged: ${a.typeLabel}`, 'info');
    }

    function ackAll() {
        state.alerts.forEach(a => { a.acknowledged = true; });
        renderAlerts();
        saveAckState();
        toast('All alerts acknowledged.', 'success');
    }

    function clearAlerts() {
        if (!state.alerts.length) return;
        state.alerts = [];
        renderAlerts();
        // Statistics & history are intentionally preserved.
        const lr = Storage.getLastRun();
        if (lr) Storage.saveLastRun(Object.assign({}, lr, { alertsCleared: true }));
        toast('Alerts cleared — statistics & history retained.', 'info');
    }

    function saveAckState() {
        const lr = Storage.getLastRun();
        if (!lr) return;
        Storage.saveLastRun(Object.assign({}, lr, {
            alerts: state.alerts.map(a => ({ id: a.id, acknowledged: a.acknowledged }))
        }));
    }

    /* ============================================================
     * CONSERVATION / AI INSIGHT / NOTIFICATIONS
     * ============================================================ */
    function renderConservation() {
        const imp = state.impact;
        const wasted = state.analysis.totalWasted;
        $('con-wasted').textContent = `${Cost.formatLiters(wasted)} L`;
        $('con-saved').textContent = `${Cost.formatLiters(imp.waterSaved)} L`;
        $('con-money').textContent = Cost.formatINR(imp.moneySaved);
        $('con-household').textContent = `${Cost.formatInt(imp.householdUses)} uses`;
        $('con-co2').textContent = `${imp.co2Kg.toFixed(3)} kg`;
        $('con-bottles').textContent = `${Cost.formatInt(imp.bottles)} bottles`;
        $('goal-text').textContent = `${Cost.formatLiters(imp.waterSaved)} / ${Cost.formatInt(imp.goal)} L saved`;
        $('goal-fill').style.width = `${(imp.goalProgress * 100).toFixed(1)}%`;

        const household = imp.householdUses >= 1
            ? ` That's enough water for approximately ${Cost.formatInt(imp.householdUses)} household uses (each use ≈ 10 L).`
            : '';
        $('goal-note').textContent =
            `Your detected leaks wasted approximately ${Cost.formatLiters(wasted)} L.${household} Estimates — the prototype assumes timely action on alerts.`;
    }

    function renderAIInsight() {
        if (!state.alerts.length) {
            $('ai-text').textContent = 'The current flow pattern stays within the learned baseline. No unusual deviation was detected across the 24-hour window — the household is operating normally.';
            $('ai-confidence-text').textContent = '—';
            $('ai-confidence-fill').style.width = '0%';
            return;
        }
        const top = state.alerts[0];
        const lowUsage = (top.type === 'NIGHT_LEAK' || top.type === 'NEVER_ZERO') ? ' during a low-usage window' : '';
        const pattern = top.type === 'PIPE_BURST' ? 'a possible pipe burst'
            : top.type === 'NIGHT_LEAK' ? 'a possible continuous leak'
            : top.type === 'NEVER_ZERO' ? 'water flowing when the house should be idle'
            : 'an abnormal consumption event';
        $('ai-text').textContent =
            `AI Insight: the flow pattern at ${top.label} (${Cost.formatLiters(top.flow)} L/h) is significantly higher than the learned baseline${lowUsage}. This behavior is consistent with ${pattern}.`;
        $('ai-confidence-text').textContent = `${top.confidence}%`;
        $('ai-confidence-fill').style.width = `${top.confidence}%`;
    }

    function renderNotifications() {
        const unacked = state.alerts.filter(a => !a.acknowledged).length;
        const badge = $('notif-count');
        badge.textContent = unacked;
        badge.classList.toggle('hidden', unacked === 0);

        const dd = $('notif-dropdown');
        if (!state.alerts.length) {
            dd.innerHTML = '<div class="notif-empty">No alerts yet.</div>';
            return;
        }
        dd.innerHTML = state.alerts.slice(0, 4).map(a => `
            <button class="notif-item" data-goto="${a.id}">
                <div class="n-sev" style="color:${SEV_COLOR[a.severity]()}">${a.severity} · ${a.typeLabel}</div>
                <div>${a.label} — est. waste ${Cost.formatLiters(a.wastedLiters)} L</div>
                <div class="n-time">${a.acknowledged ? 'Acknowledged' : '● New'}</div>
            </button>`).join('');
    }

    /* ============================================================
     * SENSOR / LIVE MONITORING
     * ============================================================ */
    function setLiveStatus(kind, text) {
        const el = $('live-status');
        el.className = 'live-status' + (kind ? ' ' + kind : '');
        $('live-status-text').textContent = text;
    }

    function startMonitor() {
        if (state.monitoring) return;
        if (!state.points) { runScenario(state.scenarioId, { silent: true, autoMonitor: true }); return; }

        state.monitoring = true;
        state.replayMinute = 0;
        state.lastTickAt = Date.now();
        state.sensorBattery = 87;

        $('btn-monitor-start').disabled = true;
        $('btn-monitor-stop').disabled = false;
        $('system-status').classList.add('live');
        $('system-status-text').textContent = 'SIMULATED · MONITORING';
        $('metric-flow-sub').textContent = 'Live sensor reading';
        $('sensor-last-update').textContent = 'just now';
        setLiveStatus('ok', 'NORMAL — streaming');

        tickMonitor();
        const interval = Math.max(1, Number(Storage.getSetting('simInterval', 2))) * 1000;
        state.monitorTimer = setInterval(tickMonitor, interval);
    }

    function stopMonitor(notify) {
        if (!state.monitoring && !state.monitorTimer) return;
        state.monitoring = false;
        clearInterval(state.monitorTimer);
        state.monitorTimer = null;
        $('btn-monitor-start').disabled = false;
        $('btn-monitor-stop').disabled = true;
        $('system-status').classList.remove('live');
        $('system-status-text').textContent = 'STANDBY';
        setLiveStatus('', 'IDLE');
        if (state.chart) state.chart.update('none');
        if (notify !== false) toast('Monitoring stopped.', 'info');
    }

    function tickMonitor() {
        if (!state.monitoring || !state.points) return;
        state.replayMinute = (state.replayMinute + 12) % Data.MIN_PER_DAY;
        const pt = state.points[state.replayMinute];

        // timestamps + flow
        const secs = Math.max(1, Math.round((Date.now() - state.lastTickAt) / 1000));
        state.lastTickAt = Date.now();
        $('sensor-last-update').textContent = `${secs}s ago`;
        animate($('sensor-flow'), pt.flow, v => `${Cost.formatLiters(v)} <small>L/h</small>`);
        animate($('metric-flow'), pt.flow, v => `${Cost.formatLiters(v)} <small>L/h</small>`);
        $('metric-flow-sub').textContent = `Sim day ${pt.label} (replay)`;

        // battery drain (simulated)
        state.sensorBattery = Math.max(12, state.sensorBattery - 0.15);
        const b = Math.round(state.sensorBattery);
        $('sensor-battery-text').textContent = b + '%';
        const bar = $('sensor-battery-fill');
        bar.style.width = b + '%';
        bar.parentElement.className = 'battery-bar' + (b < 25 ? ' low' : '');

        // anomaly state check
        if (pt.anomaly) {
            setLiveStatus('anomaly', `⚠ ANOMALY ACTIVE — ${pt.type.replace(/_/g, ' ')}`);
        } else {
            setLiveStatus('ok', 'NORMAL — streaming');
        }

        // pulse any alert whose window contains the current replay minute
        for (const a of state.alerts) {
            const hit = !a.acknowledged && state.replayMinute >= a.startM && state.replayMinute <= a.endM;
            const card = $('alert-' + a.id);
            if (card) card.classList.toggle('active', hit);
        }

        if (state.chart) state.chart.update('none');
    }

    /* ============================================================
     * HISTORY
     * ============================================================ */
    function addHistoryEntry(series, analysis, impact, scenarioId) {
        const entry = {
            id: 'run-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
            date: new Date().toISOString(),
            scenarioId,
            scenarioLabel: series.scenario.label,
            totalConsumption: round1(series.totalConsumption),
            wastedLiters: analysis.totalWasted,
            anomalyCount: analysis.anomalies.length,
            cost: impact.financialLoss,
            highestSeverity: analysis.anomalies.length ? analysis.anomalies[0].severity : 'NONE',
            anomalies: analysis.anomalies.map(a => ({
                type: a.type, typeLabel: a.typeLabel, severity: a.severity,
                label: a.label, flow: a.flow, wastedLiters: a.wastedLiters,
                explanation: a.explanation, action: a.action, confidence: a.confidence
            }))
        };
        Storage.addHistory(entry);
        renderHistory();
    }

    function renderHistory() {
        const rows = Storage.getHistory();
        const body = $('history-body');
        const empty = $('history-empty');

        if (!rows.length) {
            body.innerHTML = '';
            empty.classList.remove('hidden');
            return;
        }
        empty.classList.add('hidden');
        body.innerHTML = rows.map(r => {
            const d = new Date(r.date);
            const when = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
            return `
            <tr>
                <td>${when}</td>
                <td><b>${r.scenarioLabel}</b></td>
                <td>${Cost.formatLiters(r.totalConsumption)} L</td>
                <td>${Cost.formatLiters(r.wastedLiters)} L</td>
                <td>${r.anomalyCount}</td>
                <td>${Cost.formatINR(r.cost)}</td>
                <td><span class="sev-chip ${r.highestSeverity}">${r.highestSeverity}</span></td>
                <td>
                    <div class="row-actions">
                        <button class="btn btn-mini" data-view-id="${r.id}">View</button>
                        <button class="btn btn-mini btn-danger-outline" data-del-id="${r.id}">Delete</button>
                    </div>
                </td>
            </tr>`;
        }).join('');
    }

    function viewRun(id) {
        const run = Storage.getHistory().find(r => r.id === id);
        if (!run) { toast('That history entry no longer exists.', 'error'); renderHistory(); return; }
        const d = new Date(run.date);
        const anomalies = (run.anomalies && run.anomalies.length)
            ? run.anomalies.map(a => `
                <div class="view-anomaly">
                    <div class="va-head">
                        <b>${SEV_EMOJI[a.severity] || ''} ${a.typeLabel}</b>
                        <span class="sev-chip ${a.severity}">${a.severity}</span>
                    </div>
                    <div style="color:var(--muted)">🕐 ${a.label} · 💧 ${Cost.formatLiters(a.flow)} L/h · 🚰 ${Cost.formatLiters(a.wastedLiters)} L wasted · Confidence ${a.confidence}%</div>
                    <p>${a.explanation}</p>
                </div>`).join('')
            : '<p class="empty-state" style="margin:8px 0">No anomalies in this run.</p>';
        $('view-modal-body').innerHTML = `
            <div class="view-summary-grid">
                <div class="view-summary-item"><span>Date</span><b>${d.toLocaleString('en-IN')}</b></div>
                <div class="view-summary-item"><span>Scenario</span><b>${run.scenarioLabel}</b></div>
                <div class="view-summary-item"><span>Consumption</span><b>${Cost.formatLiters(run.totalConsumption)} L</b></div>
                <div class="view-summary-item"><span>Water wasted</span><b>${Cost.formatLiters(run.wastedLiters)} L</b></div>
                <div class="view-summary-item"><span>Anomalies</span><b>${run.anomalyCount}</b></div>
                <div class="view-summary-item"><span>Est. loss</span><b>${Cost.formatINR(run.cost)}</b></div>
            </div>
            <h3 style="font-size:14px;margin-bottom:10px">Detected anomalies</h3>
            ${anomalies}`;
        $('view-modal').classList.remove('hidden');
    }

    function deleteRun(id) {
        Storage.deleteHistory(id);
        renderHistory();
        toast('History entry deleted.', 'info');
    }

    function clearHistory() {
        if (!Storage.getHistory().length) return;
        if (!confirm('Clear the entire detection history? This cannot be undone.')) return;
        Storage.clearHistory();
        renderHistory();
        toast('Detection history cleared.', 'info');
    }

    /* ============================================================
     * SETTINGS
     * ============================================================ */
    function openSettings() {
        const s = Storage.getSettings();
        $('set-cost').value = s.waterCostPerLiter;
        $('set-interval').value = String(s.simInterval);
        $('set-sensitivity').value = s.sensitivity;
        $('set-theme').value = s.theme;
        $('set-automonitor').checked = !!s.autoMonitor;
        $('settings-modal').classList.remove('hidden');
    }

    function closeSettings() {
        $('settings-modal').classList.add('hidden');
    }

    function saveSettings(e) {
        e.preventDefault();
        const cost = parseFloat($('set-cost').value);
        if (!Number.isFinite(cost) || cost < 0 || cost > 100) {
            toast('Please enter a valid water cost between ₹0 and ₹100 per liter.', 'error');
            return;
        }
        Storage.saveSettings({
            waterCostPerLiter: cost,
            simInterval: parseInt($('set-interval').value, 10) || 2,
            sensitivity: $('set-sensitivity').value,
            theme: $('set-theme').value,
            autoMonitor: $('set-automonitor').checked
        });
        applyTheme(Storage.getSetting('theme', 'dark'));
        if (state.monitoring) { stopMonitor(false); startMonitor(); } // apply new interval
        // recompute financial/conservation figures with the new rate
        if (state.analysis) state.impact = Cost.impact(state.analysis.totalWasted);
        renderMetrics();
        renderConservation();
        renderAIInsight();
        closeSettings();
        toast('Settings saved.', 'success');
    }

    function resetSettings() {
        if (!confirm('Reset all settings to defaults?')) return;
        Storage.resetSettings();
        applyTheme(Storage.getSetting('theme', 'dark'));
        if (state.monitoring) { stopMonitor(false); startMonitor(); }
        if (state.analysis) state.impact = Cost.impact(state.analysis.totalWasted);
        renderMetrics();
        renderConservation();
        openSettings();
        toast('Settings reset to defaults.', 'success');
    }

    /* ============================================================
     * JUDGE VIEW / PRESENTATION MODE
     * ============================================================ */
    function togglePresentation() {
        state.presentation = !state.presentation;
        document.body.classList.toggle('presentation', state.presentation);
        const btn = $('btn-presentation');
        btn.classList.toggle('active', state.presentation);
        btn.querySelector('.nav-lbl').textContent = state.presentation ? 'Judge View ON' : 'Judge View';
        if (state.chart) state.chart.resize();
        toast(state.presentation ? 'Judge View enabled — clean presentation layout.' : 'Judge View disabled.', 'info');
    }

    /* ============================================================
     * DEMO MODE (delegates to demo.js)
     * ============================================================ */
    function startDemo() {
        if (Demo.isActive()) return;
        $('btn-demo').disabled = true;
        $('demo-banner').classList.remove('hidden');
        $('btn-demo-pause').textContent = 'Pause';
        toast('Demo Mode started — AquaPulse will run the full story automatically.', 'info');
        Demo.start();
    }

    Demo.onStep = (step) => {
        if (step.summary) {
            $('demo-banner').classList.add('hidden');
            showDemoSummary();
            return;
        }
        // demo steps record to Detection History so the judge sees the
        // full sequence populate in real time
        runScenario(step.scenario, { demo: true });
        $('demo-step-label').textContent = step.label;
        $('btn-demo-pause').textContent = Demo.isPaused() ? 'Resume' : 'Pause';
    };
    Demo.onFinish = () => { $('btn-demo').disabled = false; };
    Demo.onReset = () => {
        $('demo-banner').classList.add('hidden');
        $('btn-demo').disabled = false;
        $('demo-step-label').textContent = '';
        runScenario('normal', { silent: true });
        toast('Demo reset — back to a normal day baseline.', 'info');
    };

    function demoPauseToggle() {
        if (!Demo.isActive()) return;
        if (Demo.isPaused()) { Demo.resume(); $('btn-demo-pause').textContent = 'Pause'; toast('Demo resumed.', 'info'); }
        else { Demo.pause(); $('btn-demo-pause').textContent = 'Resume'; toast('Demo paused.', 'info'); }
    }

    function showDemoSummary() {
        const imp = state.impact;
        const an = state.analysis;
        $('demo-summary-body').innerHTML = `
            <p style="color:var(--muted);font-size:13.5px;line-height:1.6">
                The demo walked through <strong>Normal Day → Night Leak → Pipe Burst → High Consumption</strong>.
                AquaPulse detected every anomaly, quantified the impact in liters and rupees, and recommended actions.
            </p>
            <div class="demo-summary-grid">
                <div class="demo-summary-tile"><span>Anomalies detected</span><b>${state.alerts.length}</b></div>
                <div class="demo-summary-tile"><span>Liters wasted</span><b>${Cost.formatLiters(an.totalWasted)} L</b></div>
                <div class="demo-summary-tile"><span>Estimated loss</span><b>${Cost.formatINR(imp.financialLoss)}</b></div>
                <div class="demo-summary-tile"><span>Water saved (est.)</span><b>${Cost.formatLiters(imp.waterSaved)} L</b></div>
                <div class="demo-summary-tile big">
                    <span>AquaPulse story</span>
                    <div class="story-mini">🔍 DETECT → 🚨 ALERT → 📏 QUANTIFY → 🌱 CONSERVE</div>
                </div>
            </div>`;
        $('demo-summary-modal').classList.remove('hidden');
    }

    function closeModal(overlayId) { $(overlayId).classList.add('hidden'); }

    /* ============================================================
     * EVENT BINDING + INIT
     * ============================================================ */
    function bindEvents() {
        // auth
        $('login-form').addEventListener('submit', handleLogin);
        $('register-form').addEventListener('submit', handleRegister);
        $('link-register').addEventListener('click', (e) => { e.preventDefault(); toggleAuth(false); });
        $('link-login').addEventListener('click', (e) => { e.preventDefault(); toggleAuth(true); });
        $('btn-demo-fill').addEventListener('click', () => {
            $('login-user').value = 'admin';
            $('login-pass').value = 'password123';
            toast('Demo credentials filled — press Sign In.', 'info');
        });

        // nav
        $('btn-logout').addEventListener('click', logout);
        $('btn-settings').addEventListener('click', openSettings);
        $('btn-presentation').addEventListener('click', togglePresentation);

        // scenario controls
        $('scenario-select').addEventListener('change', (e) => { state.scenarioId = e.target.value; });
        $('btn-run').addEventListener('click', () => runScenario(state.scenarioId, {}));
        $('btn-demo').addEventListener('click', startDemo);
        $('btn-demo-pause').addEventListener('click', demoPauseToggle);
        $('btn-demo-reset').addEventListener('click', () => Demo.reset());

        // chart views
        document.querySelectorAll('.view-btn').forEach(btn =>
            btn.addEventListener('click', () => setView(parseInt(btn.dataset.view, 10))));

        // monitoring
        $('btn-monitor-start').addEventListener('click', startMonitor);
        $('btn-monitor-stop').addEventListener('click', () => stopMonitor());

        // alerts (event delegation)
        $('alerts-list').addEventListener('click', (e) => {
            const ack = e.target.closest('[data-ack]');
            if (ack) ackAlert(ack.dataset.ack);
        });
        $('btn-ack-all').addEventListener('click', ackAll);
        $('btn-clear-alerts').addEventListener('click', clearAlerts);

        // notifications
        $('btn-notif').addEventListener('click', (e) => {
            e.stopPropagation();
            $('notif-dropdown').classList.toggle('hidden');
        });
        $('notif-dropdown').addEventListener('click', (e) => {
            const goto = e.target.closest('[data-goto]');
            if (!goto) return;
            $('notif-dropdown').classList.add('hidden');
            const card = $('alert-' + goto.dataset.goto);
            if (card) {
                card.scrollIntoView({ behavior: 'smooth', block: 'center' });
                card.style.boxShadow = '0 0 0 3px rgba(59,130,246,0.6)';
                setTimeout(() => { card.style.boxShadow = ''; }, 1400);
            }
        });
        document.addEventListener('click', (e) => {
            if (!e.target.closest('.notif-wrap')) $('notif-dropdown').classList.add('hidden');
        });

        // history
        $('history-body').addEventListener('click', (e) => {
            const view = e.target.closest('[data-view-id]');
            if (view) viewRun(view.dataset.viewId);
            const del = e.target.closest('[data-del-id]');
            if (del) deleteRun(del.dataset.delId);
        });
        $('btn-clear-history').addEventListener('click', clearHistory);

        // settings modal
        $('settings-form').addEventListener('submit', saveSettings);
        $('btn-close-settings').addEventListener('click', closeSettings);
        $('btn-close-settings-2').addEventListener('click', closeSettings);
        $('btn-reset-settings').addEventListener('click', resetSettings);

        // other modals (close + backdrop click)
        $('btn-close-view').addEventListener('click', () => closeModal('view-modal'));
        $('btn-close-view-2').addEventListener('click', () => closeModal('view-modal'));
        $('btn-close-demo-summary').addEventListener('click', () => closeModal('demo-summary-modal'));
        $('btn-close-demo-summary-2').addEventListener('click', () => closeModal('demo-summary-modal'));
        document.querySelectorAll('.modal-overlay').forEach(ov =>
            ov.addEventListener('click', (e) => { if (e.target === ov) ov.classList.add('hidden'); }));
    }

    function init() {
        try {
            if (!Storage) throw new Error('storage module missing');
            Storage.migrateLegacy();
            if (!Storage.available) $('storage-warning').classList.remove('hidden');

            applyTheme(Storage.getSetting('theme', 'dark'));

            if (typeof Chart === 'undefined') {
                const err = $('chart-error');
                err.classList.remove('hidden');
                err.textContent = '⚠️ Chart.js could not be loaded (check your internet connection). Metrics, alerts and monitoring still work.';
                $('waterChart').style.display = 'none';
            }

            bindEvents();

            const user = Storage.getSession();
            if (user && Storage.getUsers()[user]) {
                showDashboard(user);
            }
        } catch (err) {
            console.error('[AquaPulse] init failed:', err);
            const box = $('auth-section');
            if (box) box.insertAdjacentHTML('beforeend',
                '<div class="form-alert error" style="max-width:420px">⚠️ The app could not start: ' +
                String(err && err.message ? err.message : err) + '</div>');
        }
    }

    /* public API (used by demo.js callbacks & console debugging) */
    FG.App = {
        init,
        runScenario,
        startMonitor,
        stopMonitor,
        state
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})(typeof window !== 'undefined' ? window : globalThis);
