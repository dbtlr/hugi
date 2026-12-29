/**
 * The one script Hugi's pages load (docs/reference/dashboard.md, "Updates"). It stops a second send
 * of a form that acts, copies a brief, keeps a page current, follows a running step's output, and says when it lost contact. It is public: a browser
 * that is not paired can load it, so it holds nothing about runs. Every page works without it.
 */
const REFRESH_MS = 10_000;
/** How often the page asks for the current step's output. */
const OUTPUT_MS = 2000;
const ANSWER_MS = 10_000;
/** This many failures in a row mean that contact is lost. */
const FAILURES = 2;

/** Two digits. */
const pad = (value) => String(value).padStart(2, '0');

/** @returns {string} A duration as the server words it. */
const durationOf = (ms) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${seconds} s`;
  }
  return seconds < 3600
    ? `${Math.floor(seconds / 60)} min ${pad(seconds % 60)} s`
    : `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
};

/** What finds an element again after its region was replaced. */
const markOf = ({ id }, href) => {
  if (id !== '') {
    return `#${CSS.escape(id)}`;
  }
  return href === null ? undefined : `[href="${CSS.escape(href)}"]`;
};

/** Put `region` in place of the one on the page. The keyboard and an open question stay. */
const replace = (current, region) => {
  const active = document.activeElement;
  const focused = current.contains(active)
    ? markOf(active, active.getAttribute('href'))
    : undefined;
  for (const open of current.querySelectorAll('details[open][id]')) {
    region.querySelector(`#${CSS.escape(open.id)}`)?.setAttribute('open', '');
  }
  current.replaceWith(region);
  if (focused !== undefined) {
    region.querySelector(focused)?.focus({ preventScroll: true });
  }
};

/** A region as the server sent it, but for the clocks, which the page keeps itself. */
const sentAs = (region) => {
  const copy = region.cloneNode(true);
  for (const clock of copy.querySelectorAll('[data-since]')) {
    clock.textContent = '';
  }
  return copy.outerHTML;
};

/** Send a form that acts once, however often someone clicks. */
const sendOnce = () => {
  /** The forms sent from this page. */
  const sent = new Map();
  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (form.dataset.once === undefined) {
      return;
    }
    if (sent.has(form)) {
      event.preventDefault();
      return;
    }
    const button = form.querySelector('button');
    sent.set(form, button);
    button.disabled = true;
  });
  // A browser that comes back to the page finds it as it left it.
  globalThis.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      for (const button of sent.values()) {
        button.disabled = false;
      }
      sent.clear();
    }
  });
};

/** How long a button says that it copied. */
const COPIED_MS = 2000;

/** Copy a brief instead of opening it. It opens as without a script if the browser refuses. */
const copyBriefs = () => {
  document.addEventListener('click', async (event) => {
    const summary =
      event.target instanceof Element ? event.target.closest('.brief > summary') : null;
    const brief = summary?.parentElement;
    if (!brief || brief.open) {
      return;
    }
    event.preventDefault();
    const words = summary.querySelector('span');
    try {
      await navigator.clipboard.writeText(brief.querySelector('pre').textContent);
      const before = words.dataset.words ?? words.textContent;
      words.dataset.words = before;
      words.textContent = 'Copied';
      setTimeout(() => {
        words.textContent = before;
      }, COPIED_MS);
    } catch {
      brief.open = true;
    }
  });
};

/** Show the words of whatever drawing the pointer is on. */
const showTips = () => {
  const tip = document.createElement('div');
  tip.className = 'tip';
  tip.hidden = true;
  document.body.append(tip);
  document.addEventListener('pointermove', ({ clientX, clientY, target }) => {
    const about = target instanceof Element ? target.closest('[data-tip]') : null;
    tip.hidden = about === null;
    if (about !== null) {
      tip.textContent = about.getAttribute('data-tip');
      const left = Math.min(innerWidth - tip.offsetWidth - 8, clientX - tip.offsetWidth / 2);
      tip.style.left = `${Math.max(8, left)}px`;
      tip.style.top = `${Math.max(8, clientY - tip.offsetHeight - 14)}px`;
    }
  });
};

