// Scripts evaluated inside the page through CDP. Each builder returns source
// text. Element references live in the page and carry a per-document tag, so a
// ref from before a navigation can never match an element after it.

const LIB = `
  const store = window.__agentBrowserRefs || (() => {
    const s = { tag: Math.random().toString(36).slice(2, 6), n: 0, byId: new Map(), ids: new WeakMap() };
    Object.defineProperty(window, '__agentBrowserRefs', { value: s, enumerable: false });
    return s;
  })();
  const refOf = (el) => {
    let id = store.ids.get(el);
    if (!id) {
      id = 'e' + (++store.n) + '-' + store.tag;
      store.ids.set(el, id);
      store.byId.set(id, new WeakRef(el));
    }
    return id;
  };
  const byRef = (ref) => {
    const held = store.byId.get(ref);
    const el = held && held.deref();
    if (!el || !el.isConnected) throw new Error('ref ' + ref + ' is no longer on the page; read the elements again');
    return el;
  };
  const nameOf = (el) => {
    const labels = el.labels && el.labels[0] ? el.labels[0].innerText : '';
    const value = /^(button|submit|reset)$/.test(el.type || '') ? el.value : '';
    return String(el.getAttribute('aria-label') || labels || el.innerText || value || el.placeholder ||
      el.title || el.alt || el.name || '').replace(/\\s+/g, ' ').trim();
  };
  const roleOf = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea' || el.isContentEditable) return 'textbox';
    if (tag === 'input') return /^(checkbox|radio|button|submit|file)$/.test(el.type) ? el.type : 'textbox';
    return tag;
  };
  const pointOf = (el) => {
    const inView = (r) => r.width > 0 && r.height > 0 && r.left + r.width / 2 >= 0 && r.top + r.height / 2 >= 0 &&
      r.left + r.width / 2 <= innerWidth && r.top + r.height / 2 <= innerHeight;
    const rect = () => [...el.getClientRects()].find((r) => r.width > 0 && r.height > 0) || el.getBoundingClientRect();
    let r = rect();
    if (!inView(r)) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      r = rect();
    }
    if (!r.width || !r.height) throw new Error('element is not visible');
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  };
`;

const wrap = (body) => `(() => { ${LIB}\n${body} })()`;
const arg = (value) => JSON.stringify(value === undefined ? null : value);

/** List interactive elements, optionally ranked against a text query. */
export function listElements(max, query) {
  return wrap(`
    const max = ${Number(max)};
    const words = ${arg(query || '')}.toLowerCase().split(/\\s+/).filter(Boolean);
    const SELECTOR = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable="true"],' +
      '[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="checkbox"],[role="switch"],[role="textbox"],[role="combobox"],[onclick],[tabindex]:not([tabindex="-1"])';
    const found = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.matches(SELECTOR)) found.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    let out = [];
    for (const el of found) {
      const r = el.getBoundingClientRect();
      const file = el.type === 'file'; // usually hidden behind a styled button
      if (!file && (r.width <= 0 || r.height <= 0)) continue;
      const style = getComputedStyle(el);
      if (!file && (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0')) continue;
      const name = nameOf(el);
      const role = roleOf(el);
      let score = 0;
      if (words.length) {
        const hay = [name, role, el.tagName, el.placeholder, el.name, el.id, el.type].filter((v) => typeof v === 'string').join(' ').toLowerCase();
        for (const w of words) if (hay.includes(w)) score += 1;
        if (!score) continue;
        if (name.toLowerCase() === words.join(' ')) score += 5;
      }
      if (!words.length && out.length >= max) break;
      out.push({ el, name, role, r, score });
    }
    if (words.length) out = out.sort((a, b) => b.score - a.score).slice(0, max);
    return out.map(({ el, name, role, r }, id) => ({
      id,
      ref: refOf(el),
      tag: el.tagName.toLowerCase(),
      role,
      text: name.slice(0, 80),
      ariaLabel: el.getAttribute('aria-label') || undefined,
      placeholder: el.placeholder || undefined,
      disabled: el.disabled || el.getAttribute('aria-disabled') === 'true' || undefined,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      width: Math.round(r.width),
      height: Math.round(r.height),
      inView: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth
    }));
  `);
}

