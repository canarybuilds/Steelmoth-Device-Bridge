/**
 * Built-in lightweight Live Human Viewer + "Take Control" lock.
 * Served at GET /viewer so the human owner can inspect the screen and enter passwords/2FA directly
 * without exposing secrets to agents. Supports seamless one-time session tickets (#ticket=...)
 * minted by Steelmoth as well as direct Shared Secret sign-in over Tailscale.
 */

export function renderViewerHtml(opts: { bridgeName: string; takeoverActive: boolean }): string {
  const safeName = opts.bridgeName.replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeName} — Live Viewer</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f1115; color: #e6e8ec; display: flex; flex-direction: column; min-height: 100vh; }
    header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 18px; border-bottom: 1px solid #232732; background: #161922; flex-wrap: wrap; }
    .title { font-weight: 600; font-size: 15px; display: flex; align-items: center; gap: 8px; }
    .badge { font-size: 12px; padding: 3px 9px; border-radius: 999px; background: #232838; }
    .badge.locked { background: #78350f; color: #fde68a; }
    .badge.agent { background: #14532d; color: #bbf7d0; }
    .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    button { border: 1px solid #32384a; background: #222736; color: #f3f4f6; padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 13px; }
    button.primary { background: #2563eb; border-color: #2563eb; }
    button.warn { background: #d97706; border-color: #d97706; color: #fff; }
    main { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 18px; gap: 14px; }
    .phone-frame { position: relative; border: 2px solid #2b3142; border-radius: 18px; overflow: hidden; background: #0b0d12; max-width: 420px; width: 100%; min-height: 360px; display: flex; align-items: center; justify-content: center; box-shadow: 0 18px 40px rgba(0,0,0,0.45); }
    .phone-frame img { display: none; width: 100%; height: auto; cursor: crosshair; user-select: none; }
    .phone-frame img.ready { display: block; }
    .status-msg { padding: 24px; text-align: center; font-size: 13px; color: #9ca3af; line-height: 1.5; }
    .bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; max-width: 420px; width: 100%; }
    .bar.hidden { display: none; }
    input[type="text"], input[type="password"] { flex: 1; background: #181c26; color: #f3f4f6; border: 1px solid #2e3445; border-radius: 8px; padding: 7px 10px; font-size: 13px; }
    .note { font-size: 12px; color: #9ca3af; max-width: 460px; text-align: center; }
  </style>
</head>
<body>
  <header>
    <div class="title">
      <span>${safeName}</span>
      <span id="lockBadge" class="badge ${opts.takeoverActive ? 'locked' : 'agent'}">${opts.takeoverActive ? 'Owner in Control (Agents Blocked)' : 'Agents Permitted'}</span>
    </div>
    <div class="controls">
      <button id="takeoverBtn" class="${opts.takeoverActive ? 'primary' : 'warn'}">${opts.takeoverActive ? 'Return Control to Agents' : 'Take Control (Lock Agents)'}</button>
      <button id="backBtn">Back</button>
      <button id="homeBtn">Home</button>
      <button id="refreshBtn">Refresh</button>
    </div>
  </header>
  <main>
    <div id="authBar" class="bar">
      <input id="tokenInput" type="password" placeholder="Bridge Shared Secret (saved in sessionStorage)" />
      <button id="connectBtn" class="primary">Connect</button>
    </div>
    <div class="phone-frame">
      <div id="statusBox" class="status-msg">Connecting to mobile device…</div>
      <img id="screen" alt="Live mobile device screen" />
    </div>
    <form id="typeForm" class="bar">
      <input id="typeInput" type="text" placeholder="Type text directly onto device (never logged to agents)" autocomplete="off" />
      <button type="submit">Send Text</button>
    </form>
    <div class="note">
      Click <strong>Take Control</strong> before typing passwords, 2FA codes, or solving captchas — all agent MCP calls and screenshots are immediately blocked until you click Return Control.
    </div>
  </main>
  <script>
    const authBarEl = document.getElementById('authBar');
    const tokenEl = document.getElementById('tokenInput');
    const imgEl = document.getElementById('screen');
    const statusEl = document.getElementById('statusBox');
    const badgeEl = document.getElementById('lockBadge');
    const takeoverBtn = document.getElementById('takeoverBtn');

    let takeover = ${opts.takeoverActive ? 'true' : 'false'};
    let devW = 1080, devH = 1920;

    function showStatus(msg) {
      imgEl.classList.remove('ready');
      statusEl.style.display = 'block';
      statusEl.textContent = msg;
    }

    function showFrame(src) {
      statusEl.style.display = 'none';
      imgEl.src = src;
      imgEl.classList.add('ready');
    }

    function activeToken() {
      return (sessionStorage.getItem('smdb_viewer_token') || tokenEl.value || '').trim();
    }

    function authHeaders() {
      const t = activeToken();
      return t ? { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
    }

    function updateLockUi(active) {
      takeover = active;
      badgeEl.textContent = active ? 'Owner in Control (Agents Blocked)' : 'Agents Permitted';
      badgeEl.className = 'badge ' + (active ? 'locked' : 'agent');
      takeoverBtn.textContent = active ? 'Return Control to Agents' : 'Take Control (Lock Agents)';
      takeoverBtn.className = active ? 'primary' : 'warn';
    }

    async function bootstrapAuth() {
      const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
      const searchParams = new URLSearchParams(location.search);
      const ticket = hashParams.get('ticket') || searchParams.get('ticket');
      if (searchParams.get('token')) {
        sessionStorage.setItem('smdb_token', searchParams.get('token'));
      }
      if (ticket || searchParams.get('token') || searchParams.get('ticket')) {
        history.replaceState({}, '', location.pathname);
      }
      tokenEl.value = sessionStorage.getItem('smdb_token') || '';

      if (ticket) {
        try {
          const ex = await fetch('/viewer/exchange', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket }),
          });
          if (ex.ok) {
            const j = await ex.json();
            if (j.viewerToken) {
              sessionStorage.setItem('smdb_viewer_token', j.viewerToken);
              authBarEl.classList.add('hidden');
            }
          }
        } catch {}
      } else if (sessionStorage.getItem('smdb_viewer_token')) {
        authBarEl.classList.add('hidden');
      }

      if (!activeToken()) {
        showStatus('Enter your Bridge Shared Secret above (or click Live Viewer from Steelmoth Settings > Plugins) to connect.');
        return;
      }
      await loadFrame();
    }

    async function loadFrame() {
      const t = activeToken();
      if (!t) return;
      try {
        const res = await fetch('/viewer/frame', { headers: { Authorization: 'Bearer ' + t } });
        if (res.status === 401 || res.status === 403) {
          sessionStorage.removeItem('smdb_viewer_token');
          authBarEl.classList.remove('hidden');
          showStatus('Session expired or unauthorized. Click Live Viewer in Steelmoth again or enter the Bridge Shared Secret.');
          return;
        }
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          showStatus(err.error || 'Could not capture mobile screen right now.');
          return;
        }
        const data = await res.json();
        updateLockUi(Boolean(data.takeoverActive));
        if (data.connected === false) {
          showStatus(data.detail || (data.booting ? 'Android emulator is booting up (30–60s on first start)…' : 'Mobile device is disconnected.'));
          return;
        }
        if (data.width) devW = data.width;
        if (data.height) devH = data.height;
        if (data.imageDataUrl) showFrame(data.imageDataUrl);
      } catch {
        showStatus('Waiting for Device Bridge gateway…');
      }
    }

    document.getElementById('connectBtn').onclick = () => {
      sessionStorage.removeItem('smdb_viewer_token');
      sessionStorage.setItem('smdb_token', tokenEl.value.trim());
      loadFrame();
    };
    document.getElementById('refreshBtn').onclick = loadFrame;
    takeoverBtn.onclick = async () => {
      const res = await fetch('/takeover', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ active: !takeover }) });
      if (res.ok) { const j = await res.json(); updateLockUi(Boolean(j.takeoverActive)); }
    };
    document.getElementById('backBtn').onclick = () => fetch('/viewer/input', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ kind: 'key', key: 'back' }) }).then(loadFrame);
    document.getElementById('homeBtn').onclick = () => fetch('/viewer/input', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ kind: 'key', key: 'home' }) }).then(loadFrame);
    imgEl.onclick = (ev) => {
      const rect = imgEl.getBoundingClientRect();
      const x = Math.round(((ev.clientX - rect.left) / rect.width) * devW);
      const y = Math.round(((ev.clientY - rect.top) / rect.height) * devH);
      fetch('/viewer/input', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ kind: 'tap', x, y }) }).then(() => setTimeout(loadFrame, 250));
    };
    document.getElementById('typeForm').onsubmit = (ev) => {
      ev.preventDefault();
      const inp = document.getElementById('typeInput');
      const text = inp.value;
      if (!text) return;
      inp.value = '';
      fetch('/viewer/input', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ kind: 'type', text }) }).then(() => setTimeout(loadFrame, 250));
    };

    bootstrapAuth();
    setInterval(loadFrame, 2000);
  </script>
</body>
</html>`;
}