/** Whether someone has selected text in `region`, which must then stay as it is. */
const isReading = (region) => {
  const selection = document.getSelection();
  return selection !== null && !selection.isCollapsed && selection.containsNode(region, true);
};

/** Ask for `address` again and again, and show what changed in the live regions of `page`. */
const keepCurrent = (page, address) => {
  /** The Mac's clock less this browser's. */
  let ahead = Number(page.dataset.now) - Date.now();
  let failures = 0;
  let lost = false;
  let lastHeard = Date.now();
  let timer;
  let refreshing;
  /** Each live region as the server last sent it, by id. */
  const shown = new Map();
  /** The step that Hugi last named as current. Selected text can keep an older one in view. */
  let currentStep = document.querySelector('#splits')?.dataset.current;
  /** What waits to show the first answer after contact was lost. */
  const onContact = [];

  /**
   * Load the page whole. Its own address is asked for, because the one in the bar can be a
   * control's, whose answer this page then is.
   */
  const reload = () => location.replace(address);

  const timeOfDay = (at) =>
    new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: page.dataset.zone,
    })
      .format(at)
      .replaceAll(/\s/gu, ' ')
      .toLowerCase();

  const tick = () => {
    if (!lost) {
      for (const clock of document.querySelectorAll('[data-since]')) {
        clock.textContent = durationOf(Date.now() + ahead - Number(clock.dataset.since));
      }
    }
  };

  const show = (fresh) => {
    for (const current of document.querySelectorAll('[data-live]')) {
      const region = fresh.getElementById(current.id);
      if (region === null || isReading(current)) {
        continue;
      }
      const sent = sentAs(region);
      if (shown.get(current.id) !== sent) {
        shown.set(current.id, sent);
        replace(current, document.adoptNode(region));
      }
    }
    document.title = fresh.title;
  };

  const showLost = () => {
    lost = true;
    const since = timeOfDay(lastHeard + ahead);
    const notice = document.querySelector('#lost').content.cloneNode(true);
    notice.querySelector('b').textContent = `Lost contact with Hugi at ${since}.`;
    notice.querySelector('button').addEventListener('click', () => void refresh());
    document.querySelector('.top').after(notice);
    const host = document.querySelector('.host');
    host.className = 'host off';
    host.querySelector('b').textContent = 'Not connected';
    host.querySelector('span').textContent = `since ${since}`;
    for (const fact of document.querySelectorAll('[data-lost]')) {
      fact.textContent = fact.dataset.lost;
    }
    for (const fact of document.querySelectorAll('[data-lost-since]')) {
      fact.classList.add('off');
      fact.textContent = `${fact.dataset.lostSince} ${since}`;
    }
    // The page no longer shows what the server sent, so the next answer replaces all of it.
    shown.clear();
  };

  /** An answer is contact, whatever it says, unless it says that something broke. */
  const heard = () => {
    failures = 0;
    lastHeard = Date.now();
    if (lost) {
      lost = false;
      document.querySelector('.notice')?.remove();
      for (const again of onContact) {
        again();
      }
    }
  };

  const missed = () => {
    failures += 1;
    if (failures >= FAILURES && !lost) {
      showLost();
    }
  };

  /** The page at `where`, or undefined when Hugi did not answer with one. */
  const ask = async (where) => {
    let response;
    let text;
    try {
      response = await fetch(where, { signal: AbortSignal.timeout(ANSWER_MS) });
      text = await response.text();
    } catch {
      missed();
      return undefined;
    }
    if (response.status === 403 || response.status === 429) {
      // The pairing ended. Loading the page again shows the pairing page.
      reload();
      return undefined;
    }
    if (response.status >= 500) {
      missed();
      return undefined;
    }
    heard();
    return { found: response.ok, fresh: new DOMParser().parseFromString(text, 'text/html') };
  };

  const refreshOnce = async () => {
    clearTimeout(timer);
    const answer = await ask(address);
    if (answer?.found) {
      const next = answer.fresh.querySelector('.page');
      if (page.dataset.ends !== undefined && next.dataset.ends === undefined) {
        // The run ended, and its page is another one now.
        reload();
        return;
      }
      ahead = Number(next.dataset.now) - lastHeard;
      currentStep = answer.fresh.querySelector('#splits')?.dataset.current;
      show(answer.fresh);
    }
    if (answer?.found === false && document.querySelector('#problem[data-live]') !== null) {
      // Hugi has read the logs, and none has the problem. Its own page says so.
      reload();
      return;
    }
    // A region that is gone from the page, as when a run finishes, ends the updates.
    if (document.querySelector('[data-live]') !== null) {
      timer = setTimeout(() => void refreshIfSeen(), REFRESH_MS);
    }
  };

  const refreshAlone = async () => {
    try {
      await refreshOnce();
    } finally {
      refreshing = undefined;
    }
  };

  /** One request at a time, however many ask for it. */
  const refresh = () => {
    refreshing ??= refreshAlone();
    return refreshing;
  };

  /** Refresh now if someone can see the page; otherwise when they come back to it. */
  const refreshIfSeen = async () => {
    if (document.visibilityState === 'visible') {
      await refresh();
    }
  };

  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    void refreshIfSeen();
  });
  setInterval(tick, 1000);
  timer = setTimeout(() => void refreshIfSeen(), REFRESH_MS);
  return { ask, onContact, refresh, reload, stepOfPage: () => currentStep };
};

