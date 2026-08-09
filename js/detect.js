/* ============================================================
 * AquaPulse — detect.js
 * Smart anomaly detection engine ("AI-inspired").
 *
 * Pipeline: preprocess → statistical baseline → anomaly checks →
 * severity classification → alert generation (waste + action).
 *
 * This is a lightweight statistical engine (moving averages,
 * z-scores, baseline deviation, night-flow & spike & continuous-flow
 * checks). It is deliberately structured so the `detectLeaks`
 * entry point can later be swapped for a real Isolation Forest
 * model trained on IoT sensor data — see FUTURE note at the bottom.
 * ============================================================ */
(function (global) {
    'use strict';
    const FG = (global.AquaPulse = global.AquaPulse || {});

    const SEVERITY_ORDER = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, LOW: 0 };
    const NIGHT_WINDOW = [0, 6 * 60]; // 00:00 – 06:00

    /* Sensitivity presets tune the z-score / magnitude thresholds. */
    const SENSITIVITY = {
        low:    { spikeZ: 3.0, excessMin: 50, nightAvg: 6 },
        medium: { spikeZ: 2.5, excessMin: 40, nightAvg: 4 },
        high:   { spikeZ: 2.0, excessMin: 30, nightAvg: 3 }
    };

    /* ---------- helpers ---------- */
    const round1 = (n) => Math.round(n * 10) / 10;
    const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

    function basicStats(values) {
        let sum = 0, min = Infinity, max = -Infinity;
        for (const v of values) {
            sum += v; if (v < min) min = v; if (v > max) max = v;
        }
        const mean = sum / values.length;
        let sq = 0;
        for (const v of values) sq += (v - mean) * (v - mean);
        const std = Math.sqrt(sq / values.length);
        return { mean, std: Math.max(std, 1e-6), min, max };
    }

    /* Quantile helper — a robust central-tendency estimate. */
    function percentile(arr, q) {
        const s = [...arr].sort((a, b) => a - b);
        const idx = Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))));
        return s[idx];
    }

    /* Per-hour BASELINE using the 10th percentile of each hour's flow.
       A low percentile keeps the baseline robust even when a burst
       covers most of an hour — the burst minutes sit in the upper tail,
       while the healthy minutes are always in the lower tail. */
    function hourlyBaseline(points) {
        const perHour = Array.from({ length: 24 }, () => []);
        for (const pt of points) perHour[pt.hour].push(pt.flow);
        const base = new Array(24);
        for (let h = 0; h < 24; h++) base[h] = perHour[h].length ? percentile(perHour[h], 0.1) : 0;
        return base;
    }

    const baseAt = (hourBase, m) => hourBase[Math.floor(m / 60) % 24];

    /* ---------- alert template helpers ---------- */
    const EXPLANATIONS = {
        NIGHT_LEAK: 'Continuous flow detected between 00:00 and 06:00 while the household should be idle. This pattern is consistent with a slow leak — a dripping tap, a faulty valve, or a running toilet.',
        NEVER_ZERO: 'Flow never returned to zero across the 24-hour window, meaning water is moving through the meter even during idle periods — the signature of a continuously open outlet.',
        USAGE_SPIKE: 'A sharp, short-lived increase well above the learned baseline was detected. Spikes of this shape usually mean a large outlet was opened — or a leak has just started.',
        PIPE_BURST: 'Extreme flow magnitude detected — far beyond any normal fixture. This reading is consistent with a pipe burst or a wide-open main outlet.',
        HIGH_CONSUMPTION: 'Total daily consumption is significantly above the learned household baseline, indicating sustained overuse or an undetected leak running for most of the day.'
    };
    const ACTIONS = {
        NIGHT_LEAK: 'Inspect toilets, taps, and the main inlet valve tonight; fix drips to stop overnight loss.',
        NEVER_ZERO: 'Check for a stuck valve, a running toilet, or an open tap; isolate zones of the house to locate the leak.',
        USAGE_SPIKE: 'Verify which outlet was active at this time — check recently opened taps, tank filling, or a developing leak.',
        PIPE_BURST: 'Shut off the main valve immediately, then inspect the supply line for the burst.',
        HIGH_CONSUMPTION: 'Review daily usage habits, rule out hidden leaks, and set a household conservation target.'
    };
    const TYPE_LABELS = {
        NIGHT_LEAK: 'Night Leak',
        NEVER_ZERO: 'Continuous Flow',
        USAGE_SPIKE: 'Usage Spike',
        PIPE_BURST: 'Pipe Burst',
        HIGH_CONSUMPTION: 'High Consumption'
    };

    function severityFor(magnitude, minutes, kind) {
        if (kind === 'burst' || magnitude >= 280) return 'CRITICAL';
        let sev = 'LOW';
        if (magnitude >= 150) sev = 'HIGH';
        else if (magnitude >= 80) sev = 'MEDIUM';
        // sustained duration bumps severity one level (leaks get worse with time)
        if (minutes >= 60 && SEVERITY_ORDER[sev] < 3) {
            sev = Object.keys(SEVERITY_ORDER).find(k => SEVERITY_ORDER[k] === SEVERITY_ORDER[sev] + 1);
        }
        return sev;
    }

    function confidenceFor(type, magnitude, z, nightAvg) {
        let c;
        switch (type) {
            case 'PIPE_BURST': c = 60 + clamp(z, 0, 6) * 6 + clamp(magnitude / 30, 0, 8); break;
            case 'USAGE_SPIKE': c = 55 + clamp(z, 0, 6) * 7; break;
            case 'NIGHT_LEAK': c = 68 + clamp(nightAvg, 0, 30) * 0.9; break;
            case 'NEVER_ZERO': c = 70 + clamp(nightAvg, 0, 24) * 1.1; break;
            case 'HIGH_CONSUMPTION': c = 60 + clamp((magnitude / 1000) * 22, 0, 34); break;
            default: c = 65;
        }
        return Math.round(clamp(c, 58, 98));
    }

    /* ------------------------------------------------------------
     * detectLeaks(series, opts) — the full pipeline entry point.
     * ------------------------------------------------------------ */
    function detectLeaks(series, opts) {
        opts = opts || {};
        const sens = SENSITIVITY[opts.sensitivity] || SENSITIVITY.medium;
        const pts = series.points;

        if (!pts || pts.length === 0) {
            return { anomalies: [], totalWasted: 0, stats: null };
        }

        /* ---- 1. Preprocessing (defensive) ---- */
        const clean = pts.map(pt => ({
            flow: Number.isFinite(pt.flow) ? Math.max(0, pt.flow) : 0,
            clean: Number.isFinite(pt.clean) ? Math.max(0, pt.clean) : 0
        }));

        /* ---- 2. Statistical baseline ---- */
        const flows = clean.map(p => p.flow);
        const stats = basicStats(flows);
        const hourBase = hourlyBaseline(pts.map((pt, i) => ({ hour: pt.hour, flow: clean[i].flow })));
        const std = stats.std;

        /* ---- 3a. Spike / burst detection (hybrid z-score) ----------------
           rolling z : vs a ±25-minute moving window — catches short spikes
           global z  : vs the robust hourly baseline & day std — catches
                       sustained bursts (which inflate a rolling window)   */
        const globalZ = (m) => {
            const base = Math.max(baseAt(hourBase, m), 1);
            return (clean[m].flow - base) / Math.max(std, 5);
        };
        const rollingZ = (m) => {
            const R = 25;
            const lo = Math.max(0, m - R);
            const hi = Math.min(clean.length - 1, m + R);
            let sum = 0, sq = 0, cnt = 0;
            for (let i = lo; i <= hi; i++) { sum += clean[i].flow; sq += clean[i].flow * clean[i].flow; cnt++; }
            const mean = sum / cnt;
            const variance = Math.max(0, sq / cnt - mean * mean);
            return (clean[m].flow - mean) / Math.max(Math.sqrt(variance), 5);
        };
        const isSpikeMinute = (m) => {
            const base = Math.max(baseAt(hourBase, m), 1);
            return (clean[m].flow - base) > sens.excessMin &&
                   Math.max(rollingZ(m), globalZ(m)) > sens.spikeZ;
        };

        const segments = [];
        let seg = null;
        for (let m = 0; m < clean.length; m++) {
            if (isSpikeMinute(m)) {
                if (!seg) seg = { start: m, end: m, peak: clean[m].flow, peakM: m };
                seg.end = m;
                if (clean[m].flow > seg.peak) { seg.peak = clean[m].flow; seg.peakM = m; }
            } else if (seg) {
                segments.push(seg);
                seg = null;
            }
        }
        if (seg) segments.push(seg);

        // Merge segments that are close together (same event, noise dip between).
        const merged = [];
        for (const s of segments) {
            const last = merged[merged.length - 1];
            if (last && s.start - last.end <= 5) last.end = s.end;
            else merged.push({ ...s });
        }

        /* ---- 3b. Global checks ---- */
        const minFlow = stats.min;
        const nightFlows = [];
        for (let m = NIGHT_WINDOW[0]; m < NIGHT_WINDOW[1]; m++) nightFlows.push(clean[m].flow);
        const nightAvg = nightFlows.length ? nightFlows.reduce((a, b) => a + b, 0) / nightFlows.length : 0;
        const nightMin = nightFlows.length ? Math.min(...nightFlows) : 0;
        const nightContinuous = nightFlows.length > 0 && nightMin > 1.2 && nightAvg > sens.nightAvg;

        const neverZero = minFlow > 0.8;
        const totalFactor = series.expectedTotal > 0 ? series.totalConsumption / series.expectedTotal : 1;
        const highConsumption = totalFactor > 1.5;

        /* ---- 4. Build anomaly records ---- */
        const anomalies = [];

        for (const s of merged) {
            const base = Math.max(baseAt(hourBase, s.peakM), 1);
            const magnitude = s.peak - base;
            const z = (s.peak - base) / Math.max(std, 5);
            const isBurst = magnitude >= 280;
            const type = isBurst ? 'PIPE_BURST' : 'USAGE_SPIKE';
            anomalies.push({
                id: `anom-spike-${s.start}`,
                type,
                typeLabel: TYPE_LABELS[type],
                severity: severityFor(magnitude, s.end - s.start + 1, isBurst ? 'burst' : null),
                startM: s.start, endM: s.end,
                label: `${pts[s.start].label} – ${pts[s.end].label}`,
                hour: pts[s.start].hour, minute: pts[s.start].minute,
                timestamp: pts[s.start].label,
                flow: round1(s.peak),
                wastedLiters: 0,
                minutes: 0,
                explanation: EXPLANATIONS[type],
                action: ACTIONS[type],
                confidence: confidenceFor(type, magnitude, z, 0),
                acknowledged: false,
                _kind: 'event'
            });
        }

        if (nightContinuous) {
            const mag = nightAvg;
            anomalies.push({
                id: 'anom-night-leak',
                type: 'NIGHT_LEAK',
                typeLabel: TYPE_LABELS.NIGHT_LEAK,
                severity: mag > 30 ? 'HIGH' : 'MEDIUM',
                startM: NIGHT_WINDOW[0], endM: NIGHT_WINDOW[1],
                label: '00:00 – 06:00',
                hour: 0, minute: 0,
                timestamp: '00:00 – 06:00',
                flow: round1(nightAvg),
                wastedLiters: 0,
                minutes: 0,
                explanation: EXPLANATIONS.NIGHT_LEAK,
                action: ACTIONS.NIGHT_LEAK,
                confidence: confidenceFor('NIGHT_LEAK', mag, 0, nightAvg),
                acknowledged: false,
                _kind: 'night'
            });
        }

        if (neverZero) {
            const idleAvg = nightAvg;
            anomalies.push({
                id: 'anom-never-zero',
                type: 'NEVER_ZERO',
                typeLabel: TYPE_LABELS.NEVER_ZERO,
                severity: idleAvg > 5 ? 'HIGH' : 'MEDIUM',
                startM: 0, endM: clean.length - 1,
                label: '00:00 – 23:59',
                hour: 0, minute: 0,
                timestamp: '00:00 – 23:59',
                flow: round1(stats.min),
                wastedLiters: 0,
                minutes: 0,
                explanation: EXPLANATIONS.NEVER_ZERO,
                action: ACTIONS.NEVER_ZERO,
                confidence: confidenceFor('NEVER_ZERO', 0, 0, idleAvg),
                acknowledged: false,
                _kind: 'never-zero'
            });
        }

        if (highConsumption) {
            anomalies.push({
                id: 'anom-high-consumption',
                type: 'HIGH_CONSUMPTION',
                typeLabel: TYPE_LABELS.HIGH_CONSUMPTION,
                severity: 'HIGH',
                startM: 0, endM: clean.length - 1,
                label: '00:00 – 23:59',
                hour: 0, minute: 0,
                timestamp: 'Full day',
                flow: round1(series.totalConsumption),
                wastedLiters: 0,
                minutes: 0,
                explanation: EXPLANATIONS.HIGH_CONSUMPTION,
                action: ACTIONS.HIGH_CONSUMPTION,
                confidence: confidenceFor('HIGH_CONSUMPTION', series.totalConsumption - series.expectedTotal, 0, 0),
                acknowledged: false,
                _kind: 'consumption'
            });
        }

        /* ---- 5. Waste attribution --------------------------------------
         * For every minute, attribute its excess (observed − clean) to the
         * most specific cause: spike/burst events first, then the night
         * leak window, then continuous flow, then high consumption.
         * This keeps the per-alert wastes additive with the total.       */
        const byId = {};
        for (const a of anomalies) byId[a.id] = a;
        const events = merged.map((s, i) => ({ start: s.start, end: s.end, id: `anom-spike-${s.start}` }));
        const nightAn = byId['anom-night-leak'];
        const neverAn = byId['anom-never-zero'];
        const highAn = byId['anom-high-consumption'];

        for (let m = 0; m < clean.length; m++) {
            const excess = clean[m].flow - clean[m].clean;
            if (excess < 0.5) continue; // ignore noise
            const liters = excess / 60;
            let target = null;

            for (const ev of events) {
                if (m >= ev.start && m <= ev.end) { target = byId[ev.id]; break; }
            }
            if (!target && nightAn && m < NIGHT_WINDOW[1]) target = nightAn;
            if (!target && neverAn) target = neverAn;
            if (!target && highAn) target = highAn;

            if (target) { target.wastedLiters += liters; target.minutes++; }
        }
        for (const a of anomalies) a.wastedLiters = round1(a.wastedLiters);

        /* Drop alerts whose attributed waste is negligible (< 1 L) — these are
           redundant secondary findings (e.g. a day-level flag on a day already
           fully explained by a leak) and would only add noise to the alert feed. */
        const kept = anomalies.filter(a => a.wastedLiters >= 1);
        const totalWasted = round1(kept.reduce((s, a) => s + a.wastedLiters, 0));

        /* ---- 6. Sort: severity desc, then time asc ---- */
        kept.sort((a, b) =>
            (SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity]) ||
            (a.startM - b.startM)
        );
        anomalies.length = 0;
        anomalies.push(...kept);

        return {
            anomalies,
            totalWasted,
            stats: {
                mean: round1(stats.mean),
                std: round1(std),
                minFlow: round1(stats.min),
                maxFlow: round1(stats.max),
                nightAvg: round1(nightAvg),
                totalFactor: round1(totalFactor),
                neverZero,
                nightContinuous,
                highConsumption
            }
        };
    }

    FG.Detect = { detectLeaks, SEVERITY_ORDER };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { detectLeaks };
    }

    /* FUTURE UPGRADE (as promised in the UI):
     * Replace the statistical checks above with an Isolation Forest model:
     *   const model = await loadIsolationForest('models/iforest.json');
     *   model.score(rollingWindow) → anomalyScore + confidence
     * The alert shape (type/severity/timestamp/flow/waste/explanation/action)
     * stays identical, so the dashboard needs no changes. */
})(typeof window !== 'undefined' ? window : globalThis);
