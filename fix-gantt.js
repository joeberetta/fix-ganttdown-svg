#!/usr/bin/env node
/**
 * fix-gantt.js - post-processor for ganttdown SVG output.
 *
 *   ganttdown plan.md | node fix-gantt.js > plan.svg
 *   node fix-gantt.js raw.svg -o plan.svg
 *
 * All geometry (day width, chart origin, row pitch, bounds) is derived from
 * the document itself, so this is not tied to one particular plan.
 *
 * node fix-gantt.js --help
 */

'use strict';

const fs = require('fs');

// ---------------------------------------------------------------------------
// options
// ---------------------------------------------------------------------------

const DEFAULTS = {
  dayGrid: true,           // one vertical rule per day
  dayNumbers: true,        // day-of-month header row
  weekends: true,          // shade Sat/Sun columns
  rerouteDeps: true,       // rebuild dependency paths so arrowheads stay visible
  barLabels: true,         // duration label on every bar, including 1d
  cleanup: true,           // drop dead markers, clamp overlong rules
  alignTitle: true,
  keepOriginalGrid: false, // keep ganttdown's weekly lines instead of real weeks
  legend: false,
  depLanes: true,          // spread colliding vertical runs into channels
  depColors: true,         // tint links by the section they come from
  depMaxSpan: 0,           // rows; beyond this a link becomes a text badge
  sectionColors: null,      // null | 'bands' | 'bars' | 'both'
  sectionColorsForce: false,// recolour bars that already carry a status
  conflicts: false,        // outline bars where one assignee is double-booked
  businessDays: false,
  inlineStyles: false,     // also emit presentation attributes (Confluence/Office)
  truncateLabels: false,
  wrapLabels: false,       // wrap titles onto <tspan> lines instead of widening
  widenLabels: true,       // grow the canvas instead of colliding/truncating
  tooltips: true,          // <title> children -> native browser tooltips
  labelWidth: null,        // force the left column width in px
  textFudge: null,         // width-estimate safety factor, default 1.12
  weekStart: 1,            // 0 = Sunday
  year: null,
  dayWidth: null,
  origin: null,            // YYYY-MM-DD at the chart's left edge
  md: null,                // source markdown, to restore text ganttdown clipped
  output: null,
  input: null,
};

const WEEKEND_DAYS = [0, 6];

const THEME = {
  dayLine: '#EDEFF2',
  weekLine: '#D6DAE0',
  monthLine: '#B9C0C9',
  weekendFill: '#F2F4F6',
  dayNum: '#8A9099',
  dayNumWeekend: '#BFC5CD',
  monthLabel: '#5A6068',
  barLabelOutside: '#5A6068',
  conflict: '#D0021B',
  depStroke: '#9E9E9E',
};

const DAY_ROW_H = 18;
const LEGEND_H = 40;

/** Mid-luminance hues: dark enough for white bar text, distinct at a glance. */
const SECTION_PALETTE = [
  '#4A90D9', '#7B5EA7', '#2E9E8F', '#C2703D', '#C0567E',
  '#5B8C3A', '#4460B8', '#8D6E63', '#546E7A', '#B0873A',
];

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgbToHex(rgb) {
  return `#${rgb.map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0')).join('')}`;
}
/** w = 0 keeps the colour, w = 1 turns it white. */
const tint = (hex, w) => rgbToHex(hexToRgb(hex).map((c) => c + (255 - c) * w));
/** k = 0 keeps the colour, k = 1 turns it black. */
const shade = (hex, k) => rgbToHex(hexToRgb(hex).map((c) => c * (1 - k)));

/** Stable per-name colour: adding a section in the middle must not reshuffle
 *  the colours of every section below it. */
function assignSectionColors(names) {
  const taken = new Map();
  const used = new Set();
  for (const name of names) {
    let h = 5381;
    for (let i = 0; i < name.length; i++) h = ((h * 33) ^ name.charCodeAt(i)) >>> 0;
    let idx = h % SECTION_PALETTE.length;
    for (let k = 0; k < SECTION_PALETTE.length && used.has(idx); k++) {
      idx = (idx + 1) % SECTION_PALETTE.length;
    }
    used.add(idx);
    taken.set(name, SECTION_PALETTE[idx]);
  }
  return taken;
}

function warn(msg) { process.stderr.write(`fix-gantt: ${msg}\n`); }

function kebabToCamel(s) { return s.replace(/-([a-z])/g, (_, c) => c.toUpperCase()); }

function parseArgs(argv) {
  const o = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { usage(); process.exit(0); }
    else if (a === '-o' || a === '--output') o.output = argv[++i];
    else if (a === '-m' || a === '--md') o.md = argv[++i];
    else if (a.startsWith('--md=')) o.md = a.slice(5);
    else if (a.startsWith('--year=')) o.year = parseInt(a.slice(7), 10);
    else if (a.startsWith('--day-width=')) o.dayWidth = parseFloat(a.slice(12));
    else if (a.startsWith('--origin=')) o.origin = a.slice(9);
    else if (a.startsWith('--week-start=')) o.weekStart = parseInt(a.slice(13), 10);
    else if (a.startsWith('--label-width=')) o.labelWidth = parseFloat(a.slice(14));
    else if (a.startsWith('--text-fudge=')) o.textFudge = parseFloat(a.slice(13));
    else if (a.startsWith('--dep-max-span=')) o.depMaxSpan = parseInt(a.slice(15), 10);
    else if (a === '--wrap-labels') o.wrapLabels = 2;
    else if (a.startsWith('--wrap-labels=')) o.wrapLabels = Math.max(1, parseInt(a.slice(14), 10) || 2);
    else if (a === '--section-colors') o.sectionColors = 'bands';
    else if (a.startsWith('--section-colors=')) {
      const v = a.slice(17);
      if (['bands', 'bars', 'both'].includes(v)) o.sectionColors = v;
      else warn(`--section-colors: expected bands|bars|both, got "${v}"`);
    }
    else if (a.startsWith('--no-')) {
      const k = kebabToCamel(a.slice(5));
      if (k in o) o[k] = false; else warn(`unknown flag ${a}`);
    } else if (a.startsWith('--')) {
      const k = kebabToCamel(a.slice(2));
      if (k in o) o[k] = true; else warn(`unknown flag ${a}`);
    } else if (!o.input) o.input = a;
  }
  return o;
}

function usage() {
  process.stdout.write(`fix-gantt.js - clean up ganttdown SVG output

usage:
  ganttdown plan.md | node fix-gantt.js --md plan.md > plan.svg
  node fix-gantt.js raw.svg -o plan.svg

  -m, --md FILE     the source markdown. ganttdown v0.1.0 clips descriptions
                    at 27 chars and assignees at 22 before writing the SVG,
                    so pass the .md to restore the full text. Also pins the
                    calendar to the real ISO dates instead of inferring a year.

on by default (turn off with --no-<name>):
  --widen-labels        widen the canvas so ids and titles always fit
  --tooltips            <title> on every bar -> hover text in a browser
  --day-grid            vertical rule per day
  --day-numbers         day-of-month header row
  --weekends            shade Sat/Sun columns
  --reroute-deps        rebuild dependency paths; arrowheads enter from the left
  --dep-lanes           spread colliding vertical runs into separate channels
  --dep-colors          tint each link with its source section's colour
  --bar-labels          duration label on every bar, including 1d
  --cleanup             drop unused markers, clamp rules to the canvas
  --align-title         left-align the chart title

off by default:
  --section-colors[=MODE]  colour-code sections. MODE is one of:
                             bands  tinted row band + coloured rule (default)
                             bars   section colour on the bars themselves
                             both   band and bars
                           bars/both only recolour status-less (pending) bars,
                           so in-progress, done and overdue stay readable
  --section-colors-force   in bars/both, recolour every bar and drop the
                           status colours entirely
  --dep-max-span=6      links crossing more than 6 rows are drawn as a
                        "<-101" badge next to the target instead of a line
  --wrap-labels[=N]     wrap long titles onto N <tspan> lines (default 2)
                        instead of widening the canvas. Breaks on spaces and
                        on _ - / . so snake_case names split sensibly.
  --legend              colour legend at the bottom
  --conflicts           outline bars where one assignee is double-booked
  --business-days       append working-day count: "7d . 5wd"
  --inline-styles       also emit presentation attributes (Confluence/Office)
  --truncate-labels     ellipsize task labels that overflow the left column
  --keep-original-grid  keep ganttdown's weekly rules instead of real weeks

overrides (normally auto-detected):
  --year=2026           ganttdown prints dates without a year
  --day-width=30        px per day
  --origin=2026-08-31   date at the chart's left edge
  --week-start=1        0 = Sunday
  --label-width=300     force the left column width instead of measuring
  --text-fudge=1.12     width-estimate safety factor; raise if titles still
                        collide with the chart, lower to tighten the column
`);
}

