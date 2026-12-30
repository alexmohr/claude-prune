#!/usr/bin/env node
// claude-prune — recurring privacy cleanup for a claude.ai consumer account.
//
// What it does (mirrors the manual cleanup of 2026-11-02):
//   1. Chats:    deletes every chat past the age limit NOT attached to a project (chats with project_uuid are always kept;
//                additional name-based keeps via --keep="exact name,another")
//   2. Sessions: deletes every ARCHIVED Claude Code (claude.ai/code) session past the age limit; active sessions untouched
//   3. Triggers: optional — verifies/deletes trigger ids from a data-export routines file (--ids=export_routines.json)
//
// Login model: dedicated Chrome profile.
//   ./claude-prune --visible   # once (or when session expires): a Chrome window opens, log in, done
//   ./claude-prune             # dry-run: print what would be deleted, change nothing
//   ./claude-prune --yes       # actually delete
//   --headful                  # run the whole flow in a visible window (needed while Cloudflare blocks headless)
//   --older-than=N             # age limit for EVERY target, cloud and local: only items last updated >= N days ago
//                              #   are deleted (default 10); the --<target>-older-than flags override it. Not
//                              #   applied to --ids and --stored-sessions
//   --sessions-older-than=N    # age limit for archived code sessions only
//   --opencode                 # also prune the LOCAL OpenCode store (~/.local/share/opencode/opencode.db):
//   --opencode-older-than=N    #   sessions last updated >= N days ago (default 10); the current session and its
//   --opencode-vacuum          #   lineage are always kept; --opencode-vacuum reclaims DB space afterwards
//   --copilot                  # also prune the LOCAL GitHub Copilot CLI store (~/.copilot: session-store.db,
//   --copilot-older-than=N     #   session-state/, metadata cache); sessions older than N days (default 10)
//   --copilot-vscode           #   + delete stale Copilot Chat session files in VS Code workspaceStorage
//   --claude-code              # also prune the LOCAL Claude Code transcripts (~/.claude, ~/.claude-*); sessions
//   --claude-code-older-than=N #   older than N days (default 10); running sessions are always kept
//   --chatgpt                  # also prune a chatgpt.com account: every chat outside a project, archived AND
//                              #   non-archived; pinned chats are kept (same dedicated Chrome profile, its own
//                              #   one-time --visible login)
//   --artifacts                # also delete your own published claude.ai artifacts whose Claude Code session is
//                              #   archived or deleted (pinned, shared and session-less ones are kept)
//   --stored-sessions          # also request deletion of ALL server-side copies of your Claude Code sessions; no age
//                              #   limit possible, so --all leaves it out when --older-than=N is given
//   --all                      # shorthand for --artifacts --stored-sessions --opencode --copilot --claude-code --chatgpt
//                              #   (still a dry-run without --yes)
//
// No npm deps. Node >= 22. Google Chrome at /Applications (override with PRUNE_CHROME).
// Exit codes: 0 ok, 1 bad usage, 2 not logged in (run --visible), 3 chrome/cdp problem.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.PRUNE_PORT || 9333);
const PROFILE = process.env.PRUNE_PROFILE || path.join(os.homedir(), '.claude-prune-profile');
const CHROME = process.env.PRUNE_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const LOG_DIR = process.env.PRUNE_LOG_DIR || path.join(path.dirname(new URL(import.meta.url).pathname), 'logs');
const argv = process.argv.slice(2);
const YES = argv.includes('--yes');
// shorthand for every opt-in target; deliberately NOT --yes, --copilot-vscode or --opencode-vacuum
const ALL = argv.includes('--all');
let VISIBLE = argv.includes('--visible');
// a human asked for a window, so waiting for a manual login is reasonable; the automatic
// headful retry flips HEADFUL too and must never block an unattended run on a login prompt
const INTERACTIVE = VISIBLE || argv.includes('--headful');
let HEADFUL = argv.includes('--headful'); // run the whole prune in a visible window (Cloudflare blocks headless on some accounts)
const SKIP_CHATS = argv.includes('--no-chats');
const SKIP_SESSIONS = argv.includes('--no-sessions');
const KEEP = (argv.find(a => a.startsWith('--keep=')) || '').replace(/^--keep=/, '').split(',').map(s => s.trim()).filter(Boolean);
const IDS_FILE = (argv.find(a => a.startsWith('--ids=')) || '').replace(/^--ids=/, '');
// A bad or misplaced value must stop the run: NaN makes every age comparison false, which would
// select everything, and "--flag 30" without the "=" would silently fall back to the default.
const days = (flag, fallback) => {
  const arg = argv.find(a => a === flag || a.startsWith(flag + '='));
  if (arg === undefined) return fallback;
  const value = arg.slice(flag.length + 1);
  if (!/^\d+(\.\d+)?$/.test(value)) { console.error(`${flag} needs a number of days, e.g. ${flag}=10 (got "${arg}")`); process.exit(1); }
  return Number(value);
};
const AGE_ARG = days('--older-than', null);
const MAX_AGE = AGE_ARG ?? 10; // one default for cloud and local targets; the per-target flags override it
const SESS_MAX_AGE = days('--sessions-older-than', MAX_AGE);
// an item without a readable date is always kept
const oldEnough = (updated, maxAge) => {
  const t = Date.parse(updated || '');
  return Number.isFinite(t) && t < Date.now() - maxAge * 86400e3;
};
const OPENCODE = ALL || argv.includes('--opencode');           // also prune the local OpenCode session store (no browser)
const OPENCODE_VACUUM = argv.includes('--opencode-vacuum');
const OC_MAX_AGE = days('--opencode-older-than', MAX_AGE);
const OC_DB = process.env.PRUNE_OPENCODE_DB || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'opencode.db');
const COPILOT = ALL || argv.includes('--copilot');            // also prune the local GitHub Copilot CLI store (~/.copilot)
const CP_VSCODE = argv.includes('--copilot-vscode');   //   + old Copilot Chat sessions from VS Code workspaceStorage
const CP_MAX_AGE = days('--copilot-older-than', MAX_AGE);
const CP_DB = process.env.PRUNE_COPILOT_DB || path.join(os.homedir(), '.copilot', 'session-store.db');
const CP_HOME = path.dirname(CP_DB);
const CLAUDE_CODE = ALL || argv.includes('--claude-code');    // also prune the local Claude Code session transcripts
const CC_MAX_AGE = days('--claude-code-older-than', MAX_AGE);
const ARTIFACTS = ALL || argv.includes('--artifacts');        // also prune the user's own published claude.ai artifacts
// also request deletion of the server-side Claude Code session copies. The request cannot be limited by
// age, so an explicit --older-than must not reach it through --all
const STORED = argv.includes('--stored-sessions') || (ALL && !AGE_ARG);
const CHATGPT = ALL || argv.includes('--chatgpt');            // also prune chatgpt.com chats (archived and non-archived)
const VS_WS = process.env.PRUNE_VSCODE_WS || path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage');

