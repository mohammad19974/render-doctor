// A presentation of compare.mjs's decision, never a second implementation of the gate.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { enableReport } from './report-controls.mjs';
import { componentInsights, findingReference } from './report-insights.mjs';

const primary = new Map([
  ['interactionSelfMs', 'React render time'], ['interactionRenders', 'Interaction renders'],
  ['inpMs', 'INP'], ['interactionLoafMs', 'Long-frame blocking'],
]);
const labels = new Map([...primary,
  ['reactSelfMs', 'Total React time'], ['renders', 'Total renders'], ['avoidableRenders', 'Avoidable renders'],
  ['commits', 'Commits'], ['cascadeCommits', 'Cascading commits'], ['interactionMounts', 'Interaction mounts'],
  ['loafBlockingMs', 'Total frame blocking'], ['scriptMs', 'Script time'], ['longTaskMs', 'Long tasks'],
  ['layoutMs', 'Layout'], ['taskMs', 'Tasks'], ['heapMB', 'JS heap'],
]);
const evidenceLabels = new Map([
  ['render-count', 'Render count'], ['react-render-time', 'React render time'],
  ['browser-timings', 'Browser timings only (--trust-timings)'],
]);

// Only display selected fields. Diagnostics can themselves quote local paths or URLs.
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (s) => s.replace(/[&<>"']/g, (c) => entities[c]);
// Slashes between calls (memo()/lazy()) are prose, not absolute paths. Leave enclosing
// punctuation and code delimiters outside the match. Never interpret arbitrary Markdown.
// Permit balanced route groups like /(account)/[id]/ and spaces inside directory names.
const pathPattern = /(?<![\w<])(?:(?:https?|file):\/\/|[a-z]:[\\/]|\\\\|(?<!\))\/(?=[\w.~%(-]))(?:[^\s<>"'`()\[\]]|\([^()\s]*\)|\[[^\]\s]*\]| (?=[^\s<>"'`]+[\\/]))+/gi;
const text = (s) => typeof s !== 'string' ? '—' : escape(s.replace(pathPattern, '[path]').replaceAll('[[path]]', '[path]'));
const codeText = (s) => text(s).replace(/`([^`\r\n]+)`/g, '<code>$1</code>');
function location(s) {
  if (typeof s !== 'string') return '—';
  if (win32.isAbsolute(s.trim())) return '[local file]';
  // The symbolicator can append a duplicate absolute URL in brackets.
  return text(s.replace(/\s+\[(?:https?|file):\/\/.*\]$/i, ''));
}
function observation({ kind, message }) {
  // A URL difference is a pair of site-relative routes, not local filenames.
  const routes = kind === 'url' && /^URL: (\/\S*) → (\/\S*)$/.exec(message);
  if (!routes) return text(message);
  return routes.slice(1).map((route) => escape(route.replace(/[?#].*$/, '…'))).join(' → ');
}
const rounded = (n) => Number.isFinite(n) ? Number(n.toFixed(4)) : NaN;
const num = (n, unit = '') => Number.isFinite(n) ? `${rounded(n)}${unit}` : '—';
const signed = (n, unit) => (rounded(n) > 0 ? '+' : '') + num(n, unit);
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;
const unitFor = (key) => key?.endsWith('Ms') ? ' ms' : key === 'heapMB' ? ' MB' : '';
const tone = (s) => ['better', 'improved'].includes(s) ? 'good'
  : ['worse', 'regressed', 'invalid', 'behavior-changed', 'changed'].includes(s) ? 'bad'
    : ['uncertain', 'inconclusive'].includes(s) ? 'caution' : 'neutral';

function behaviorSummary(b) {
  const status = b.status ?? 'skipped';
  const notes = [];
  if (Number.isFinite(b.checkedSteps) && Number.isFinite(b.steps)) notes.push(`${num(b.checkedSteps)} of ${num(b.steps)} steps checked`);
  if (b.allowed && status === 'changed') notes.push('Changes allowed by --allow-behavior-change');
  else if (status === 'changed') notes.push('Changes not allowed');
  if (b.ignored?.length) notes.push(`${plural(b.ignored.length, 'variable group')} excluded`);
  if (b.maskedSteps?.length) notes.push(`Text masked in ${plural(b.maskedSteps.length, 'step')}`);
  const group = (title, items) => !items?.length ? '' : `<details open><summary>${title} (${items.length})</summary>
    <ul>${items.map((d) => `<li><strong>${text(d.step)}</strong> · ${text(d.kind)}: ${observation(d)}</li>`).join('')}</ul></details>`;
  return `<section class="behavior ${tone(status)}"><div class="line"><h2>Visible behavior <span class="pill">${text(status)}</span></h2>
    ${notes.length ? `<p>${notes.join(' · ')}</p>` : ''}</div>
    ${status === 'skipped' ? `<p>${b.reason ? text(b.reason) + '. ' : ''}Verify the UI manually.</p>` : ''}
    ${group('Differences', b.differences)}${group('Uncertain observations', b.uncertain)}</section>`;
}

function scoreSummary({ before, after, change }) {
  if (!Number.isFinite(after?.score)) return '';
  const note = change?.status === 'noise' ? 'Within run-to-run noise'
    : change ? `${signed(change.diff, Math.abs(change.diff) === 1 ? ' point' : ' points')} · ${text(change.status)}` : '';
  const score = Math.min(100, Math.max(0, after.score));
  return `<div class="score" title="Share of judged renders that were needed. The score does not determine the verdict.">
    <svg aria-hidden="true" viewBox="0 0 42 42"><circle cx="21" cy="21" r="17"/><circle class="${score >= 75 ? 'good' : score < 50 ? 'bad' : 'caution'}" cx="21" cy="21" r="17" pathLength="100" stroke-dasharray="${score} 100"/></svg>
    <div>Render score<strong>${before ? `${num(before.score)} → ` : ''}${score}</strong><small>${note || 'Out of 100'}</small></div></div>`;
}

function table(caption, headings, rows) {
  return `<div class="scroll" tabindex="0" role="region" aria-label="${caption}"><table>
    <caption>${caption}</caption><thead><tr>${headings.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.join('')}</tbody></table></div>`;
}

function metricRow(r) {
  const unit = unitFor(r.metric);
  // compare.mjs uses 100 as a gate sentinel for a new nonzero value, not a percentage.
  const change = r.before === 0 && Number.isFinite(r.after)
    ? r.after === 0 ? '0' : `${signed(r.after, unit)} (from zero)`
    : signed(r.deltaPct, '%');
  const label = text(labels.get(r.metric) ?? r.metric);
  const evidence = `<details><summary>${label}</summary><small>${text(r.metric)}<br>
    Shift ${signed(r.shift, unit)} · p = ${num(r.p)} · Cliff’s δ = ${num(r.cliffsDelta)}</small></details>`;
  return `<tr><th scope="row">${Number.isFinite(r.p) || Number.isFinite(r.shift) ? evidence : label}</th>
    <td>${num(r.before, unit)}</td><td>${num(r.after, unit)}</td><td>${change}</td>
    <td><span class="${tone(r.needed ? '' : r.status)}">${r.needed ? 'more, all needed' : text(r.status)}</span></td></tr>`;
}

function metricsSummary(verdict) {
  const { metrics, behavior, machineDrift, sameCodeCheck, alpha } = verdict;
  const checks = [
    sameCodeCheck && `Served code: ${text(sameCodeCheck)}`,
    Number.isFinite(machineDrift?.pct) && `Machine drift: ${signed(machineDrift.pct, '%')}`,
    Number.isFinite(behavior?.samples?.before) && Number.isFinite(behavior?.samples?.after) &&
      `Behavior snapshots: ${num(behavior.samples.before)} before, ${num(behavior.samples.after)} after`,
    Number.isFinite(alpha) && `Significance threshold: α = ${num(alpha)}`,
  ].filter(Boolean);
  const show = (title, rows) => table(title, ['Metric', 'Before', 'After', 'Change', 'Result'], rows.map(metricRow));
  const main = metrics.filter((r) => primary.has(r.metric)), rest = metrics.filter((r) => !primary.has(r.metric));
  return `<section>${checks.length ? `<div class="checks"><h2>Confidence checks</h2><p>${checks.join(' · ')}</p></div>` : ''}
    ${main.length ? show('Interaction metrics', main) : ''}
    ${rest.length ? `<details><summary>Additional metrics (${rest.length})</summary>${show('Other measurements', rest)}</details>` : ''}
    <p>Medians per run. A question mark means the change was not significant. Expand a metric for its estimated shift (after − before), two-sided Mann–Whitney p-value and Cliff’s delta.</p></section>`;
}

// A shared scale across the rows of one metric. Never compare bar lengths across units.
const bar = (value, max, cls = '') => Number.isFinite(value)
  ? `<i aria-hidden="true" class="bar ${cls}${value > 0 ? ' positive' : ''}" style="--width:${max > 0 ? rounded(Math.min(100, Math.max(0, value / max * 100))) : 0}%"></i>` : '';
const pair = (values) => `${num(values?.[0])} → ${num(values?.[1])}`;

function highlights(v, diagnosis) {
  const headline = diagnosis?.headline;
  const values = diagnosis?.step ? {
    interactionRenders: headline?.renders, interactionSelfMs: headline?.selfMs,
    interactionLoafMs: headline?.loafMs, inpMs: headline?.inpMs,
  } : headline;
  const cards = [...primary].map(([key, name]) => {
    const metric = v?.metrics?.find((m) => m.metric === key);
    const current = v ? metric?.after : values?.[key];
    if (!Number.isFinite(current)) return '';
    const unit = unitFor(key);
    const delta = metric?.before === 0 ? signed(current, unit) : signed(metric?.deltaPct, '%');
    return `<div>${name}<strong>${num(current, unit)}</strong>
      ${metric ? `<small>from ${num(metric.before, unit)} <b class="${tone(metric.needed ? '' : metric.status)}">${delta}</b></small>` : ''}</div>`;
  }).join('');
  return cards ? `<div class="highlights">${cards}</div>` : '';
}

// Generate unique ids from case positions and fixed control keys, never from page text.
// The tab buttons stay hidden without JavaScript and all the panels remain readable.
function tabPanels(name, panels, prefix, vertical = false) {
  const buttons = panels.map(([label, , key, status], i) => {
    const id = `${prefix}-${key}`;
    return `<button role="tab" id="${id}" data-key="${key}" aria-controls="${id}-pane" aria-selected="${i === 0}" tabindex="${i ? -1 : 0}"${status ? ` data-status="${text(status)}"` : ''}>${label}</button>`;
  });
  const content = panels.map(([, html, key]) => {
    const id = `${prefix}-${key}`;
    return `<div data-pane role="tabpanel" tabindex="0" id="${id}-pane" aria-labelledby="${id}">${html}</div>`;
  });
  return {
    list: `<div class="choices" role="tablist" aria-label="${name}" aria-orientation="${vertical ? 'vertical' : 'horizontal'}">${buttons.join('')}</div>`,
    content: content.join(''),
  };
}

function switcher(name, panels, prefix, key, title = '') {
  const shown = panels.filter(([, content]) => content);
  if (!shown.length) return '';
  if (shown.length === 1) return shown[0][1];
  const { list, content } = tabPanels(name, shown, `${prefix}-${key}`);
  const controls = title ? `<div class="line"><h2>${title}</h2>${list}</div>` : list;
  return `<div data-switch="${key}" class="${key === 'tab' ? 'views' : 'segments'}">${controls}${content}</div>`;
}

function stepChart(steps, prefix) {
  if (!steps?.length) return '';
  const charts = [['renders', 'Renders'], ['selfMs', 'React time'], ['inpMs', 'INP']].map(([key, name]) => {
    const max = Math.max(0, ...steps.flatMap((s) => s[key] || []).filter(Number.isFinite));
    return [name, `<div data-chart><div class="legend"><b>${name}${key === 'renders' ? '' : ' (ms)'}</b>
      <span>Before</span><span>After</span></div>${steps.map((s) => `<div class="plot">
      <span>${text(s.step)}</span><div>${bar(s[key]?.[0], max, 'before')}${bar(s[key]?.[1], max)}</div>
      <b>${pair(s[key])}</b></div>`).join('')}</div>`, key];
  });
  return `<section class="journey">${switcher('Chart metric', charts, prefix, 'metric', 'Journey by step')}
    <p>Median per run. Load is shown separately from interaction totals.</p></section>`;
}

function components(v, rr) {
  const comparison = v?.components?.length;
  const rows = comparison ? v.components : rr?.components;
  if (!rows?.length) return '';
  const list = rows.map((r) => {
    const renders = comparison ? r.renders?.[1] : r.renders, ms = comparison ? r.selfMs?.[1] : r.ms;
    const delta = Number.isFinite(renders) && Number.isFinite(r.renders?.[0]) ? rounded(renders - r.renders[0]) : NaN;
    const change = delta > 0 ? 'bad' : delta < 0 ? 'good' : '';
    return `<tr data-renders="${num(renders)}" data-time="${num(ms)}"${comparison ? ` data-delta="${num(delta)}"` : ''}><th scope="row">${text(r.name)}</th>
      <td>${comparison ? pair(r.renders) : num(r.renders)}</td><td>${comparison ? pair(r.selfMs) : num(r.ms)}</td>
      <td class="${change}">${comparison ? signed(delta) : num(r.avoidable)}</td></tr>`;
  });
  return `<section data-components><h2>${comparison ? 'Component changes' : 'Measured components'}</h2>
    <div class="tools"><label>Find a component<input type="search" placeholder="Filter by name"></label>
    <label>Order by<select><option value="">Report order</option><option value="renders">Most renders</option>
    <option value="time">Most React time</option>${comparison ? '<option value="delta-desc">Largest render increase</option><option value="delta-asc">Largest render decrease</option>' : ''}</select></label><output aria-live="polite"></output></div>
    ${table(comparison ? 'Whole run · Before → after' : 'Renders by component',
      ['Component', 'Renders', 'React time (ms)', comparison ? 'Render Δ' : 'Avoidable'], list)}
    ${comparison ? '<p>Render Δ = after − before. More renders can be necessary; the sign alone is not a performance verdict.</p>' : ''}</section>`;
}

function diagnosisPanel(d, side, prefix) {
  if (!d) return '';
  const rr = d.renderReport, items = d.findings || [];
  const visible = items.slice(0, 60);
  // P1, P2, ... repeat across cases and sides. Use only renderer-generated positions
  // for DOM IDs, and never link ambiguous or truncated findings.
  const targets = new Map();
  for (const [index, { id }] of items.entries()) {
    if (typeof id !== 'string' || !/^P\d+$/.test(id)) continue;
    if (targets.has(id)) targets.set(id, null);
    else if (index < visible.length) targets.set(id, `${prefix}-finding-${index + 1}`);
  }
  const insights = componentInsights(d, { text, num, targets });
  const causes = rr?.causes || [];
  const why = causes.length ? `<section><h2>Why components rendered</h2>
    <p>${num(rr.avoidable)} avoidable out of ${num(rr.renders)} renders per run · ${num(rr.unknown)} not judged</p>
    ${causes.map((c) => `<details class="cause"><summary>${text(c.cause)} · ${num(c.renders)}
      ${bar(c.pct, 100, c.avoidable ? 'waste' : '')}</summary><p>${codeText(c.meaning)}${c.fix ? ` · ${text(c.fix)}` : ''}</p></details>`).join('')}</section>` : '';
  // Evidence prose can contain captured state. Only include actionable fields.
  const cards = visible.map((f, i) => `<details class="finding"${targets.get(f.id) ? ` id="${targets.get(f.id)}"` : ''}${i ? '' : ' open'}>
    <summary><b>${f.id ? `${text(f.id)} · ` : ''}${text(f.fix || '—')}</b> ${text(f.component || f.step || f.kind)} · ${text(f.symptom || f.kind || 'Finding')}
    ${f.impactMs > 0 ? `<small>~${num(f.impactMs)} ms/run</small>` : ''}</summary>
    <p>${text(f.kind || 'Finding')} · ${location(f.location || f.definedAt || 'Source unknown')}${f.confidence ? ` · Confidence: ${text(f.confidence)}` : ''}${f.alsoFixedBy ? ` · ${findingReference('May be resolved by', f.alsoFixedBy, text, targets)}` : ''}</p>
    <div>${codeText(f.action || 'Inspect the measured component.')}</div></details>`).join('');
  return `<div class="diagnosis"><section><h2>${side} findings (${items.length})</h2>
    <p>${d.step ? `Step: ${text(d.step)}` : `Scope: ${text(d.scope || 'journey')}`}. Recommendations in diagnostic priority order. Estimates can overlap.</p>
    ${cards || '<p>No findings reported for this measurement.</p>'}
    ${items.length > visible.length ? `<p>${items.length - visible.length} more in the local diagnosis.</p>` : ''}</section>
    ${insights || why ? `<div>${insights}${why}</div>` : ''}</div>`;
}

function activityPanel(v, before, after) {
  const sides = [v?.stateActivity?.before ?? before?.stateActivity, v?.stateActivity?.after ?? after?.stateActivity]
    .map((rows) => new Map((rows || []).map((r) => [r.step, r])));
  const steps = [...new Set(sides.flatMap((side) => [...side.keys()]))];
  const fields = ['requests', 'gets', 'httpErrors', 'failed', 'pending', 'crossStep'];
  const traffic = steps.filter((step) => sides.some((side) => side.get(step)?.api?.peakRequests));
  const requests = traffic.length ? table(v ? 'Fetch and XHR · Before → after' : 'Fetch and XHR',
    ['Step', 'Requests', 'GET', 'HTTP ≥400', 'Failed', 'Pending', 'Cross-step'],
    traffic.map((step) => {
      const cells = fields.map((key) => {
        const values = sides.map((side) => side.get(step)?.api?.[key]);
        return `<td>${v ? pair(values) : num(values[1])}</td>`;
      });
      return `<tr><th scope="row">${text(step)}</th>${cells.join('')}</tr>`;
    })) + '<p>Mean per run, attributed to the step that started the request. Failed includes cancellations. Pending means unfinished at capture. Cross-step means finished in a later step. Counts can overlap.</p>' : '';
  const readers = sides.map((side, i) => {
    const rows = [...side.values()].filter((r) => r.readerCount);
    if (!rows.length) return '';
    return `<h2>${v ? i ? 'After' : 'Before' : 'State changes'}</h2>` + rows.map((row) =>
      `<details open><summary>${text(row.step)} · ${plural(row.readerCount, 'reader')}</summary><ul>${row.readers.map((r) =>
        `<li><strong>${text(r.component)}</strong> · ${text(r.hook)} (${text(r.kind)}) ×${num(r.changes)}${r.equal ? ` · ${num(r.equal)} equal` : ''}</li>`).join('')}</ul>
        ${row.readerCount > row.readers.length ? `<p>Showing ${row.readers.length} most active readers.</p>` : ''}</details>`).join('');
  });
  if (!requests && !readers.some(Boolean)) return '';
  return `<section>${requests}<p>React hook changes and context-driven renders per run. A reader is not necessarily the writer. Activity in the same step does not prove causation.</p>
    <div class="diagnosis">${readers.filter(Boolean).map((html) => `<div>${html}</div>`).join('')}</div></section>`;
}

function verdictDetail(v) {
  if (!v) return 'Single measurement · No comparison baseline';
  let evidence = evidenceLabels.get(v.evidence) ?? v.evidence ?? 'Not recorded';
  if (v.verdict === 'behavior-changed') evidence = 'Visible behavior changed';
  if (v.verdict === 'invalid') evidence = 'Comparison invalid — check the measurement warnings';
  if (v.verdict === 'no-change') evidence = 'No decisive performance change';
  if (v.verdict === 'inconclusive') evidence = v.behavior?.uncertain?.length || v.behavior?.status === 'uncertain'
    ? 'Visible behavior is uncertain' : 'Insufficient or conflicting performance evidence';
  const different = v.perfVerdict && v.perfVerdict !== v.verdict;
  return `Evidence: <b>${text(evidence)}</b>${different ? ` · Performance alone: <b>${text(v.perfVerdict.toUpperCase())}</b>` : ''}`;
}

function casePanel({ label, verdict: v, before, after }, prefix) {
  const status = v?.verdict || 'measurement';
  const react = (after || before)?.react;
  const score = v?.renderScore || { after: after?.renderReport };
  const warnings = [...new Set([...(v?.warnings || []), ...(before?.warnings || []), ...(after?.warnings || [])])];
  const warning = (w) => codeText(w.replace(/^(Setup mismatch|Page errors in a report)([^:]*):[\s\S]*/, '$1$2. See local report for details.'));
  const alerts = warnings.length ? `<section class="warnings"><details${status === 'invalid' ? ' open' : ''}><summary>Warnings (${warnings.length})</summary>
    <ul>${warnings.map((w) => `<li>${warning(w)}</li>`).join('')}</ul></details></section>` : '';
  const steps = after?.renderReport?.bySteps;
  const overview = highlights(v, after) + (v ? behaviorSummary(v.behavior ?? {}) : '') + alerts +
    (v ? stepChart(v.steps, prefix) : steps?.length ? `<section>${table('Journey by step', ['Step', 'Renders', 'Avoidable', 'Score'],
      steps.map((s) => `<tr><th scope="row">${text(s.step)}</th><td>${num(s.renders)}</td><td>${num(s.avoidable)}</td><td>${num(s.score)}</td></tr>`))}</section>` : '');
  const diagnosis = switcher('Diagnosis side', [['After', diagnosisPanel(after, v ? 'After' : 'Audit', `${prefix}-after`), 'after'],
    ['Before', diagnosisPanel(before, 'Before', `${prefix}-before`), 'before']], prefix, 'side');
  return `<article><header><div><div class="case-name">${text(label)}${react?.version ? ` · React ${text(react.version)}` : ''}</div>
    <h1 class="${tone(status)}">${text(status.toUpperCase())}</h1><p>${verdictDetail(v)}</p></div>${scoreSummary(score)}</header>
    ${switcher('Report section', [['Overview', overview, 'overview'], ['Diagnosis', diagnosis, 'diagnosis'],
      ['State &amp; API', activityPanel(v, before, after), 'state-api'], ['Components', components(v, after?.renderReport), 'components'],
      ['Evidence', v?.metrics?.length ? metricsSummary(v) : '', 'evidence']], prefix, 'tab')}</article>`;
}

export function renderHtmlReport(verdict) {
  return renderDashboard([{ label: 'Comparison', verdict }]);
}

const verdictNames = new Map([
  ['improved', 'Improved'], ['regressed', 'Regressed'], ['behavior-changed', 'Behavior changed'],
  ['inconclusive', 'Inconclusive'], ['invalid', 'Invalid'], ['no-change', 'No change'], ['measurement', 'Measurement'],
]);

function caseNavigator(cases) {
  if (cases.length === 1) return casePanel(cases[0], 'case-1');
  const counts = new Map();
  const panels = cases.map((entry, index) => {
    const status = entry.verdict?.verdict || 'measurement';
    counts.set(status, (counts.get(status) || 0) + 1);
    const label = `<span>${text(entry.label)}</span><small class="${tone(status)}">${text(status.toUpperCase())}</small>`;
    return [label, casePanel(entry, `case-${index + 1}`), index + 1, status];
  });
  const { list, content } = tabPanels('Cases', panels, 'case', true);
  const groups = [...verdictNames].filter(([status]) => counts.has(status));
  const review = groups.filter(([status]) => ['bad', 'caution'].includes(tone(status)));
  const attention = review.reduce((n, [status]) => n + counts.get(status), 0);
  return `<div class="rollup" role="region" aria-label="Executive summary">
    <strong>${plural(cases.length, 'case')}</strong>
    ${groups.map(([status, name]) => `<span class="${tone(status)}">${counts.get(status)} ${name}</span>`).join('')}
    ${attention ? `<button data-review aria-pressed="false">Needs review (${attention})</button>` : ''}</div>
    <div data-switch="case" class="cases">
      <aside class="case-browser">
        <button data-picker aria-expanded="false" aria-controls="case-list">Choose case <span aria-live="polite"></span></button>
        <div id="case-list">
          <div class="case-tools">
            <input type="search" aria-label="Search cases" placeholder="Search cases">
            <select aria-label="Filter cases by verdict">
              <option value="all">All verdicts</option>
              ${attention ? '<option value="review">Needs review</option>' : ''}
              ${groups.map(([status, name]) => `<option value="${status}">${name} (${counts.get(status)})</option>`).join('')}
            </select>
            <div class="line"><output aria-live="polite"></output><button data-clear>Clear filters</button></div>
          </div>
          ${list}
        </div>
      </aside>
      <p data-empty hidden>No matching cases. Try another name or clear the filters.</p>
      ${content}
    </div>`;
}

export function renderDashboard(cases) {
  if (!cases.length) throw new Error('Provide a verdict or diagnosis to build a report.');
  // No input data in the script or styles: the browser only switches pre-rendered panels.
  const script = `document.addEventListener('DOMContentLoaded', ${enableReport.toString()});`.replace(/\r\n?/g, '\n');
  const css = readFileSync(new URL('./report.css', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
  const hash = (content) => createHash('sha256').update(content).digest('base64');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(css)}'; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Render Doctor · Performance report</title>
<style>${css}</style>
<script>${script}</script>
</head>
<body>
<div class="mast"><div><svg width="36" height="32" viewBox="0 0 36 32" aria-hidden="true"><path d="M1 17h8l5-12 7 22 5-14 3 4h6" fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/></svg>
<strong>Render Doctor</strong><span>Performance report</span>
<div class="preferences">
  <label>Theme <select data-theme><option value="auto">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
  <label><input type="checkbox" data-compact>Compact</label>
  <button data-print>Print case</button>
</div></div></div>
<main>${caseNavigator(cases)}</main>
</body>
</html>`;
}