// ---------------------------------------------------------------------------
// minimal SVG scanner
// ---------------------------------------------------------------------------

function findTagEnd(s, from) {
  let q = null;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === '>') return i;
  }
  return -1;
}

function parseAttrs(openTag) {
  const attrs = {};
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(openTag))) attrs[m[1]] = m[3] !== undefined ? m[3] : m[4];
  return attrs;
}

function parseNodes(s) {
  const nodes = [];
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1) { if (i < s.length) nodes.push({ type: 'text', raw: s.slice(i) }); break; }
    if (lt > i) nodes.push({ type: 'text', raw: s.slice(i, lt) });
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt) + 3;
      nodes.push({ type: 'text', raw: s.slice(lt, end) });
      i = end; continue;
    }
    const gt = findTagEnd(s, lt);
    if (gt === -1) { nodes.push({ type: 'text', raw: s.slice(lt) }); break; }
    const openTag = s.slice(lt, gt + 1);
    const nameM = /^<\s*([A-Za-z0-9_:.-]+)/.exec(openTag);
    if (!nameM) { nodes.push({ type: 'text', raw: openTag }); i = gt + 1; continue; }
    const name = nameM[1];
    const attrs = parseAttrs(openTag);
    if (/\/>$/.test(openTag)) {
      nodes.push({ type: 'el', name, attrs, openTag, inner: null });
      i = gt + 1; continue;
    }
    let depth = 1, j = gt + 1, closeStart = -1;
    const openRe = new RegExp(`<\\s*${name}(\\s|>|/)`, 'g');
    const closeRe = new RegExp(`</\\s*${name}\\s*>`, 'g');
    while (depth > 0 && j < s.length) {
      openRe.lastIndex = j; closeRe.lastIndex = j;
      const om = openRe.exec(s), cm = closeRe.exec(s);
      if (!cm) break;
      if (om && om.index < cm.index) { depth++; j = om.index + 1; }
      else if (--depth === 0) { closeStart = cm.index; j = cm.index + cm[0].length; }
      else j = cm.index + 1;
    }
    if (closeStart === -1) { nodes.push({ type: 'el', name, attrs, openTag, inner: null }); i = gt + 1; continue; }
    nodes.push({ type: 'el', name, attrs, openTag, inner: s.slice(gt + 1, closeStart) });
    i = j;
  }
  return nodes;
}

function serialize(node) {
  if (node.type === 'text') return node.raw;
  if (node.inner === null) return node.openTag;
  return `${node.openTag}${node.inner}</${node.name}>`;
}

function setAttr(node, key, value) {
  node.attrs[key] = String(value);
  const safe = key.replace(/[-:.]/g, '\\$&');
  const re = new RegExp(`(\\s${safe}\\s*=\\s*)("[^"]*"|'[^']*')`);
  if (re.test(node.openTag)) node.openTag = node.openTag.replace(re, `$1"${value}"`);
  else node.openTag = node.openTag.replace(/\s*\/?>$/, (m) => ` ${key}="${value}"${m.trimStart()}`);
}

const num = (v) => (v === undefined || v === null || v === '' ? NaN : parseFloat(v));
const fmt = (n) => String(Math.round(n * 100) / 100);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const stripTags = (s) => s.replace(/<[^>]*>/g, '').trim();
/** Rendered text only: drops <title> children content and all markup. */
const visibleText = (n) => stripTags(String(n.inner || '').replace(/<title>[\s\S]*?<\/title>/g, ''));
const hasClass = (n, c) => (n.attrs && n.attrs.class ? n.attrs.class.split(/\s+/).includes(c) : false);
const classLike = (n, sub) => (n.attrs && n.attrs.class ? n.attrs.class.includes(sub) : false);

// ---------------------------------------------------------------------------
// dates
// ---------------------------------------------------------------------------

const MONTHS3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_FULL = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_MS = 86400000;

const utc = (y, m, d) => Date.UTC(y, m, d);
const addDays = (t, n) => t + n * DAY_MS;
const diffDays = (a, b) => Math.round((a - b) / DAY_MS);
const dow = (t) => new Date(t).getUTCDay();
const dom = (t) => new Date(t).getUTCDate();
const monthOf = (t) => new Date(t).getUTCMonth();
const yearOf = (t) => new Date(t).getUTCFullYear();

function parseLabelDate(text) {
  const s = text.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return { year: +m[1], month: +m[2] - 1, day: +m[3] };
  m = /^([A-Za-z]{3,})\.?\s+(\d{1,2})$/.exec(s);
  if (m) {
    const mi = MONTHS3.findIndex((x) => x.toLowerCase() === m[1].slice(0, 3).toLowerCase());
    if (mi >= 0) return { month: mi, day: +m[2] };
  }
  m = /^(\d{1,2})\s+([A-Za-z]{3,})\.?$/.exec(s);
  if (m) {
    const mi = MONTHS3.findIndex((x) => x.toLowerCase() === m[2].slice(0, 3).toLowerCase());
    if (mi >= 0) return { month: mi, day: +m[1] };
  }
  return null;
}

/** ganttdown prints no year: pick the one that puts the first tick nearest
 *  today, then roll forward whenever the month sequence wraps. */
function assignYears(parts, forcedYear) {
  const today = Date.now();
  let year;
  if (forcedYear) year = forcedYear;
  else if (parts[0].year) year = parts[0].year;
  else {
    const y0 = new Date(today).getUTCFullYear();
    year = [y0 - 1, y0, y0 + 1]
      .map((y) => ({ y, d: Math.abs(utc(y, parts[0].month, parts[0].day) - today) }))
      .sort((a, b) => a.d - b.d)[0].y;
  }
  const out = [];
  let prevMonth = parts[0].month;
  for (const p of parts) {
    if (p.year) year = p.year;
    else if (p.month < prevMonth - 6) year++;
    prevMonth = p.month;
    out.push(utc(year, p.month, p.day));
  }
  return out;
}

// ---------------------------------------------------------------------------
// path helpers
// ---------------------------------------------------------------------------

/** First and last point of an absolute/relative M L H V Q C S A Z path. */
function pathEndpoints(d) {
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+(?:[eE]-?\d+)?/g);
  if (!tokens) return null;
  let cmd = null, x = 0, y = 0, first = null, i = 0;
  const take = (k) => {
    const out = [];
    while (out.length < k && i < tokens.length && !/[A-Za-z]/.test(tokens[i])) out.push(parseFloat(tokens[i++]));
    return out;
  };
  while (i < tokens.length) {
    if (/[A-Za-z]/.test(tokens[i])) cmd = tokens[i++];
    if (!cmd) break;
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    let a;
    if (C === 'M' || C === 'L' || C === 'T') { a = take(2); if (a.length < 2) break; x = rel ? x + a[0] : a[0]; y = rel ? y + a[1] : a[1]; }
    else if (C === 'H') { a = take(1); if (!a.length) break; x = rel ? x + a[0] : a[0]; }
    else if (C === 'V') { a = take(1); if (!a.length) break; y = rel ? y + a[0] : a[0]; }
    else if (C === 'Q' || C === 'S') { a = take(4); if (a.length < 4) break; x = rel ? x + a[2] : a[2]; y = rel ? y + a[3] : a[3]; }
    else if (C === 'C') { a = take(6); if (a.length < 6) break; x = rel ? x + a[4] : a[4]; y = rel ? y + a[5] : a[5]; }
    else if (C === 'A') { a = take(7); if (a.length < 7) break; x = rel ? x + a[5] : a[5]; y = rel ? y + a[6] : a[6]; }
    else if (C === 'Z') { if (first) { x = first.x; y = first.y; } }
    else { i++; continue; }
    if (!first) first = { x, y };
  }
  return first ? { start: first, end: { x, y } } : null;
}

/** Orthogonal polyline with rounded elbows. */
function orthoPath(pts, r) {
  const p = [];
  for (const q of pts) {
    const last = p[p.length - 1];
    if (!last || Math.abs(last.x - q.x) > 0.01 || Math.abs(last.y - q.y) > 0.01) p.push(q);
  }
  if (p.length < 2) return null;
  let d = `M${fmt(p[0].x)},${fmt(p[0].y)}`;
  for (let i = 1; i < p.length - 1; i++) {
    const a = p[i - 1], b = p[i], c = p[i + 1];
    const inLen = Math.hypot(b.x - a.x, b.y - a.y);
    const outLen = Math.hypot(c.x - b.x, c.y - b.y);
    if (inLen < 0.01 || outLen < 0.01) continue;
    const rr = Math.max(0, Math.min(r, inLen / 2, outLen / 2));
    const i1 = { x: b.x + ((a.x - b.x) / inLen) * rr, y: b.y + ((a.y - b.y) / inLen) * rr };
    const o1 = { x: b.x + ((c.x - b.x) / outLen) * rr, y: b.y + ((c.y - b.y) / outLen) * rr };
    d += ` L${fmt(i1.x)},${fmt(i1.y)} Q${fmt(b.x)},${fmt(b.y)} ${fmt(o1.x)},${fmt(o1.y)}`;
  }
  const last = p[p.length - 1];
  return `${d} L${fmt(last.x)},${fmt(last.y)}`;
}

