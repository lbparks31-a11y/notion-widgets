// lb-widget-sync Cloudflare Worker
//
// GET  /walking-data         → reads Daily Walking & Weight Log from Notion (no auth)
// GET  /todos                → reads active to-dos from Notion To-Dos DB (no auth)
// POST /todos/add            → creates a new to-do in Notion (requires x-worker-secret)
// POST /todos/complete       → marks a to-do Done=true in Notion (requires x-worker-secret)
// POST /complete-todo        → legacy: marks a Notion page Done + removes from todos.json (requires x-worker-secret)
// POST /log-steps            → appends a walking entry to walking_log.json (requires x-worker-secret)
//
// Secrets to set via `wrangler secret put`:
//   NOTION_TOKEN    — Libby's Notion integration token
//   GITHUB_TOKEN    — GitHub PAT with contents:write on lbparks31-a11y/notion-widgets
//   WORKER_SECRET   — random string; include as x-worker-secret header on POST requests

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-worker-secret',
};

const GITHUB_REPO    = 'lbparks31-a11y/notion-widgets';
const GITHUB_API     = 'https://api.github.com';
const WALKING_LOG_DB = '444154c0-da44-81d9-9ca4-d54b7e0f5acb';
const TODOS_DB       = '43d154c0-da44-81be-a813-d1b073f0c323';
const RECIPES_DB     = 'ccc154c0-da44-834d-9010-071c99a26671';
const HABITS_DB      = '448154c0-da44-817d-ab4f-c4b3bc40a4d1';

// Walking plan constants — only updated when the plan resets
const PLAN_START_DATE = '2027-01-01';
const START_WEIGHT    = 166.7;
const GOAL_WEIGHT     = 150;

// Notion category select value → widget column id
const CAT_MAP = {
  '🏠 Home':       'home',
  'Home':          'home',
  '📋 Life Admin': 'life',
  'Life Admin':    'life',
  '🎄 Seasonal':   'seasonal',
  'Seasonal':      'seasonal',
  '🌟 Libby':      'life',
  'Libby':         'life',
};