fs.mkdirSync(LOG_DIR, { recursive: true });
const logPath = path.join(LOG_DIR, 'claude-prune-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log');
const log = (...a) => { const s = a.join(' '); console.log(s); fs.appendFileSync(logPath, s + '\n'); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- chrome lifecycle ----------
async function cdpVersion() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(3000) });
  return res.json();
}
async function ensureChrome(startUrl) {
  try { return await cdpVersion(); } catch {}
  fs.mkdirSync(PROFILE, { recursive: true });
  const child = spawn(CHROME, [
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${PORT}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    // Cloudflare binds cf_clearance to the user-agent: headless mode's default UA says
    // "HeadlessChrome", so a clearance minted by a --visible/--headful login is instantly
    // invalid for later headless runs (403 even though the profile IS logged in). Force one
    // uniform UA for every mode; keep the version in sync with the installed Chrome.
    '--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.8127.89 Safari/537.36',
    ...(VISIBLE || HEADFUL ? [] : ['--headless=new']),
    startUrl,
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  fs.writeFileSync(path.join(PROFILE, '.claude-prune.pid'), String(child.pid));
  for (let i = 0; i < 60; i++) { try { return await cdpVersion(); } catch { await sleep(500); } }
  throw new Error('Chrome did not expose CDP on port ' + PORT + '. Is the profile open in another Chrome? (one Chrome per profile dir)');
}
async function flushBrowserState() {
  // hand cookies back to Chrome and close it GRACEFULLY over CDP: a raw SIGTERM can drop
  // a just-acquired session cookie before it is persisted to the profile (lost login)
  try { await cdp('Storage.setCookies', { cookies: await cdp('Storage.getCookies') }); } catch {}
  try { await cdp('Browser.close'); } catch {}
}
// claude.ai's login cookie is SESSION-ONLY: Chrome's on-disk profile never keeps it across
// a close, so every fresh launch looked logged out. Vault the cookies locally in the
// profile dir (they never leave it) and re-inject them at the start of each run.
const COOKIE_VAULT = path.join(PROFILE, 'cookie-vault.json');
async function saveCookieVault() {
  try {
    const { cookies } = await cdp('Storage.getCookies');
    if (cookies?.length) fs.writeFileSync(COOKIE_VAULT, JSON.stringify(cookies, null, 1), { mode: 0o600 });
  } catch {}
}
async function restoreCookieVault() {
  try {
    const cookies = JSON.parse(fs.readFileSync(COOKIE_VAULT, 'utf8'));
    if (cookies.length) await cdp('Storage.setCookies', { cookies });
  } catch {}
}
async function killChrome() {
  const pidFile = path.join(PROFILE, '.claude-prune.pid');
  if (!fs.existsSync(pidFile)) return;
  try { process.kill(Number(fs.readFileSync(pidFile, 'utf8'))); } catch {}
  try { fs.unlinkSync(pidFile); } catch {}
  for (let i = 0; i < 10; i++) { try { await cdpVersion(); await sleep(400); } catch { return; } }
}

// ---------- CDP client over global WebSocket ----------
let ws, msgId = 0;
const pending = new Map();
function cdp(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
    setTimeout(() => { if (pending.delete(id)) reject(new Error('CDP timeout: ' + method)); }, 60000);
  });
}
async function connectCdp(wsUrl) {
  ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('WS connect failed'))); });
  ws.addEventListener('message', ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(JSON.stringify(m.error).slice(0, 200))); else resolve(m.result);
    }
  });
}
async function openTab(origin, startUrl) {
  let t, deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    const { targetInfos } = await cdp('Target.getTargets');
    t = targetInfos.find(x => x.type === 'page' && x.url.startsWith(origin));
    if (!t) { await cdp('Target.createTarget', { url: startUrl }); await sleep(1500); continue; }
    break;
  }
  if (!t) throw new Error('no ' + origin + ' tab materialized (network/offline? see the automation window with --visible)');
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  // wait until the page is actually on the site and loaded
  for (let i = 0; i < 40; i++) {
    try {
      const r = await cdp('Runtime.evaluate', { expression: 'JSON.stringify({href:location.href,done:document.readyState==="complete"})', returnByValue: true }, sessionId);
      const s = JSON.parse(r.result.value);
      if (s.done && s.href.startsWith(origin)) return sessionId;
    } catch {}
    await sleep(1000);
  }
  return sessionId;
}
async function evaluate(sid, expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, timeout: 55000 }, sid);
  if (r.exceptionDetails) throw new Error('page eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return JSON.parse(r.result.value);
}

// ---------- claude.ai backend calls (issued from the page so cookies apply) ----------
const B = 'https://claude.ai';
const hdr = org => `const H={accept:'application/json','anthropic-version':'2023-06-01','x-organization-uuid':'${org}','cache-control':'no-cache'};`;

async function loginCheck(sid) {
  return evaluate(sid, `(async()=>{try{const r=await fetch('${B}/api/organizations',{headers:{accept:'application/json'}});if(r.status!==200)return JSON.stringify({ok:false,status:r.status});const j=await r.json();return JSON.stringify({ok:true,org:(j&&j[0]&&j[0].uuid)||null});}catch(e){return JSON.stringify({ok:false,error:String(e)});}})()`);
}

async function listChats(sid, org) {
  const seen = new Map();
  // source 1: sidebar listing (the classic endpoint)
  const base = await evaluate(sid, `(async()=>{${hdr(org)}const r=await fetch('${B}/api/organizations/${org}/chat_conversations?view=sidebar&tree=false',{headers:H});if(r.status!==200)return JSON.stringify({error:'http '+r.status});const j=await r.json();const arr=Array.isArray(j)?j:(j.conversations||j.chat_conversations||[]);return JSON.stringify(arr.map(c=>({uuid:c.uuid,name:c.name||'',project:c.project_uuid||null,archived:!!c.is_archived,starred:!!c.is_starred,updated:c.updated_at||null,src:'sidebar'})));})()`);
  const merge = arr => { for (const c of (arr || [])) if (c && c.uuid && !seen.has(c.uuid)) seen.set(c.uuid, c); };
  if (base.error) return { error: base.error };
  merge(base);
  // sources 2+3: v2 endpoint variants for ARCHIVED and PINNED/STARRED chats —
  // these may not appear in the sidebar listing (learned from UI count mismatch).
  for (const variant of ['archived=true', 'starred=true&archived=false']) {
    for (let offset = 0; offset < 1000; offset += 100) {
      const v = await evaluate(sid, `(async()=>{${hdr(org)}const r=await fetch('${B}/api/organizations/${org}/chat_conversations_v2?limit=100&offset=${offset}&consistency=strong&${variant}',{headers:H});if(r.status!==200)return JSON.stringify({error:'http '+r.status});const j=await r.json();const arr=j.conversations||j.chat_conversations||(Array.isArray(j)?j:[]);return JSON.stringify(arr.map(c=>({uuid:c.uuid,name:c.name||'',project:c.project_uuid||null,archived:!!c.is_archived,starred:!!c.is_starred,updated:c.updated_at||null,src:'v2:${variant}'})));})()`);
      if (v.error) break; // endpoint variant unsupported — fine, sidebar may already cover it
      merge(v);
      if (!v.length) break;
    }
  }
  return { total: seen.size, items: [...seen.values()] };
}
const deleteChat = (sid, org, uuid) => evaluate(sid, `(async()=>{${hdr(org)}try{const r=await fetch('${B}/api/organizations/${org}/chat_conversations/${uuid}',{method:'DELETE',headers:H});return JSON.stringify({status:r.status});}catch(e){return JSON.stringify({error:String(e)});}})()`);

