// Auto-Sync: schreibt Verschiebungen + Ist-Einträge (ohne Notizen) nach coach/app-state.json im Repo,
// damit der Coach sie beim täglichen Abgleich sieht. Token bleibt nur auf diesem Gerät.
const CFG_KEY = 'trainingapp.ghsync';
const REPO = 'fabianzeebe/trainingapp';
const BRANCH = 'main';
const PATH = 'coach/app-state.json';
const API = `https://api.github.com/repos/${REPO}/contents/${PATH}`;

export function config() {
  try {
    return JSON.parse(localStorage.getItem(CFG_KEY) || 'null') || {};
  } catch {
    return {};
  }
}
function setConfig(c) {
  try {
    localStorage.setItem(CFG_KEY, JSON.stringify(c));
  } catch {}
}
export const enabled = () => !!config().token;
export function setToken(token) {
  const c = config();
  if (token) c.token = token.trim();
  else {
    delete c.token;
    delete c.lastHash;
  }
  delete c.error;
  setConfig(c);
}

// Gleiches Format wie `node tools/coach.mjs sync` – Notizen bleiben privat (Repo ist öffentlich).
export function payload(state, plan) {
  const strip = ({ note, ...rest }) => rest;
  const actuals = Object.fromEntries(Object.entries(state.actuals || {}).map(([k, v]) => [k, strip(v)]));
  const extras = Object.fromEntries(Object.entries(state.extras || {}).map(([d, list]) => [d, (list || []).map(strip)]));
  return { planVersion: plan?.version ?? null, overrides: state.overrides || {}, actuals, extras, settings: state.settings || {} };
}

const hash = (s) => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return String(h);
};
const b64 = (s) => {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

let timer = null;
let running = null;
let pending = null;
let rerun = false;

// Nach jeder Änderung aufrufen – schreibt gebündelt nach ein paar Sekunden.
export function schedule(getData, delay = 4000) {
  if (!enabled()) return;
  pending = getData;
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    push();
  }, delay);
}
export function flush() {
  if (pending && timer) {
    clearTimeout(timer);
    timer = null;
    push();
  }
}

export async function push({ force = false, getData = pending } = {}) {
  const c = config();
  if (!c.token || !getData) return { ok: false, skipped: true };
  if (running) {
    rerun = true;
    return running;
  }
  running = (async () => {
    const data = getData();
    const body = JSON.stringify(data);
    const hsh = hash(body);
    if (!force && hsh === c.lastHash) return { ok: true, unchanged: true };
    const headers = { Authorization: `Bearer ${c.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    const content = JSON.stringify({ at: new Date().toISOString(), source: 'app', ...data }, null, 1) + '\n';
    for (let attempt = 0; attempt < 2; attempt++) {
      const cur = await fetch(`${API}?ref=${BRANCH}&t=${Date.now()}`, { headers, cache: 'no-store' });
      if (cur.status === 401 || cur.status === 403) throw new Error('Token ungültig oder ohne Schreibrecht');
      const sha = cur.ok ? (await cur.json()).sha : undefined;
      const res = await fetch(API, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'App: Stand synchronisiert', content: b64(content), sha, branch: BRANCH }),
      });
      if (res.ok) {
        setConfig({ ...config(), lastHash: hsh, lastAt: new Date().toISOString(), error: null });
        return { ok: true };
      }
      if (res.status === 401 || res.status === 403) throw new Error('Token ungültig oder ohne Schreibrecht');
      if (res.status !== 409 && res.status !== 422) throw new Error(`GitHub-Fehler ${res.status}`);
    }
    throw new Error('Konflikt beim Schreiben – später erneut');
  })()
    .catch((e) => {
      setConfig({ ...config(), error: e.message || String(e), errorAt: new Date().toISOString() });
      return { ok: false, error: e.message || String(e) };
    })
    .finally(() => {
      running = null;
      if (rerun) {
        rerun = false;
        setTimeout(() => push(), 1000);
      }
    });
  return running;
}
