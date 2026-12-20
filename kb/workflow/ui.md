---
id: ui
title: Interface verification
read_when: Creating or changing visible controls
owns: []
sources: ["docs/HUB_UI.md","src/app/globals.css","src/components/ui/button.tsx"]
tags: ["browser","responsive","дизайн","экран"]
updated: 2026-12-20
---
<!-- // PURPOSE: Interface verification. -->
# Interface verification

- In a real browser check 375, 768 and 1400 CSS pixels. Include narrow and intermediate widths
  for layout boundaries. Check dark/light, keyboard, visible focus, touch alternatives to hover,
  wrapped text, headings, empty and error states, scroll boundaries and contrast.
- Aim for useful initial content within a second, immediate feedback within 100 ms, stable layout
  and mobile LCP ≤2.5 s. Measure before claiming figures. Avoid loading heavy editors or seller
  data into every route. Respect reduced motion.
- Click each changed control on synthetic data. Check disabled reasons, keyboard close,
  modal focus return, duplicate clicks, refresh, back, deep links and cross-tab edits.
  Persist useful non-sensitive filters in URLs where appropriate. Never put keys or private values there.
- Give figures a unit, scope, period, source and drill-down when meaningful. Check counts and Russian
  plurals for 1, 2, 5, 11 and 21. Read choices from supported registries.
- Check console, requests, no horizontal overflow or clipped controls. Use a fresh session on synthetic
  fixtures for writes. In a real seller tab limit verification to authorized reads. Preserve the original tab.
  Keep captures and data out of Git. Record tested widths and any unresolved issue.