async function listArchivedSessions(sid, org) {
  return evaluate(sid, `(async()=>{${hdr(org)}let cursor=null,items=[],guard=0;while(guard++<60){let u='${B}/v1/code/sessions?statuses=archived&limit=100';if(cursor)u+='&cursor='+encodeURIComponent(cursor);const r=await fetch(u,{headers:H});if(r.status!==200)return JSON.stringify({error:'http '+r.status});const j=await r.json();const arr=j.data||j.sessions||(Array.isArray(j)?j:[]);items=items.concat(arr.map(s=>({id:s.id||s.session_id,title:(s.title||'').slice(0,60),status:s.status,updated:s.updated_at||s.last_updated||null})));cursor=j.next_cursor||null;if(!cursor||!arr.length)break;}return JSON.stringify({total:items.length,items});})()`);
}
const deleteSession = (sid, org, id) => evaluate(sid, `(async()=>{${hdr(org)}try{const r=await fetch('${B}/v1/code/sessions/${id}',{method:'DELETE',headers:H});return JSON.stringify({status:r.status});}catch(e){return JSON.stringify({error:String(e)});}})()`);

const deleteTrigger = (sid, org, id) => evaluate(sid, `(async()=>{${hdr(org)}try{const r=await fetch('${B}/v1/code/triggers/${id}',{method:'DELETE',headers:H});return JSON.stringify({status:r.status});}catch(e){return JSON.stringify({error:String(e)});}})()`);

// The artifact backend answers 404 to every call that lacks the X-Frame-CP header.
const FH = `const H={accept:'application/json','X-Frame-CP':'go'};`;
async function listArtifacts(sid, org) {
  const seen = new Map();
  let token = '';
  for (let page = 0; page < 200; page++) {
    const v = await evaluate(sid, `(async()=>{try{${FH}const r=await fetch('${B}/api/frame/artifacts?rel=mine&limit=100&org=${org}${token ? '&page_token=' + encodeURIComponent(token) : ''}',{headers:H,signal:AbortSignal.timeout(30000)});if(r.status!==200)return JSON.stringify({error:'http '+r.status});const j=await r.json();if(!Array.isArray(j.artifacts))return JSON.stringify({error:'unexpected response shape'});return JSON.stringify({next:j.next_page_token||'',items:j.artifacts.map(a=>({id:a.id,title:a.title||'',mine:a.rel==='mine',deletable:a.deletable===true,starred:!!a.starred,audience:a.audience||'unknown',sessions:[...new Set([...Object.values(a.last_edit||{}).flat(),a.created_in&&a.created_in.id].filter(Boolean))],updated:a.updated_at||null}))});}catch(e){return JSON.stringify({error:String(e)});}})()`);
    if (v.error) return { error: v.error };
    for (const a of v.items) if (a.id) seen.set(a.id, a);
    if (!v.next) return { total: seen.size, items: [...seen.values()] };
    token = v.next;
  }
  return { error: 'listing did not end after 200 pages' };
}
// Resolves session ids to 'archived', 'deleted' or 'live'; a failed lookup becomes 'unknown (...)'.
async function sessionStates(sid, org, ids) {
  const archived = await listArchivedSessions(sid, org);
  if (archived.error) return { error: archived.error };
  const states = new Map(archived.items.filter(s => s.status === 'archived').map(s => [s.id, 'archived']));
  const rest = [...new Set(ids)].filter(id => !states.has(id));
  for (let i = 0; i < rest.length; i += 20) {
    // only the API's own not_found envelope for a session proves a deletion: a bare 404 means the route moved
    const found = await evaluate(sid, `(async()=>{${hdr(org)}const q=${JSON.stringify(rest.slice(i, i + 20))},out=[];await Promise.all([0,1,2,3].map(async()=>{while(q.length){const id=q.shift();try{const r=await fetch('${B}/v1/code/sessions/'+encodeURIComponent(id),{headers:H,signal:AbortSignal.timeout(10000)});const e=((await r.json().catch(()=>null))||{}).error||{};out.push([id,r.status===200?'live':r.status===404&&id.startsWith('cse_')&&e.type==='not_found_error'&&e.resource_type==='session'?'deleted':'unknown (http '+r.status+')']);}catch(e){out.push([id,'unknown ('+e+')']);}}}));return JSON.stringify(out);})()`);
    for (const [id, state] of found) states.set(id, state);
  }
  return { states };
}
const deleteArtifact = (sid, org, id) => evaluate(sid, `(async()=>{try{${FH}const r=await fetch('${B}/api/frame/${encodeURIComponent(id)}?org=${org}',{method:'DELETE',headers:H,signal:AbortSignal.timeout(30000)});const j=await r.json().catch(()=>null);return JSON.stringify({status:r.status,reason:(j&&j.reason)||undefined});}catch(e){return JSON.stringify({error:String(e)});}})()`);

const accountUuid = sid => evaluate(sid, `(async()=>{try{const r=await fetch('${B}/api/account',{headers:{accept:'application/json'},signal:AbortSignal.timeout(30000)});const j=await r.json().catch(()=>null);return JSON.stringify(j&&typeof j.uuid==='string'?{uuid:j.uuid}:{error:'http '+r.status});}catch(e){return JSON.stringify({error:String(e)});}})()`);
const requestStoredDeletion = (sid, org, account) => evaluate(sid, `(async()=>{try{const r=await fetch('${B}/api/account/claude_code/stored_sessions_deletion',{method:'POST',headers:{accept:'application/json','content-type':'application/json','x-organization-uuid':'${org}'},body:JSON.stringify({account_uuid:'${account}'}),signal:AbortSignal.timeout(30000)});const j=await r.json().catch(()=>null);return JSON.stringify({status:r.status,requestId:(j&&j.request_id)||null});}catch(e){return JSON.stringify({error:String(e)});}})()`);

