#!/usr/bin/env node
// Markdown for the PR comment and the job summary, from a pr-check result (result.json).
//   node summary.mjs .render-doctor/pr-check/result.json [--top 5]   → Markdown on stdout
//
// Built to be read in ten seconds: the verdict and the one number it rests on, the key metrics
// base → head, what the PR introduced, then notes. Everything else is folded away. The first
// line is a hidden marker, so the comment of a later push replaces this one (comment.mjs).
import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseLocation } from './findings-diff.mjs';

// GitHub refuses comment bodies over 65,536 characters.
const MAX_BODY = 60000;

export const marker = (id = '') => `<!-- render-doctor:pr-check${id ? `:${String(id).replace(/[^\w.-]+/g, '-')}` : ''} -->`;

const TITLES = {
  improved: 'IMPROVED', regressed: 'REGRESSED', 'no-change': 'NO-CHANGE', inconclusive: 'INCONCLUSIVE',
  'behavior-changed': 'BEHAVIOR-CHANGED', invalid: 'INVALID', 'same-code': 'SAME CODE', error: 'CHECK DID NOT RUN',
};
const LEADS = {
  improved: 'This PR makes the measured journey faster.',
  regressed: 'This PR makes the measured journey slower.',
  'no-change': 'This PR does not change the performance of the measured journey.',
  inconclusive: 'Something moved, but the runs do not prove it either way.',
  'behavior-changed': 'After this PR the page shows something else during the journey.',
  invalid: 'Base and head could not be compared, so nothing is said about this PR.',
  'same-code': 'The browser received byte-identical code from base and head, so there is nothing to measure.',
  error: 'The check could not measure this PR.',
};

