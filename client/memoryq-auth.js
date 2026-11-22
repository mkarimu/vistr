// Shared "Sign in with Memoryq" helper for pages outside the main app (Lite, Kids).
// One account everywhere: memoryq.com hands back a one-time code in the URL (#mq=...),
// which this exchanges for the same vistr.token the main app and Lite's "who is playing?"
// gate already read from localStorage. Nothing is asked or kept unless the person taps
// "Sign in" themselves - until then this file does nothing.
(function () {
  'use strict';
  const MEMORYQ = (window.VISTR_MEMORYQ || 'https://memoryq.com').replace(/\/$/, '');

  // Where to send someone to sign in; they come right back to this same page afterwards.
  function signInUrl() {
    const back = location.origin + location.pathname + location.search;
    return `${MEMORYQ}/login?app=vistr&return=${encodeURIComponent(back)}`;
  }

  // Call this once, early, on every page load. If the URL has a one-time code (we just came
  // back from memoryq.com), swap it for a Vistr sign-in and remember it on this device.
  // Returns the sign-in result ({token, player, isNew, ...}), or null if there was no code,
  // or if the code could not be used (expired, already used, server unreachable).
  async function consumeReturnCode() {
    const m = /[#&]mq=([A-Za-z0-9_-]{20,})/.exec(location.hash);
    if (!m) return null;
    const code = m[1];
    try { history.replaceState(null, '', location.pathname + location.search); } catch (_) { /* ignore */ }
    try {
      const res = await fetch('/api/auth/memoryq', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.token) return null;
      try {
        localStorage.setItem('vistr.token', d.token);
        localStorage.setItem('vistr.mode', 'live');
        if (d.player && d.player.code) localStorage.setItem('vistr.lastId', d.player.code);
        if (d.player && d.player.email && !/@(users|bots)\.memoryq\.com$/i.test(d.player.email)) localStorage.setItem('vistr.lastEmail', d.player.email);
      } catch (_) { /* private window: signed in for this page load only */ }
      return d;
    } catch (_) { return null; }
  }

  window.MemoryqAuth = { signInUrl, consumeReturnCode };
})();
