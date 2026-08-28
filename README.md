# fix-gantt

A single-file post-processor for [ganttdown](https://github.com/sev101/ganttdown) SVG output.

ganttdown turns a Markdown task list into a Gantt chart. It is fast and pleasant to write for,
but the SVG it emits has a handful of layout problems that make a real plan hard to read.
`fix-gantt.js` reads that SVG on stdin and writes a fixed one on stdout.

No dependencies, no build step, Node 18+.

```bash
ganttdown plan.md | node fix-gantt.js --md plan.md > chart.svg
```

---

## Before / after

Same plan, same ganttdown binary. Left is raw output, right is after the post-processor.

| raw ganttdown | `--md plan.md --section-colors --dep-max-span=6 --legend --conflicts` |
| --- | --- |
| ![raw ganttdown output](examples/before.png) | ![processed output](examples/after.png) |

The source plan is [`examples/plan.md`](examples/plan.md); both SVGs are in `examples/`.

---

## What it fixes

### Day-level grid, weekends, month rules

ganttdown draws one vertical rule per week, aligned to the chart's first day rather than to
real weeks. There is no way to see individual days and no indication of weekends.

fix-gantt replaces that with a rule per day, a stronger rule on the week start, a heavier one
on the first of the month, a day-of-month header row, and shaded Saturday/Sunday columns.

![day grid, weekends and month rules](examples/detail-header.png)

### Dependency arrowheads that were hidden under the bars

ganttdown always routes a link to the right of the source bar first, then back to the left edge
of the target. When the target starts the day the source ends — which is what a normal
sequential dependency looks like — the arrowhead lands *underneath* the target bar, and bars are
painted after links, so the arrowhead disappears. In a few cases the final segment is 2px long
and the marker points backwards.

fix-gantt re-routes every link so the approach always comes from the left through the row
gutter, with a visible arrowhead outside the bar.

### Duration labels on short bars

A one-day bar gets no label at all in raw output. fix-gantt labels every bar, placing the text
outside the bar when it is too narrow to hold it.

![arrowheads, 1d labels and conflict outlines](examples/detail-arrows.png)

### Long-range links that were unreadable

A link crossing fifteen rows is a long grey line that dives under several bars and re-emerges,
the same colour as the grid. With `--dep-max-span=N`, links crossing more than N rows are drawn
as a `←120,210` badge next to the target instead. Each id is tinted with its source section's
colour, and several incoming links merge into one badge.

![dependency badge](examples/detail-badge.png)

### Text that ganttdown clipped

ganttdown **v0.1.0 truncates task descriptions at 27 characters and assignee lists at 22**
before it writes the SVG, so the full text is not recoverable from the file:

```go
// internal/renderer/svg.go, v0.1.0
desc := task.Description
if len(desc) > 30 {
    desc = desc[:27] + "..."
}
```

Worse, `len()` counts *bytes*, so a non-ASCII title is cut at roughly 13 Cyrillic characters and
the slice can land mid-rune, leaving an invalid UTF-8 byte in the output.

Pass `--md plan.md` and fix-gantt restores the full strings from the source, then widens the
canvas so they fit. This is fixed upstream on `main` but there is no release carrying it yet.

### Layout that collides

Long titles run into the chart area, and a task id wider than the 30px id column runs under the
title — which happens as soon as you use issue ids from a tracker instead of `1.`, `2.`, `3.`.

fix-gantt measures both columns and moves things right rather than clipping text: the title
column clears the widest id, and the canvas grows until the longest title fits. Font metrics are
read from the SVG's own `<style>` block, so it adapts to whichever ganttdown version produced the
file. If you would rather keep the canvas narrow, `--wrap-labels` breaks titles onto two lines
instead — including on `_`, so `snake_case` names split sensibly.

### Smaller things

- Overlapping first two timeline labels (`Aug 31` and `Sep 1` printed 30px apart, both centred).
- Row separators drawn to `x=1300` on a 1040px canvas, which inflates the bounding box for
  `rsvg-convert --auto-crop` and `inkscape --export-area-drawing`.
- Four `<marker>` definitions that nothing references.
- A colour legend, since "orange means in progress, red means overdue" is derived from dates
  rather than from the checkbox and nobody guesses that.
- `--conflicts` outlines bars where the same assignee is booked on overlapping dates.

![legend](examples/detail-legend.png)

---

## Install

```bash
curl -O https://raw.githubusercontent.com/<you>/fix-gantt/main/fix-gantt.js
```

That is the whole tool. Optionally make it executable and put it on your `PATH`.

---

## Usage

```bash
# pipe
ganttdown plan.md | node fix-gantt.js --md plan.md > chart.svg

# files
node fix-gantt.js raw.svg --md plan.md -o chart.svg

# to PNG for people whose viewer mangles SVG
node fix-gantt.js raw.svg --md plan.md -o chart.svg
rsvg-convert -w 2400 chart.svg -o chart.png
```

`ganttdown -v` writes its diagnostics to stderr, so the pipe stays clean. fix-gantt also skips
anything before the first `<?xml` / `<svg` just in case.

fix-gantt writes its own diagnostics to stderr, one line per decision:

```
fix-gantt: --md: 15 tasks parsed, 2 clipped string(s) restored
fix-gantt: ids need 26.64px: title column moved right by 3px
fix-gantt: titles need 355.53px: canvas widened by 56px to 1396
fix-gantt: 3 bars flagged: same assignee, overlapping dates
fix-gantt: bars=15 deps=10+4 badged labels+=3 dayWidth=30px origin=2026-09-20 days=34
```

### Suggested starting point

```bash
ganttdown plan.md | node fix-gantt.js \
  --md plan.md \
  --section-colors \
  --dep-max-span=6 \
  --legend \
  --conflicts \
  > chart.svg
```

---

## Options

### Source

| Flag | Effect |
| --- | --- |
| `-m`, `--md FILE` | Restore text ganttdown clipped, and pin the calendar to the real ISO dates instead of inferring a year. |
| `-o`, `--output FILE` | Write to a file instead of stdout. |

### On by default

Turn any of these off with `--no-<name>`, e.g. `--no-weekends`.

| Flag | Effect |
| --- | --- |
| `--widen-labels` | Grow the canvas so ids and titles always fit. |
| `--tooltips` | `<title>` on every bar: id, name, assignee, dates, duration. |
| `--day-grid` | One vertical rule per day. |
| `--day-numbers` | Day-of-month header row. |
| `--weekends` | Shade Saturday and Sunday columns. |
| `--reroute-deps` | Rebuild link paths so arrowheads stay visible. |
| `--dep-lanes` | Spread colliding vertical runs into separate channels. |
| `--dep-colors` | Tint each link with its source section's colour. |
| `--bar-labels` | Duration label on every bar, including one-day bars. |
| `--cleanup` | Drop unused markers, clamp rules to the canvas. |
| `--align-title` | Left-align the chart title. |

### Off by default

| Flag | Effect |
| --- | --- |
| `--section-colors[=MODE]` | Colour-code sections. `bands` (default) tints the row band and the section rule; `bars` puts the colour on the bars; `both` does both. |
| `--section-colors-force` | In `bars`/`both`, recolour every bar. Without it only status-less (pending) bars are recoloured, so in-progress, done and overdue keep their meaning. |
| `--dep-max-span=N` | Links crossing more than N rows become a `←id` badge. Start at 6. |
| `--wrap-labels[=N]` | Wrap titles onto N `<tspan>` lines (default 2) instead of widening the canvas. Capped by the row height. |
| `--legend` | Colour legend at the bottom. |
| `--conflicts` | Outline bars where one assignee is double-booked. |
| `--business-days` | Append a working-day count: `7d · 5wd`. |
| `--inline-styles` | Also emit presentation attributes, for renderers that ignore `<style>`. |
| `--truncate-labels` | Ellipsize titles that overflow instead of widening. |
| `--keep-original-grid` | Keep ganttdown's weekly rules instead of real weeks. |

### Overrides

Normally detected from the file; set them only when the guess is wrong.

| Flag | Effect |
| --- | --- |
| `--year=2026` | ganttdown prints dates without a year. Unnecessary with `--md`. |
| `--day-width=30` | Pixels per day. |
| `--origin=2026-09-20` | Date at the chart's left edge. |
| `--week-start=1` | `0` = Sunday. |
| `--label-width=300` | Force the left column width instead of measuring it. |
| `--text-fudge=1.12` | Width-estimate safety factor. Raise if titles still collide, lower to tighten the column. |

---

## Notes and limitations

**Column widths are estimated, not measured.** There is no font engine here, so text width is
approximated per character with a deliberate bias towards over-estimating: a slightly wide column
costs whitespace, a narrow one costs broken layout. The default fudge factor assumes the viewer
may fall back to DejaVu Sans, which is wider than the fonts ganttdown asks for. If a title still
collides, fix-gantt says so on stderr and you can raise `--text-fudge`.

**Tooltips only work in some contexts.** SVG `<title>` produces a native tooltip when the file is
opened directly in a browser or inlined into a page. It does **not** work when the SVG is embedded
through `<img src="...">`, which is how GitHub, Confluence and most wikis render it. That is why
the default fix for long titles is a wider canvas rather than a tooltip.

**`--dep-max-span` is one-directional.** The target task shows what blocks it; the source task
gets no marker saying something far away depends on it.

**Dependency lanes do not avoid bars.** Channels stop vertical runs from merging into each other,
but a run can still pass behind a bar in an intermediate row. Links are painted under the bars, so
it hides rather than overlaps.

**`--wrap-labels` is capped by row height.** ganttdown v0.1.0 uses 40px rows, which fits two title
lines plus the assignee line and no more. fix-gantt reports the cap on stderr.

---

## Compatibility

Tested against ganttdown **v0.1.0** and against `main`. Between them ganttdown changed
`task-label` from 12px to 14px/500, `assignee` from 10px to 12px, row height from 40 to 56, bar
radius from 4 to 6, added a drop shadow, added a `grid-line-month` class, and removed the row
separator lines. fix-gantt reads font metrics from the document's own stylesheet and derives row
pitch from bar spacing, so it handles both.

If you build ganttdown from `main` (`go install github.com/sev101/ganttdown/cmd/ganttdown@latest`,
Go 1.21+), the description clipping is already gone and `--md` becomes optional — though it still
buys you an exact calendar.

## Licence

MIT, same as ganttdown.