const fmt = (v, digits = 1) => (Number.isFinite(v) ? v.toLocaleString('en-US', { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : digits }) : '–');
const ms = (v) => (Number.isFinite(v) ? `${fmt(v)} ms` : '–');
const signed = (v, digits = 1) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmt(Math.abs(v), digits)}`;
// A percentage of zero says nothing: show the absolute change instead.
const change = (before, after, deltaPct, unit = '') => (!Number.isFinite(before) || !Number.isFinite(after) ? '–'
  : before === after ? '0%' : before === 0 ? `${signed(after - before)}${unit}` : `${signed(deltaPct)}%`);
const cell = (s) => String(s ?? '').replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|').trim();
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
// Keep the tail of a log: the error is at the end.
const clipTail = (s, n) => { const t = String(s).replace(/\u001b\[[0-9;]*m/g, '').trimEnd(); return t.length > n ? `…${t.slice(-n)}` : t; };
const code = (s) => `\`${String(s).replace(/`/g, "'")}\``;
// Text the PR or its page wrote (page errors, visible texts, step and component names, log lines)
// is shown as text: no links, images, HTML or emphasis of its own, and no @mention that would
// notify someone. `plain` undoes it where the line is not markdown (annotations, step outputs).
// Bare URLs and issue references (#123, owner/repo#1) are broken with an invisible word joiner,
// so they neither link nor leave a backlink in another repository.
export const md = (s) => String(s ?? '').replace(/[\\`*_[\]<>!~]/g, '\\$&').replace(/@(?=[\w-])/g, '@\u2060')
  .replace(/(\w):\/\//g, '$1\u2060://').replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}\u2060.`).replace(/#(?=\d)/g, '#\u2060');
export const plain = (s) => String(s ?? '').replace(/\\([\\`*_[\]<>!~])/g, '$1').replace(/\u2060/g, '');
const prose = (s, n) => md(clip(s, n));
// The same for text that carries its own `code` spans (a finding's cause names props that way):
// the spans stay, the rest is escaped.
const keepCode = (s) => String(s ?? '').split(/(`[^`]*`)/).map((part, i) => (i % 2 ? part : md(part))).join('');
const proseWithCode = (s, n) => keepCode(clip(s, n));
// A fenced block its content cannot close: the fence is longer than any run of backticks in it.
const fenced = (s) => { const f = '`'.repeat(Math.max(3, ...[...String(s).matchAll(/`+/g)].map((m) => m[0].length + 1))); return [f, s, f]; };
const table = (head, align, rows) => [`| ${head.join(' | ')} |`, `|${align.map((a) => (a === 'r' ? '---:' : '---')).join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)];
const sideName = (s) => String(s).replace(/^before\b/, 'base').replace(/^after\b/, 'head');

const METRICS = [
  ['interactionRenders', 'Component renders', (v) => fmt(v), ''],
  ['interactionSelfMs', 'React render time', ms, ' ms'],
  ['inpMs', 'INP', ms, ' ms'],
  ['interactionLoafMs', 'Long-frame blocking time', ms, ' ms'],
];
const STATUS = { better: 'better', worse: 'worse', same: '', 'better?': 'better, not significant', 'worse?': 'worse, not significant' };
const rowOf = (verdict, metric) => (verdict?.metrics || []).find((r) => r.metric === metric) || null;
const span = (r, unit = '') => `${fmt(r.before)} → ${fmt(r.after)}${unit}`;

// Why an INVALID verdict was given, in PR terms (base/head instead of before/after).
export function invalidReasons(result) {
  const v = result.verdict || {};
  const reasons = [];
  const eb = result.base?.pageErrors || [], eh = result.head?.pageErrors || [];
  const fresh = eh.filter((e) => !eb.includes(e));
  if (fresh.length) reasons.push(`The page threw an error on head that base does not have: ${prose(fresh[0], 240)}${fresh.length > 1 ? ` (and ${fresh.length - 1} more)` : ''}`);
  else if (eh.length || eb.length) reasons.push(`The page throws an error on ${eb.length && eh.length ? 'base and head' : eb.length ? 'base' : 'head'}: ${prose((eb[0] || eh[0]), 240)}`);
  for (const b of v.broken || []) reasons.push(prose(sideName(b).replace(/\bafter ran identical code to before\b/, 'head ran identical code to base'), 400));
  for (const m of v.mismatches || []) reasons.push(`Setup mismatch: ${prose(m, 300)}`);
  return reasons;
}

// The one line the verdict rests on. Plain text: it is also the action's `evidence` output.
export function evidenceLine(result) {
  const v = result.verdict;
  if (result.outcome === 'error') {
    const e = result.error || {};
    return `${e.side ? `${e.side}: ` : ''}${e.stage || 'check'} failed — ${prose(String(e.message || 'unknown error').split('\n')[0], 300)}`;
  }
  if (result.outcome === 'same-code') return 'Base and head served byte-identical code for this scenario: the PR does not change what the page loads.';
  if (!v) return '';
  if (result.outcome === 'invalid') return invalidReasons(result)[0] || 'The comparison is not valid.';
  if (result.outcome === 'behavior-changed') {
    const steps = [...new Set((v.behavior?.differences || []).map((d) => d.step))];
    return `Visible output differs at the end of ${steps.map((s) => `"${md(s)}"`).join(', ') || 'a step'}; the numbers alone would read ${String(v.perfVerdict || '').toUpperCase()}.`;
  }
  const renders = rowOf(v, 'interactionRenders'), react = rowOf(v, 'interactionSelfMs');
  if (result.outcome === 'improved' || result.outcome === 'regressed') {
    const want = result.outcome === 'improved' ? 'better' : 'worse';
    const moved = (keys) => keys.map((k) => rowOf(v, k)).find((r) => r && r.status === want);
    if (v.evidence === 'render-count') {
      const r = moved(['interactionRenders', 'renders']) || renders;
      return `Component renders ${r?.metric === 'renders' ? 'in the whole run' : 'during the journey'}: ${span(r)} per run (${change(r.before, r.after, r.deltaPct)}). Evidence: render count, counted and not timed.`;
    }
    if (v.evidence === 'react-render-time') {
      const r = moved(['interactionSelfMs', 'reactSelfMs']) || react;
      return `React render time ${r?.metric === 'reactSelfMs' ? 'in the whole run' : 'during the journey'}: ${span(r, ' ms')} per run (${change(r.before, r.after, r.deltaPct, ' ms')}). Evidence: React render time${v.controlDrift ? `, checked against ${v.controlDrift.components} unchanged components` : ''}; no render count moved.`;
    }
    const r = moved(['inpMs', 'interactionLoafMs', 'scriptMs', 'loafBlockingMs']);
    return `${r ? `${r.metric}: ${span(r, ' ms')} (${change(r.before, r.after, r.deltaPct, ' ms')}). ` : ''}Evidence: browser timings only, not confirmed by render counts or React render time.`;
  }
  if (result.outcome === 'inconclusive') {
    if (v.perfVerdict === 'improved' && v.behavior?.uncertain?.length) {
      const steps = [...new Set(v.behavior.uncertain.map((item) => item.step))];
      return `Visible behavior is uncertain at ${prose(steps.join(', '), 200)}. A performance win requires consistent, complete snapshots.`;
    }
    const unsure = (v.metrics || []).filter((r) => /\?$/.test(r.status));
    return unsure.length ? `Moved visibly but not significantly: ${unsure.map((r) => `${r.metric} ${change(r.before, r.after, r.deltaPct)}`).join(', ')}. More runs can settle it.`
      : 'A win stands next to a loss, or only browser timings moved far: more runs, or a quieter runner, can settle it.';
  }
  return `No metric that can carry a verdict moved enough${renders ? `: component renders ${span(renders)}` : ''}${react ? `, React render time ${span(react, ' ms')}` : ''} per run.`;
}

// Link a "src/App.jsx:42" location to the file on GitHub, when that file exists in the checkout.
function linker(result, links) {
  return (location, side) => {
    const { file, line } = parseLocation(location);
    const shown = code(String(location).replace(/\s*\[https?:\/\/[^\]]*\]/g, ''));
    const s = result[side], blob = links?.[side];
    if (!blob || !s?.cwd || !s?.root || !file || !line || isAbsolute(file) || /^(node_modules|\.\.)\b/.test(file)) return shown;
    const found = [join(s.cwd, file), ...(result.config?.appDir ? [join(s.cwd, result.config.appDir, file)] : [])].find((p) => existsSync(p));
    if (!found) return shown;
    const rel = relative(s.root, found).split(sep).join('/');
    return rel.startsWith('..') ? shown : `[${shown}](${blob}/${rel.split('/').map(encodeURIComponent).join('/')}#L${line})`;
  };
}

function costOf(e) {
  const parts = [];
  const c = e.count, m = e.impactMs || {};
  if (e.status === 'new' || e.status === 'within-noise') {
    if (c && Number.isFinite(c.head)) parts.push(`${fmt(c.head)} ${c.what}`);
    if (m.head > 0) parts.push(`~${ms(m.head)}`);
  } else if (e.status === 'resolved') {
    if (c && Number.isFinite(c.base)) parts.push(`was ${fmt(c.base)} ${md(c.what)}`);
    if (m.base > 0) parts.push(`${parts.length ? '' : 'was '}~${ms(m.base)}`);
  } else {
    if (c && Number.isFinite(c.base) && Number.isFinite(c.head) && c.base !== c.head) parts.push(`${fmt(c.base)} → ${fmt(c.head)} ${md(c.what)}`);
    if (Number.isFinite(m.base) && Number.isFinite(m.head) && (m.base > 0 || m.head > 0)) parts.push(`~${fmt(m.base)} → ~${ms(m.head)}`);
    if (e.addedFixes?.length) parts.push(`new cause: ${md(e.addedFixes.join(', '))}`);
    if (e.removedFixes?.length) parts.push(`cause gone: ${md(e.removedFixes.join(', '))}`);
  }
  return parts.join(' · ') || '–';
}

function findingsTable(entries, top, link) {
  const side = (e) => (e.status === 'resolved' || e.side === 'base' ? 'base' : 'head');
  const rows = entries.slice(0, top).map((e) => [
    e.component ? code(e.component) : '–', proseWithCode(e.cause, 170) + (e.scope && e.scope !== 'app' ? ` _(${md(e.scope)})_` : ''), md(e.fix || '–'), link(e.location || '?', side(e)), costOf(e),
  ]);
  const out = table(['Component', 'Cause', 'Fix', 'Where', 'Per run'], ['l', 'l', 'l', 'l', 'r'], rows);
  if (entries.length > top) {
    const rest = entries.slice(top).map((e) => `${e.component || e.symptom} (${e.fix})`);
    out.push('', `…and ${rest.length} more: ${prose(rest.join(', '), 300)}`);
  }
  return out;
}

// What a reader of the PR has to know to trust (or doubt) the numbers, from the verdict's
// structured fields. The gate's own warnings, in full, go to the details.
function notes(result) {
  const v = result.verdict, out = [];
  if (!v) return out;
  const d = v.machineDrift, c = v.controlDrift;
  if (d && Math.abs(d.pct) >= 10) out.push(`**Runner drift:** the runner was ${fmt(Math.abs(d.pct))}% ${d.pct > 0 ? 'slower' : 'faster'} while head was measured (fixed workload ${fmt(d.before)} → ${fmt(d.after)} ms). Timings count only beyond that; render counts are unaffected.`);
  if (c && Math.abs(c.pct) >= 10) out.push(`**Runner drift:** ${c.components} components that rendered exactly as often on both sides took ${fmt(Math.abs(c.pct))}% ${c.pct > 0 ? 'more' : 'less'} render time on head. Timings count only beyond that.`);
  if ((result.outcome === 'improved' || result.outcome === 'regressed') && v.evidence && v.evidence !== 'render-count')
    out.push(`**Timing-only evidence:** no render count moved; the verdict rests on ${v.evidence === 'react-render-time' ? 'React render time' : 'browser timings'}. On a shared runner, re-run the job before acting on it.`);
  const timingOnly = (v.warnings || []).find((w) => /^Only browser timings got/.test(w));
  if (timingOnly) out.push(`**Browser timings only:** INP or long-frame time got ${/got worse/.test(timingOnly) ? 'worse' : 'better'}, render counts and React render time did not. Alone they do not carry a verdict.`);
  if (Math.min(result.config?.runs ?? 5, 99) < 4) out.push('**Few runs:** with fewer than 4 runs per side timings cannot reach significance; only render counts can carry a verdict.');
  if (v.behavior?.status === 'skipped') out.push(`**Visible-behavior check skipped:** ${prose(v.behavior.reason || 'no snapshots', 300)}. Nothing checked that the page still shows the same.`);
  if (v.behavior?.status === 'changed' && v.behavior.allowed) out.push('**Visible behavior changed** and was allowed (`--allow-behavior-change`).');
  if (v.sameCodeCheck === 'skipped') out.push(`**Same-code check skipped**${v.sameCodeReason ? ` (${prose(v.sameCodeReason, 300)})` : ''}: it could not be verified that head served different code than base.`);
  if (!d) out.push('**Machine-speed check skipped:** a report has no calibration; timings were compared as measured.');
  const ignored = v.behavior?.ignored || [];
  if (ignored.length) out.push(`**Self-changing content ignored** in the visible-behavior check (${prose(ignored.map((g) => `${g.count} ${g.what}${g.count === 1 ? '' : 's'} after ${g.step}`).join(', '), 200)}).`);
  return out;
}

// Warnings already said above in fewer words.
const COVERED = /^(The machine ran|\d+ components that rendered exactly as often|Only browser timings got|Fewer than 4 runs|Visible-behavior check, after|Setup mismatch|Page errors in a report|Broken measurement|The visible output changed)/;

function details(result) {
  const v = result.verdict, out = [];
  if (v?.steps?.length) {
    out.push('**Per step** (median per run, base → head)', '', ...table(['Step', 'Renders', 'React ms', 'INP ms'], ['l', 'r', 'r', 'r'],
      v.steps.map((s) => [code(s.step), `${fmt(s.renders[0])} → ${fmt(s.renders[1])}`, `${fmt(s.selfMs[0])} → ${fmt(s.selfMs[1])}`, `${fmt(s.inpMs[0])} → ${fmt(s.inpMs[1])}`])), '');
  }
  if (v?.components?.length) {
    out.push('**Components that changed** (whole run, base → head)', '', ...table(['Component', 'Renders', 'Self ms'], ['l', 'r', 'r'],
      v.components.slice(0, 10).map((c) => [code(c.name), `${fmt(c.renders[0])} → ${fmt(c.renders[1])}`, `${fmt(c.selfMs[0])} → ${fmt(c.selfMs[1])}`])), '');
  }
  if (v?.metrics?.length) {
    out.push('**Every metric the gate judged**', '', ...table(['Metric', 'Base', 'Head', 'Change', 'p', 'Result'], ['l', 'r', 'r', 'r', 'r', 'l'],
      v.metrics.map((r) => [code(r.metric), fmt(r.before), fmt(r.after), change(r.before, r.after, r.deltaPct), md(r.p ?? '–'), STATUS[r.status] ?? md(r.status)])), '');
  }
  const diff = result.findingsDiff;
  if (diff) {
    const line = (label, xs) => (xs.length ? `- ${label} (${xs.length}): ${prose(xs.map((e) => `${e.component || e.symptom} ${e.fix}`).join(', '), 400)}` : null);
    const lines = [line('Unchanged findings', diff.unchanged), line('Findings that got smaller', diff.better),
      line('Findings on one side only, within noise (the component did the same work on both sides; not attributed to the PR)', diff.withinNoise)].filter(Boolean);
    const left = (diff.leftOut?.base || 0) + (diff.leftOut?.head || 0);
    if (left) lines.push(`- Not compared: findings about the page load, findings read from browser timings alone (slow interaction, long scripts) and the React Compiler hint (${diff.leftOut.base} on base, ${diff.leftOut.head} on head). They move with the runner's load; the gate's verdict covers them.`);
    if (lines.length) out.push('**Other findings**', '', ...lines, '');
  }
  const warnings = [...new Set([...(v?.warnings || []).filter((w) => !COVERED.test(w)),
    ...(result.base?.warnings || []).map((w) => `base: ${w}`), ...(result.head?.warnings || []).map((w) => `head: ${w}`)])];
  if (warnings.length) out.push('**Warnings from the measurement**', '', ...warnings.slice(0, 8).map((w) => `- ${prose(w, 500)}`), ...(warnings.length > 8 ? [`- …and ${warnings.length - 8} more (see the artifact).`] : []), '');
  if (result.error?.logTail) out.push(`**Last output of the failed step** (${result.error.side || ''} ${result.error.stage || ''})`.replace(/\s+\)/, ')'), '', ...fenced(clipTail(result.error.logTail, 3000)), '');
  const cfg = result.config || {};
  out.push('**How this was measured**', '',
    `- Scenario ${code(cfg.scenarioName || basename(String(cfg.scenario || 'scenario')))} at ${code(cfg.url)}, ${cfg.runs} measured runs per side after a warm-up, CPU throttled ${cfg.cpu}×${cfg.har ? ', API responses replayed from a HAR' : ''}. Base first, then head, back to back on the same runner.`,
    '- Render counts are exact and carry the verdict. Timings on a shared runner are noisy: they are judged beyond the measured drift, and browser timings (INP, long frames) never decide alone.',
    `- Findings come from \`diagnose.mjs\` on each side; "introduced" means present on head and not on base${diff?.countsAvailable ? ', and not explained by a reporting threshold' : ''}. A finding is "worse" by its render count; by time only when the gate found React render time worse. Fix ids refer to the fix catalog (F1–F16).`,
  );
  return out;
}

/**
 * @param {object} result  what pr-check.mjs returns / writes to result.json
 * @param {{ id?: string, top?: number, links?: { base?: string, head?: string }, runUrl?: string }} [opts]
 *   links: "https://github.com/<owner>/<repo>/blob/<sha>" per side, to link file:line locations
 */
export function renderSummary(result, { id = result.id ?? '', top = 5, links = null, runUrl = null } = {}) {
  const v = result.verdict, cfg = result.config || {};
  const link = linker(result, links);
  const out = [marker(id), `### render-doctor: ${TITLES[result.outcome] || String(result.outcome).toUpperCase()}`, ''];
  const evidence = evidenceLine(result);
  out.push(`**${LEADS[result.outcome] || ''}** ${evidence}`.trim(), '');
  const sha = (s) => (s?.sha ? code(String(s.sha).slice(0, 7)) : s?.ref ? code(s.ref) : null);
  out.push([`Scenario ${code(cfg.scenarioName || basename(String(cfg.scenario || 'scenario')))}`, `${cfg.runs} runs per side`, `CPU ${cfg.cpu}×`,
    ...(sha(result.base) || sha(result.head) ? [`base ${sha(result.base) || '?'} → head ${sha(result.head) || '?'}`] : []),
    ...(result.failed ? [`fails the check (\`fail-on: ${(result.failOn || []).join(',')}\`)`] : [])].join(' · '), '');

  if (result.outcome === 'error') {
    const e = result.error || {};
    out.push(`The ${e.stage || 'check'} step failed${e.side ? ` on **${e.side}**` : ''}:`, '', ...fenced(clipTail(e.message || 'unknown error', 1500)), '');
    if (e.hint) out.push(proseWithCode(e.hint, 600), '');
  }
  if (result.outcome === 'invalid') {
    const reasons = invalidReasons(result);
    out.push('Why it could not be compared:', '', ...(reasons.length ? reasons : ['The gate refused the comparison (see the details).']).map((r) => `- ${r}`), '');
  }
  if (v && v.behavior?.status === 'changed' && !v.behavior.allowed) {
    const diffs = v.behavior.differences || [];
    out.push('#### What the user sees differently', '', ...diffs.slice(0, 8).map((d) => `- after ${code(d.step)}: ${prose(d.message, 300)}`),
      ...(diffs.length > 8 ? [`- …and ${diffs.length - 8} more.`] : []), '',
      'Captured at the end of each step in runs that are not measured. If the visible change is intended, say so in the PR; the performance numbers below are then the ones to read.', '');
  }
  const uncertain = v?.behavior?.uncertain || [];
  if (uncertain.length) {
    out.push('#### Visible behavior not confirmed', '',
      ...uncertain.slice(0, 8).map((item) => `- ${prose(item.step, 100)}: ${prose(item.message, 300)}`),
      ...(uncertain.length > 8 ? [`- …and ${uncertain.length - 8} more.`] : []), '',
      'Resolve incomplete snapshots or verify the result with `check.text` or `check.visible`, then re-measure both sides.', '');
  }

  if (v?.metrics?.length) {
    const rows = METRICS.map(([key, label, show, unit]) => {
      const r = rowOf(v, key);
      return r ? [label, show(r.before), show(r.after), change(r.before, r.after, r.deltaPct, unit), STATUS[r.status] ?? md(r.status)] : null;
    }).filter(Boolean);
    const rs = v.renderScore;
    if (rs) {
      const st = rs.change?.status;
      rows.push(['Render score (share of renders that were needed)', `${rs.before.score}/100`, `${rs.after.score}/100`,
        rs.after.score === rs.before.score ? '0' : `${signed(rs.after.score - rs.before.score, 0)} points`, st === 'noise' ? 'within run-to-run spread' : st || '']);
    }
    out.push(...table(['During the journey, median per run', 'Base', 'Head', 'Change', ''], ['l', 'r', 'r', 'r', 'l'], rows), '');
  }

  const diff = result.outcome === 'invalid' ? null : result.findingsDiff;
  if (diff) {
    if (diff.new.length) out.push(`#### Introduced by this PR (${diff.new.length})`, '', ...findingsTable(diff.new, top, link), '');
    if (diff.worse.length) out.push(`#### Got worse (${diff.worse.length})`, '', ...findingsTable(diff.worse, top, link), '');
    if (diff.resolved.length) out.push(`#### Resolved by this PR (${diff.resolved.length})`, '', ...findingsTable(diff.resolved, top, link), '');
    if (!diff.new.length && !diff.worse.length && !diff.resolved.length)
      out.push(`No finding was introduced, resolved or made worse (${diff.totals.head} on head, ${diff.totals.base} on base).`, '');
  }

  const ns = notes(result);
  if (ns.length) out.push('#### Notes', '', ...ns.slice(0, 5).map((n) => `- ${n}`), '');

  const foot = `<sub>render-doctor PR check · times are under ${cfg.cpu}× CPU throttling${runUrl ? ` · [run and reports](${runUrl})` : ''}</sub>`;
  const head = out.join('\n');
  let body = '';
  if (result.outcome !== 'same-code') {
    const d = details(result).join('\n');
    const room = MAX_BODY - head.length - foot.length - 200;
    body = `<details>\n<summary>Details: steps, components, every metric, how this was measured</summary>\n\n${d.length > room ? `${d.slice(0, Math.max(0, room))}\n\n…truncated (see the artifact).` : d}\n\n</details>\n\n`;
  }
  return `${head}\n${body}${foot}\n`;
}

// CLI: render a result.json again (another --top, or after editing it by hand in a test).
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const file = argv.find((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
  if (!file) { console.error('Usage: node summary.mjs <result.json> [--top 5] [--id <comment id>]'); process.exit(2); }
  let result;
  try { result = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { console.error(`Cannot read ${file}: ${e.message}`); process.exit(2); }
  process.stdout.write(renderSummary(result, { top: +opt('--top', 5) || 5, id: opt('--id', result.id || '') }));
}
