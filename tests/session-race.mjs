import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");

// استخراج جسم دالة بعدّ الأقواس مع تجاهل ما داخل النصوص والتعليقات
// والقوالب، حتى لا يكسر قوس داخل سلسلة الاستخراج (ومعه متغيرات
// الحالة مثل cloudConflict التي تعرّفها هيئة الاختبار أدناه).
function extract(name) {
  const decl = new RegExp(`(^|[^\\w$])(async\\s+)?function\\s+${name}\\s*\\(`).exec(html);
  if (!decl) throw new Error("missing " + name);
  const start = decl.index + decl[1].length;
  let i = html.indexOf("{", start);
  if (i < 0) throw new Error("unbalanced " + name);
  let depth = 0;
  for (let j = i; j < html.length; j++) {
    const ch = html[j], next = html[j + 1] || "";
    if (ch === "/" && next === "/") {
      const end = html.indexOf("\n", j);
      j = end < 0 ? html.length : end;
    } else if (ch === "/" && next === "*") {
      const end = html.indexOf("*/", j + 2);
      if (end < 0) break;
      j = end + 1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      // سلسلة/قالب: تخطَّ حتى الإغلاق مع احترام الهروب؛ تعبيرات ${}
      // داخل القالب متوازنة الأقواس بطبيعتها فتخطيها كاملة آمن هنا
      for (j++; j < html.length; j++) {
        if (html[j] === "\\") j++;
        else if (html[j] === ch) break;
      }
    } else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return html.slice(start, j + 1);
  }
  throw new Error("unbalanced " + name);
}
const helpersStart = html.indexOf("function sessionTag()");
const helpersEnd = html.indexOf("function resetWorkState()");
if (helpersStart < 0 || helpersEnd <= helpersStart) {
  throw new Error("session helpers not found in expected order");
}
const helpers = html.slice(helpersStart, helpersEnd);

// Controlled fetch: each call returns a promise we resolve manually.
let pending = [];
globalThis.fetch = (url, opts) => new Promise((resolve) => pending.push({ url, opts, resolve }));
const respond = (i, body, ok = true, status = 200) =>
  pending[i].resolve({ ok, status, json: async () => body });

const code = `
  var FIREBASE_CONFIG = {apiKey:"test", projectId:"rawaj-470cf"};
  var RAWAJ_API_BASE = "https://api.test";
  var navigator = { onLine: true };
  var authUser = null, sessionEpoch = 0, cloudSaving = false, cloudLoadedUid = "",
      workOwnerUid = "", lastSavedJson = "", statusLog = [], applied = null,
      cloudConflict = false, saveFailNotified = false, workDirty = false, workDirtySeq = 0,
      cloudSavingTag = null, cloudUpdateTime = null;
  function persistSession(){}
  function updateSyncStatus(k,t){ statusLog.push(t||k); }
  function updateChatContext(){}
  function resetWorkState(){}
  function showCloudSkeleton(){}
  function hideCloudSkeleton(){}
  function queueOfflineWork(){}
  function clearOfflineQueue(){}
  function readOfflineQueue(){ return null; }
  function offlineStatus(){}
  function rawajNotice(){}
  function toast(){}
  function mergeWork(local, remote){ return remote; }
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
  ${extract("loadCloudInner")}
  ${extract("loadCloud")}
  ${extract("changeDisplayName")}
  ${extract("revokeAllSessions")}
  ${extract("deleteCurrentAccount")}
  return { get authUser(){return authUser}, set authUser(v){authUser=v},
           get epoch(){return sessionEpoch}, bumpEpoch(){sessionEpoch++},
           refreshIdToken, lookupUser, saveCloud, loadCloud, changeDisplayName, revokeAllSessions, deleteCurrentAccount,
           get cloudLoadedUid(){return cloudLoadedUid}, set cloudLoadedUid(v){cloudLoadedUid=v},
           get cloudConflict(){return cloudConflict},
           get lastSavedJson(){return lastSavedJson}, get applied(){return applied},
           get statusLog(){return statusLog} };
`;
const api = new Function("fetch", "window", code)(globalThis.fetch, { confirm: () => false });
let fail = 0;
const check = (name, ok) => { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; };
const tick = () => new Promise(r => setTimeout(r, 0));
check("harness defines cloudConflict state", api.cloudConflict === false);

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

// 7) Rename started for A, switch to B: late success must not rename B (or apply locally).
pending = [];
const userA7 = { uid: "A", email: "a@x", name: "Old A", idToken: "tokA", refreshToken: "rA", expiresAt: Date.now() + 3600e3, verified: true };
api.authUser = userA7;
const renameP = api.changeDisplayName("New A").catch(e => e);
await tick();
api.bumpEpoch();
api.authUser = { uid: "B", email: "b@x", name: "Bee", idToken: "tokB", refreshToken: "rB", expiresAt: Date.now() + 3600e3, verified: true };
respond(0, { displayName: "New A" });
const renameErr = await renameP;
check("stale rename rejected", renameErr && renameErr.staleSession === true);
check("B name untouched by stale rename", api.authUser.name === "Bee" && userA7.name === "Old A");

// 8) Revoke-all started for B, switch to C: stale rejection means handler must not log C out.
pending = [];
const userB8 = api.authUser;
const revokeP = api.revokeAllSessions().catch(e => e);
await tick();
api.bumpEpoch();
api.authUser = { uid: "C", email: "c@x", name: "Cee", idToken: "tokC", refreshToken: "rC", expiresAt: Date.now() + 3600e3, verified: true };
respond(0, { ok: true, revoked: true });
const revokeErr = await revokeP;
check("stale revoke rejected", revokeErr && revokeErr.staleSession === true);
check("C session untouched by stale revoke", api.authUser.uid === "C" && api.authUser.idToken === "tokC");

// 9) Delete started for C, switch to D: late deleted:true must not clear D.
pending = [];
const deleteP = api.deleteCurrentAccount().catch(e => e);
await tick();
api.bumpEpoch();
api.authUser = { uid: "D", email: "d@x", name: "Dee", idToken: "tokD", refreshToken: "rD", expiresAt: Date.now() + 3600e3, verified: true };
respond(0, { deleted: true });
const deleteErr = await deleteP;
check("stale delete rejected", deleteErr && deleteErr.staleSession === true);
check("D session untouched by stale delete", api.authUser.uid === "D" && api.authUser.idToken === "tokD" && api.authUser.name === "Dee");

// 10) Same operations still succeed for the current session.
pending = [];
const rename2P = api.changeDisplayName("Dee Two");
await tick(); respond(0, { displayName: "Dee Two" }); await rename2P;
check("current rename applies", api.authUser.name === "Dee Two");
pending = [];
const revoke2P = api.revokeAllSessions();
await tick(); respond(0, { ok: true, revoked: true }); await revoke2P;
check("current revoke resolves", api.authUser.uid === "D");
pending = [];
const delete2P = api.deleteCurrentAccount();
await tick(); respond(0, { deleted: true });
check("current delete resolves deleted", (await delete2P).deleted === true);

console.log(fail ? `${fail} FAILURES` : "ALL PASS");
process.exit(fail ? 1 : 0);
