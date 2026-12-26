export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Dispatch — Real-Time Delivery Backend</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0e14;
      --card: #121722;
      --border: #232c3d;
      --text: #eef2f7;
      --muted: #8b98ad;
      --accent: #ef4444;
      --accent-soft: rgba(239, 68, 68, 0.14);
      --green: #22c55e;
      --amber: #f59e0b;
      --blue: #3b82f6;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, sans-serif;
      background: radial-gradient(circle at top right, rgba(239,68,68,0.08), transparent 40%), var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 1080px; margin: 0 auto; padding: 32px 20px 64px; }
    header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 16px; margin-bottom: 28px; padding-bottom: 20px; border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 26px; letter-spacing: -0.02em; display: flex; align-items: center; gap: 10px; }
    .dot { width: 10px; height: 10px; border-radius: 999px; background: var(--green); box-shadow: 0 0 10px var(--green); }
    .sub { color: var(--muted); font-size: 14px; margin-top: 4px; }
    .links { display: flex; gap: 10px; flex-wrap: wrap; }
    .btn {
      display: inline-flex; align-items: center; gap: 6px; padding: 9px 14px;
      border-radius: 8px; border: 1px solid var(--border); background: var(--card);
      color: var(--text); text-decoration: none; font-size: 13px; font-weight: 500;
      cursor: pointer; transition: border-color 0.15s;
    }
    .btn:hover { border-color: var(--accent); }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-bottom: 24px; }
    .card {
      background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px;
    }
    .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }
    .value { font-size: 28px; font-weight: 700; margin-top: 6px; font-variant-numeric: tabular-nums; }
    .row { display: grid; grid-template-columns: 1.2fr 1fr; gap: 16px; }
    @media (max-width: 820px) { .row { grid-template-columns: 1fr; } }
    h2 { margin: 0 0 12px; font-size: 16px; }
    .badge {
      display: inline-block; padding: 3px 8px; border-radius: 999px; font-size: 11px;
      background: var(--accent-soft); color: #fca5a5; font-weight: 600;
    }
    input {
      background: #0d121b; border: 1px solid var(--border); color: var(--text);
      padding: 8px 10px; border-radius: 8px; font-size: 13px; width: 100%;
    }
    .form-row { display: flex; gap: 8px; margin-bottom: 10px; }
    pre {
      background: #080b10; border: 1px solid var(--border); border-radius: 8px;
      padding: 12px; font-size: 12px; overflow: auto; max-height: 260px; color: #cbd5e1; margin: 0;
    }
    ul.endpoints { list-style: none; padding: 0; margin: 0; display: grid; gap: 7px; font-size: 13px; }
    ul.endpoints li { display: flex; justify-content: space-between; gap: 8px; padding: 6px 8px; border-radius: 6px; background: #0d121b; }
    code { color: #fca5a5; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .method { color: var(--green); font-weight: 700; font-size: 11px; min-width: 42px; display: inline-block; }
    .method.post { color: var(--blue); }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1><span class="dot"></span> Tomato Dispatch</h1>
        <div class="sub">Real-time food delivery order, queue-driven dispatch, tracking, payments &amp; AI support API</div>
      </div>
      <div class="links">
        <a class="btn primary" href="/docs">OpenAPI Docs (/docs)</a>
        <a class="btn" href="/openapi.json">OpenAPI JSON</a>
        <a class="btn" href="/health">Health</a>
        <a class="btn" href="/api/ops/surge">Surge Status</a>
      </div>
    </header>

    <section class="grid">
      <div class="card"><div class="label">Total Orders</div><div class="value" id="m-orders">—</div></div>
      <div class="card"><div class="label">Online Riders</div><div class="value" id="m-riders">—</div></div>
      <div class="card"><div class="label">Free Slots</div><div class="value" id="m-slots">—</div></div>
      <div class="card"><div class="label">Surge Multiplier</div><div class="value" id="m-surge">1.0x</div></div>
      <div class="card"><div class="label">Batched Offers</div><div class="value" id="m-batched">—</div></div>
      <div class="card"><div class="label">Pending Jobs</div><div class="value" id="m-jobs">—</div></div>
    </section>

    <section class="row">
      <div class="card">
        <h2>Live Order SSE Stream</h2>
        <div class="form-row">
          <input id="order-id" placeholder="Order ID (ord_...)" />
          <input id="jwt-token" placeholder="JWT Bearer token" />
          <button class="btn primary" onclick="startStream()">Track</button>
        </div>
        <pre id="stream-log">Paste an order ID and customer/rider/admin JWT to subscribe to live SSE events...</pre>
      </div>

      <div class="card">
        <h2>API Contract <span class="badge">Cloudflare Workers + DO SQLite</span></h2>
        <ul class="endpoints">
          <li><span><span class="method post">POST</span> <code>/api/orders</code></span><span>Idempotent create</span></li>
          <li><span><span class="method post">POST</span> <code>/api/orders/:id/status</code></span><span>State machine</span></li>
          <li><span><span class="method">GET</span> <code>/api/orders/:id</code></span><span>Order + ETA</span></li>
          <li><span><span class="method">GET</span> <code>/api/orders/:id/track</code></span><span>Live SSE stream</span></li>
          <li><span><span class="method">GET</span> <code>/api/orders/:id/ws</code></span><span>Live WebSocket</span></li>
          <li><span><span class="method post">POST</span> <code>/api/riders/:id/location</code></span><span>5s GEO ping</span></li>
          <li><span><span class="method">GET</span> <code>/api/riders/:id/offers</code></span><span>Pending offers</span></li>
          <li><span><span class="method post">POST</span> <code>/api/riders/:id/offers/:offerId/accept</code></span><span>Atomic accept</span></li>
          <li><span><span class="method post">POST</span> <code>/api/payments/webhook</code></span><span>HMAC-SHA256</span></li>
          <li><span><span class="method post">POST</span> <code>/api/support/ask</code></span><span>AI tool-calling</span></li>
          <li><span><span class="method post">POST</span> <code>/api/eval/actors</code></span><span>Eval actor seed</span></li>
        </ul>
      </div>
    </section>
  </div>

  <script>
    let es = null;
    async function refreshSurge() {
      try {
        const res = await fetch('/api/ops/surge');
        if (!res.ok) return;
        const d = await res.json();
        document.getElementById('m-surge').textContent = (d.surge_multiplier || 1).toFixed(2) + 'x';
        document.getElementById('m-riders').textContent = d.online_riders ?? '—';
        document.getElementById('m-slots').textContent = d.free_rider_slots ?? '—';
      } catch {}
    }
    refreshSurge();
    setInterval(refreshSurge, 5000);

    function startStream() {
      const id = document.getElementById('order-id').value.trim();
      const token = document.getElementById('jwt-token').value.trim();
      const log = document.getElementById('stream-log');
      if (!id || !token) { log.textContent = 'Enter both Order ID and JWT token.'; return; }
      if (es) es.close();
      log.textContent = 'Connecting to /api/orders/' + id + '/track ...\\n';
      es = new EventSource('/api/orders/' + encodeURIComponent(id) + '/track?token=' + encodeURIComponent(token));
      ['snapshot', 'status', 'location', 'offer', 'payment', 'heartbeat'].forEach(ev => {
        es.addEventListener(ev, e => {
          log.textContent = '[' + ev + '] ' + e.data + '\\n' + log.textContent;
        });
      });
      es.onerror = () => {
        log.textContent = '[error] Stream interrupted or unauthorized.\\n' + log.textContent;
      };
    }
  </script>
</body>
</html>`;
}