// Widget column id → Notion category name
const CAT_TO_NOTION = {
  home:     '🏠 Home',
  life:     '📋 Life Admin',
  seasonal: '🎄 Seasonal',
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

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

function requireSecret(request, env) {
  const provided = request.headers.get('x-worker-secret');
  if (!env.WORKER_SECRET || provided !== env.WORKER_SECRET) {
    return jsonResp({ error: 'Unauthorized' }, 401);
  }
  return null;
}

async function notionPost(path, body, token) {
  return fetch(`https://api.notion.com/v1${path}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

async function notionPatch(path, body, token) {
  return fetch(`https://api.notion.com/v1${path}`, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS });
    }

    const url = new URL(request.url);

    // ── GET /walking-data ─────────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/walking-data') {
      if (!env.NOTION_TOKEN) {
        return jsonResp({ error: 'NOTION_TOKEN not configured' }, 503);
      }

      const nResp = await notionPost(
        `/databases/${WALKING_LOG_DB}/query`,
        { sorts: [{ property: 'Date', direction: 'descending' }], page_size: 60 },
        env.NOTION_TOKEN,
      );

      if (!nResp.ok) {
        const err = await nResp.text();
        return jsonResp({ error: `Notion ${nResp.status}: ${err}` }, 502);
      }

      const nData = await nResp.json();
      const days  = {};
      let currentWeight = null;

      for (const page of nData.results) {
        const props   = page.properties;
        const dateVal = props?.Date?.date?.start;
        if (!dateVal) continue;

        const steps  = props?.Steps?.number;
        const miles  = props?.Miles?.number;
        const weight = props?.Weight?.number;
        const notes  = (props?.Notes?.rich_text || []).map(t => t.plain_text).join('');

        const entry = {};
        if (steps  != null) entry.steps  = steps;
        if (miles  != null) entry.miles  = miles;
        if (weight != null) {
          entry.weight = weight;
          if (currentWeight === null) currentWeight = weight;
        }
        if (notes) entry.notes = notes;

        if (Object.keys(entry).length > 0) days[dateVal] = entry;
      }

      return jsonResp({
        start_date:     PLAN_START_DATE,
        start_weight:   START_WEIGHT,
        current_weight: currentWeight ?? START_WEIGHT,
        goal_weight:    GOAL_WEIGHT,
        days,
      });
    }

    // ── GET /todos ────────────────────────────────────────────────────────────
    // Read-only. Returns active to-dos grouped by widget column.
    if (request.method === 'GET' && url.pathname === '/todos') {
      if (!env.NOTION_TOKEN) {
        return jsonResp({ error: 'NOTION_TOKEN not configured' }, 503);
      }

      const nResp = await notionPost(
        `/databases/${TODOS_DB}/query`,
        {
          filter: { property: 'Done', checkbox: { equals: false } },
          sorts:  [{ timestamp: 'created_time', direction: 'ascending' }],
          page_size: 100,
        },
        env.NOTION_TOKEN,
      );

      if (!nResp.ok) {
        const err = await nResp.text();
        return jsonResp({ error: `Notion ${nResp.status}: ${err}` }, 502);
      }

      const nData = await nResp.json();
      const result = { home: [], life: [], seasonal: [] };

      for (const page of nData.results) {
        const props = page.properties;
        const text  = (props?.Name?.title || []).map(t => t.plain_text).join('').trim();
        if (!text) continue;

        const catVal = props?.Category?.select?.name || '';
        const col    = CAT_MAP[catVal] || 'life';
        result[col].push({ id: page.id, text });
      }

      return jsonResp(result);
    }

    // ── GET /dinners-data ─────────────────────────────────────────────────────
    // Tries Notion first; falls back to dinners.json on GitHub Pages.
    // To enable live Notion: share The Organized Kitchen / Recipes DB with the Libby integration.
    if (request.method === 'GET' && url.pathname === '/dinners-data') {
      if (env.NOTION_TOKEN) {
        const nResp = await notionPost(
          `/databases/${RECIPES_DB}/query`,
          {
            filter:    { property: 'Make This Week', checkbox: { equals: true } },
            page_size: 20,
          },
          env.NOTION_TOKEN,
        );

        if (nResp.ok) {
          const nData = await nResp.json();
          const meals = {};
          for (const page of nData.results) {
            const props = page.properties;
            const name  = (props?.Recipes?.title || []).map(t => t.plain_text).join('').trim();
            const days  = (props?.Day?.multi_select || []).map(o => o.name);
            const pts   = props?.['WW Points']?.number ?? null;
            const link  = props?.URL?.url || '';
            for (const day of days) meals[day] = { name, points: pts, url: link };
          }
          return jsonResp({ meals, source: 'notion', updated: new Date().toISOString() });
        }
      }

      // Fall back to cached dinners.json on GitHub Pages
      try {
        const r = await fetch(
          'https://raw.githubusercontent.com/lbparks31-a11y/notion-widgets/master/dinners.json?t=' + Date.now(),
          { headers: { 'User-Agent': 'lb-widget-sync' } },
        );
        if (r.ok) {
          const data = await r.json();
          return jsonResp({ meals: data.meals || {}, source: 'cache', updated: data.updated });
        }
      } catch { /* fall through */ }

      return jsonResp({ meals: {}, source: 'error', error: 'No dinner data available' });
    }

    // ── GET /habits-data ──────────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/habits-data') {
      if (!env.NOTION_TOKEN) {
        return jsonResp({ error: 'NOTION_TOKEN not configured' }, 503);
      }

      // Mon–Sun of the current week (UTC)
      const now = new Date();
      const dow = now.getUTCDay(); // 0=Sun
      const monday = new Date(now);
      monday.setUTCDate(now.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
      monday.setUTCHours(0,0,0,0);
      const sunday = new Date(monday);
      sunday.setUTCDate(monday.getUTCDate() + 6);
      const fmt = d => d.toISOString().slice(0, 10);

      const nResp = await notionPost(
        `/databases/${HABITS_DB}/query`,
        {
          filter: {
            and: [
              { property: 'Date', date: { on_or_after:  fmt(monday) } },
              { property: 'Date', date: { on_or_before: fmt(sunday) } },
            ],
          },
          page_size: 14,
        },
        env.NOTION_TOKEN,
      );

      if (!nResp.ok) {
        const err = await nResp.text();
        return jsonResp({ error: `Notion ${nResp.status}: ${err}` }, 502);
      }

      const nData  = await nResp.json();
      const habits = {};

      for (const page of nData.results) {
        const props   = page.properties;
        const dateVal = props?.Date?.date?.start;
        if (!dateVal) continue;
        habits[dateVal] = {
          walk:     !!props?.Walk?.checkbox,
          water:    !!props?.Water?.checkbox,
          ww_track: !!props?.['WW Track']?.checkbox,
        };
      }

      return jsonResp({ habits, week_start: fmt(monday), week_end: fmt(sunday) });
    }

    // ── All other routes require POST + secret ────────────────────────────────
    if (request.method !== 'POST') {
      return jsonResp({ error: 'Method not allowed' }, 405);
    }

    const authErr = requireSecret(request, env);
    if (authErr) return authErr;

    let body;
    try { body = await request.json(); }
    catch { return jsonResp({ error: 'Bad JSON' }, 400); }

    // ── POST /todos/add ───────────────────────────────────────────────────────
    if (url.pathname === '/todos/add') {
      const { text, category } = body;
      if (!text || !category) return jsonResp({ error: 'text and category required' }, 400);

      const notionCat = CAT_TO_NOTION[category] || '📋 Life Admin';

      const nR = await fetch('https://api.notion.com/v1/pages', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.NOTION_TOKEN}`,
          'Notion-Version': '2022-06-28',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          parent: { database_id: TODOS_DB },
          properties: {
            Name:     { title: [{ text: { content: text } }] },
            Category: { select: { name: notionCat } },
            Done:     { checkbox: false },
          },
        }),
      });

      if (!nR.ok) {
        const err = await nR.text();
        return jsonResp({ error: `Notion error: ${err}` }, 502);
      }

      const page = await nR.json();
      return jsonResp({ ok: true, id: page.id });
    }

    // ── POST /todos/complete ──────────────────────────────────────────────────
    if (url.pathname === '/todos/complete') {
      const { pageId } = body;
      if (!pageId) return jsonResp({ error: 'pageId required' }, 400);

      const nR = await notionPatch(
        `/pages/${pageId}`,
        { properties: { Done: { checkbox: true } } },
        env.NOTION_TOKEN,
      );

      if (!nR.ok) {
        const err = await nR.text();
        return jsonResp({ error: `Notion error: ${err}` }, 502);
      }

      return jsonResp({ ok: true });
    }

    // ── POST /complete-todo (legacy) ──────────────────────────────────────────
    if (url.pathname === '/complete-todo') {
      const { pageId } = body;
      if (!pageId) return jsonResp({ error: 'pageId required' }, 400);

      const nR = await notionPatch(
        `/pages/${pageId}`,
        { properties: { Done: { checkbox: true } } },
        env.NOTION_TOKEN,
      );
      if (!nR.ok) {
        const err = await nR.text();
        return jsonResp({ error: `Notion error: ${err}` }, 502);
      }

      const file  = await ghGet('todos.json', env.GITHUB_TOKEN);
      const todos = JSON.parse(decodeGhContent(file.content));
      todos.categories = todos.categories.map(cat => ({
        ...cat,
        todos: cat.todos.filter(t => t.id !== pageId),
      }));
      todos.last_sync = new Date().toISOString();
      await ghPut('todos.json', `complete todo ${pageId.slice(0, 8)}`, JSON.stringify(todos, null, 2), file.sha, env.GITHUB_TOKEN);

      return jsonResp({ ok: true });
    }

    // ── POST /log-steps ───────────────────────────────────────────────────────
    if (url.pathname === '/log-steps') {
      const { date, steps, miles, weight, notes } = body;
      if (!date || !steps) return jsonResp({ error: 'date and steps required' }, 400);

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

      await ghPut(
        'walking_log.json',
        `log ${parseInt(steps).toLocaleString()} steps for ${date}`,
        JSON.stringify(log, null, 2),
        file.sha,
        env.GITHUB_TOKEN,
      );

      return jsonResp({ ok: true });
    }

    return jsonResp({ error: 'Not found' }, 404);
  },
};