// chatgpt.com backend calls (issued from the page so cookies apply). The bearer token from
// /api/auth/session is parked on the page's global and only ever used there -- it never
// crosses into Node, same as the claude.ai cookies.
const G = 'https://chatgpt.com';
// the token is re-minted when the global is gone: chatgpt.com can reload itself under us,
// which wipes the page's globals
const GH = `if(!globalThis.__pruneTok){const a=await fetch('${G}/api/auth/session',{headers:{accept:'application/json'},signal:AbortSignal.timeout(30000)});globalThis.__pruneTok=(await a.json()).accessToken||null;}const H={accept:'application/json','content-type':'application/json',authorization:'Bearer '+globalThis.__pruneTok};`;
// A chatgpt.com evaluate has hung until the CDP timeout once (FATAL mid-run, not reproducible).
// Every call here is idempotent, so retry, and report a failure instead of throwing out of the run.
async function gptEval(sid, expr) {
  let err;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(3000);
    try { return await evaluate(sid, expr); } catch (e) { err = e; }
  }
  return { error: String(err && err.message || err) };
}

async function gptLoginCheck(sid) {
  return gptEval(sid, `(async()=>{try{const r=await fetch('${G}/api/auth/session',{headers:{accept:'application/json'},signal:AbortSignal.timeout(30000)});if(r.status!==200)return JSON.stringify({ok:false,status:r.status});const j=await r.json().catch(()=>null);globalThis.__pruneTok=(j&&j.accessToken)||null;return JSON.stringify(globalThis.__pruneTok?{ok:true}:{ok:false,status:'no session'});}catch(e){return JSON.stringify({ok:false,error:String(e)});}})()`);
}

async function gptListChats(sid) {
  const seen = new Map();
  const notes = [];
  // non-archived, archived and pinned are separate listings; merge by id. Only the first
  // one is mandatory -- a failing extra variant is reported but does not abort the run.
  // The is_starred=false listings are not redundant: without that filter the backend has
  // returned only the pinned chats while 94 others still existed.
  const variants = ['is_archived=false', 'is_archived=true', 'is_starred=true', 'is_archived=false&is_starred=false', 'is_archived=true&is_starred=false'];
  for (const [i, variant] of variants.entries()) {
    for (let offset = 0, page = 0; page < 200; page++) {
      const v = await gptEval(sid, `(async()=>{try{${GH}const r=await fetch('${G}/backend-api/conversations?offset=${offset}&limit=100&order=updated&${variant}',{headers:H,signal:AbortSignal.timeout(30000)});if(r.status!==200)return JSON.stringify({error:'http '+r.status});const j=await r.json();const arr=Array.isArray(j.items)?j.items:[];return JSON.stringify({items:arr.map(c=>({id:c.id,title:c.title||'',project:[c.gizmo_id,c.conversation_template_id].find(g=>typeof g==='string'&&g.startsWith('g-p-'))||null,archived:!!c.is_archived,starred:typeof c.is_starred==='boolean'?c.is_starred:${variant === 'is_starred=true'},updated:c.update_time||null}))});}catch(e){return JSON.stringify({error:String(e)});}})()`);
      if (v.error) {
        if (i === 0) return { error: v.error };
        notes.push(variant + ': ' + v.error);
        break;
      }
      for (const c of v.items) {
        if (!c.id) continue;
        const prev = seen.get(c.id);
        // pinned is protection here, so a pinned sighting in any listing wins
        if (!prev) seen.set(c.id, c); else if (c.starred) prev.starred = true;
      }
      if (!v.items.length) break;
      offset += v.items.length;
    }
  }
  return { total: seen.size, items: [...seen.values()], notes };
}
// the web client deletes by hiding: there is no DELETE verb on this resource
const gptDeleteChat = (sid, id) => gptEval(sid, `(async()=>{try{${GH}const r=await fetch('${G}/backend-api/conversation/${encodeURIComponent(id)}',{method:'PATCH',headers:H,body:JSON.stringify({is_visible:false}),signal:AbortSignal.timeout(30000)});return JSON.stringify({status:r.status});}catch(e){return JSON.stringify({error:String(e)});}})()`);

