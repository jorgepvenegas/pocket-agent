---
name: deep-investigation
description: Structured multi-source investigation workflow with verification, comparison matrices, optional SVG charts, and saved Markdown reports.
---

# Deep Investigation Workflow

Use this workflow for open-ended research, due diligence, competitive analysis, or fact-checking:

1. **Frame the question:** Break the topic into 3–5 concrete sub-questions and identify what constitutes strong primary evidence (official docs, filings, benchmarks, papers, pricing pages, changelogs).
2. **Gather & cross-check:** Run multiple targeted web searches, fetch primary pages directly, and verify dates and numbers against at least two independent sources where possible.
3. **Analyze & visualize:** When comparing quantitative metrics (cost, latency, market share, specs), generate a chart into `/home/agent/workspace/charts/<slug>.svg` via `sbx-chart` (or `uv run --with matplotlib`) and embed it with Markdown image syntax.
4. **Save & present:** Write the full report with citations into `/home/agent/workspace/reports/<slug>.md`, and reply with:
   - **Executive Summary**
   - **Key Findings & Comparison Table**
   - **Sources** (title, date, URL)
   - **Confidence & Open Gaps**
