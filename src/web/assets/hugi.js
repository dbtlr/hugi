/**
 * The one script Hugi's pages load (docs/reference/dashboard.md, "Updates"). It stops a second send
 * of the pairing form, keeps a page current, and says when it lost contact. It is public: a browser
 * that is not paired can load it, so it holds nothing about runs. Every page works without it.
 */
const REFRESH_MS = 10_000;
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

/** Put `region` in place of the one on the page, and keep the keyboard where it was. */
const replace = (current, region) => {
  const focused = current.contains(document.activeElement)
    ? document.activeElement.getAttribute('href')
    : null;
  current.replaceWith(region);
  if (focused !== null) {
    region.querySelector(`[href="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }
};

/** Send the pairing form once, however often someone clicks. */
const sendOnce = (pairing) => {
  const button = pairing.querySelector('button');
  let sent = false;
  pairing.addEventListener('submit', (event) => {
    if (sent) {
      event.preventDefault();
      return;
    }
    sent = true;
    button.disabled = true;
  });
  // A browser that comes back to the page finds it as it left it.
  globalThis.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      sent = false;
      button.disabled = false;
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

/** Ask for `address` again and again, and show what changed in the live regions of `page`. */
const keepCurrent = (page, address) => {
  /** The Mac's clock less this browser's. */
  let ahead = Number(page.dataset.now) - Date.now();
  let failures = 0;
  let lost = false;
  let lastHeard = Date.now();
  let timer;
  /** Each live region as the server last sent it, by id. */
  const shown = new Map();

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
      const selection = document.getSelection();
      const reading =
        selection !== null && !selection.isCollapsed && selection.containsNode(current, true);
      if (region !== null && !reading && shown.get(current.id) !== region.outerHTML) {
        shown.set(current.id, region.outerHTML);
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
    // The page no longer shows what the server sent, so the next answer replaces all of it.
    shown.clear();
  };

  const refresh = async () => {
    clearTimeout(timer);
    try {
      const response = await fetch(address, { signal: AbortSignal.timeout(ANSWER_MS) });
      if (response.status === 403 || response.status === 429) {
        // The pairing ended. Loading the page again shows the pairing page.
        location.reload();
        return;
      }
      if (!response.ok) {
        throw new Error(`Hugi answered ${response.status}`);
      }
      const fresh = new DOMParser().parseFromString(await response.text(), 'text/html');
      failures = 0;
      lastHeard = Date.now();
      ahead = Number(fresh.querySelector('.page').dataset.now) - lastHeard;
      if (lost) {
        lost = false;
        document.querySelector('.notice')?.remove();
      }
      show(fresh);
    } catch {
      failures += 1;
      if (failures >= FAILURES && !lost) {
        showLost();
      }
    }
    // A region that is gone from the page, as when a run finishes, ends the updates.
    if (document.querySelector('[data-live]') !== null) {
      timer = setTimeout(() => void refreshIfSeen(), REFRESH_MS);
    }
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
};

const pairingForm = document.querySelector('form[data-pairing]');
if (pairingForm === null) {
  showTips();
  const page = document.querySelector('.page');
  if (page?.dataset.refresh !== undefined) {
    keepCurrent(page, page.dataset.refresh);
  }
} else {
  sendOnce(pairingForm);
}