// ---------------------------------------------------------------------------
// transform
// ---------------------------------------------------------------------------

/** Rough advance widths as a fraction of font-size, for a humanist sans.
 *  Only used to decide how much room a column needs, so it errs wide. */
const NARROW = "iljtfrI.,:;'|!()[]{}-";
const WIDE = 'mwMW@%';
/** Global safety factor. Under-measuring breaks the layout, over-measuring only
 *  wastes a little whitespace, so this is deliberately biased high: the actual
 *  face is whatever the viewer falls back to, and DejaVu Sans (the usual Linux
 *  fallback) runs noticeably wider than Roboto or Segoe UI. */
let TEXT_FUDGE = 1.12;

/** class -> declarations, read from the document's own <style> blocks. */
function parseStylesheet(svgText) {
  const rules = new Map();
  const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/g;
  let sm;
  while ((sm = styleRe.exec(svgText))) {
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let rm;
    while ((rm = ruleRe.exec(sm[1]))) {
      for (const sel of rm[1].split(',').map((x) => x.trim())) {
        if (!/^\.[-\w]+$/.test(sel)) continue;
        const cls = sel.slice(1);
        const decls = rules.get(cls) || {};
        for (const d of rm[2].split(';')) {
          const i = d.indexOf(':');
          if (i > 0) decls[d.slice(0, i).trim()] = d.slice(i + 1).trim();
        }
        rules.set(cls, decls);
      }
    }
  }
  return rules;
}

/** ganttdown has changed its type scale between releases (task-label went
 *  12px -> 14px/500), so hardcoding sizes silently under-measures on a newer
 *  binary. Read what this file actually declares. */
function fontOf(rules, cls, fallbackSize) {
  const d = rules.get(cls) || {};
  const size = parseFloat(d['font-size']) || fallbackSize;
  const raw = d['font-weight'];
  let weight = 400;
  if (raw === 'bold') weight = 700;
  else if (raw && isFinite(parseInt(raw, 10))) weight = parseInt(raw, 10);
  return { size, weight };
}

function estimateTextWidth(text, fontSize, weight) {
  let em = 0;
  for (const ch of String(text)) {
    if (ch === ' ') em += 0.28;
    else if (NARROW.includes(ch)) em += 0.36;
    else if (WIDE.includes(ch)) em += 0.88;
    else if (ch >= '0' && ch <= '9') em += 0.56;
    else if (ch >= 'A' && ch <= 'Z') em += 0.70;
    else if (ch.charCodeAt(0) > 127) em += 0.62;   // Cyrillic and friends
    else em += 0.55;
  }
  const heavy = 1 + Math.max(0, Math.min(300, (weight || 400) - 400)) / 100 * 0.03;
  return em * fontSize * heavy * TEXT_FUDGE;
}
const widthOf = (text, font) => estimateTextWidth(text, font.size, font.weight);

/** SVG <text> has no wrapping, so lines have to be computed here and emitted as
 *  <tspan>s. Splits on whitespace and on _ - / . because task names are usually
 *  snake_case and would otherwise be one unbreakable word. */
function wrapText(text, font, maxWidth) {
  const chunks = text.match(/[^\s_\-/.]+[\s_\-/.]*/g) || [text];
  const soft = [];
  let cur = '';
  for (const ch of chunks) {
    if (cur && widthOf((cur + ch).trimEnd(), font) > maxWidth) { soft.push(cur.trimEnd()); cur = ch; }
    else cur += ch;
  }
  if (cur.trimEnd()) soft.push(cur.trimEnd());

  const out = [];
  for (const line of soft) {
    let rest = line;
    while (widthOf(rest, font) > maxWidth && rest.length > 1) {
      let n = rest.length;
      while (n > 1 && widthOf(rest.slice(0, n), font) > maxWidth) n--;
      out.push(rest.slice(0, n));
      rest = rest.slice(n);
    }
    if (rest) out.push(rest);
  }
  return out.length ? out : [text];
}

/** Narrowest column that still fits the text in maxLines. */
function minWidthFor(text, font, maxLines) {
  let hi = Math.ceil(widthOf(text, font)) + 4;
  if (wrapText(text, font, hi).length > maxLines) return hi;
  let lo = 20;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (wrapText(text, font, mid).length <= maxLines) hi = mid; else lo = mid + 1;
  }
  return lo;
}

const PATH_ARITY = { M: 2, L: 2, T: 2, H: 1, V: 1, Q: 4, S: 4, C: 6, A: 7, Z: 0 };
const PATH_X_SLOTS = { M: [0], L: [0], T: [0], H: [0], V: [], Q: [0, 2], S: [0, 2], C: [0, 2, 4], A: [5], Z: [] };

/** Offset every absolute x coordinate in a path. Relative commands carry
 *  deltas, so they are already correct and are left alone. */
function shiftPathX(d, dx) {
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+(?:[eE]-?\d+)?/g);
  if (!tokens) return d;
  const out = [];
  let cmd = null, i = 0;
  while (i < tokens.length) {
    if (/[A-Za-z]/.test(tokens[i])) { cmd = tokens[i]; out.push(cmd); i++; continue; }
    if (!cmd) { out.push(tokens[i++]); continue; }
    const C = cmd.toUpperCase();
    const n = PATH_ARITY[C];
    if (!n) { out.push(tokens[i++]); continue; }
    const nums = [];
    while (nums.length < n && i < tokens.length && !/[A-Za-z]/.test(tokens[i])) nums.push(parseFloat(tokens[i++]));
    if (cmd === C) for (const slot of PATH_X_SLOTS[C]) if (slot < nums.length) nums[slot] += dx;
    out.push(nums.map(fmt).join(','));
  }
  return out.join(' ');
}

/** SVG <title> is the only tooltip mechanism that needs no CSS and no script. */
function addTitle(node, text) {
  if (!text) return;
  const t = `<title>${esc(text)}</title>`;
  if (node.inner === null) {
    node.openTag = node.openTag.replace(/\s*\/>$/, '>');
    node.inner = t;
  } else {
    node.inner = t + node.inner;
  }
}

