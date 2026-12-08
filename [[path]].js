// AI Rizzy backend (Cloudflare Pages Function). Handles: /api/me, /api/ask, /api/redeem, /api/admin
const HOUR = 36e5, DAY = 864e5;
const PLAN = { free: 5, pro: 10, price: 10, days: 30 };
const MODELS = {
  gemini: { label: 'Gemma 4', key: 'GEMINI_API_KEY', env: 'GEMINI_MODEL', def: 'gemma-4-31b-it', fb: 'gemini-2.5-flash' },
  meta: { label: 'Groq Llama', key: 'GROQ_API_KEY', env: 'GROQ_MODEL', def: 'llama-3.3-70b-versatile', fb: 'llama-3.1-8b-instant' },
};
const J = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...h } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = a => (Array.isArray(a) ? a : [])
  .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
  .slice(-8).map(m => ({ role: m.role, content: m.content.slice(0, 8000) }));

async function raw(id, name, key, msgs) {
  let r, j;
  if (id === 'gemini') {
    r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(name)}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: msgs.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), generationConfig: { maxOutputTokens: 2048 } }),
      signal: AbortSignal.timeout(28000),
    });
  } else {
    r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: name, messages: msgs, max_tokens: 1500 }), signal: AbortSignal.timeout(28000),
    });
  }
  try { j = await r.json(); } catch { j = {}; }
  if (!r.ok) { const e = new Error(j.error?.message || 'HTTP ' + r.status); e.status = r.status; throw e; }
  let t;
  if (id === 'gemini') {
    if (j.promptFeedback?.blockReason) return "I can't help with that one. Please try rephrasing your question.";
    t = (j.candidates?.[0]?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
  } else t = (j.choices?.[0]?.message?.content || '').trim();
  if (!t) { const e = new Error('empty reply'); e.status = 502; throw e; }
  return t;
}

// Tries the main model, retries once if busy, then falls back to a backup model
async function callModel(id, msgs, env) {
  const m = MODELS[id], key = env[m.key];
  const names = [...new Set([env[m.env] || m.def, m.fb])];
  let last;
  for (const name of names) {
    for (let a = 0; a < 2; a++) {
      try { return await raw(id, name, key, msgs); }
      catch (e) {
        last = e; console.error(id, name, e.status, e.message);
        if (e.status === 401) throw e;
        const retry = !e.status || e.status === 429 || e.status >= 500;
        if (retry && a === 0) { await sleep(800); continue; }
        break;
      }
    }
  }
  throw last;
}

async function status(env, dev) {
  const now = Date.now();
  let plan = 'free', exp = 0;
  const s = await env.RL.get('sub:' + dev, 'json');
  if (s) { const r = await env.RL.get('utr:' + s.utr, 'json'); if (r && r.dev === dev && r.status === 'active' && r.exp > now) { plan = 'pro'; exp = r.exp; } }
  let u = await env.RL.get('u:' + dev, 'json');
  if (!u || now - u.s >= HOUR) u = { c: 0, s: now };
  return { plan, exp, u, limit: plan === 'pro' ? PLAN.pro : PLAN.free };
}
function pub(st, env) {
  const left = Math.max(0, st.limit - st.u.c);
  return {
    plan: st.plan, exp: st.exp, limit: st.limit, used: Math.min(st.u.c, st.limit), remaining: left,
    resetMin: st.u.c > 0 ? Math.max(1, Math.ceil((st.u.s + HOUR - Date.now()) / 60000)) : 0,
    price: PLAN.price, providers: Object.fromEntries(Object.keys(MODELS).map(k => [k, !!env[MODELS[k].key]])),
  };
}
const saveU = (env, dev, u) => env.RL.put('u:' + dev, JSON.stringify(u), { expirationTtl: 3700 });

async function admin(request, env) {
  if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return J({ message: 'Wrong admin key.' }, 401);
  if (request.method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const k = 'utr:' + String(b.utr || '');
    const r = await env.RL.get(k, 'json');
    if (!r) return J({ message: 'Not found.' }, 404);
    r.status = b.action === 'revoke' ? 'revoked' : 'active';
    await env.RL.put(k, JSON.stringify(r), { metadata: { at: r.at, exp: r.exp, status: r.status } });
    return J({ ok: true });
  }
  const l = await env.RL.list({ prefix: 'utr:', limit: 500 });
  return J({ rows: l.keys.map(k => ({ utr: k.name.slice(4), ...(k.metadata || {}) })).sort((a, b) => (b.at || 0) - (a.at || 0)) });
}

