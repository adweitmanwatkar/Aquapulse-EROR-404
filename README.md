# 💧 AquaPulse — Smart AI Water Leak Detection & Conservation

**ITECHROOTS 16.0 – HackPreneur'26** · Problem: Water Conservation & Leak Detection using IoT and AI
**Team:** ERROR-404 · **College:** Yeshwantrao Chavan College of Engineering (YCCE), Nagpur

AquaPulse is a browser-based water-intelligence prototype: it simulates IoT flow-sensor data and uses an
**AI-inspired smart detection engine** (moving averages, z-scores, baseline deviation, night-flow / spike /
continuous-flow checks) to find leaks, quantify the wasted liters and financial loss, and recommend actions.

> ⚠️ All sensor data is **simulated in the browser**. Detection is a statistical engine labeled
> "AI-inspired" — the future upgrade is an **Isolation Forest model trained on real IoT sensor data**.

---

## 🚀 How to run

No build step, no dependencies. Either:

1. **Double-click `index.html`** — works directly from the file system, or
2. Run a basic local server:
   ```bash
   python -m http.server 8000
   # then open http://localhost:8000
   ```

Chart.js is loaded from a CDN, so an internet connection is needed for the charts
(metrics/alerts/monitoring still work offline).

## 🔑 Demo credentials

| Username | Password     |
|----------|--------------|
| `admin`  | `password123`|

Or register your own account (stored in localStorage — **demo only, not production-grade security**).

## 🎬 2-minute demo flow

1. **Log in** with `admin / password123` (auto-fill button provided).
2. Hit **🎬 Demo Mode** — the system runs the full story automatically:
   Normal Day → Night Leak (MEDIUM alert) → Pipe Burst (CRITICAL alert) →
   High Consumption → Conservation Summary.
   Every step updates the metrics, chart, alerts, and Detection History live.
3. **Pause / Resume / Reset** any time.
4. Optional: enable **🎬 Judge View** for a clean presentation layout with the
   **DETECT → ALERT → QUANTIFY → CONSERVE** story.

## 🗂️ Project structure

```
AquaPulse/
├── index.html          # single source of truth for structure (no inline logic)
├── css/
│   └── style.css       # design system: dark/light themes, responsive, judge view
└── js/
    ├── data.js         # scenarios + per-minute simulator (normal, night leak, burst, …)
    ├── detect.js       # smart detection pipeline: baseline → z-score → severity → alerts
    ├── cost.js         # centralized ₹ config + INR formatting + conservation impact
    ├── storage.js      # safe localStorage: users, session, settings, history, last-run
    ├── demo.js         # scripted hackathon demo sequence
    └── app.js          # UI/dashboard controller
```

## ✨ Features

- 6 simulation scenarios with a **Run Simulation** selector
- Real-time sensor panel (FLOW-SENSOR-01, battery, live status, start/stop monitoring)
- Chart.js flow chart with anomaly points, night band, live cursor, 24H/12H/6H views
- Alert Center with severity (LOW/MEDIUM/HIGH/CRITICAL), confidence, **Acknowledge** / **Clear**
- Conservation Impact: liters saved, ₹ saved, household-use & CO₂ equivalents, goal progress
- AI Insight card with estimated confidence (clearly labeled as prototype logic)
- Detection History (view / delete / clear) persisted in localStorage
- Settings: water cost per liter (₹0.05 default), simulation interval, sensitivity, theme, auto-monitor
- Demo Mode with pause/resume/reset and a conservation summary
- Judge View / presentation mode
- Session persistence + dashboard state survives refresh (deterministic simulation seeds)
- Fully responsive (desktop → mobile), dark + light themes, graceful degradation when
  localStorage or Chart.js is unavailable

## ⚠️ Honest limitations

- IoT data is **simulated** — no hardware is connected.
- Detection is rule/statistical based (z-scores, baselines), *not* a trained ML model.
- Conservation savings assume timely action on alerts (50% avoidance factor, labeled as an estimate).
- Auth is plain localStorage (plaintext passwords) — demo only.