/** Follow what the current step prints, in `section`, apart from the rest of the page. */
const followOutput = (section, { ask, onContact, refresh, reload, stepOfPage }) => {
  const part = (name) => section.querySelector(name);
  const log = part('pre');
  /** The output as the server last sent it. */
  let last;
  let asking = false;
  let timer;

  const atEnd = () => log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
  const toEnd = () => {
    log.scrollTop = log.scrollHeight;
  };

  const fill = (selector, from) => {
    const [to, next] = [part(selector), from.querySelector(selector)];
    to.hidden = next.hidden;
    to.className = next.className;
    if (to.textContent !== next.textContent) {
      to.textContent = next.textContent;
    }
  };

  const show = (fresh) => {
    if (fresh.outerHTML === last) {
      return;
    }
    const sameStep = fresh.dataset.step === section.dataset.step;
    if (!log.hidden && (!atEnd() || isReading(log))) {
      // Someone reads what is there. It stays, with its own step's name.
      const status = part('.follow');
      status.hidden = false;
      status.className = 'follow off';
      status.textContent = 'Paused. Scroll to the end to follow.';
      return;
    }
    last = fresh.outerHTML;
    // An answer without output, when a read failed, leaves what an earlier one brought.
    const keeps = sameStep && !log.hidden && fresh.querySelector('pre').hidden;
    section.dataset.step = fresh.dataset.step;
    for (const selector of ['h2', '.follow', '.note']) {
      fill(selector, fresh);
    }
    if (!keeps) {
      log.hidden = fresh.querySelector('pre').hidden;
      part('code').textContent = fresh.querySelector('code').textContent;
      toEnd();
    }
  };

  const follow = async () => {
    clearTimeout(timer);
    if (asking || document.visibilityState !== 'visible') {
      return;
    }
    asking = true;
    try {
      const answer = await ask(section.dataset.output);
      if (answer !== undefined && !answer.found) {
        // The run is over, and so is this page.
        reload();
        return;
      }
      const fresh = answer?.fresh.querySelector('#output');
      if (fresh) {
        if (fresh.dataset.step !== stepOfPage()) {
          await refresh();
        }
        if (fresh.dataset.step === stepOfPage()) {
          show(fresh);
        }
      }
    } finally {
      asking = false;
      timer = setTimeout(() => void follow(), OUTPUT_MS);
    }
  };

  onContact.push(() => {
    last = undefined;
    // The rest of the page still says that contact is lost.
    void refresh();
  });
  log.addEventListener('scroll', () => {
    if (atEnd() && part('.follow').classList.contains('off')) {
      last = undefined;
    }
  });
  document.addEventListener('visibilitychange', () => void follow());
  toEnd();
  void follow();
};

sendOnce();
copyBriefs();
if (document.querySelector('form[data-pairing]') === null) {
  showTips();
  const page = document.querySelector('.page');
  if (page?.dataset.refresh !== undefined) {
    const cycle = keepCurrent(page, page.dataset.refresh);
    const output = document.querySelector('[data-output]');
    if (output !== null) {
      followOutput(output, cycle);
    }
  }
}