function transform(svgText, opt) {
  const candidates = [svgText.indexOf('<?xml'), svgText.indexOf('<svg')].filter((i) => i >= 0);
  if (!candidates.length) throw new Error('no <svg> element in input');
  const startIdx = Math.min(...candidates);
  if (startIdx > 0) warn(`skipped ${startIdx} bytes of non-XML before <svg>`);
  const doc = svgText.slice(startIdx);

  const svgOpenStart = doc.indexOf('<svg');
  const svgOpenEnd = findTagEnd(doc, svgOpenStart);
  const prolog = doc.slice(0, svgOpenStart);
  const svgOpenTag = doc.slice(svgOpenStart, svgOpenEnd + 1);
  const svgCloseIdx = doc.lastIndexOf('</svg>');
  const inner = doc.slice(svgOpenEnd + 1, svgCloseIdx);
  const epilogue = doc.slice(svgCloseIdx);

  const svgNode = { type: 'el', name: 'svg', attrs: parseAttrs(svgOpenTag), openTag: svgOpenTag, inner: '' };
  const nodes = parseNodes(inner);
  const css = parseStylesheet(doc);
  const FONT = {
    label: fontOf(css, 'task-label', 12),
    assignee: fontOf(css, 'assignee', 10),
    id: fontOf(css, 'task-id', 11),
    bar: fontOf(css, 'bar-text', 10),
  };
  const els = nodes.filter((n) => n.type === 'el');

  const bars = els.filter((n) => n.name === 'rect' && classLike(n, 'task-bar'));
  if (!bars.length) throw new Error('no task bars found - is this ganttdown output?');

  const barTexts = els.filter((n) => n.name === 'text' && hasClass(n, 'bar-text'));
  const assignees = els.filter((n) => n.name === 'text' && hasClass(n, 'assignee'));
  const taskLabels = els.filter((n) => n.name === 'text' && hasClass(n, 'task-label'));
  const gridLines = els.filter((n) => n.name === 'line'
    && (hasClass(n, 'grid-line') || hasClass(n, 'grid-line-month')));
  const timelineLabels = els.filter((n) => n.name === 'text' && hasClass(n, 'timeline-label'));
  const rowSeps = els.filter((n) => n.name === 'line' && Math.abs(num(n.attrs['stroke-width']) - 0.5) < 0.001);
  const sectionTexts = els.filter((n) => n.name === 'text' && hasClass(n, 'section'));
  const sectionLines = els.filter((n) => n.name === 'line' && hasClass(n, 'section-line'));
  const depGroup = els.find((n) => n.name === 'g' && classLike(n, 'dependencies'));
  const titleText = els.find((n) => n.name === 'text' && hasClass(n, 'title'));
  const bgRect = els.find((n) => n.name === 'rect' && String(n.attrs.width).includes('%'));

  const topBarY = Math.min(...bars.map((b) => num(b.attrs.y)));
  const headerRect = els.find((n) => n.name === 'rect' && n !== bgRect && !n.attrs.class
    && isFinite(num(n.attrs.y)) && isFinite(num(n.attrs.height))
    && num(n.attrs.y) + num(n.attrs.height) <= topBarY + 1);

  const svgW0 = num(svgNode.attrs.width) || 1040;
  const svgH = num(svgNode.attrs.height) || 1440;

  // -- geometry ------------------------------------------------------------
  const barLeft = Math.min(...bars.map((b) => num(b.attrs.x)));
  const barRight = Math.max(...bars.map((b) => num(b.attrs.x) + num(b.attrs.width)));

  const chartX0 = headerRect ? num(headerRect.attrs.x)
    : (gridLines.length ? Math.min(...gridLines.map((l) => num(l.attrs.x1))) : barLeft);
  const chartRight0 = Math.max(headerRect ? chartX0 + num(headerRect.attrs.width) : barRight, barRight);

  const yTop = headerRect ? num(headerRect.attrs.y) + num(headerRect.attrs.height)
    : (gridLines.length ? num(gridLines[0].attrs.y1) : topBarY - 8);
  const yBottom = Math.max(
    ...gridLines.map((l) => num(l.attrs.y2)),
    ...rowSeps.map((l) => num(l.attrs.y1)),
    ...bars.map((b) => num(b.attrs.y) + num(b.attrs.height)),
  );

  // Row pitch: newer ganttdown builds dropped the 0.5px row separators, so
  // derive it from bar spacing and keep separators only as a fallback. Gaps
  // that straddle a section heading are larger, so take the mode, not the
  // median.
  const modeGap = (values) => {
    const counts = new Map();
    for (let i = 1; i < values.length; i++) {
      const g = Math.round(values[i] - values[i - 1]);
      if (g > 1) counts.set(g, (counts.get(g) || 0) + 1);
    }
    let best = null;
    for (const [g, c] of counts) {
      if (!best || c > best.c || (c === best.c && g < best.g)) best = { g, c };
    }
    return best ? best.g : null;
  };
  const barYs = [...new Set(bars.map((b) => num(b.attrs.y)))].sort((a, b) => a - b);
  const sepY = [...new Set(rowSeps.map((l) => num(l.attrs.y1)))].sort((a, b) => a - b);
  const rowPitch = modeGap(barYs) || modeGap(sepY) || 40;

  const idTexts = els.filter((n) => n.name === 'text' && hasClass(n, 'task-id'));
  const wrapped = new Map();
  let wrapInfo = null;

  // -- restore text clipped by ganttdown ------------------------------------
  // v0.1.0 cuts the description at 27 bytes and the assignee list at 22 before
  // it ever writes the SVG, so the full text is not recoverable from the file.
  // Note it slices by BYTE, which also mangles the last character of a
  // non-ASCII title. The source markdown is the only way back.
  const mdTasks = new Map();
  if (opt.md) {
    let src = '';
    try {
      src = fs.readFileSync(opt.md, 'utf8');
    } catch (e) {
      warn(`--md: cannot read ${opt.md}: ${e.message}`);
    }
    const ASSIGNEE_FIELD = /^(?:by|assignee|assignees|owner|owners|who|responsible)\s*:\s*(.+)$/i;
    for (const line of src.split(/\r?\n/)) {
      const m = /^\s*[-*+]\s*\[[^\]]*\]\s*(\d+)\s*\.\s*(.+)$/.exec(line);
      if (!m) continue;
      const fields = m[2].split('|').map((f) => f.trim());
      let who = null;
      let start = null;
      for (const f of fields.slice(1)) {
        if (!who && /^@\S/.test(f)) who = f;
        else if (!who) {
          const am = ASSIGNEE_FIELD.exec(f);
          if (am) {
            who = am[1].split(/\s*(?:,|\/|&|\sand\s)\s*/)
              .filter(Boolean).map((x) => `@${x.replace(/^@/, '')}`).join(', ');
          }
        }
        if (!start) {
          const dm = /(\d{4})-(\d{2})-(\d{2})/.exec(f);
          if (dm) start = utc(+dm[1], +dm[2] - 1, +dm[3]);
        }
      }
      mdTasks.set(m[1], { desc: fields[0], who, start });
    }

    let restored = 0;
    for (const idText of idTexts) {
      const entry = mdTasks.get(visibleText(idText).replace(/\.$/, ''));
      if (!entry) continue;
      const y = num(idText.attrs.y);
      const label = taskLabels.find((t) => Math.abs(num(t.attrs.y) - y) < 1);
      if (label && entry.desc && visibleText(label) !== entry.desc) {
        label.inner = esc(entry.desc);
        restored++;
      }
      const asg = assignees.find((t) => {
        const d = num(t.attrs.y) - y;
        return d > 0 && d < rowPitch / 2;
      });
      if (asg && entry.who && visibleText(asg) !== entry.who) {
        asg.inner = esc(entry.who);
        restored++;
      }
    }
    if (mdTasks.size) warn(`--md: ${mdTasks.size} tasks parsed, ${restored} clipped string(s) restored`);
    else if (src) warn('--md: no task lines matched - expected "- [ ] 123. description | ..."');
  }

  // -- left column fit -----------------------------------------------------
  // Two separate problems: a task id wider than the 30px id column runs under
  // the title, and a long title runs into the chart. Both are fixed by moving
  // things right rather than by clipping text.
  let chartX = chartX0;
  let chartRight = chartRight0;
  let svgW = svgW0;

  if (Number.isFinite(opt.textFudge) && opt.textFudge > 0) TEXT_FUDGE = opt.textFudge;

  if (opt.widenLabels && taskLabels.length) {
    const idX = idTexts.length ? Math.min(...idTexts.map((t) => num(t.attrs.x))) : 15;
    const labelX = Math.min(...taskLabels.map((t) => num(t.attrs.x)));
    const maxIdW = idTexts.length
      ? Math.max(...idTexts.map((t) => widthOf(visibleText(t), FONT.id)))
      : 0;

    // 1. push the title column clear of the widest id
    const labelShift = Math.max(0, Math.round(idX + maxIdW + 6 - labelX));
    if (labelShift > 0) {
      for (const t of [...taskLabels, ...assignees]) setAttr(t, 'x', fmt(num(t.attrs.x) + labelShift));
      warn(`ids need ${fmt(maxIdW)}px: title column moved right by ${fmt(labelShift)}px`);
    }

    // 2. optionally wrap titles instead of letting the canvas grow sideways.
    //    Row height is fixed, so the number of lines is capped by how much
    //    vertical room is left once the assignee line is accounted for.
    if (opt.wrapLabels) {
      const lineH = FONT.label.size * 1.05;
      const asgH = assignees.length ? FONT.assignee.size * 1.1 : 0;
      const capLines = Math.max(1, Math.floor((rowPitch - 2 - asgH) / lineH));
      const maxLines = Math.min(opt.wrapLabels, capLines);
      if (maxLines < opt.wrapLabels) {
        warn(`--wrap-labels: only ${maxLines} line(s) fit in a ${fmt(rowPitch)}px row`);
      }
      const x0 = Math.min(...taskLabels.map((t) => num(t.attrs.x)));
      const avail = Math.max(
        chartX0 - 8 - x0,
        ...taskLabels.map((t) => minWidthFor(visibleText(t), FONT.label, maxLines)),
      );
      for (const t of taskLabels) {
        const text = visibleText(t);
        const lines = wrapText(text, FONT.label, avail);
        if (lines.length <= 1) continue;
        wrapped.set(t, lines.slice(0, maxLines));
      }
      if (wrapped.size) {
        wrapInfo = { lineH, asgH, maxLines, avail: avail + x0 + 14 };
        warn(`--wrap-labels: ${wrapped.size} title(s) wrapped, up to ${maxLines} lines`);
      }
    }

    // 3. widen the canvas so the longest title clears the chart
    let needed;
    if (Number.isFinite(opt.labelWidth)) {
      needed = opt.labelWidth;
    } else {
      const lineRight = (t) => {
        const lines = wrapped.get(t);
        return num(t.attrs.x) + Math.max(...(lines || [visibleText(t)]).map((l) => widthOf(l, FONT.label)));
      };
      const rights = [
        ...taskLabels.map(lineRight),
        ...assignees.map((t) => num(t.attrs.x) + widthOf(visibleText(t), FONT.assignee)),
      ];
      needed = (rights.length ? Math.max(...rights) : 0) + 14;
    }
    const delta = Math.round(Math.max(0, needed - chartX0));

    if (delta > 0) {
      for (const n of els) {
        if (n.name === 'path') continue;
        for (const key of ['x', 'x1', 'x2', 'cx']) {
          const v = num(n.attrs[key]);
          if (isFinite(v) && v >= chartX0 - 0.5) setAttr(n, key, fmt(v + delta));
        }
      }
      if (depGroup) {
        const shifted = parseNodes(depGroup.inner || '');
        for (const n of shifted) {
          if (n.type === 'el' && n.name === 'path' && n.attrs.d) setAttr(n, 'd', shiftPathX(n.attrs.d, delta));
        }
        depGroup.inner = shifted.map(serialize).join('');
      }
      chartX += delta;
      chartRight += delta;
      svgW += delta;
      warn(`titles need ${fmt(needed)}px: canvas widened by ${delta}px to ${fmt(svgW)}`);
    }
  }

  // -- calendar ------------------------------------------------------------
  let dayWidth = opt.dayWidth;
  let originDate = null;

  const ticks = [];
  for (const t of timelineLabels) {
    const parsed = parseLabelDate(stripTags(t.inner || ''));
    if (parsed) ticks.push({ x: num(t.attrs.x), parts: parsed });
  }
  ticks.sort((a, b) => a.x - b.x);

  if (ticks.length >= 2) {
    const times = assignYears(ticks.map((t) => t.parts), opt.year);
    const span = diffDays(times[times.length - 1], times[0]);
    if (span > 0) {
      const measured = (ticks[ticks.length - 1].x - ticks[0].x) / span;
      if (!dayWidth) dayWidth = measured;
      else if (Math.abs(measured - dayWidth) > 0.5) warn(`day width measured ${fmt(measured)}, using ${dayWidth}`);
      originDate = addDays(times[0], -Math.round((ticks[0].x - chartX) / dayWidth));
    }
  }
  if (!dayWidth && gridLines.length >= 2) {
    const xs = [...new Set(gridLines.map((l) => num(l.attrs.x1)))].sort((a, b) => a - b);
    dayWidth = (xs[1] - xs[0]) / 7;
    warn(`day width inferred from the weekly grid: ${fmt(dayWidth)}`);
  }
  // the markdown carries real dates, so prefer them over inferring a year
  if (mdTasks.size && isFinite(dayWidth) && dayWidth > 0) {
    for (const idText of idTexts) {
      const entry = mdTasks.get(visibleText(idText).replace(/\.$/, ''));
      if (!entry || !entry.start) continue;
      const y = num(idText.attrs.y);
      const bar = bars.find((b) => Math.abs(num(b.attrs.y) + num(b.attrs.height) / 2 + 4 - y) < 6);
      if (!bar) continue;
      const exact = addDays(entry.start, -Math.round((num(bar.attrs.x) - chartX) / dayWidth));
      if (originDate === null || exact !== originDate) {
        warn(`--md: calendar pinned to ${new Date(exact).toISOString().slice(0, 10)}`
          + `${originDate === null ? '' : ` (inferred ${new Date(originDate).toISOString().slice(0, 10)})`}`);
      }
      originDate = exact;
      break;
    }
  }
  if (opt.origin) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(opt.origin);
    if (m) originDate = utc(+m[1], +m[2] - 1, +m[3]);
    else warn(`bad --origin=${opt.origin}, expected YYYY-MM-DD`);
  }

  const haveDates = originDate !== null && isFinite(dayWidth) && dayWidth > 0;
  if (!haveDates) warn('no calendar could be derived - skipping weekends, day numbers and month rules');

  const nDays = haveDates ? Math.max(1, Math.round((chartRight - chartX) / dayWidth)) : 0;
  const xOfDay = (i) => chartX + i * dayWidth;
  const dateOfDay = (i) => addDays(originDate, i);
  const isWeekend = (t) => WEEKEND_DAYS.includes(dow(t));

  const drawDayRow = haveDates && opt.dayNumbers && dayWidth >= 13;
  if (haveDates && opt.dayNumbers && !drawDayRow) warn(`day width ${fmt(dayWidth)}px too small for day numbers`);
  const drawDayGrid = haveDates && opt.dayGrid && dayWidth >= 6;
  if (haveDates && opt.dayGrid && !drawDayGrid) warn(`day width ${fmt(dayWidth)}px too small for a daily grid`);
  const shift = drawDayRow ? DAY_ROW_H : 0;

  // -- section ranges ------------------------------------------------------
  // Computed even when section colouring is off, because dependency tinting
  // and the badge labels both need to know which section a bar belongs to.
  const sectionRanges = [];
  {
    const secs = sectionTexts
      .map((t) => ({ node: t, name: stripTags(t.inner || ''), y: num(t.attrs.y) }))
      .filter((s) => s.name && isFinite(s.y))
      .sort((a, b) => a.y - b.y);
    const palette = assignSectionColors(secs.map((s) => s.name));
    const sepAll = [...new Set(rowSeps.map((l) => num(l.attrs.y1)))].sort((a, b) => a - b);
    const starts = secs.map((s) => {
      const rule = sectionLines
        .filter((l) => num(l.attrs.y1) >= s.y)
        .sort((a, b) => num(a.attrs.y1) - num(b.attrs.y1))[0];
      return rule ? num(rule.attrs.y1) : s.y + 15;
    });
    secs.forEach((s, i) => {
      const start = starts[i];
      const limit = i + 1 < starts.length ? starts[i + 1] : Infinity;
      const inside = sepAll.filter((y) => y > start && y < limit);
      let end;
      if (inside.length) {
        end = Math.max(...inside);
      } else {
        const secBars = bars.filter((b) => num(b.attrs.y) > start && num(b.attrs.y) < limit);
        end = secBars.length
          ? Math.max(...secBars.map((b) => num(b.attrs.y) + num(b.attrs.height)))
            + Math.max(0, (rowPitch - num(secBars[0].attrs.height)) / 2)
          : Math.min(limit, yBottom);
      }
      sectionRanges.push({
        name: s.name,
        node: s.node,
        color: palette.get(s.name),
        start,
        end: Math.min(end, yBottom),
        rule: sectionLines.find((l) => Math.abs(num(l.attrs.y1) - start) < 0.5),
      });
    });
  }
  const sectionAt = (y) => sectionRanges.find((s) => y >= s.start && y <= s.end);

  // -- section colours -----------------------------------------------------
  // Drawn under everything else, so weekend shading and the grid still read.
  const bands = [];
  const sectionColors = new Map();
  if (opt.sectionColors || opt.depColors) {
    const mode = opt.sectionColors;
    if (!sectionRanges.length) warn('no section headings found - section colours skipped');

    for (const sec of sectionRanges) {
      // the heading and its rule always carry the colour: without that key the
      // tinted bands and the tinted links would have nothing to refer back to
      if (sec.rule) setAttr(sec.rule, 'style', `stroke:${sec.color}`);
      setAttr(sec.node, 'style', `fill:${shade(sec.color, 0.2)}`);
      if (opt.sectionColors) sectionColors.set(sec.name, sec.color);

      if (mode === 'bands' || mode === 'both') {
        bands.push(`<rect x="0" y="${fmt(sec.start)}" width="${fmt(svgW)}" height="${fmt(sec.end - sec.start)}" fill="${tint(sec.color, 0.9)}"/>`);
      }
      if (mode === 'bars' || mode === 'both') {
        for (const bar of bars) {
          const by = num(bar.attrs.y);
          if (by < sec.start || by > sec.end) continue;
          if (!classLike(bar, 'task-bar-pending') && !opt.sectionColorsForce) continue;
          setAttr(bar, 'style', `fill:${sec.color}`);
        }
      }
    }
  }

  // -- header --------------------------------------------------------------
  const header = [];
  if (haveDates) {
    if (drawDayRow && opt.weekends) {
      for (let i = 0; i < nDays; i++) {
        if (!isWeekend(dateOfDay(i))) continue;
        header.push(`<rect x="${fmt(xOfDay(i))}" y="${fmt(yTop)}" width="${fmt(dayWidth)}" height="${DAY_ROW_H}" fill="#000000" fill-opacity="0.05"/>`);
      }
    }
    // Two label rows, each placed left to right and skipped on collision:
    // a month/year row and a week-start row. Without this a chart that opens
    // on the last day of a month prints two month labels on top of each other.
    const monthY = yTop - 12;
    const weekY = yTop - 1;
    const place = (row, i, text, cls, y, perChar) => {
      const x = xOfDay(i) + 3;
      if (x < row.right + 6) return;
      row.right = x + text.length * perChar;
      header.push(`<text x="${fmt(x)}" y="${fmt(y)}" class="${cls}">${esc(text)}</text>`);
    };
    const monthRow = { right: -Infinity };
    const weekRow = { right: -Infinity };

    // a month is worth naming only if enough of it is on screen
    const monthDays = new Map();
    for (let i = 0; i < nDays; i++) {
      const key = `${yearOf(dateOfDay(i))}-${monthOf(dateOfDay(i))}`;
      monthDays.set(key, (monthDays.get(key) || 0) + 1);
    }

    for (let i = 0; i < nDays; i++) {
      const t = dateOfDay(i);
      if (dom(t) === 1 || i === 0) {
        const visible = monthDays.get(`${yearOf(t)}-${monthOf(t)}`) || 0;
        if (visible >= 5) place(monthRow, i, `${MONTHS_FULL[monthOf(t)]} ${yearOf(t)}`, 'gd-month', monthY, 5.8);
      }
      if (dow(t) === opt.weekStart || i === 0) {
        place(weekRow, i, `${MONTHS3[monthOf(t)]} ${dom(t)}`, 'gd-week', weekY, 5.6);
      }
    }
    if (drawDayRow) {
      for (let i = 0; i < nDays; i++) {
        const t = dateOfDay(i);
        header.push(`<text x="${fmt(xOfDay(i) + dayWidth / 2)}" y="${fmt(yTop + 13)}" class="gd-daynum${isWeekend(t) ? ' gd-daynum-we' : ''}">${dom(t)}</text>`);
      }
    }
  }

  // -- underlay ------------------------------------------------------------
  const underlay = [];
  if (haveDates) {
    if (opt.weekends) {
      let i = 0;
      while (i < nDays) {
        if (isWeekend(dateOfDay(i))) {
          let j = i;
          while (j + 1 < nDays && isWeekend(dateOfDay(j + 1))) j++;
          underlay.push(`<rect x="${fmt(xOfDay(i))}" y="${fmt(yTop)}" width="${fmt((j - i + 1) * dayWidth)}" height="${fmt(yBottom - yTop)}" fill="#000000" fill-opacity="0.05"/>`);
          i = j + 1;
        } else i++;
      }
    }
    if (drawDayGrid) {
      for (let i = 0; i < nDays; i++) {
        const t = dateOfDay(i);
        const monthStart = dom(t) === 1;
        const weekStart = dow(t) === opt.weekStart;
        const stroke = monthStart ? THEME.monthLine : weekStart ? THEME.weekLine : THEME.dayLine;
        underlay.push(`<line x1="${fmt(xOfDay(i))}" y1="${fmt(yTop)}" x2="${fmt(xOfDay(i))}" y2="${fmt(yBottom)}" stroke="${stroke}" stroke-width="${monthStart ? 1.5 : 1}"/>`);
      }
    }
    underlay.push(`<line x1="${fmt(chartRight)}" y1="${fmt(yTop)}" x2="${fmt(chartRight)}" y2="${fmt(yBottom)}" stroke="${THEME.weekLine}" stroke-width="1"/>`);
  }

  // -- bar duration labels -------------------------------------------------
  const addedLabels = [];
  if (opt.barLabels && isFinite(dayWidth) && dayWidth > 0) {
    for (const bar of bars) {
      const bx = num(bar.attrs.x), bw = num(bar.attrs.width);
      const by = num(bar.attrs.y), bh = num(bar.attrs.height);
      const cy = by + bh / 2;
      const already = barTexts.some((t) => {
        const tx = num(t.attrs.x), ty = num(t.attrs.y);
        return tx >= bx - 2 && tx <= bx + bw + 2 && Math.abs(ty - (cy + 4)) < 8;
      });
      if (already) continue;
      const days = Math.max(1, Math.round(bw / dayWidth));
      let label = `${days}d`;
      if (opt.businessDays && haveDates) {
        const s0 = Math.round((bx - chartX) / dayWidth);
        let wd = 0;
        for (let k = 0; k < days; k++) if (!isWeekend(dateOfDay(s0 + k))) wd++;
        if (wd !== days) label += ` \u00b7 ${wd}wd`;
      }
      if (bw >= widthOf(label, FONT.bar) + 8) {
        addedLabels.push(`<text x="${fmt(bx + bw / 2)}" y="${fmt(cy + 4)}" class="bar-text">${esc(label)}</text>`);
      } else {
        addedLabels.push(`<text x="${fmt(bx + bw + 5)}" y="${fmt(cy + 4)}" class="gd-bar-out">${esc(label)}</text>`);
      }
    }
  }

  // -- assignee conflicts --------------------------------------------------
  const conflictMarks = [];
  if (opt.conflicts && haveDates) {
    const rows = bars.map((bar) => {
      const by = num(bar.attrs.y), bh = num(bar.attrs.height);
      const near = assignees
        .map((a) => ({ a, d: Math.abs(num(a.attrs.y) - (by + bh + 4)) }))
        .filter((o) => o.d < rowPitch / 2)
        .sort((p, q) => p.d - q.d)[0];
      const who = near
        ? stripTags(near.a.inner || '').split(/[,/&]| and /).map((s) => s.trim().replace(/^@/, '')).filter(Boolean)
        : [];
      const s = Math.round((num(bar.attrs.x) - chartX) / dayWidth);
      return { bar, who, s, e: s + Math.round(num(bar.attrs.width) / dayWidth) - 1 };
    });
    const byWho = new Map();
    for (const r of rows) for (const w of r.who) {
      if (!byWho.has(w)) byWho.set(w, []);
      byWho.get(w).push(r);
    }
    const flagged = new Set();
    for (const list of byWho.values()) {
      list.sort((a, b) => a.s - b.s);
      for (let i = 1; i < list.length; i++) {
        if (list[i].s <= list[i - 1].e) { flagged.add(list[i].bar); flagged.add(list[i - 1].bar); }
      }
    }
    for (const bar of flagged) {
      conflictMarks.push(`<rect x="${fmt(num(bar.attrs.x) - 1.5)}" y="${fmt(num(bar.attrs.y) - 1.5)}" width="${fmt(num(bar.attrs.width) + 3)}" height="${fmt(num(bar.attrs.height) + 3)}" rx="5" ry="5" fill="none" stroke="${THEME.conflict}" stroke-width="1.5" stroke-dasharray="4,3"/>`);
    }
    if (flagged.size) warn(`${flagged.size} bars flagged: same assignee, overlapping dates`);
  }

  // -- dependency rerouting ------------------------------------------------
  // Three readability problems, three passes:
  //   1. links that cross many rows are unreadable as lines -> text badges
  //   2. vertical runs from tasks ending the same day land on the same x
  //      and merge into one grey highway -> channel assignment
  //   3. every link is the same grey as the grid -> tint by source section
  let rerouted = 0;
  let badged = 0;
  const depBadges = [];
  const depMarkers = new Map();
  if (opt.rerouteDeps && depGroup) {
    const depNodes = parseNodes(depGroup.inner || '');
    const findBar = (x, y, edge) => bars.find((b) => {
      const bh = num(b.attrs.height);
      const bx = edge === 'right' ? num(b.attrs.x) + num(b.attrs.width) : num(b.attrs.x);
      return Math.abs(bx - x) < 4 && Math.abs(num(b.attrs.y) + bh / 2 - y) < bh / 2 + 10;
    });
    const idOf = (bar) => {
      if (!bar) return null;
      const want = num(bar.attrs.y) + num(bar.attrs.height) / 2 + 4;
      const hit = idTexts
        .map((t) => ({ t, d: Math.abs(num(t.attrs.y) - want) }))
        .filter((o) => o.d < rowPitch / 2)
        .sort((a, b) => a.d - b.d)[0];
      return hit ? visibleText(hit.t).replace(/\.$/, '') : null;
    };

    const links = [];
    for (const n of depNodes) {
      if (n.type !== 'el' || n.name !== 'path' || !n.attrs.d) continue;
      const ends = pathEndpoints(n.attrs.d);
      if (!ends) continue;
      const target = findBar(ends.end.x, ends.end.y, 'left');
      const source = findBar(ends.start.x, ends.start.y, 'right');
      const tx = target ? num(target.attrs.x) : ends.end.x;
      const ty = target ? num(target.attrs.y) + num(target.attrs.height) / 2 : ends.end.y;
      const sec = source ? sectionAt(num(source.attrs.y)) : null;
      links.push({
        node: n,
        start: ends.start,
        source,
        target,
        tx,
        ty,
        color: opt.depColors && sec ? sec.color : THEME.depStroke,
        rows: Math.abs(ty - ends.start.y) / rowPitch,
      });
    }

    // 1. long-range links become badges on the target
    const byTarget = new Map();
    for (const link of links) {
      link.badge = opt.depMaxSpan > 0 && link.rows > opt.depMaxSpan && link.target;
      if (!link.badge) continue;
      const key = `${fmt(link.tx)}:${fmt(link.ty)}`;
      if (!byTarget.has(key)) byTarget.set(key, { tx: link.tx, ty: link.ty, items: [] });
      byTarget.get(key).items.push({ id: idOf(link.source), color: link.color });
      link.node.drop = true;
      badged++;
    }
    for (const group of byTarget.values()) {
      const seen = new Set();
      const items = group.items.filter((i) => i.id && !seen.has(i.id) && seen.add(i.id));
      if (!items.length) continue;
      const ids = items.map((i) => i.id);
      const w = estimateTextWidth(`\u2190${ids.join(',')}`, 9, 600);
      // left of the bar when there is room, otherwise just above it
      // text-anchor="end" combined with <tspan> children is rendered
      // inconsistently across engines, so place the left edge explicitly and
      // leave the anchor at its default.
      const fits = group.tx - 5 - w > chartX + 2;
      const attrs = fits
        ? `x="${fmt(group.tx - 5 - w)}" y="${fmt(group.ty + 3)}"`
        : `x="${fmt(group.tx + 2)}" y="${fmt(group.ty - 10)}"`;
      const title = opt.tooltips ? `<title>depends on ${esc(ids.map((i) => `#${i}`).join(', '))}</title>` : '';
      // one tspan per id: several long links can arrive from different sections
      const body = items
        .map((i, k) => `${k ? `<tspan style="fill:${THEME.depStroke}">,</tspan>` : ''}<tspan style="fill:${i.color}">${esc(i.id)}</tspan>`)
        .join('');
      depBadges.push(`<text ${attrs} class="gd-dep-badge">${title}<tspan style="fill:${THEME.depStroke}">\u2190</tspan>${body}</text>`);
    }

    // 2. channel assignment for the remaining vertical runs
    const placed = [];
    const free = (x, y0, y1) => !placed.some((p) => Math.abs(p.x - x) < 6 && p.y1 > y0 && p.y0 < y1);
    const drawn = links.filter((l) => !l.badge);
    drawn.sort((a, b) => Math.abs(b.ty - b.start.y) - Math.abs(a.ty - a.start.y));

    for (const link of drawn) {
      const base = link.start.x + 12;
      const y0 = Math.min(link.start.y, link.ty);
      const y1 = Math.max(link.start.y, link.ty);
      let ax = base;
      if (opt.depLanes) {
        for (let k = 0; k < 8; k++) {
          const candidate = base + k * 7;
          if (free(candidate, y0, y1)) { ax = candidate; break; }
          ax = candidate;
        }
      }
      placed.push({ x: ax, y0, y1 });
      link.ax = ax;
    }

    // 3. emit
    for (const link of drawn) {
      const { start, tx, ty, ax } = link;
      const bx = tx - 14;
      const pts = bx >= ax + 6
        ? [{ x: start.x, y: start.y }, { x: ax, y: start.y }, { x: ax, y: ty }, { x: tx, y: ty }]
        : (() => {
          const gutter = ty > start.y ? ty - rowPitch / 2 : ty + rowPitch / 2;
          return [
            { x: start.x, y: start.y }, { x: ax, y: start.y }, { x: ax, y: gutter },
            { x: bx, y: gutter }, { x: bx, y: ty }, { x: tx, y: ty },
          ];
        })();
      const d = orthoPath(pts, 5);
      if (!d) continue;
      const markerId = `gd-arrow-${link.color.replace('#', '')}`;
      depMarkers.set(markerId, link.color);
      setAttr(link.node, 'd', d);
      setAttr(link.node, 'stroke', link.color);
      setAttr(link.node, 'marker-end', `url(#${markerId})`);
      rerouted++;
    }

    depGroup.inner = depNodes.filter((n) => !n.drop).map(serialize).join('');
  }

  // -- label truncation ----------------------------------------------------
  if (opt.truncateLabels && !wrapped.size) {
    const colRight = chartX - 8;
    for (const [list, font] of [[taskLabels, FONT.label], [assignees, FONT.assignee]]) {
      for (const t of list) {
        const text = visibleText(t);
        const avail = colRight - num(t.attrs.x);
        if (widthOf(text, font) <= avail) continue;
        let cut = text.length;
        while (cut > 1 && widthOf(`${text.slice(0, cut)}\u2026`, font) > avail) cut--;
        if (cut < 1) continue;
        const short = `${text.slice(0, cut).trimEnd()}\u2026`;
        t.inner = `${opt.tooltips ? `<title>${esc(text)}</title>` : ''}${esc(short)}`;
      }
    }
  }

  // -- tooltips ------------------------------------------------------------
  // <title> is the only hover mechanism that survives a bare .svg file with no
  // CSS and no script. It works when the file is opened directly or inlined;
  // it does NOT work when the SVG is embedded through <img src>.
  if (opt.tooltips) {
    const iso = (t) => new Date(t).toISOString().slice(0, 10);
    for (const bar of bars) {
      const by = num(bar.attrs.y), bh = num(bar.attrs.height);
      const cy = by + bh / 2;
      const pick = (list, want) => list
        .map((t) => ({ t, d: Math.abs(num(t.attrs.y) - want) }))
        .filter((o) => o.d < rowPitch / 2)
        .sort((a, b) => a.d - b.d)[0];
      const id = pick(idTexts, cy + 4);
      const label = pick(taskLabels, cy + 4);
      const who = pick(assignees, cy + bh / 2 + 4);

      const parts = [];
      const idStr = id ? stripTags(id.t.inner || '').replace(/\.$/, '') : '';
      const nameStr = label ? stripTags(label.t.inner || '') : '';
      if (idStr || nameStr) parts.push([idStr && `#${idStr}`, nameStr].filter(Boolean).join(' '));
      if (who) parts.push(stripTags(who.t.inner || ''));
      if (haveDates) {
        const s0 = Math.round((num(bar.attrs.x) - chartX) / dayWidth);
        const days = Math.max(1, Math.round(num(bar.attrs.width) / dayWidth));
        parts.push(`${iso(dateOfDay(s0))} \u2192 ${iso(dateOfDay(s0 + days - 1))} (${days}d)`);
      }
      addTitle(bar, parts.join(' \u00b7 '));
    }
  }

  // -- overflow check ------------------------------------------------------
  // Column widths are estimated, not measured, so say so out loud when the
  // estimate did not hold rather than letting text run under the chart.
  {
    const over = [];
    for (const [list, font] of [[taskLabels, FONT.label], [assignees, FONT.assignee]]) {
      for (const t of list) {
        const lines = wrapped.get(t) || [visibleText(t)];
        const text = lines[0];
        const right = num(t.attrs.x) + Math.max(...lines.map((l) => widthOf(l, font)));
        if (right > chartX - 2) over.push({ text, by: right - chartX });
      }
    }
    if (over.length) {
      const worst = over.sort((a, b) => b.by - a.by)[0];
      warn(`${over.length} label(s) still overflow the column, worst by ${fmt(worst.by)}px `
        + `("${worst.text.slice(0, 40)}") - raise --text-fudge or set --label-width`);
    }
  }

  // -- emit wrapped titles --------------------------------------------------
  // Re-centre the whole text block (title lines + assignee) inside the row so
  // the extra line does not run into the row below.
  if (wrapped.size && wrapInfo) {
    const { lineH, asgH } = wrapInfo;
    for (const [t, lines] of wrapped) {
      const x = num(t.attrs.x);
      const baseline = num(t.attrs.y);
      const center = baseline - 4;                       // ganttdown puts the baseline at centre+4
      const blockH = lines.length * lineH + asgH;
      const top = center - blockH / 2;
      const first = top + FONT.label.size * 0.8;

      const title = opt.tooltips ? `<title>${esc(lines.join(''))}</title>` : '';
      const spans = lines
        .map((l, i) => `<tspan x="${fmt(x)}"${i ? ` dy="${fmt(lineH)}"` : ''}>${esc(l)}</tspan>`)
        .join('');
      setAttr(t, 'y', fmt(first));
      t.inner = `${title}${spans}`;

      if (asgH) {
        const asg = assignees.find((a) => {
          const d = num(a.attrs.y) - baseline;
          return d > 0 && d < rowPitch / 2;
        });
        if (asg) setAttr(asg, 'y', fmt(top + lines.length * lineH + FONT.assignee.size * 0.8));
      }
    }
  }

  // -- assemble ------------------------------------------------------------
  const drop = new Set();
  if (haveDates) for (const t of timelineLabels) drop.add(t);
  if (drawDayGrid && !opt.keepOriginalGrid) for (const l of gridLines) drop.add(l);

  const headerNodes = new Set([bgRect, headerRect, titleText].filter(Boolean));
  const headPart = [];
  const bodyPart = [];
  for (const n of nodes) {
    if (drop.has(n)) continue;
    if (n.type === 'el' && n.name === 'defs') { headPart.push(n); continue; }
    if (headerNodes.has(n)) { headPart.push(n); continue; }
    if (n.type === 'text' && !n.raw.trim()) continue;
    bodyPart.push(n);
  }

  if (opt.cleanup) {
    for (const n of bodyPart) {
      if (n.type === 'el' && n.name === 'line' && num(n.attrs.x2) > svgW) setAttr(n, 'x2', fmt(svgW));
    }
  }

  if (headerRect && shift) setAttr(headerRect, 'height', fmt(num(headerRect.attrs.height) + shift));
  if (opt.alignTitle && titleText) setAttr(titleText, 'x', '10');

  const legendParts = [];
  let legendRows = 0;
  if (opt.legend) {
    legendRows = 1;
    const y = yBottom + 26;
    const used = new Set(bars
      .map((b) => (b.attrs.class || '').split(/\s+/).find((c) => c.startsWith('task-bar-')))
      .filter(Boolean));
    const barsRecoloured = opt.sectionColors === 'bars' || opt.sectionColors === 'both';
    let x = 10;
    for (const [cls, label] of [
      ['task-bar-pending', 'pending'], ['task-bar-in-progress', 'in progress'],
      ['task-bar-completed', 'done'], ['task-bar-overdue', 'overdue'],
    ]) {
      if (!used.has(cls)) continue;
      // these swatches would lie once the bars carry section colours
      if (barsRecoloured && (opt.sectionColorsForce || cls === 'task-bar-pending')) continue;
      legendParts.push(`<rect x="${fmt(x)}" y="${fmt(y - 9)}" width="12" height="12" rx="3" ry="3" class="task-bar ${cls}"/>`);
      legendParts.push(`<text x="${fmt(x + 18)}" y="${fmt(y + 1)}" class="gd-legend">${label}</text>`);
      x += 30 + label.length * 6;
    }
    if (haveDates && opt.weekends) {
      legendParts.push(`<rect x="${fmt(x)}" y="${fmt(y - 9)}" width="12" height="12" fill="${THEME.weekendFill}" stroke="${THEME.weekLine}"/>`);
      legendParts.push(`<text x="${fmt(x + 18)}" y="${fmt(y + 1)}" class="gd-legend">weekend</text>`);
    }
    if (sectionColors.size) {
      let sx = 10, sy = y + 18;
      for (const [name, color] of sectionColors) {
        const w = 30 + name.length * 6;
        if (sx + w > svgW - 10) { sx = 10; sy += 18; legendRows++; }
        legendParts.push(`<rect x="${fmt(sx)}" y="${fmt(sy - 9)}" width="12" height="12" rx="3" ry="3" fill="${color}"/>`);
        legendParts.push(`<text x="${fmt(sx + 18)}" y="${fmt(sy + 1)}" class="gd-legend">${esc(name)}</text>`);
        sx += w;
      }
      legendRows++;
    }
  }

  const legendH = legendParts.length ? LEGEND_H + (legendRows - 1) * 18 : 0;
  setAttr(svgNode, 'height', fmt(svgH + shift + legendH));
  setAttr(svgNode, 'width', fmt(svgW));
  if (svgNode.attrs.viewBox) {
    const vb = svgNode.attrs.viewBox.trim().split(/[\s,]+/).map(Number);
    if (vb.length === 4) setAttr(svgNode, 'viewBox', `${vb[0]} ${vb[1]} ${fmt(svgW)} ${fmt(vb[3] + shift + legendH)}`);
  }

  const extraDefs = `<defs>
    <style type="text/css">
      .gd-week, .gd-month, .gd-daynum, .gd-bar-out, .gd-legend, .gd-dep-badge { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      .gd-daynum { font-size: 9px; fill: ${THEME.dayNum}; text-anchor: middle; }
      .gd-daynum-we { fill: ${THEME.dayNumWeekend}; }
      .gd-week { font-size: 10px; fill: #333333; text-anchor: start; }
      .gd-month { font-size: 10px; font-weight: 600; fill: ${THEME.monthLabel}; text-anchor: start; }
      .gd-bar-out { font-size: 10px; fill: ${THEME.barLabelOutside}; text-anchor: start; }
      .gd-legend { font-size: 10px; fill: #666666; }
      .gd-dep-badge { font-size: 9px; font-weight: 600; }
    </style>
    <marker id="gd-arrow" markerWidth="9" markerHeight="8" refX="9" refY="4" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M0,0 L9,4 L0,8 L2.5,4 Z" fill="${THEME.depStroke}"/>
    </marker>${[...depMarkers].map(([id, color]) => `
    <marker id="${id}" markerWidth="9" markerHeight="8" refX="9" refY="4" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M0,0 L9,4 L0,8 L2.5,4 Z" fill="${color}"/>
    </marker>`).join('')}
  </defs>`;

  const chunks = [];
  chunks.push(headPart.map(serialize).join('\n  '));
  chunks.push(extraDefs);
  if (header.length) chunks.push(header.join('\n  '));
  chunks.push(`<g transform="translate(0,${shift})">`);
  if (bands.length) chunks.push(bands.join('\n  '));
  if (underlay.length) chunks.push(underlay.join('\n  '));
  chunks.push(bodyPart.map(serialize).join('\n  '));
  if (addedLabels.length) chunks.push(addedLabels.join('\n  '));
  if (depBadges.length) chunks.push(depBadges.join('\n  '));
  if (conflictMarks.length) chunks.push(conflictMarks.join('\n  '));
  if (legendParts.length) chunks.push(legendParts.join('\n  '));
  chunks.push('</g>');

  let result = `${prolog}${svgNode.openTag}\n  ${chunks.join('\n  ')}\n${epilogue}`;
  if (opt.cleanup) result = dropUnusedMarkers(result);
  if (opt.inlineStyles) result = inlineStyles(result);

  warn(`bars=${bars.length} deps=${rerouted}${badged ? `+${badged} badged` : ''} labels+=${addedLabels.length} `
    + `dayWidth=${haveDates ? `${fmt(dayWidth)}px` : 'n/a'} `
    + `origin=${haveDates ? new Date(originDate).toISOString().slice(0, 10) : 'n/a'} `
    + `days=${nDays}`);

  return result;
}

