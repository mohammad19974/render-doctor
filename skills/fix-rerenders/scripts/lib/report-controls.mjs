// Serialized once into the offline report. No data parsing or external dependencies.
export function enableReport() {
  const root = document.documentElement;
  const theme = document.querySelector('[data-theme]');
  const compact = document.querySelector('[data-compact]');
  const print = document.querySelector('[data-print]');
  // file:// storage may be disabled. The controls must still work for this page.
  function preferences(event) {
    root.dataset.theme = theme.value;
    root.classList.toggle('compact', compact.checked);
    if (!event) return;
    try {
      localStorage.setItem('render-doctor.theme', theme.value);
      localStorage.setItem('render-doctor.compact', String(compact.checked));
    } catch { /* local preference persistence is optional */ }
  }
  try {
    const saved = localStorage.getItem('render-doctor.theme');
    if (['light', 'dark', 'auto'].includes(saved)) theme.value = saved;
    compact.checked = localStorage.getItem('render-doctor.compact') === 'true';
  } catch { /* use system defaults */ }
  preferences();
  theme.addEventListener('change', preferences);
  compact.addEventListener('change', preferences);

  const picker = document.querySelector('[data-picker]');
  const mobile = matchMedia('(max-width: 1000px)');
  const groups = [...document.querySelectorAll('[data-switch]')].map((element) => {
    const list = element.querySelector('[role="tablist"]');
    const tabs = [...list.children];
    return { element, list, tabs, key: element.dataset.switch };
  });
  const cases = groups.find((group) => group.key === 'case');

  function select(group, active) {
    group.active = active;
    for (const tab of group.tabs) {
      const selected = tab === active;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
    }
    if (group === cases) {
      const count = group.tabs.filter((tab) => !tab.hidden).length;
      const matches = count === group.tabs.length ? '' : `${count} ${count === 1 ? 'match' : 'matches'} · `;
      picker.querySelector('span').textContent = active ? `${matches}${active.dataset.key} / ${group.tabs.length}` : 'No results';
      print.disabled = !active;
      group.element.querySelector('[data-empty]').hidden = !!active;
      if (active && !mobile.matches) {
        const list = group.list.getBoundingClientRect(), item = active.getBoundingClientRect();
        if (item.top < list.top) group.list.scrollTop += item.top - list.top;
        else if (item.bottom > list.bottom) group.list.scrollTop += item.bottom - list.bottom;
      }
    }
  }

  // Persist only a position and known tab keys. No report text, filters or paths in the URL.
  function syncHash(replace = false) {
    const params = new URLSearchParams();
    for (const g of groups) {
      if (g.active && !g.element.closest('[hidden]')) params.set(g.key, g.active.dataset.key);
    }
    const hash = `#${params}`;
    if (hash === location.hash) return;
    try {
      if (replace) history.replaceState(null, '', hash);
      else history.pushState(null, '', hash);
    } catch { location.hash = hash; }
  }

  function activate(group, tab, keyboard) {
    select(group, tab);
    if (group === cases && mobile.matches && !keyboard) {
      picker.setAttribute('aria-expanded', 'false');
      picker.focus();
    } else if (keyboard) tab.focus();
    if (group === cases && group.element.getBoundingClientRect().top < 0) group.element.scrollIntoView();
    syncHash(keyboard);
  }

  for (const g of groups) {
    g.tabs.forEach((tab) => tab.addEventListener('click', () => activate(g, tab, false)));
    g.list.addEventListener('keydown', (event) => {
      const available = g.tabs.filter((tab) => !tab.hidden);
      const i = available.indexOf(event.target);
      if (i < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
      const vertical = g.list.getAttribute('aria-orientation') === 'vertical';
      let next;
      if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = available.length - 1;
      else if (event.key === (vertical ? 'ArrowDown' : 'ArrowRight')) next = i + 1;
      else if (event.key === (vertical ? 'ArrowUp' : 'ArrowLeft')) next = i - 1;
      else return;
      event.preventDefault();
      activate(g, available[(next + available.length) % available.length], true);
    });
  }

  const search = document.querySelector('.case-tools input');
  const verdict = document.querySelector('.case-tools select');
  const review = document.querySelector('[data-review]');
  function filterCases(preferred = cases.active) {
    const query = search.value.trim().toLowerCase(), status = verdict.value;
    const matches = cases.tabs.filter((tab) => {
      const accepted = status === 'all' || tab.dataset.status === status ||
        (status === 'review' && tab.querySelector('small.bad, small.caution'));
      tab.hidden = !accepted || !tab.textContent.toLowerCase().includes(query);
      return !tab.hidden;
    });
    cases.list.hidden = !matches.length;
    review?.setAttribute('aria-pressed', String(status === 'review'));
    document.querySelector('.case-tools output').textContent = `${matches.length} of ${cases.tabs.length}`;
    const selected = matches.includes(preferred) ? preferred : matches[0];
    select(cases, selected);
  }
  if (cases) {
    const update = () => {
      filterCases();
      if (cases.active) syncHash(true);
    };
    search.addEventListener('input', update);
    verdict.addEventListener('change', update);
    document.querySelector('[data-clear]').addEventListener('click', () => {
      search.value = '';
      verdict.value = 'all';
      update();
      search.focus();
    });
    review?.addEventListener('click', () => {
      search.value = '';
      verdict.value = verdict.value === 'review' ? 'all' : 'review';
      update();
    });
    picker.addEventListener('click', () => {
      picker.setAttribute('aria-expanded', String(picker.getAttribute('aria-expanded') !== 'true'));
    });
    document.querySelector('#case-list').addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && mobile.matches) {
        picker.setAttribute('aria-expanded', 'false');
        picker.focus();
      }
    });
  }

  function revealFinding(card) {
    card.open = true;
    card.querySelector('summary').focus({ preventScroll: true });
    card.scrollIntoView({ block: 'center' });
  }

  function restore() {
    const params = new URLSearchParams(location.hash.slice(1));
    const card = document.getElementById(location.hash.slice(1));
    const target = card?.matches('details.finding') && /^case-(\d+)-(before|after)-finding-\d+$/.exec(card.id);
    if (target) {
      params.set('case', target[1]);
      params.set('tab', 'diagnosis');
      params.set('side', target[2]);
    }
    // Parents precede their child tablists. Initialize hidden groups just once;
    // restoring a URL must not overwrite another case's local selection.
    for (const g of groups) {
      if (g.element.closest('[hidden]')) {
        if (!g.active) select(g, g.tabs[0]);
        continue;
      }
      const key = params.get(g.key);
      const tab = g.tabs.find((t) => t.dataset.key === key) || g.tabs[0];
      if (g === cases) {
        if (!g.active || tab.hidden) {
          search.value = '';
          verdict.value = 'all';
        }
        picker.setAttribute('aria-expanded', 'false');
        filterCases(tab);
      } else select(g, tab);
    }
    if (target) revealFinding(card);
  }
  window.addEventListener('hashchange', restore);
  // Following the same fragment again does not fire hashchange.
  document.addEventListener('click', (event) => {
    const link = event.target.closest('a.finding-ref');
    if (!link || link.hash !== location.hash || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    revealFinding(document.getElementById(link.hash.slice(1)));
  });

  for (const section of document.querySelectorAll('[data-components]')) {
    const body = section.querySelector('tbody');
    const rows = [...body.rows];
    const input = section.querySelector('input');
    const sort = section.querySelector('select');
    const count = section.querySelector('output');
    function filter() {
      const query = input.value.trim().toLowerCase();
      let matches = 0;
      for (const row of rows) {
        row.hidden = !row.cells[0].textContent.toLowerCase().includes(query);
        if (!row.hidden) matches++;
      }
      count.textContent = matches ? `${matches} of ${rows.length}` : 'No matching components';
    }
    input.addEventListener('input', filter);
    sort.addEventListener('change', () => {
      const key = sort.value.startsWith('delta-') ? 'delta' : sort.value;
      const ascending = sort.value === 'delta-asc';
      const value = (row) => {
        const n = Number(row.dataset[key]);
        return Number.isFinite(n) ? (ascending ? n : -n) : Infinity;
      };
      body.replaceChildren(...(key ? [...rows].sort((a, b) => value(a) - value(b)) : rows));
    });
    filter();
  }

  // Print the selected case, including hidden subsections, then restore the reader's view.
  let closed = [];
  window.addEventListener('beforeprint', () => {
    closed = [...document.querySelectorAll('details:not([open])')];
    closed.forEach((d) => { d.open = true; });
  });
  window.addEventListener('afterprint', () => closed.forEach((d) => { d.open = false; }));
  print.addEventListener('click', () => window.print());
  root.classList.add('interactive');
  restore();
}