export async function onRequest({ request, env, params }) {
  try {
    const route = [].concat(params.path || []).join('/');
    const url = new URL(request.url);
    if (request.method === 'POST') {
      const o = request.headers.get('Origin');
      if (o && new URL(o).host !== url.host) return J({ message: 'Not allowed.' }, 403);
    }
    if (!env.RL) return J({ setup: false, message: 'The site is not fully set up yet (storage is missing).' }, 503);
    if (route === 'admin') return await admin(request, env);

    let dev = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)rz_id=([0-9a-f-]{36})/)?.[1];
    const h = {};
    if (!dev) { dev = crypto.randomUUID(); h['Set-Cookie'] = `rz_id=${dev}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`; }

    if (route === 'me' && request.method === 'GET') return J(pub(await status(env, dev), env), 200, h);

    if (route === 'redeem' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const utr = String(b.utr || '').replace(/\s/g, '');
      if (!/^\d{12}$/.test(utr)) return J({ message: 'The UTR must be exactly 12 digits. You can find it in your UPI app under the payment details.' }, 400, h);
      const ak = 'rd:' + dev, tries = parseInt((await env.RL.get(ak)) || '0', 10);
      if (tries >= 5) return J({ message: 'Too many attempts today. Please try again tomorrow.' }, 429, h);
      await env.RL.put(ak, String(tries + 1), { expirationTtl: 86400 });
      const now = Date.now();
      let r = await env.RL.get('utr:' + utr, 'json');
      if (r) {
        if (r.status !== 'active') return J({ message: 'This payment could not be verified. Please contact the site owner.' }, 403, h);
        if (r.exp <= now) return J({ message: 'This payment has already been used and its 30 days are over. Please pay again to renew.' }, 409, h);
        r.dev = dev;
      } else r = { dev, at: now, exp: now + PLAN.days * DAY, status: 'active' };
      await env.RL.put('utr:' + utr, JSON.stringify(r), { metadata: { at: r.at, exp: r.exp, status: r.status } });
      await env.RL.put('sub:' + dev, JSON.stringify({ utr }));
      return J({ me: pub(await status(env, dev), env) }, 200, h);
    }

    if (route === 'ask' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const q = String(b.q || '').trim().slice(0, 4000);
      if (!q) return J({ message: 'Please type a question first.' }, 400, h);
      const want = Array.isArray(b.models) ? b.models : Object.keys(MODELS);
      const ids = Object.keys(MODELS).filter(id => want.includes(id) && env[MODELS[id].key]);
      if (!ids.length) return J({ message: 'No AI model is available right now.' }, 503, h);

      const st = await status(env, dev);
      if (st.u.c >= st.limit) {
        return J({ message: `You have used all ${st.limit} requests for this hour. It resets in ${pub(st, env).resetMin} min.`, me: pub(st, env) }, 429, h);
      }
      st.u.c++; await saveU(env, dev, st.u);   // reserve first so parallel clicks cannot skip the limit

      const answers = {};
      await Promise.all(ids.map(async id => {
        const msgs = [...clean(b.history?.[id]), { role: 'user', content: q }];
        try { answers[id] = { text: await callModel(id, msgs, env) }; }
        catch (e) { answers[id] = { error: `${MODELS[id].label} is busy right now. Please try again in a moment.` }; }
      }));
      const ok = ids.filter(id => answers[id].text);
      if (!ok.length) { st.u.c = Math.max(0, st.u.c - 1); await saveU(env, dev, st.u); }  // failed questions are not counted

      let final;
      if (b.gangsta && ok.length) {
        const prompt = `Question: ${q}\n\nAnswers from different AI models:\n\n` + ok.map(id => `### ${MODELS[id].label}\n${answers[id].text.slice(0, 6000)}`).join('\n\n') +
          `\n\nWrite ONE clear, accurate final answer that combines the best parts. Fix any mistakes or disagreements. Reply with only the final answer.`;
        for (const id of ok) {
          try { final = { text: await callModel(id, [{ role: 'user', content: prompt }], env) }; break; } catch (e) { /* try next */ }
        }
        if (!final) final = { error: 'Could not write the combined answer this time. The separate answers are above.' };
      }
      return J({ answers, final, me: pub(st, env) }, 200, h);
    }
    return J({ message: 'Not found.' }, 404);
  } catch (e) {
    console.error(e);
    return J({ message: 'Something went wrong on our side. Please try again.' }, 500);
  }
}
