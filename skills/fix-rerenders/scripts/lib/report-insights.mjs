// Finding IDs are data, not Markdown. A catalog code or missing card stays readable
// without creating a link to another case with the same priority number.
export function findingReference(label, id, text, targets) {
  const content = `${label} <code>${text(id)}</code>`;
  const target = targets?.get(id);
  return target ? `<a class="finding-ref" href="#${target}">${content}</a>` : content;
}

// The summary is a shortlist of creation sites, not an instance tree.
export function componentInsights(diagnosis, { text, num, targets }) {
  const summary = diagnosis?.renderReport?.components;
  if (!Array.isArray(summary)) return '';
  const rows = summary.filter((c) => typeof c?.name === 'string' && c.name.trim());
  const findings = Array.isArray(diagnosis.findings) ? diagnosis.findings : [];
  const unique = new Map();
  for (const c of rows) unique.set(c.name, unique.has(c.name) ? null : c);

  // Match by creation site, never by a hook's own location. Paths stay out of the HTML.
  function firstFix(c) {
    for (const f of findings) {
      if (f?.component !== c.name || f.kind === 'load-only') continue;
      const site = f.componentAt || f.location;
      if (site && site !== '?' && c.location && c.location !== '?') {
        if (site !== c.location || rows.some((r) => r !== c && r.name === c.name && r.location === site)) continue;
      } else if (!unique.get(c.name)) continue;
      if (typeof f.id === 'string' && /^P\d+$/.test(f.id)) return f.id;
      if (typeof f.fix === 'string' && /^F\d+(?:[+/]F\d+)*$/.test(f.fix)) return f.fix;
    }
  }

  const label = (c) => `<strong>${text(c.name)}</strong>${c.thirdParty ? ' (third-party)' : ''}`;
  const top = rows.filter((c) => Number.isFinite(c.avoidable) && c.avoidable > 0)
    .sort((a, b) => Number(!!a.thirdParty) - Number(!!b.thirdParty) || b.avoidable - a.avoidable)
    .slice(0, 3).map((c) => {
      const fix = firstFix(c);
      const why = Array.isArray(c.why) ? c.why.filter((w) => typeof w?.cause === 'string').map((w) => text(w.cause)) : [];
      if (fix) why.push(findingReference('Fix', fix, text, targets));
      const time = c.avoidableMs > 0 ? ` · ${num(c.avoidableMs, ' ms')}` : '';
      const detail = why.length ? ` <small>${why.join(' · ')}</small>` : '';
      return `<li>${label(c)} · ${num(c.avoidable)}${time}${detail}</li>`;
    }).join('');
  const offenders = top ? `<h2>Top offenders</h2><p>Avoidable renders per run · app code first</p>
    <ol class="offenders">${top}</ol>` : '';

  const hasOwner = (c) => typeof c.owner === 'string' && c.owner.trim();
  const children = new Map();
  for (const c of rows) {
    let parent = unique.get(c.owner) || null;
    // Leave cyclic chains unlinked rather than guessing which edge is real.
    const seen = new Set([c]);
    for (let p = parent; p; p = unique.get(p.owner)) {
      if (seen.has(p)) { parent = null; break; }
      seen.add(p);
    }
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(c);
  }
  function branch(parent) {
    if (!children.has(parent)) return '';
    return `<ul>${children.get(parent).map((c) => {
      const note = !parent && hasOwner(c) ? ` · owner: ${text(c.owner)} (${unique.has(c.owner) ? 'ambiguous or cyclic' : 'outside summary'})` : '';
      return `<li>${label(c)}${note}${branch(c)}</li>`;
    }).join('')}</ul>`;
  }
  const tree = rows.some(hasOwner) ? `<details class="owner-tree"><summary>Component tree · partial</summary>
    <p>Only owners in this summary can be linked. These are component names, not individual instances.</p>
    ${branch(null)}</details>` : '';
  return offenders || tree ? `<section class="insights">${offenders}${tree}</section>` : '';
}