/** Scroll a ref into view and return its centre. Fails if something covers it. */
export function locate(ref) {
  return wrap(`
    const el = byRef(${arg(ref)});
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Error('element is disabled');
    const p = pointOf(el);
    const hit = el.getRootNode().elementFromPoint(p.x, p.y);
    const label = hit && hit.closest && hit.closest('label');
    if (hit && !el.contains(hit) && !hit.contains(el) && !(label && label.control === el)) {
      throw new Error('element is covered by <' + hit.tagName.toLowerCase() + '> "' + nameOf(hit).slice(0, 60) + '"');
    }
    return { ...p, name: nameOf(el).slice(0, 80) };
  `);
}

export function focusRef(ref) {
  return wrap(`const el = byRef(${arg(ref)}); pointOf(el); el.focus(); return true;`);
}

/** What typed text would land in, or null when nothing takes text. */
export function focusedField() {
  return wrap(`
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (document.designMode === 'on') return 'document';
    if (!el || el === document.body || el === document.documentElement) return null;
    return roleOf(el) + (nameOf(el) ? ' "' + nameOf(el).slice(0, 60) + '"' : '');
  `);
}

/** The element itself, for DOM.setFileInputFiles. Evaluate without returnByValue. */
export function elementHandle(ref) {
  return wrap(`
    const el = byRef(${arg(ref)});
    if (el.type !== 'file') throw new Error('ref is not a file input');
    return el;
  `);
}

export function setField(ref, value) {
  return wrap(`
    const el = byRef(${arg(ref)});
    const value = ${arg(value)};
    const fire = () => { for (const t of ['input', 'change']) el.dispatchEvent(new Event(t, { bubbles: true })); };
    if (el.disabled || el.readOnly) throw new Error('field cannot be edited');
    pointOf(el);
    if (el.type === 'checkbox' || el.type === 'radio') {
      if (typeof value !== 'boolean') throw new Error('checkbox and radio fields take true or false');
      if (el.checked !== value) el.click();
      return { value: el.checked };
    }
    if (el.tagName === 'SELECT') {
      const want = String(value);
      const opt = [...el.options].find((o) => o.value === want) || [...el.options].find((o) => o.text.trim() === want.trim());
      if (!opt) throw new Error('no such option; choices: ' + [...el.options].slice(0, 30).map((o) => o.text.trim()).join(', '));
      el.value = opt.value;
      fire();
      return { value: el.value };
    }
    if (el.type === 'file') throw new Error('use file_upload for file inputs');
    if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') throw new Error('not a form field; use type_text with this ref');
    el.focus();
    // The prototype setter, so React and friends see the change.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, String(value));
    fire();
    return { value: el.type === 'password' ? '(set)' : el.value };
  `);
}

/** Scroll the nearest scrollable box under a ref, a point, or the viewport centre. */
export function scrollBy({ ref, x, y, direction, pixels }) {
  return wrap(`
    const ref = ${arg(ref)}, dir = ${arg(direction)};
    if (ref && !dir) { pointOf(byRef(ref)); return { scrolled: true }; }
    const horizontal = dir === 'left' || dir === 'right';
    const at = ref ? byRef(ref) : document.elementFromPoint(${arg(x)} ?? innerWidth / 2, ${arg(y)} ?? innerHeight / 2);
    const page = document.scrollingElement || document.documentElement;
    let box = at;
    while (box && box !== page) {
      const s = getComputedStyle(box);
      const over = horizontal ? s.overflowX : s.overflowY;
      const room = horizontal ? box.scrollWidth - box.clientWidth : box.scrollHeight - box.clientHeight;
      if (/auto|scroll|overlay/.test(over) && room > 1) break;
      box = box.parentElement || (box.getRootNode() && box.getRootNode().host) || null;
    }
    box = box || page;
    const px = ${arg(pixels)} ?? Math.round((horizontal ? innerWidth : innerHeight) * 0.8);
    const sign = dir === 'up' || dir === 'left' ? -1 : 1;
    const key = horizontal ? 'scrollLeft' : 'scrollTop';
    const before = box[key];
    box.scrollBy({ [horizontal ? 'left' : 'top']: sign * px, behavior: 'instant' });
    return { scrolled: box[key] !== before, position: Math.round(box[key]),
      max: horizontal ? box.scrollWidth - box.clientWidth : box.scrollHeight - box.clientHeight };
  `);
}
