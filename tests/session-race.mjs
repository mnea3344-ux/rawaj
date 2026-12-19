import { readFileSync } from "node:fs";
const html = readFileSync("index.html", "utf8");
function extract(name) {
  const start = html.indexOf(`function ${name}(`);
  if (start < 0) throw new Error("missing " + name);
  let i = html.indexOf("{", start), depth = 0;
  for (let j = i; j < html.length; j++) {
    if (html[j] === "{") depth++;
    else if (html[j] === "}" && --depth === 0) return html.slice(start, j + 1);
  }
  throw new Error("unbalanced " + name);
}
const helpersStart = html.indexOf("function sessionTag()");
const helpersEnd = html.indexOf("function resetWorkState()");
const helpers = html.slice(helpersStart, helpersEnd);

// Controlled fetch: each call returns a promise we resolve manually.
let pending = [];
globalThis.fetch = (url, opts) => new Promise((resolve) => pending.push({ url, opts, resolve }));
const respond = (i, body, ok = true, status = 200) =>
  pending[i].resolve({ ok, status, json: async () => body });

const code = `
  var FIREBASE_CONFIG = {apiKey:"test", projectId:"rawaj-470cf"};
  var authUser = null, sessionEpoch = 0, cloudSaving = false, cloudLoadedUid = "",
      workOwnerUid = "", lastSavedJson = "", statusLog = [], applied = null;
  function persistSession(){}
  function updateSyncStatus(k,t){ statusLog.push(t||k); }
  function updateChatContext(){}
  function resetWorkState(){}
  function serializeWork(){ return {app:"rawaj", marker: authUser ? authUser.uid : "guest"}; }
  function applyWork(d){ applied = d; return true; }
  function identityCall(action, body){
    return fetch("identity:"+action, {body: JSON.stringify(body)}).then(r=>r.json());
  }
  ${helpers}
  ${extract("refreshIdToken")}
  ${extract("ensureToken")}
  ${extract("lookupUser")}
  ${extract("cloudDocUrl")}
  ${extract("saveCloud")}
  ${extract("loadCloud")}
  return { get authUser(){return authUser}, set authUser(v){authUser=v},
           get epoch(){return sessionEpoch}, bumpEpoch(){sessionEpoch++},
           refreshIdToken, lookupUser, saveCloud, loadCloud,
           get cloudLoadedUid(){return cloudLoadedUid}, set cloudLoadedUid(v){cloudLoadedUid=v},
           get lastSavedJson(){return lastSavedJson}, get applied(){return applied},
           get statusLog(){return statusLog} };
`;
const api = new Function("fetch", "window", code)(globalThis.fetch, { confirm: () => false });
let fail = 0;
const check = (name, ok) => { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; };
const tick = () => new Promise(r => setTimeout(r, 0));

// 1) Refresh started for A, account switches to B, A's late response must not touch B.
pending = [];
api.authUser = { uid: "A", email: "a@x", idToken: "oldA", refreshToken: "rA", expiresAt: 0, verified: true };
const refreshP = api.refreshIdToken().catch(e => e);
api.bumpEpoch();
api.authUser = { uid: "B", email: "b@x", idToken: "tokB", refreshToken: "rB", expiresAt: Date.now() + 3600e3, verified: true };
respond(0, { id_token: "tokA-new", refresh_token: "rA2", expires_in: "3600", user_id: "A" });
const refreshErr = await refreshP;
check("stale refresh rejected", refreshErr && refreshErr.staleSession === true);
check("B tokens untouched by A refresh", api.authUser.idToken === "tokB" && api.authUser.refreshToken === "rB" && api.authUser.uid === "B");

// 2) Lookup for B works normally (fresh token, identity response).
pending = [];
const lookupP = api.lookupUser();
await tick();
respond(0, { users: [{ localId: "B", emailVerified: true, email: "b@x", displayName: "Bee" }] });
await lookupP;
check("current-session lookup applies", api.authUser.verified === true && api.authUser.name === "Bee");

// 3) Save started for B (token refresh pending), switch to C: must never PATCH.
pending = [];
api.authUser.expiresAt = 0; api.cloudLoadedUid = "B";
const saveP = api.saveCloud();
await tick();
api.bumpEpoch();
api.authUser = { uid: "C", email: "c@x", idToken: "tokC", refreshToken: "rC", expiresAt: Date.now() + 3600e3, verified: true };
api.cloudLoadedUid = "C";
respond(0, { id_token: "tokB-new", refresh_token: "rB2", expires_in: "3600", user_id: "B" });
check("stale save returns false", (await saveP) === false);
check("stale save sent no PATCH", pending.length === 1);
check("C untouched by stale save", api.authUser.idToken === "tokC" && api.lastSavedJson === "");

// 4) Load started for C, switch back to B before Firestore responds: C work not applied.
pending = [];
const loadP = api.loadCloud();
await tick();
api.bumpEpoch();
api.authUser = { uid: "B", email: "b@x", idToken: "tokB", refreshToken: "rB", expiresAt: Date.now() + 3600e3, verified: true };
respond(0, { fields: { data: { stringValue: JSON.stringify({ app: "rawaj", marker: "C" }) } } });
check("stale load returns false", (await loadP) === false);
check("stale load applied nothing", api.applied === null);

// 5) Normal load for current session still applies and marks owner.
pending = [];
const load2P = api.loadCloud();
await tick();
respond(0, { fields: { data: { stringValue: JSON.stringify({ app: "rawaj", marker: "B" }) } } });
check("current load applies", (await load2P) === true && api.applied && api.applied.marker === "B");
check("cloudLoadedUid bound to B", api.cloudLoadedUid === "B");

// 6) Normal save for current session PATCHes its own doc only.
pending = [];
const save2P = api.saveCloud(); // json differs? serialize marker B == lastSavedJson -> true no fetch
check("unchanged save is no-op true", (await save2P) === true && pending.length === 0);

console.log(fail ? `${fail} FAILURES` : "ALL PASS");
process.exit(fail ? 1 : 0);