// ---------- local OpenCode session store (SQLite; no browser) ----------
async function opencodePrune() {
  log('OPENCODE: db=' + OC_DB);
  if (!fs.existsSync(OC_DB)) { log('OPENCODE: database not found — skipping'); return 0; }
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(OC_DB);
  } catch (e) {
    log('OPENCODE: cannot open sqlite database (' + e + ') — node:sqlite requires Node >= 22.13; skipping');
    return 3;
  }
  try {
    db.exec('PRAGMA busy_timeout=8000');
    const cutoff = Date.now() - OC_MAX_AGE * 86400e3;

    // protection: the current session's whole lineage (ancestors+descendants) — never self-prune
    const protect = new Set();
    const self = process.env.OPENCODE_SESSION_ID;
    if (self) for (const t of ['session', 'session_v2'])
      for (const dir of ['up', 'down'])
        for (const r of db.prepare(`WITH RECURSIVE tree(id) AS (
            SELECT ?1 UNION SELECT ${dir === 'up' ? 's.parent_id' : 's.id'} FROM ${t} s JOIN tree ON ${dir === 'up' ? 's.id = tree.id' : 's.parent_id = tree.id'}
            ${dir === 'up' ? 'WHERE s.parent_id IS NOT NULL' : ''}) SELECT id FROM tree`).all(self)) protect.add(r.id);

    const rows = [];
    for (const t of ['session', 'session_v2'])
      for (const r of db.prepare(`SELECT id, title, time_updated, directory FROM ${t}`).all())
        rows.push({ id: r.id, title: r.title || '', dir: r.directory || '', upd: r.time_updated });

    let recent = 0, selfP = 0;
    const targets = new Map();
    for (const x of rows) {
      if (protect.has(x.id)) { selfP++; continue; }
      if (!x.upd || x.upd >= cutoff) { recent++; continue; }
      targets.set(x.id, x);
    }
    // cascade: children/descendants of a target session go with it (orphans would be unusable)
    let grew = true;
    while (grew) {
      grew = false;
      const ids = [...targets.keys()];
      for (const t of ['session', 'session_v2']) {
        const q = `SELECT id FROM ${t} WHERE parent_id = ?1`;
        for (let i = 0; i < ids.length; i++)
          for (const r of db.prepare(q).all(ids[i]))
            if (!targets.has(r.id) && !protect.has(r.id)) { targets.set(r.id, { id: r.id, title: r.title || '(cascade)', dir: r.directory || '', upd: r.time_updated }); grew = true; }
      }
    }
    log(`OPENCODE: total=${rows.length} skip(recent <${OC_MAX_AGE}d or no timestamp)=${recent} skip(current session lineage)=${selfP} target=${targets.size}`);
    if (!targets.size) return 0;
    const tlist = [...targets.values()];
    if (!YES) {
      for (const x of tlist.slice(0, 25))
        log('  TARGET: ' + new Date(x.upd ?? 0).toISOString().slice(0, 10) + '  ' + x.dir.replace(os.homedir(), '~') + '  ' + x.title.slice(0, 60));
      log(`  (dry-run) ${targets.size} sessions older than ${OC_MAX_AGE} days would be deleted. Re-run with --yes.`);
      return 0;
    }

    const ids = [...targets.keys()];
    // explicit cleanup of every session-keyed table (FK cascades are per-connection in SQLite — don't rely on them).
    // Discover the tables/columns from the live schema: OpenCode renames tables between versions
    // (e.g. `schedule` -> `automation`), so a hard-coded list breaks.
    const CHILD = [];
    for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('session','session_v2')").all())
      for (const c of db.prepare(`PRAGMA table_info('${t.name}')`).all())
        if (c.name === 'session_id' || c.name === 'child_session_id') CHILD.push([t.name, c.name]);
    const t0 = Date.now();
    for (let i = 0; i < ids.length; i += 400) {
      // one transaction per chunk: keeps the write lock short so a running OpenCode server is not starved
      db.exec('BEGIN IMMEDIATE');
      const chunk = ids.slice(i, i + 400);
      const ph = '(' + chunk.map(() => '?').join(',') + ')';
      for (const [tbl, col] of CHILD)
        db.prepare(`DELETE FROM ${tbl} WHERE ${col} IN ${ph}`).run(...chunk);
      db.prepare(`DELETE FROM session_v2 WHERE id IN ${ph} OR fork_session_id IN ${ph}`).run(...chunk, ...chunk);
      db.prepare(`DELETE FROM session WHERE id IN ${ph}`).run(...chunk);
      db.exec('COMMIT');
      await sleep(50);
    }
    let files = 0;
    const diffDir = path.join(path.dirname(OC_DB), 'storage', 'session_diff');
    if (fs.existsSync(diffDir)) for (const id of ids) { const f = path.join(diffDir, id + '.json'); if (fs.existsSync(f)) { fs.rmSync(f); files++; } }
    for (const x of tlist) log('  DELETED ' + x.id + ' ' + new Date(x.upd ?? 0).toISOString().slice(0, 10) + ' ' + x.title.slice(0, 60));
    log(`  OPENCODE DELETED=${ids.length} sessions, session_diff files removed=${files} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    const remaining = db.prepare('SELECT (SELECT COUNT(*) FROM session) + (SELECT COUNT(*) FROM session_v2) AS n').get().n;
    log('  OPENCODE remaining sessions=' + remaining);
    if (OPENCODE_VACUUM) {
      const before = fs.statSync(OC_DB).size;
      db.exec('VACUUM');
      log(`  OPENCODE VACUUM: ${Math.round(before / 1e6)}M -> ${Math.round(fs.statSync(OC_DB).size / 1e6)}M`);
    } else {
      log('  (tip: --opencode-vacuum reclaims the space in the DB file)');
    }
    return 0;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    log('OPENCODE: FAILED ' + (e && e.stack || e));
    return 3;
  } finally {
    try { db.close(); } catch {}
  }
}

// ---------- local GitHub Copilot CLI store (SQLite + session-state dirs; no browser) ----------
function maxMtime(dir) {
  let m = fs.statSync(dir).mtimeMs;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    m = Math.max(m, e.isDirectory() ? maxMtime(p) : fs.statSync(p).mtimeMs);
  }
  return m;
}
async function copilotPrune() {
  log('COPILOT: db=' + CP_DB);
  const cutoff = Date.now() - CP_MAX_AGE * 86400e3;
  const ids = [];
  let db = null;
  try {
    if (fs.existsSync(CP_DB)) {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(CP_DB);
      db.exec('PRAGMA busy_timeout=8000');
      for (const r of db.prepare('SELECT id, cwd, updated_at, summary FROM sessions').all()) {
        const t = Date.parse(r.updated_at || '');
        if (!Number.isFinite(t) || t >= cutoff) { log('  KEEP(recent/undated): ' + (r.updated_at || '?') + '  ' + r.id); continue; }
        ids.push(r.id);
        log('  TARGET: ' + (r.updated_at || '').slice(0, 10) + '  ' + String(r.cwd || '?').replace(os.homedir(), '~') + '  ' + String(r.summary || '').replace(/\s+/g, ' ').slice(0, 60));
      }
    } else log('COPILOT: no session-store.db — db part skipped');
  } catch (e) {
    db = null;
    log('COPILOT: cannot open sqlite database (' + e + ') — db part skipped');
  }
  // orphan session-state dirs (no DB row at all): age-gated like everything else
  const dirs = [];
  const stateDir = path.join(CP_HOME, 'session-state');
  if (fs.existsSync(stateDir)) {
    const inDb = db ? new Set(db.prepare('SELECT id FROM sessions').all().map(r => r.id)) : new Set(ids);
    for (const name of fs.readdirSync(stateDir)) {
      if (name.startsWith('.')) continue; // dot-dirs are Copilot internals (e.g. .session-operation-locks) — never touch
      const p = path.join(stateDir, name);
      if (!fs.statSync(p).isDirectory()) continue;
      if (inDb.has(name)) continue; // handled via its DB session (target or recent-keep)
      if (maxMtime(p) >= cutoff) { log('  KEEP(recent dir): ' + name); continue; }
      dirs.push(name);
      log('  TARGET(orphan dir): ' + name);
    }
  }
  let vscodeFiles = 0;
  const oldChatJsons = [];
  if (CP_VSCODE && fs.existsSync(VS_WS)) {
    for (const ws of fs.readdirSync(VS_WS)) {
      const csDir = path.join(VS_WS, ws, 'chatSessions');
      if (!fs.existsSync(csDir) || !fs.statSync(csDir).isDirectory()) continue;
      for (const f of fs.readdirSync(csDir)) {
        if (!f.endsWith('.json')) continue;
        const p = path.join(csDir, f);
        if (fs.statSync(p).mtimeMs < cutoff) { oldChatJsons.push(p); vscodeFiles++; }
      }
    }
    log(`COPILOT-VSCODE: stale Copilot Chat session files (> ${CP_MAX_AGE}d): ${vscodeFiles}`);
  }
  log(`COPILOT: db sessions target=${ids.length} orphan dirs target=${dirs.length}` + (CP_VSCODE ? ` vscode files=${vscodeFiles}` : ''));
  if (!ids.length && !dirs.length && !vscodeFiles) { if (db) { try { db.close(); } catch {} } return 0; }
  if (!YES) {
    log(`  (dry-run) ${ids.length} Copilot CLI sessions + ${dirs.length} orphan state dirs` + (CP_VSCODE ? ` + ${vscodeFiles} VS Code chat files` : '') + ` older than ${CP_MAX_AGE} days would be deleted. Re-run with --yes.`);
    if (db) { try { db.close(); } catch {} }
    return 0;
  }
  try {
    if (db && ids.length) {
      db.exec('BEGIN IMMEDIATE'); // no FK cascades in this schema — delete every keyed table explicitly
      // discover the session-keyed tables from the live schema: Copilot adds FK'd tables between
      // versions (assistant_usage_events broke a hard-coded list with "FOREIGN KEY constraint failed")
      const child = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name <> 'sessions'").all()
        .map(t => t.name).filter(t => db.prepare(`PRAGMA table_info('${t}')`).all().some(c => c.name === 'session_id'));
      for (const tbl of child)
        for (const id of ids) db.prepare(`DELETE FROM "${tbl}" WHERE session_id = ?`).run(id);
      for (const id of ids) db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      db.exec('COMMIT');
    }
    for (const id of [...ids, ...dirs]) {
      fs.rmSync(path.join(stateDir, id), { recursive: true, force: true });
      log('  DELETED ' + id);
    }
    const meta = path.join(CP_HOME, 'vscode.session.metadata.cache.json');
    if (fs.existsSync(meta)) try {
      const j = JSON.parse(fs.readFileSync(meta, 'utf8'));
      let n = 0;
      for (const id of ids) if (id in j) { delete j[id]; n++; }
      fs.writeFileSync(meta, JSON.stringify(j));
      if (n) log('  metadata cache entries removed=' + n);
    } catch {}
    for (const p of oldChatJsons) fs.rmSync(p, { force: true });
    if (CP_VSCODE) log('  COPILOT-VSCODE chat files deleted=' + oldChatJsons.length);
    log(`  COPILOT DELETED sessions=${ids.length} orphanDirs=${dirs.length}`);
    return 0;
  } catch (e) {
    try { db && db.exec('ROLLBACK'); } catch {}
    log('COPILOT: FAILED ' + (e && e.stack || e));
    return 3;
  } finally { if (db) { try { db.close(); } catch {} } }
}

// ---------- local Claude Code transcripts (plain files; no browser) ----------
function claudeConfigDirs() {
  const home = os.homedir();
  const dirs = process.env.PRUNE_CLAUDE_DIRS
    ? process.env.PRUNE_CLAUDE_DIRS.split(':').filter(Boolean)
    : [process.env.CLAUDE_CONFIG_DIR, ...fs.readdirSync(home).filter(n => n === '.claude' || n.startsWith('.claude-')).map(n => path.join(home, n))].filter(Boolean);
  return [...new Set(dirs.filter(d => fs.existsSync(path.join(d, 'projects'))).map(d => fs.realpathSync(d)))];
}
function claudeCodePrune() {
  const cutoff = Date.now() - CC_MAX_AGE * 86400e3;
  const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
  // everything else in a project folder (memory/, sessions-index.json, unknown files) is not ours to delete
  const OWNED = new RegExp(`^(${UUID})(\\.jsonl|\\.desktop-released\\.json)?$`);
  let code = 0;
  try {
    const roots = claudeConfigDirs();
    if (!roots.length) { log('CLAUDE-CODE: no config folder with projects/ found -- skipping'); return 0; }
    // a session can sit idle for longer than the cutoff and still be open, so age alone is not enough;
    // an unreadable registry entry throws and stops this step before anything is deleted
    const open = new Set([process.env.CLAUDE_CODE_SESSION_ID]);
    for (const root of roots) {
      const registry = path.join(root, 'sessions');
      if (fs.existsSync(registry)) for (const f of fs.readdirSync(registry)) if (f.endsWith('.json')) open.add(JSON.parse(fs.readFileSync(path.join(registry, f), 'utf8')).sessionId);
    }
    for (const root of roots) {
      const sessions = new Map();
      for (const project of fs.readdirSync(path.join(root, 'projects'), { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        const dir = path.join(root, 'projects', project.name);
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const [, id, suffix] = OWNED.exec(e.name) || [];
          if (!id || !(suffix ? e.isFile() : e.isDirectory())) continue;
          const p = path.join(dir, e.name);
          const s = sessions.get(id) || { id, project: project.name, paths: [], updated: 0, transcript: false };
          s.paths.push(p);
          s.updated = Math.max(s.updated, suffix ? fs.statSync(p).mtimeMs : maxMtime(p));
          s.transcript ||= suffix !== '.desktop-released.json';
          sessions.set(id, s);
        }
      }
      // a lone .desktop-released.json is Claude Desktop's own marker for a session that is already gone
      const all = [...sessions.values()].filter(s => s.transcript);
      const running = all.filter(s => open.has(s.id));
      const targets = all.filter(s => !open.has(s.id) && s.updated < cutoff).sort((a, b) => a.updated - b.updated);
      log(`CLAUDE-CODE: ${root.replace(os.homedir(), '~')} total=${all.length} keep(open)=${running.length} keep(recent <${CC_MAX_AGE}d)=${all.length - running.length - targets.length} target=${targets.length}`);
      let ok = 0, fail = 0;
      for (const s of targets) {
        const label = s.id + '  ' + new Date(s.updated).toISOString().slice(0, 10) + '  ' + s.project;
        if (!YES) { log('  TARGET: ' + label); continue; }
        try {
          for (const p of [...s.paths, path.join(root, 'file-history', s.id), path.join(root, 'session-env', s.id)]) fs.rmSync(p, { recursive: true, force: true });
          ok++; log('  DELETED ' + label);
        } catch (e) { fail++; code = 3; log('  FAILED ' + label + ' ' + e); }
      }
      log(YES ? `  CLAUDE-CODE DELETED=${ok} FAILED=${fail}` : `  (dry-run) ${targets.length} local Claude Code sessions older than ${CC_MAX_AGE} days would be deleted.`);
    }
  } catch (e) { log('CLAUDE-CODE: FAILED ' + (e && e.stack || e)); return 3; }
  return code;
}

// Shared login flow for a site living in the dedicated profile. Returns the tab session
// and the last check result; login.ok === false means that site's session is really gone.
async function browserLogin(site, origin, startUrl, check) {
  const setup = async () => {
    const ver = await ensureChrome(startUrl);
    // one CDP connection (and one vault restore) per Chrome launch: a second site reuses both
    if (!ws) { await connectCdp(ver.webSocketDebuggerUrl); await restoreCookieVault(); }
    return openTab(origin, startUrl);
  };
  let sid = await setup();
  let login = await check(sid);
  if (!login.ok && !VISIBLE && !HEADFUL) {
    // Cloudflare can bot-block headless for an account even though the profile holds a
    // valid login. Retry once with a visible window (flashes briefly) -- NOT a re-login
    // request; only if that also fails is the session actually gone.
    log(site + ': login check failed headless (' + (login.status || login.error) + ') -- retrying headful...');
    await flushBrowserState(); await killChrome(); await sleep(1000);
    try { ws.close(); } catch {}
    ws = null;
    HEADFUL = true;
    sid = await setup();
    login = await check(sid);
  } else if (!login.ok && INTERACTIVE) {
    log('Chrome window is open. Log in to ' + site + ' there. Waiting up to 10 minutes...');
    for (let i = 0; i < 200 && !login.ok; i++) { await sleep(3000); login = await check(sid); await saveCookieVault(); }
  }
  if (login.ok) await saveCookieVault(); // keep the vault fresh (incl. cf_clearance) for the next run
  return { sid, login };
}

// ---------- main ----------
async function main() {
  log('# claude-prune ' + new Date().toISOString() + ' mode=' + (YES ? 'APPLY' : 'DRY-RUN') + (VISIBLE ? ' visible' : '') + (OPENCODE ? ' +opencode' : '') + (COPILOT ? ' +copilot' : '') + (CLAUDE_CODE ? ' +claude-code' : '') + (ARTIFACTS ? ' +artifacts' : '') + (STORED ? ' +stored-sessions' : '') + (CHATGPT ? ' +chatgpt' : ''));
  let exitCode = 0;

  // 0) local OpenCode store (no browser involved)
  if (OPENCODE) exitCode = Math.max(exitCode, await opencodePrune());

  // 0b) local GitHub Copilot CLI store (no browser involved)
  if (COPILOT) exitCode = Math.max(exitCode, await copilotPrune());

  // 0c) local Claude Code transcripts (no browser involved)
  if (CLAUDE_CODE) exitCode = Math.max(exitCode, claudeCodePrune());

  let sid = null, org = null, claudeOk = false;
  if (!SKIP_CHATS || !SKIP_SESSIONS || IDS_FILE || ARTIFACTS || STORED) {
    const r = await browserLogin('claude.ai', B, B + '/new', loginCheck);
    sid = r.sid;
    if (!r.login.ok) {
      // keep going: a requested chatgpt.com prune does not depend on the claude.ai login
      log('NOT LOGGED IN (' + (r.login.status || r.login.error) + ') -- run:  ./claude-prune --visible   and log in once.');
      if (!exitCode) exitCode = 2;
    } else {
      claudeOk = true;
      org = r.login.org;
      if (VISIBLE) log('Login OK. Continuing this run in the same Chrome window (no second login needed).');
    }
  }

  // 1) chats
  if (claudeOk && !SKIP_CHATS) {
    const chats = await listChats(sid, org);
    if (chats.error) { log('CHATS: list failed: ' + chats.error); exitCode = 3; }
    else {
      const keepP = chats.items.filter(c => c.project);
      const keepN = chats.items.filter(c => !c.project && KEEP.some(k => c.name === k));
      const deletable = chats.items.filter(c => !c.project && !KEEP.some(k => c.name === k));
      const targets = deletable.filter(c => oldEnough(c.updated, MAX_AGE));
      const flags = c => (c.starred ? ' pinned' : '') + (c.archived ? ' archived' : '');
      log(`CHATS: total=${chats.total} keep(project)=${keepP.length} keep(--keep)=${keepN.length} keep(recent <${MAX_AGE}d or undated)=${deletable.length - targets.length} target=${targets.length} (of which pinned=${targets.filter(c => c.starred).length} archived=${targets.filter(c => c.archived).length})`);
      for (const c of keepP) log('  KEEP(project): ' + c.name);
      if (YES) {
        let ok = 0, fail = 0;
        for (const c of targets) {
          const r = await deleteChat(sid, org, c.uuid);
          if (r.status >= 200 && r.status < 300) ok++;
          else if (r.status === 404) ok++;
          else { fail++; log('  CHAT FAIL ' + c.uuid + ' ' + JSON.stringify(r)); }
          await sleep(300);
        }
        log(`  CHATS DELETED=${ok} FAILED=${fail}`);
        if (fail) exitCode = 3;
      } else {
        log('  (dry-run) first 15 targets: ' + JSON.stringify(targets.slice(0, 15).map(c => c.name || '(untitled)')));
      }
    }
  }

  // 2) archived code sessions
  if (claudeOk && !SKIP_SESSIONS) {
    const s = await listArchivedSessions(sid, org);
    if (s.error) { log('SESSIONS: list failed: ' + s.error); exitCode = 3; }
    else {
      const archived = s.items.filter(x => x.status === 'archived');
      const targets = archived.filter(x => oldEnough(x.updated, SESS_MAX_AGE));
      log(`SESSIONS: archived=${archived.length} keep(recent <${SESS_MAX_AGE}d or undated)=${archived.length - targets.length} target=${targets.length}`);
      if (!YES) for (const x of targets) log('  TARGET: ' + x.updated + '  ' + x.title);
      if (YES) {
        let ok = 0, fail = 0;
        for (const x of targets) {
          const r = await deleteSession(sid, org, x.id);
          if (r.status >= 200 && r.status < 300) ok++;
          else if (r.status === 404) ok++;
          else { fail++; log('  SESSION FAIL ' + x.id + ' ' + JSON.stringify(r)); }
          await sleep(250);
        }
        const after = await listArchivedSessions(sid, org);
        log(`  SESSIONS DELETED=${ok} FAILED=${fail} remainingArchived=${after.total ?? after.error}`);
        if (fail) exitCode = 3;
      } else {
        log('  (dry-run) first 10 titles: ' + JSON.stringify(targets.slice(0, 10).map(x => x.title)));
      }
    }
  }

  // 3) optional trigger ids from an export
  if (claudeOk && IDS_FILE) {
    const items = JSON.parse(fs.readFileSync(IDS_FILE, 'utf8'));
    log('TRIGGERS: known ids=' + items.length);
    if (YES) {
      let gone = 0, del = 0, fail = 0;
      for (const it of items) {
        const id = typeof it === 'string' ? it : it.id;
        const r = await deleteTrigger(sid, org, id);
        if (r.status >= 200 && r.status < 300) del++;
        else if (r.status === 404) gone++;
        else fail++;
        await sleep(180);
      }
      log(`  TRIGGERS deleted=${del} alreadyGone=${gone} failed=${fail}`);
      if (fail) exitCode = 3;
    }
  }

  // 4) the user's own published artifacts of archived or deleted sessions; pinned and shared ones excluded
  if (claudeOk && ARTIFACTS) {
    const arts = await listArtifacts(sid, org);
    const lookup = arts.error ? arts : await sessionStates(sid, org, arts.items.flatMap(a => a.sessions));
    if (lookup.error) { log('ARTIFACTS: list failed: ' + lookup.error); exitCode = 3; }
    else {
      // deletion is immediate and breaks the link for everyone, so anything not provably
      // private to the owner (including an audience value we do not know) is kept
      const stateOf = id => lookup.states.get(id) || 'unknown';
      const sessionKeep = a => {
        if (!a.sessions.length) return 'no session recorded';
        const blocking = a.sessions.map(stateOf).find(s => s !== 'archived' && s !== 'deleted');
        return blocking ? 'session ' + blocking : null;
      };
      const keepReason = a => !a.mine || !a.deletable ? 'not deletable' : a.starred ? 'pinned' : a.audience !== 'owner' ? 'shared: ' + a.audience : KEEP.includes(a.title) ? '--keep' : sessionKeep(a) || (oldEnough(a.updated, MAX_AGE) ? null : `recent <${MAX_AGE}d or undated`);
      const isTarget = a => !keepReason(a);
      const targets = arts.items.filter(isTarget);
      log(`ARTIFACTS: total=${arts.total} keep=${arts.total - targets.length} target=${targets.length}`);
      for (const a of arts.items) if (!isTarget(a)) log(`  KEEP(${keepReason(a)}): ` + a.title);
      const failed = [...lookup.states.values()].filter(s => s.startsWith('unknown')).length;
      if (failed) { log(`  ARTIFACTS: ${failed} session lookups failed -- their artifacts are kept`); exitCode = 3; }
      if (YES) {
        let ok = 0, gone = 0, fail = 0;
        for (const a of targets) {
          let r = await deleteArtifact(sid, org, a.id);
          if (r.status === 429 || r.status >= 500) { await sleep(2500); r = await deleteArtifact(sid, org, a.id); }
          if (r.status >= 200 && r.status < 300) { ok++; log('  DELETED ' + a.id + ' ' + a.title.slice(0, 60)); }
          else if (r.status === 404 || (r.status === 409 && r.reason === 'in_trash')) { gone++; log('  ALREADY_GONE ' + a.id); }
          else { fail++; log('  FAILED ' + a.id + ' ' + JSON.stringify(r)); }
          await sleep(300);
        }
        // the backend 404s malformed requests too, so ALREADY_GONE alone proves nothing: re-list
        const after = await listArtifacts(sid, org);
        const left = after.error ? after.error : after.items.filter(isTarget).length;
        log(`  ARTIFACTS DELETED=${ok} ALREADY_GONE=${gone} FAILED=${fail} remainingTargets=${left}`);
        if (fail || left !== 0) exitCode = 3;
      } else {
        for (const a of targets) log('  TARGET: ' + (a.updated || '').slice(0, 10) + '  ' + (a.title || '(untitled)') + '  [session ' + [...new Set(a.sessions.map(stateOf))].join(', ') + ']');
        log(`  (dry-run) ${targets.length} artifacts would be permanently deleted.`);
      }
    }
  }

  // 5) server-side copies of Claude Code sessions: one account-wide request, nothing to enumerate
  if (claudeOk && STORED) {
    const account = await accountUuid(sid);
    if (account.error) { log('STORED-SESSIONS: account lookup failed: ' + account.error); exitCode = 3; }
    else if (!YES) log('STORED-SESSIONS: (dry-run) deletion of ALL server-side copies of your Claude Code sessions would be requested. Local and cloud sessions are not affected.');
    else {
      const r = await requestStoredDeletion(sid, org, account.uuid);
      if (r.status >= 200 && r.status < 300 && r.requestId) log('STORED-SESSIONS: deletion REQUESTED request_id=' + r.requestId);
      else { log('STORED-SESSIONS: FAILED ' + JSON.stringify(r)); exitCode = 3; }
    }
  }

  if (ALL && !STORED) log('STORED-SESSIONS: skipped, the request cannot be limited to old sessions. Add --stored-sessions to send it anyway.');

  // 6) chatgpt.com chats: archived AND non-archived; project and pinned chats excluded
  if (CHATGPT) {
    const r = await browserLogin('chatgpt.com', G, G + '/', gptLoginCheck);
    if (!r.login.ok) {
      log('CHATGPT: NOT LOGGED IN (' + (r.login.status || r.login.error) + ') -- run:  ./claude-prune --chatgpt --visible   and log in to chatgpt.com once.');
      if (!exitCode) exitCode = 2;
    } else {
      if (VISIBLE) log('CHATGPT: login OK. Continuing this run in the same Chrome window.');
      const chats = await gptListChats(r.sid);
      if (chats.error) { log('CHATGPT: list failed: ' + chats.error); exitCode = 3; }
      else {
        for (const n of chats.notes) log('CHATGPT: listing variant failed (chats only it returns are missed): ' + n);
        const isDeletable = c => !c.project && !c.starred && !KEEP.some(k => c.title === k);
        const isTarget = c => isDeletable(c) && oldEnough(c.updated, MAX_AGE);
        const keepP = chats.items.filter(c => c.project);
        const keepS = chats.items.filter(c => !c.project && c.starred);
        const keepN = chats.items.filter(c => !c.project && !c.starred && KEEP.some(k => c.title === k));
        const targets = chats.items.filter(isTarget);
        log(`CHATGPT: total=${chats.total} keep(project)=${keepP.length} keep(pinned)=${keepS.length} keep(--keep)=${keepN.length} keep(recent <${MAX_AGE}d or undated)=${chats.items.filter(isDeletable).length - targets.length} target=${targets.length} (of which archived=${targets.filter(c => c.archived).length})`);
        for (const c of keepP) log('  KEEP(project): ' + c.title);
        for (const c of keepS) log('  KEEP(pinned): ' + c.title);
        if (YES) {
          let ok = 0, gone = 0, fail = 0, streak = 0;
          for (const c of targets) {
            // a dead page fails every call after ~3 minutes of retries each: one run sat in that
            // state for 198 chats, so give up on the step instead of grinding through the rest
            if (streak >= 5) { log(`  CHATGPT: ${streak} consecutive failures -- page unresponsive, stopping; ${targets.length - ok - gone - fail} targets not attempted. Re-run to continue.`); exitCode = 3; break; }
            let res = await gptDeleteChat(r.sid, c.id);
            if (res.status === 429 || res.status >= 500) { await sleep(2500); res = await gptDeleteChat(r.sid, c.id); }
            if (res.status >= 200 && res.status < 300) { ok++; streak = 0; log('  DELETED ' + c.id + ' ' + c.title.slice(0, 60)); }
            else if (res.status === 404) { gone++; streak = 0; log('  ALREADY_GONE ' + c.id); }
            else { fail++; streak++; log('  FAILED ' + c.id + ' ' + JSON.stringify(res)); }
            await sleep(300);
          }
          const after = streak >= 5 ? { error: 'not checked' } : await gptListChats(r.sid);
          const left = after.error ? after.error : after.items.filter(isTarget).length;
          log(`  CHATGPT DELETED=${ok} ALREADY_GONE=${gone} FAILED=${fail} remainingTargets=${left}`);
          if (fail) exitCode = 3;
        } else {
          log('  (dry-run) first 15 targets: ' + JSON.stringify(targets.slice(0, 15).map(c => c.title || '(untitled)')));
        }
      }
    }
  }

  await flushBrowserState();
  await killChrome();
  log('DONE log=' + logPath);
  process.exit(exitCode);
}

main().catch(async e => { log('FATAL ' + (e && e.stack || e)); try { await killChrome(); } catch {} process.exit(3); });
