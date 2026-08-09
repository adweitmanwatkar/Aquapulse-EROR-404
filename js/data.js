/* ============================================================
 * AquaPulse — data.js
 * Scenario definitions & simulated IoT flow-sensor data.
 *
 * Produces a 24-hour, per-minute flow series (liters/hour) for a
 * chosen scenario, plus a "clean" baseline (the expected flow had
 * no anomaly occurred). The clean baseline is the simulator's
 * ground truth and is used ONLY for quantifying wasted liters —
 * all detection decisions in detect.js are purely statistical.
 * ============================================================ */
(function (global) {
    'use strict';
    const FG = (global.AquaPulse = global.AquaPulse || {});
    const MIN_PER_DAY = 24 * 60;
    const NIGHT_WINDOW = [0, 6 * 60]; // 00:00 – 06:00 (minutes)

    /* Deterministic PRNG (mulberry32) so a scenario can be replayed identically. */
    function mulberry32(seed) {
        let a = seed >>> 0;
        return function () {
            a |= 0; a = (a + 0x6D2B79F5) | 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    const pad = (n) => String(n).padStart(2, '0');
    const round1 = (n) => Math.round(n * 10) / 10;

    function fmtMinute(m) {
        const h = Math.floor(m / 60) % 24;
        const mm = m % 60;
        return `${pad(h)}:${pad(mm)}`;
    }

    function pick(rng, range) { return range[0] + rng() * (range[1] - range[0]); }
    function randInt(rng, a, b) { return Math.floor(pick(rng, [a, b + 1])); }

    /* Hourly baseline for a healthy household (L/h at each hour, 00:00 → 23:00).
       Matches the original prototype's concept: zero overnight, morning peak,
       daytime use, evening peak, then tapering back to zero. */
    const HOURLY_BASELINE = [
        0, 0, 0, 0, 4, 22,        // 00 – 05  (overnight rest)
        70, 95, 88, 58, 42, 46,   // 06 – 11  (morning routine)
        42, 46, 40, 36, 48, 68,   // 12 – 17  (daytime use)
        98, 88, 66, 44, 24, 8     // 18 – 23  (evening peak)
    ];

    /* Smooth hourly baseline into a per-minute curve via linear interpolation. */
    function baseAtMinute(m) {
        const h = Math.floor(m / 60);
        const t = (m % 60) / 60;
        const a = HOURLY_BASELINE[h % 24];
        const b = HOURLY_BASELINE[(h + 1) % 24];
        return a + (b - a) * t;
    }

    /* ------------------------------------------------------------
     * Scenario catalog — the selector in the dashboard maps to these.
     * ------------------------------------------------------------ */
    const SCENARIOS = {
        normal: {
            id: 'normal', label: 'Normal Day',
            desc: 'Healthy usage pattern, zero night flow',
            color: '#10b981', params: {}
        },
        'night-leak': {
            id: 'night-leak', label: 'Night Leak',
            desc: 'Slow continuous leak between 00:00–05:00',
            color: '#f59e0b', params: { nightLeakRate: [10, 18] }
        },
        'pipe-burst': {
            id: 'pipe-burst', label: 'Sudden Pipe Burst',
            desc: 'Major spike in the evening — possible burst',
            color: '#ef4444', params: {
                burst: { hour: [16, 21], magnitude: [320, 480], duration: [25, 50] }
            }
        },
        continuous: {
            id: 'continuous', label: 'Continuous Flow',
            desc: 'Flow never reaches zero — tap left running',
            color: '#f59e0b', params: { continuousLeak: [14, 26], nightLeakRate: [14, 26] }
        },
        multiple: {
            id: 'multiple', label: 'Multiple Leaks',
            desc: 'Night leak + 2–3 daytime spikes',
            color: '#ef4444', params: {
                nightLeakRate: [8, 14], spikes: [2, 3], spikeMag: [120, 260]
            }
        },
        'high-consumption': {
            id: 'high-consumption', label: 'High Consumption',
            desc: 'Daytime usage ≈ 2× normal — possible overuse',
            color: '#f59e0b', params: {
                consumptionFactor: 2.1, spikes: [1, 1], spikeMag: [150, 220]
            }
        }
    };
    const SCENARIO_LIST = Object.keys(SCENARIOS);

    /* ------------------------------------------------------------
     * generateSeries(scenarioId, opts)
     * Returns { scenarioId, scenario, points, totalConsumption, expectedTotal }
     * points: [{ m, hour, minute, label, flow, clean, anomaly, type, leak }]
     * ------------------------------------------------------------ */
    function generateSeries(scenarioId, opts) {
        opts = opts || {};
        const rng = mulberry32(opts.seed != null ? opts.seed : (Date.now() >>> 0));
        const sc = SCENARIOS[scenarioId] || SCENARIOS.normal;
        const p = sc.params || {};

        /* --- Pre-plan anomaly windows (deterministic within the run) --- */
        const nightLeakRate = p.nightLeakRate ? pick(rng, p.nightLeakRate) : 0;
        const contLeakRate = p.continuousLeak ? pick(rng, p.continuousLeak) : 0;

        let burst = null;
        if (p.burst) {
            burst = {
                start: randInt(rng, p.burst.hour[0], p.burst.hour[1]) * 60 + randInt(rng, 0, 59),
                duration: randInt(rng, p.burst.duration[0], p.burst.duration[1]),
                magnitude: pick(rng, p.burst.magnitude)
            };
        }

        const spikes = [];
        const nSpikes = p.spikes ? randInt(rng, p.spikes[0], p.spikes[1]) : 0;
        for (let s = 0; s < nSpikes; s++) {
            spikes.push({
                start: randInt(rng, 7 * 60, 22 * 60),
                magnitude: pick(rng, p.spikeMag || [120, 260]),
                duration: randInt(rng, 3, 12)
            });
        }
        const consumptionFactor = p.consumptionFactor || 1;

        /* --- Build the minute-by-minute series --- */
        const points = new Array(MIN_PER_DAY);
        for (let m = 0; m < MIN_PER_DAY; m++) {
            const hour = Math.floor(m / 60);
            // healthy minute value with gentle noise (±12%)
            const clean = Math.max(0, baseAtMinute(m) * (1 + (rng() - 0.5) * 0.24));
            let flow = clean;
            let anomaly = false;
            let type = null;
            let leak = 0;

            // High-consumption day: boost daytime hours (point-level flag stays
            // off — the detection engine reports this as a day-level anomaly).
            if (consumptionFactor > 1 && hour >= 6 && hour < 23) {
                flow += clean * (consumptionFactor - 1);
            }

            // Continuous all-day leak (e.g. a running tap).
            if (contLeakRate > 0) {
                const add = contLeakRate * (0.85 + rng() * 0.3);
                flow += add; leak += add;
            }

            // Continuous night leak (00:00 – 05:59).
            if (nightLeakRate > 0 && m < NIGHT_WINDOW[1]) {
                const add = nightLeakRate * (0.85 + rng() * 0.3);
                flow += add; leak += add;
                anomaly = true; type = 'NIGHT_LEAK';
            }

            // Pipe burst: sharp rise with slight decay over several minutes.
            if (burst && m >= burst.start && m < burst.start + burst.duration) {
                const decay = 1 - ((m - burst.start) / burst.duration) * 0.6;
                const add = burst.magnitude * decay * (0.9 + rng() * 0.2);
                flow += add; leak += add;
                anomaly = true; type = 'PIPE_BURST';
            }

            // Short usage spikes.
            for (let s = 0; s < spikes.length; s++) {
                const sp = spikes[s];
                if (m >= sp.start && m < sp.start + sp.duration) {
                    const add = sp.magnitude * (1 - ((m - sp.start) / sp.duration) * 0.5) * (0.85 + rng() * 0.3);
                    flow += add; leak += add;
                    anomaly = true; type = 'USAGE_SPIKE';
                }
            }

            points[m] = {
                m, hour, minute: m % 60, label: fmtMinute(m),
                flow: round1(flow),
                clean: round1(clean),
                anomaly, type,
                leak: round1(leak)
            };
        }

        const totalConsumption = points.reduce((s, pt) => s + pt.flow, 0) / 60;
        const expectedTotal = points.reduce((s, pt) => s + pt.clean, 0) / 60;

        return {
            scenarioId: sc.id,
            scenario: sc,
            points,
            totalConsumption,
            expectedTotal
        };
    }

    /* ------------------------------------------------------------
     * Aggregation — buckets a minute series for charting.
     * windowStartM: start minute of the window; bucketMins: bucket size.
     * Returns [{ minute, label, flow, wasted, anomaly, type }]
     * ------------------------------------------------------------ */
    function aggregate(points, windowStartM, bucketMins) {
        const buckets = [];
        for (let start = windowStartM; start < MIN_PER_DAY; start += bucketMins) {
            const end = Math.min(start + bucketMins, MIN_PER_DAY);
            let flow = 0, wasted = 0, anomaly = false, type = null;
            const n = end - start;
            for (let m = start; m < end; m++) {
                const pt = points[m];
                flow += pt.flow / n;
                wasted += Math.max(0, pt.flow - pt.clean) / 60;
                if (pt.anomaly) { anomaly = true; type = pt.type; }
            }
            const mid = Math.min(start + bucketMins / 2, MIN_PER_DAY - 1);
            buckets.push({
                minute: mid,
                label: fmtMinute(mid),
                flow: round1(flow),
                wasted: round1(wasted),
                anomaly, type
            });
        }
        return buckets;
    }

    /* Chart windows: 24H → hourly buckets, 12H → 30-min, 6H → 15-min. */
    function viewBuckets(points, hours) {
        if (hours >= 24) return aggregate(points, 0, 60);
        if (hours >= 12) return aggregate(points, MIN_PER_DAY - 12 * 60, 30);
        return aggregate(points, MIN_PER_DAY - 6 * 60, 15);
    }

    FG.Data = {
        SCENARIOS,
        SCENARIO_LIST,
        NIGHT_WINDOW,
        MIN_PER_DAY,
        generateSeries,
        viewBuckets,
        aggregate
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { generateSeries, SCENARIOS, viewBuckets };
    }
})(typeof window !== 'undefined' ? window : globalThis);
