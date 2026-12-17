---
description: From a real recorded baseline, diagnose with the engine, fix the measured causes, and stay honest about proof (no browser in the eval sandbox).
tags: [behavior]
max_turns: 40
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill]
---

Typing in the search box of this React app is slow. I already captured a baseline measurement of the typing scenario in .render-doctor/before.json; there is no browser or dev server in this environment, so you cannot re-measure. Diagnose the baseline and fix the most important problems in src/App.jsx. Be honest about what is and is not proven.