function dropUnusedMarkers(svg) {
  const used = new Set();
  const re = /url\(#([^)]+)\)/g;
  let m;
  while ((m = re.exec(svg))) used.add(m[1]);
  return svg
    .replace(/[ \t]*<marker\s+id="([^"]+)"[\s\S]*?<\/marker>\n?/g, (all, id) => (used.has(id) ? all : ''))
    .replace(/<defs>\s*<\/defs>\n?/g, '');
}

/** Copy CSS class declarations onto the elements as presentation attributes.
 *  The <style> block stays: compliant renderers still win from CSS, and the
 *  attributes are the fallback for renderers that ignore <style> entirely. */
function inlineStyles(svg) {
  const rules = new Map();
  const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/g;
  let sm;
  while ((sm = styleRe.exec(svg))) {
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let rm;
    while ((rm = ruleRe.exec(sm[1]))) {
      const decls = rm[2].split(';').map((d) => d.trim()).filter(Boolean);
      for (const sel of rm[1].split(',').map((s) => s.trim())) {
        if (!/^\.[-\w]+$/.test(sel)) continue;
        const cls = sel.slice(1);
        if (!rules.has(cls)) rules.set(cls, []);
        rules.get(cls).push(...decls);
      }
    }
  }
  if (!rules.size) return svg;

  return svg.replace(/<(rect|text|line|path|circle|g|polyline)\b([^>]*)>/g, (all, tag, attrsStr) => {
    const clsM = /\sclass\s*=\s*"([^"]*)"/.exec(attrsStr);
    if (!clsM) return all;
    const merged = new Map();
    for (const c of clsM[1].split(/\s+/)) {
      for (const d of rules.get(c) || []) {
        const i = d.indexOf(':');
        if (i > 0) merged.set(d.slice(0, i).trim(), d.slice(i + 1).trim());
      }
    }
    if (!merged.size) return all;
    let add = '';
    for (const [k, v] of merged) {
      if (new RegExp(`\\s${k.replace(/-/g, '\\-')}\\s*=`).test(attrsStr)) continue;
      add += ` ${k}="${v.replace(/"/g, "'")}"`;
    }
    if (!add) return all;
    return all.replace(/\s*(\/?)>$/, `${add}$1>`);
  });
}

// ---------------------------------------------------------------------------

function main() {
  const opt = parseArgs(process.argv.slice(2));
  const read = () => new Promise((resolve, reject) => {
    if (opt.input) { fs.readFile(opt.input, 'utf8', (e, d) => (e ? reject(e) : resolve(d))); return; }
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { buf += c; });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', reject);
  });

  read()
    .then((text) => {
      const out = transform(text, opt);
      if (opt.output) fs.writeFileSync(opt.output, out);
      else process.stdout.write(out);
    })
    .catch((e) => { warn(e.message); process.exit(1); });
}

main();
