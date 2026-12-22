// The public pages: the live finder, and remembering (in the address, not a
// cookie) which link someone arrived by. Everything works without this file.
const here = new URLSearchParams(location.search);
const cameFrom = () => {
  if (here.get('ref') || here.get('utm_source')) return here.get('ref') || here.get('utm_source');
  try { const host = new URL(document.referrer).hostname; return host && host !== location.hostname ? host : ''; } catch { return ''; }
};
const ref = cameFrom().toLowerCase().replace(/^www\./, '').replace(/[^a-z0-9.-]/g, '').slice(0, 40);

// Pass the source along to the sign-up and demo pages as they are opened.
document.addEventListener('click', (event) => {
  const link = event.target.closest('a[href^="/register"], a[href^="/demo"], a[href^="/pricing"]');
  if (!link) return;
  const url = new URL(link.href);
  if (ref && !url.searchParams.has('ref')) url.searchParams.set('ref', ref);
  // The last button on the page keeps the current search, as the one under the results does.
  if (link.hasAttribute('data-carry') && searched) for (const [k, v] of choices()) url.searchParams.append(k, v);
  link.href = url.pathname + url.search;
});

const form = document.getElementById('finder');
const results = document.getElementById('results');
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
let searched = location.pathname === '/try';

function choices() {
  const data = new FormData(form);
  const params = new URLSearchParams();
  const picked = data.getAll('presets');
  if (picked.length) params.set('presets', picked.join(','));
  if (data.get('keywords').trim()) params.set('keywords', data.get('keywords').trim());
  params.set('countries', data.get('countries'));
  return params;
}

if (form && results) {
  let timer;
  let pending;

  const say = (message) => {
    const line = results.querySelector('[data-status]');
    if (line) line.textContent = message;
  };

  // Notices that are in both answers glide to their new place; new ones grow in.
  const redraw = (html) => {
    const before = new Map([...results.querySelectorAll('[data-mark]')].map((m) => [m.dataset.mark, m.getBoundingClientRect()]));
    const open = results.querySelector('.found-more')?.open;
    results.innerHTML = html;
    if (open && results.querySelector('.found-more')) results.querySelector('.found-more').open = true;
    ready();
    if (calm) return;
    for (const mark of results.querySelectorAll('[data-mark]')) {
      const old = before.get(mark.dataset.mark);
      const box = mark.getBoundingClientRect();
      const from = old ? { translate: `${old.x - box.x}px ${old.y - box.y}px` } : { scale: 0 };
      mark.animate([from, old ? { translate: '0 0' } : { scale: 1 }], { duration: 450, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  };

  const search = async () => {
    clearTimeout(timer);
    pending?.abort();
    const request = pending = new AbortController();
    const params = choices();
    const query = params.toString();
    if (!searched) params.set('first', '1');
    if (ref) params.set('ref', ref);
    results.classList.add('waiting');
    try {
      const res = await fetch(`/try/results?${params}`, { signal: request.signal });
      if (!res.ok) throw Object.assign(new Error(), { shown: (await res.json().catch(() => ({}))).error });
      redraw(await res.text());
      searched = true;
      history.replaceState(null, '', `/try?${query}`);
    } catch (err) {
      if (err.name === 'AbortError') return;
      say(err.shown || 'We could not reach Bid Finder. Check your connection, then press Show matches.');
    } finally {
      if (pending === request) results.classList.remove('waiting');
    }
  };

  // The page opens on an example kind of work. The first word someone types replaces it.
  let example = !searched;
  form.addEventListener('input', (event) => {
    if (event.target.name === 'keywords') {
      if (example) for (const box of form.querySelectorAll('[name=presets]:checked')) box.checked = false;
      example = false;
      clearTimeout(timer);
      timer = setTimeout(search, 450);
    }
  });
  form.addEventListener('change', (event) => {
    if (event.target.name === 'presets' && example && event.target.checked) {
      for (const box of form.querySelectorAll('[name=presets]:checked')) if (box !== event.target) box.checked = false;
    }
    example = false;
    if (event.target.name !== 'keywords') search();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    example = false;
    form.elements.keywords.blur(); // puts the phone keyboard away so the results show
    search();
    results.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'nearest' });
  });
  results.addEventListener('click', (event) => {
    const any = event.target.closest('[data-any-country]');
    if (any) { event.preventDefault(); form.elements.countries.value = ''; search(); }
  });

  // Point at a notice on the chart or in the list and the other lights up too.
  const light = (id, on) => {
    for (const el of results.querySelectorAll(`[data-mark="${id}"], [data-row="${id}"]`)) el.classList.toggle('lit', on);
  };
  const tipFor = (mark) => {
    const tip = results.querySelector('.tip');
    if (!tip) return;
    const line = (tag, text) => { const el = document.createElement(tag); el.textContent = text; return el; };
    tip.replaceChildren(line('strong', mark.dataset.title), ...(mark.dataset.meta ? [line('span', mark.dataset.meta)] : []), line('span', `${mark.dataset.when}. Fit ${mark.dataset.score} out of 100`));
    tip.hidden = false;
    const plot = tip.parentElement.getBoundingClientRect();
    const at = mark.getBoundingClientRect();
    const x = at.x + at.width / 2 - plot.x;
    tip.style.left = `${Math.min(Math.max(0, x - tip.offsetWidth / 2), plot.width - tip.offsetWidth)}px`;
    const above = at.y - plot.y - tip.offsetHeight - 10;
    tip.style.top = `${above > -40 ? above : at.y - plot.y + at.height + 10}px`;
  };
  const over = (event) => {
    const mark = event.target.closest('[data-mark]');
    const row = event.target.closest('[data-row]');
    if (mark) { light(mark.dataset.mark, true); tipFor(mark); } else if (row) light(row.dataset.row, true);
  };
  const out = (event) => {
    const el = event.target.closest('[data-mark], [data-row]');
    if (!el || el.contains(event.relatedTarget)) return;
    light(el.dataset.mark || el.dataset.row, false);
    const tip = results.querySelector('.tip');
    if (tip) tip.hidden = true;
  };
  results.addEventListener('pointerover', over);
  results.addEventListener('pointerout', out);

  function ready() {
    const copy = results.querySelector('[data-copy]');
    if (copy && navigator.clipboard) {
      copy.hidden = false;
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(location.origin + copy.dataset.copy); copy.textContent = 'Link copied'; } catch { copy.textContent = 'Copying was blocked'; }
        setTimeout(() => { copy.textContent = 'Copy a link to this'; }, 2500);
      });
    }
  }
  ready();
}
