// Puts a Download button next to the like/share buttons on YouTube watch pages. Clicking it opens
// a list of qualities; picking one starts the same download job the popup would.
//
// YouTube is a single-page app that rebuilds parts of the page as you browse, so the button is
// re-attached whenever it goes missing. The button and its menu live in shadow roots so YouTube's
// styles can't reach them, and the menu sits on <body> so the action bar can't clip it.

(() => {
  const BUTTON_ID = 'bski-dl-button';
  const MENU_ID = 'bski-dl-menu';
  const ANCHOR = 'ytd-watch-metadata #top-level-buttons-computed';
  const ACTIVE = new Set(['queued', 'downloading', 'processing', 'saving']);
  const LARGE_FILE_BYTES = 2 * 1024 ** 3;
  const CACHE_MS = 60 * 60 * 1000; // stream URLs expire after a few hours
  const DEFAULT_TITLE = 'Download video or audio';

  // Colors follow the popup's accent; YouTube's own theme variables (inherited through the
  // shadow root) handle light/dark for the menu.
  const BUTTON_CSS = `
    :host { display: inline-flex; align-items: center; margin-left: 8px; flex-shrink: 0; }
    button {
      --p: 0%;
      --accent: #4f46e5;
      --accent-hover: #4338ca;
      --accent-text: #ffffff;
      --fill: rgba(255, 255, 255, 0.25);
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 36px;
      padding: 0 10px 0 12px;
      border: 0;
      border-radius: 18px;
      background: linear-gradient(to right, var(--fill) var(--p), transparent var(--p)), var(--accent);
      color: var(--accent-text);
      font: 500 14px/36px Roboto, Arial, sans-serif;
      white-space: nowrap;
      cursor: pointer;
    }
    :host-context(html[dark]) button {
      --accent: #7c74ff;
      --accent-hover: #918aff;
      --accent-text: #0f0f14;
      --fill: rgba(0, 0, 0, 0.2);
    }
    button:hover { background-color: var(--accent-hover); }
    button:focus-visible { outline: 2px solid var(--yt-spec-text-primary, #0f0f0f); outline-offset: 2px; }
    svg { width: 20px; height: 20px; fill: currentColor; flex-shrink: 0; }
    svg:last-child { width: 18px; height: 18px; margin-left: -2px; }
  `;

  const MENU_CSS = `
    :host { all: initial; position: fixed; z-index: 2300; }
    .menu {
      box-sizing: border-box;
      min-width: 240px;
      max-width: min(340px, calc(100vw - 16px));
      overflow-y: auto;
      padding: 8px 0;
      border-radius: 12px;
      background: var(--yt-spec-menu-background, #ffffff);
      color: var(--yt-spec-text-primary, #0f0f0f);
      box-shadow: 0 4px 32px rgba(0, 0, 0, 0.25);
      font: 400 14px/20px Roboto, Arial, sans-serif;
    }
    p { margin: 0; }
    .group {
      padding: 8px 16px 4px;
      color: var(--yt-spec-text-secondary, #606060);
      font-size: 12px;
      font-weight: 500;
    }
    .item {
      display: flex;
      justify-content: space-between;
      gap: 24px;
      width: 100%;
      padding: 8px 16px;
      border: 0;
      background: none;
      color: inherit;
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .item:hover, .item:focus-visible {
      background: var(--yt-spec-10-percent-layer, rgba(0, 0, 0, 0.1));
      outline: none;
    }
    .item:disabled { opacity: 0.5; cursor: default; }
    .item.clicked { opacity: 0.45; }
    .item.default .name { font-weight: 500; }
    .size { color: var(--yt-spec-text-secondary, #606060); white-space: nowrap; }
    .size.large { color: #c77700; }
    .message { padding: 8px 16px; color: var(--yt-spec-text-secondary, #606060); max-width: 300px; }
    .message.error { color: #cc0000; }
    :host-context(html[dark]) .message.error { color: #ff6b81; }
    .message.loading::before {
      content: "";
      display: inline-block;
      width: 10px;
      height: 10px;
      margin-right: 8px;
      border: 2px solid var(--yt-spec-10-percent-layer, #ddd);
      border-top-color: #7c74ff;
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
      vertical-align: -1px;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    .retry {
      margin: 4px 16px;
      padding: 0;
      border: 0;
      background: none;
      color: #7c74ff;
      font: inherit;
      font-weight: 500;
      cursor: pointer;
    }
    .retry:hover { text-decoration: underline; }
  `;

  // After an extension reload the old copy of this script is cut off; replace its leftovers.
  document.getElementById(BUTTON_ID)?.remove();
  document.getElementById(MENU_ID)?.remove();

  const button = createButton();
  const menu = createMenu();
  const started = new Set(); // job ids started from this tab
  const clicked = new Set(); // "videoId|choice name" already downloaded, grayed out in the menu
  let cache = null; // { videoId, at, promise }
  let menuVideoId = null; // set while the menu is open
  let flash = null; // short-lived result shown on the button, e.g. "Saved"
  let flashTimer = 0;
  let attachScheduled = false;

  new MutationObserver(scheduleAttach).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('yt-navigate-finish', () => {
    closeMenu();
    clearFlash();
    scheduleAttach();
  });
  try {
    chrome.storage.session.onChanged.addListener((changes) => {
      if (changes.jobs) renderJobs(changes.jobs.newValue || {});
    });
  } catch {
    // Progress just won't show on the button.
  }
  scheduleAttach();

  function scheduleAttach() {
    if (attachScheduled) return;
    attachScheduled = true;
    requestAnimationFrame(() => {
      attachScheduled = false;
      const anchor = document.querySelector(ANCHOR);
      if (anchor && button.host.parentElement !== anchor) anchor.append(button.host);
    });
  }

  function currentVideoId() {
    return location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null;
  }

  // ----- Button -----

  function createButton() {
    const host = el('div');
    host.id = BUTTON_ID;
    const root = host.attachShadow({ mode: 'open' });
    const btn = el('button');
    btn.type = 'button';
    btn.title = DEFAULT_TITLE;
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    const label = el('span', 'label', 'Download');
    btn.append(icon('M11 4h2v8.2l3.3-3.3 1.4 1.4L12 16l-5.7-5.7 1.4-1.4 3.3 3.3zM5 18h14v2H5z'), label, icon('M7 10l5 5 5-5z'));
    btn.addEventListener('click', () => (menuVideoId ? closeMenu() : openMenu()));
    root.append(style(BUTTON_CSS), btn);
    return { host, btn, label };
  }

  function setButton(text, progress = 0, title = DEFAULT_TITLE) {
    button.label.textContent = text;
    button.btn.title = title;
    button.btn.style.setProperty('--p', `${Math.round(progress * 100)}%`);
  }

  function refresh() {
    try {
      chrome.storage.session.get({ jobs: {} }).then(({ jobs }) => renderJobs(jobs), () => {});
    } catch {
      // Extension was reloaded; nothing to show.
    }
  }

  function renderJobs(jobs) {
    const videoId = currentVideoId();
    for (const id of started) {
      const job = jobs[id];
      if (job && ACTIVE.has(job.status)) continue;
      started.delete(id);
      if (job?.videoId === videoId) showResult(job);
    }
    if (flash) {
      setButton(flash.text, 0, flash.title);
      return;
    }
    const active = [...started]
      .map((id) => jobs[id])
      .filter((job) => job.videoId === videoId)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (active) setButton(progressText(active), active.progress || 0, active.detail);
    else setButton('Download');
  }

  function progressText(job) {
    const pct = `${Math.round((job.progress || 0) * 100)}%`;
    switch (job.status) {
      case 'queued': return 'Waiting…';
      case 'downloading': return `Downloading ${pct}`;
      case 'processing': return `${job.detail.replace(/…$/, '')} ${pct}`;
      default: return 'Saving…';
    }
  }

  function showResult(job) {
    if (job.status === 'done') showFlash('Saved', job.filename, 4000);
    else if (job.status === 'canceled') showFlash('Canceled', job.detail, 4000);
    else showFlash('Download failed', job.detail, 8000);
  }

  function showFlash(text, title, ms) {
    flash = { text, title };
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flash = null;
      refresh();
    }, ms);
  }

  function clearFlash() {
    flash = null;
    clearTimeout(flashTimer);
    refresh();
  }

  // ----- Menu -----

  function createMenu() {
    const host = el('div');
    host.id = MENU_ID;
    const root = host.attachShadow({ mode: 'open' });
    const panel = el('div', 'menu');
    panel.setAttribute('role', 'menu');
    panel.addEventListener('keydown', onMenuKey);
    root.append(style(MENU_CSS), panel);
    return { host, root, panel };
  }

  async function openMenu() {
    const videoId = currentVideoId();
    menuVideoId = videoId || 'none';
    document.body.append(menu.host);
    button.btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onOutsidePointer, true);
    document.addEventListener('keydown', onEscape, true);
    addEventListener('scroll', placeMenu, true);
    addEventListener('resize', placeMenu);

    if (!videoId) return showMessage('Open a video to download it.');
    if (!chrome.runtime?.id) return showMessage('The extension was updated. Reload this page to use this button.');
    showMessage('Loading qualities…', 'loading');
    try {
      const data = await loadChoices(videoId);
      if (menuVideoId === videoId) renderChoices(data);
    } catch (e) {
      if (menuVideoId === videoId) showMessage(`Couldn't load this video. ${friendlyError(e)}`, 'error', true);
    }
  }

  function closeMenu() {
    if (!menuVideoId) return;
    menuVideoId = null;
    menu.host.remove();
    button.btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutsidePointer, true);
    document.removeEventListener('keydown', onEscape, true);
    removeEventListener('scroll', placeMenu, true);
    removeEventListener('resize', placeMenu);
  }

  function loadChoices(videoId) {
    if (!cache || cache.videoId !== videoId || Date.now() - cache.at > CACHE_MS) {
      const promise = chrome.runtime.sendMessage({ type: 'get-choices', videoId }).then((res) => {
        if (!res || res.error) throw new Error(res?.error || 'No answer from the extension.');
        return res;
      });
      cache = { videoId, at: Date.now(), promise };
      promise.catch(() => {
        if (cache?.promise === promise) cache = null;
      });
    }
    return cache.promise;
  }

  function showMessage(text, kind = '', retry = false) {
    const message = el('p', `message ${kind}`, text);
    const nodes = [message];
    if (retry) {
      const again = el('button', 'retry', 'Try again');
      again.type = 'button';
      again.addEventListener('click', () => {
        closeMenu();
        openMenu();
      });
      nodes.push(again);
    }
    menu.panel.replaceChildren(...nodes);
    placeMenu();
  }

  function renderChoices(data) {
    const nodes = [];
    let group = null;
    data.choices.forEach((choice, i) => {
      if (choice.group !== group) {
        group = choice.group;
        nodes.push(el('p', 'group', group));
      }
      const item = el('button', 'item');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      if (i === data.defaultIndex) item.classList.add('default');
      if (clicked.has(`${data.info.videoId}|${choice.name}`)) item.classList.add('clicked');
      const size = el('span', 'size', choice.sizeLabel);
      if (choice.size > LARGE_FILE_BYTES) {
        size.classList.add('large');
        item.title = 'Very large file. The browser may run out of memory while merging it.';
      }
      item.append(el('span', 'name', choice.name), size);
      item.addEventListener('click', () => startDownload(data, choice, item));
      nodes.push(item);
    });
    menu.panel.replaceChildren(...nodes);
    placeMenu();
    menu.panel.querySelector('.default')?.focus({ preventScroll: true });
  }

  async function startDownload(data, choice, item) {
    const { video, audio, plan, name: label } = choice;
    item.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'start-job',
        job: { ...data.info, video, audio, plan, label },
      });
      if (res?.error) throw new Error(res.error);
      started.add(res.id);
      clicked.add(`${data.info.videoId}|${choice.name}`);
      clearFlash();
      closeMenu();
    } catch (e) {
      showMessage(`Couldn't start the download. ${friendlyError(e)}`, 'error', true);
    }
  }

  // Below the button when there's room, otherwise above; always inside the window.
  function placeMenu() {
    const margin = 8;
    const gap = 6;
    const r = button.host.getBoundingClientRect();
    const below = innerHeight - r.bottom - gap - margin;
    const above = r.top - gap - margin;
    const up = below < 240 && above > below;
    menu.panel.style.maxHeight = `${Math.max(up ? above : below, 120)}px`;
    const left = Math.max(margin, Math.min(r.left, innerWidth - menu.panel.offsetWidth - margin));
    menu.host.style.left = `${left}px`;
    menu.host.style.top = `${up ? r.top - gap - menu.panel.offsetHeight : r.bottom + gap}px`;
  }

  function onOutsidePointer(e) {
    const path = e.composedPath();
    if (!path.includes(menu.host) && !path.includes(button.host)) closeMenu();
  }

  function onEscape(e) {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    closeMenu();
    button.btn.focus();
  }

  // Arrow keys move between items; stop them reaching YouTube, which would seek the video.
  function onMenuKey(e) {
    const items = [...menu.panel.querySelectorAll('.item:not(:disabled)')];
    if (!items.length) return;
    const i = items.indexOf(menu.root.activeElement);
    let next;
    if (e.key === 'ArrowDown') next = items[(i + 1) % items.length];
    else if (e.key === 'ArrowUp') next = items[(i - 1 + items.length) % items.length];
    else if (e.key === 'Home') next = items[0];
    else if (e.key === 'End') next = items.at(-1);
    else return;
    e.preventDefault();
    e.stopPropagation();
    next.focus();
  }

  function friendlyError(e) {
    const message = String(e?.message || e);
    return /context invalidated/i.test(message)
      ? 'The extension was updated. Reload this page.'
      : message;
  }

  // ----- DOM helpers -----

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function style(css) {
    const node = el('style');
    node.textContent = css;
    return node;
  }

  function icon(d) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
    return svg;
  }
})();
