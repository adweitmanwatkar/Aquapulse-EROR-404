/* ============================================================
 * AquaPulse — cost.js
 * Centralized financial configuration & conservation impact math.
 *
 * ONE source of truth for the water cost: WATER_COST_PER_LITER.
 * Every dashboard calculation reads the effective rate through
 * Cost.getRate(), which honors the user's Settings value.
 * ============================================================ */
(function (global) {
    'use strict';
    const FG = (global.AquaPulse = global.AquaPulse || {});

    /* Defaults (settings may override the water cost). */
    const CONFIG = {
        WATER_COST_PER_LITER: 0.05,     // ₹ per liter
        GOAL_LITERS: 1000,              // conservation goal for the progress bar
        LITERS_PER_HOUSEHOLD_USE: 10,   // avg liters per household use (dish wash / flush)
        CO2_PER_LITER_KG: 0.000344,     // kg CO₂e per liter of treated water (avg estimate)
        SAVINGS_FACTOR: 0.5             // est. share of leak volume avoided by timely alerts
    };

    /* Effective rate — falls back to defaults if storage is missing. */
    function getRate() {
        if (FG.Storage && typeof FG.Storage.getSetting === 'function') {
            const v = Number(FG.Storage.getSetting('waterCostPerLiter', CONFIG.WATER_COST_PER_LITER));
            return Number.isFinite(v) && v >= 0 ? v : CONFIG.WATER_COST_PER_LITER;
        }
        return CONFIG.WATER_COST_PER_LITER;
    }

    /* ---------- formatting (Indian locale) ---------- */
    const inrFmt = new Intl.NumberFormat('en-IN', {
        style: 'currency', currency: 'INR', maximumFractionDigits: 2
    });
    const inrFmt0 = new Intl.NumberFormat('en-IN', {
        style: 'currency', currency: 'INR', maximumFractionDigits: 0
    });
    const litersFmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 });
    const intFmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

    function formatINR(n, opts) {
        try {
            const v = Number(n) || 0;
            if (opts && opts.round) return inrFmt0.format(v);
            return inrFmt.format(v);
        } catch (e) {
            return '₹' + (Number(n) || 0).toFixed(2);
        }
    }

    function formatLiters(n) {
        try { return litersFmt.format(Number(n) || 0); }
        catch (e) { return (Number(n) || 0).toFixed(1); }
    }

    function formatInt(n) {
        try { return intFmt.format(Math.round(Number(n) || 0)); }
        catch (e) { return String(Math.round(Number(n) || 0)); }
    }

    /* ------------------------------------------------------------
     * impact(wastedLiters) → conservation & financial breakdown.
     * Every figure derived from the shared rate and clearly an
     * estimate (see SAVINGS_FACTOR comment).
     * ------------------------------------------------------------ */
    function impact(wastedLiters) {
        const rate = getRate();
        const wasted = Number(wastedLiters) || 0;
        const waterSaved = wasted * CONFIG.SAVINGS_FACTOR;
        const financialLoss = wasted * rate;
        const moneySaved = waterSaved * rate;
        return {
            rate,
            financialLoss,
            waterSaved,
            moneySaved,
            householdUses: waterSaved / CONFIG.LITERS_PER_HOUSEHOLD_USE,
            co2Kg: waterSaved * CONFIG.CO2_PER_LITER_KG,
            bottles: waterSaved,
            goal: CONFIG.GOAL_LITERS,
            goalProgress: Math.min(1, waterSaved / CONFIG.GOAL_LITERS)
        };
    }

    FG.Cost = {
        CONFIG,
        getRate,
        formatINR,
        formatLiters,
        formatInt,
        impact
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { impact, formatINR, getRate, CONFIG };
    }
})(typeof window !== 'undefined' ? window : globalThis);
