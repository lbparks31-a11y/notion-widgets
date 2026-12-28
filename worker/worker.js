const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

const GITHUB_REPO = 'lbparks31-a11y/notion-widgets';
const GITHUB_API  = 'https://api.github.com';

async function ghGet(path, token) {
  const r = await fetch(`${GITHUB_API}/repos/${GITHUB_REPO}/contents/${path}`, {
    headers: {
      'Authorization': `token ${token}`,
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'lb-widget-sync',
    },
  });
  if (!r.ok) throw new Error(`GitHub GET ${path} failed: ${r.status}`);
  return r.json();
}

async function ghPut(path, message, content, sha, token) {
  const r = await fetch(`${GITHUB_API}/repos/${GITHUB_REPO}/contents/${path}`, {
    method: 'PUT',
    headers: {
      'Authorization': `token ${token}`,
      'Accept': 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
      'User-Agent': 'lb-widget-sync',
    },
    body: JSON.stringify({ message, content: btoa(unescape(encodeURIComponent(content))), sha }),
  });
  if (!r.ok) {
    const err = await r.text();
    throw new Error(`GitHub PUT ${path} failed: ${r.status} ${err}`);
  }
  return r.json();
}

function decodeGhContent(raw) {
  return decodeURIComponent(escape(atob(raw.replace(/\n/g, ''))));
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: CORS });

    const url = new URL(request.url);
    let body;
    try { body = await request.json(); }
    catch { return new Response(JSON.stringify({ error: 'Bad JSON' }), { status: 400, headers: CORS }); }

    // ── Complete a to-do ─────────────────────────────────────────────────────
    if (url.pathname === '/complete-todo') {
      const { pageId } = body;
      if (!pageId) return new Response(JSON.stringify({ error: 'pageId required' }), { status: 400, headers: CORS });

      // 1. Mark done in Notion
      const nR = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${env.NOTION_TOKEN}`,
          'Notion-Version': '2022-06-28',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ properties: { Done: { checkbox: true } } }),
      });
      if (!nR.ok) {
        const err = await nR.text();
        return new Response(JSON.stringify({ error: `Notion error: ${err}` }), { status: 502, headers: CORS });
      }

      // 2. Remove from todos.json
      const file = await ghGet('todos.json', env.GITHUB_TOKEN);
      const todos = JSON.parse(decodeGhContent(file.content));
      todos.categories = todos.categories.map(cat => ({
        ...cat,
        todos: cat.todos.filter(t => t.id !== pageId),
      }));
      todos.last_sync = new Date().toISOString();
      await ghPut('todos.json', `complete todo ${pageId.slice(0, 8)}`, JSON.stringify(todos, null, 2), file.sha, env.GITHUB_TOKEN);

      return new Response(JSON.stringify({ ok: true }), { headers: CORS });
    }

    // ── Log steps ────────────────────────────────────────────────────────────
    if (url.pathname === '/log-steps') {
      const { date, steps, miles, weight, notes } = body;
      if (!date || !steps) return new Response(JSON.stringify({ error: 'date and steps required' }), { status: 400, headers: CORS });

      const file = await ghGet('walking_log.json', env.GITHUB_TOKEN);
      const log  = JSON.parse(decodeGhContent(file.content));

      if (!log.days) log.days = {};
      log.days[date] = {
        steps: parseInt(steps),
        at: new Date().toISOString(),
        ...(miles  ? { miles:  parseFloat(miles)  } : {}),
        ...(weight ? { weight: parseFloat(weight) } : {}),
        ...(notes  ? { notes                      } : {}),
      };
      if (weight) log.current_weight = parseFloat(weight);
      log.last_sync = new Date().toISOString();

      await ghPut('walking_log.json', `log ${parseInt(steps).toLocaleString()} steps for ${date}`, JSON.stringify(log, null, 2), file.sha, env.GITHUB_TOKEN);

      return new Response(JSON.stringify({ ok: true }), { headers: CORS });
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: CORS });
  },
};
