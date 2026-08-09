/* ============================================================
 * AquaPulse — demo.js
 * Scripted "Demo Mode" sequence for the hackathon pitch.
 *
 * Walks through: normal baseline → night leak → pipe burst →
 * high consumption → conservation summary. The app (app.js)
 * registers onStep/onFinish/onReset callbacks to drive the UI.
 * ============================================================ */
(function (global) {
    'use strict';
    const FG = (global.AquaPulse = global.AquaPulse || {});

    const STEPS = [
        { label: 'Baseline — monitoring a normal day', scenario: 'normal', delay: 5200 },
        { label: '⚠ Night leak introduced — smart engine scanning', scenario: 'night-leak', delay: 6500 },
        { label: '🚨 Pipe burst — CRITICAL alert raised', scenario: 'pipe-burst', delay: 7000 },
        { label: 'High consumption pattern analysed', scenario: 'high-consumption', delay: 5200 },
        { label: 'Conservation summary', scenario: 'normal', summary: true, delay: 2800 }
    ];

    let active = false;
    let paused = false;
    let timer = null;
    let stepIndex = -1;
    let stepStartedAt = 0;
    let remaining = 0;

    /* api is assigned below; these helpers only run after that assignment. */
    let api = null;

    function finish() {
        active = false;
        timer = null;
        if (api && api.onFinish) api.onFinish();
    }

    function next() {
        if (!active || paused) return;
        stepIndex++;
        if (stepIndex >= STEPS.length) { finish(); return; }
        const step = STEPS[stepIndex];
        if (api && api.onStep) api.onStep(step);
        stepStartedAt = Date.now();
        timer = setTimeout(() => next(), step.delay);
    }

    api = {
        isActive: () => active,
        isPaused: () => paused,

        start() {
            if (active) return;
            active = true;
            paused = false;
            stepIndex = -1;
            stepStartedAt = 0;
            remaining = 0;
            next();
        },

        pause() {
            if (!active || paused) return;
            paused = true;
            clearTimeout(timer);
            timer = null;
            remaining = Math.max(0, (STEPS[stepIndex] ? STEPS[stepIndex].delay : 0) - (Date.now() - stepStartedAt));
        },

        resume() {
            if (!active || !paused) return;
            paused = false;
            const wait = remaining > 0 ? remaining : 2500;
            remaining = 0;
            timer = setTimeout(() => next(), wait);
        },

        reset() {
            clearTimeout(timer);
            timer = null;
            const wasActive = active;
            active = false;
            paused = false;
            stepIndex = -1;
            remaining = 0;
            if (wasActive && api.onReset) api.onReset();
        },

        currentStep: () => (stepIndex >= 0 && stepIndex < STEPS.length ? STEPS[stepIndex] : null),
        totalSteps: () => STEPS.length
    };

    FG.Demo = api;
})(typeof window !== 'undefined' ? window : globalThis);
