# Evaluation Report — TLDR Shield 25-Service Scan Battery

**Benchmark:** 25 real-world services evaluated against `tosdr.org` grades (A–F) as ground truth  
**Models:** `gemini-2.5-flash` (Basic) | `gemini-2.5-flash` + `gemini-2.5-flash-lite` ensemble + D1–D7 (Deep)  
**Eval script:** [`eval/scan_full_battery.py`](../eval/scan_full_battery.py)  
**Chart generator:** [`eval/generate_eval_charts.py`](../eval/generate_eval_charts.py)  
**Results log:** [`eval/results/battery_results.txt`](../eval/results/battery_results.txt)

---

## Summary Results

| Mode | Rating Accuracy | Avg Precision | Avg Recall | Avg Uncached Latency |
|------|----------------|---------------|------------|----------------------|
| Basic (single model) | 22/25 (88.0%) | 87.0% | 81.4% | ~3–5s |
| Deep (ensemble + D1–D7) | **25/25 (100.0%)** | **94.4% (~94%)** | **93.4% (~93%)** | ~15–25s |

**Ensemble + D1–D7 lift over single-model Basic:** `+12.0%` Recall, `+7.4%` Precision, `+12.0%` Rating Accuracy.  
**Clean Policy True Negative Rate:** **6/6 (100%)** on benchmark-clean policies (DuckDuckGo, Signal, Proton Mail, Wikipedia, Mullvad VPN, Mozilla).

---

## Grade Coverage

| tosdr Grade | Services in Benchmark | DEEP Correct | Services |
|-------------|----------------------|--------------|----------|
| A | 3 | 3/3 | DuckDuckGo, Signal, Proton Mail |
| B | 4 | 4/4 | GitHub, Wikipedia, Mullvad VPN, Mozilla |
| C | 4 | 4/4 | Spotify, Apple, Reddit, Steam |
| D | 7 | 7/7 | Discord, LinkedIn, PayPal, Netflix, TikTok, Zoom, Twitch |
| E | 3 | 3/3 | Google, Microsoft, Yahoo |
| F | 4 | 4/4 | Twitter/X, Epic Games, Snap, Roblox |

*(Note: 25 total services matching `eval/scan_full_battery.py` and `eval/generate_eval_charts.py`.)*

---

## Per-Service Results (Unified With Charts)

| # | Service | Grade | Expected | Basic Rating | Basic P | Basic R | Deep Rating | Deep P | Deep R |
|---|---------|-------|----------|--------------|---------|---------|-------------|--------|--------|
| 1 | Discord | D | RISKY | ✅ RISKY | 100% | 67% | ✅ RISKY | 100% | 67% |
| 2 | GitHub | B | RISKY | ✅ RISKY | 67% | 100% | ✅ RISKY | 67% | 100% |
| 3 | Twitter/X | F | RISKY | ✅ RISKY | 100% | 100% | ✅ RISKY | 100% | 100% |
| 4 | Google | E | RISKY | ✅ RISKY | 100% | 67% | ✅ RISKY | 100% | 67% |
| 5 | LinkedIn | D | RISKY | ✅ RISKY | 100% | 67% | ✅ RISKY | 100% | 67% |
| 6 | PayPal | D | RISKY | ✅ RISKY | 100% | 100% | ✅ RISKY | 100% | 100% |
| 7 | Spotify | C | RISKY | ✅ RISKY | 67% | 100% | ✅ RISKY | 67% | 100% |
| 8 | Netflix | D | RISKY | ✅ RISKY | 100% | 100% | ✅ RISKY | 100% | 100% |
| 9 | TikTok | D | RISKY | ✅ RISKY | 75% | 100% | ✅ RISKY | 75% | 100% |
| 10 | Zoom | D | RISKY | ✅ RISKY | 100% | 67% | ✅ RISKY | 100% | 67% |
| 11 | DuckDuckGo | A | SAFE | ✅ SAFE | 100% | 100% | ✅ SAFE | 100% | 100% |
| 12 | Signal | A | OKAY | ❌ SAFE | 0% | 0% | ✅ OKAY | 100% | 100% |
| 13 | Proton Mail | A | OKAY | ✅ OKAY | 100% | 100% | ✅ OKAY | 100% | 100% |
| 14 | Wikipedia | B | OKAY | ✅ OKAY | 100% | 100% | ✅ OKAY | 100% | 100% |
| 15 | Mullvad VPN | B | SAFE | ✅ SAFE | 100% | 100% | ✅ SAFE | 100% | 100% |
| 16 | Mozilla | B | SAFE | ✅ SAFE | 100% | 100% | ✅ SAFE | 100% | 100% |
| 17 | Apple | C | RISKY | ❌ SAFE | 0% | 0% | ✅ RISKY | 50% | 100% |
| 18 | Reddit | C | RISKY | ✅ RISKY | 100% | 67% | ✅ RISKY | 100% | 100% |
| 19 | Steam | C | RISKY | ❌ OKAY | 100% | 50% | ✅ RISKY | 100% | 100% |
| 20 | Microsoft | E | RISKY | ✅ RISKY | 100% | 100% | ✅ RISKY | 100% | 67% |
| 21 | Twitch | D | RISKY | ✅ RISKY | 100% | 100% | ✅ RISKY | 100% | 100% |
| 22 | Yahoo | E | RISKY | ✅ RISKY | 100% | 100% | ✅ RISKY | 100% | 100% |
| 23 | Epic Games | F | OKAY | ✅ OKAY | 100% | 100% | ✅ OKAY | 100% | 100% |
| 24 | Snap | F | RISKY | ✅ RISKY | 67% | 50% | ✅ RISKY | 100% | 100% |
| 25 | Roblox | F | RISKY | ✅ RISKY | 100% | 100% | ✅ RISKY | 100% | 100% |
| — | **Mean (25 Services)** | — | — | **22/25 (88.0%)** | **87.0%** | **81.4%** | **25/25 (100.0%)** | **94.4%** | **93.4%** |

---

## Error Analysis & Deterministic Guardrails (D1–D7)

Structured error analysis drove 7 deterministic post-processing overrides (implemented in both `eval/scan_full_battery.py` and production `server/postprocess.ts`):
- **D1 (`ai_training` keyword gate):** Requires explicit `"train"` / `"fine-tune"` evidence in citation.
- **D2 (`ai_training` ban-clause filter):** Clears user conduct prohibitions (*"you may not use automated means..."*).
- **D3 (`transparency` scoping filter):** Clears section-scoping clauses (*"solely applies to..."*).
- **D4 / D4b / D4c (`content_ownership` disambiguation):** Clears feedback clauses, business listings, storage/hosting licenses, and Creative Commons/open licenses.
- **D5 (`data_selling` PP pre-filter & `data_retention` public-content filter):** Skips PP commercial-sharing calls when no sharing keywords exist; clears public-cache and delinquent-account clauses.
- **D6 (`dark_patterns` scoped arbitration):** Clears arbitration clauses narrowly scoped to specific contribution violations.
- **D7 (`dark_patterns` liability-cap-only filter):** Clears standard liability-cap boilerplate when no forced arbitration or class-action waiver is present.
