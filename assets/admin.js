// KTUNotes App Admin: chat moderation, student verification, groups, bans.
// Everything runs in the browser with the admin's Google sign-in; Firestore
// rules (isAdmin) decide what's allowed, so this page holds no secrets.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, doc, getDocs, getDoc, setDoc, updateDoc, deleteDoc, query, where, orderBy,
  limit, onSnapshot, serverTimestamp, getCountFromServer,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig, ADMINS } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const when = (ts) => (ts && ts.toDate ? ts.toDate().toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "");
let toastT;
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 3500);
}
const fail = (e) => toast("Failed: " + (e && (e.code || e.message) || e));

let colleges = [];
const collegeName = (id) => (colleges.find((c) => c.id === id) || {}).name || id || "";
let bans = new Map(); // uid → ban doc

/* ── Sign-in gate ─────────────────────────────────────────── */
$("signin").onclick = () => {
  const p = new GoogleAuthProvider();
  p.setCustomParameters({ prompt: "select_account" });
  signInWithPopup(auth, p).catch((e) => { if (e.code !== "auth/popup-closed-by-user") fail(e); });
};
onAuthStateChanged(auth, async (u) => {
  const admin = !!u && ADMINS.includes((u.email || "").toLowerCase());
  $("who").innerHTML = u ? `${esc(u.email)} <button id="out">Sign out</button>` : "";
  if (u) $("out").onclick = () => signOut(auth);
  $("gate").hidden = admin;
  $("console").hidden = !admin;
  $("denied").hidden = !u || admin;
  if (!admin) return;
  try { colleges = await fetch("https://campus.ktunotes.in/data/colleges.json").then((r) => r.json()); } catch { colleges = []; }
  await loadBans();
  loadOverview();
  loadUsers();
  loadReports();
  loadVerifications();
  loadGroups();
  loadMessages();
});

/* ── Tabs ─────────────────────────────────────────────────── */
function show(tab) {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("on", s.id === "tab-" + tab));
  scrollTo(0, 0);
}
$("tabs").onclick = (e) => { const b = e.target.closest("button[data-tab]"); if (b) show(b.dataset.tab); };
document.addEventListener("click", (e) => { const a = e.target.closest("[data-goto]"); if (a) { e.preventDefault(); show(a.dataset.goto); } });

/* ── Overview ─────────────────────────────────────────────── */
async function count(q) { try { return (await getCountFromServer(q)).data().count; } catch { return "—"; } }
async function loadOverview() {
  const [people, verified, pending, reports, banned, groups] = await Promise.all([
    count(collection(db, "profiles")),
    count(query(collection(db, "members"), where("verified", "==", true))),
    count(collection(db, "verifications")),
    count(collection(db, "chatReports")),
    count(collection(db, "chatBans")),
    count(collection(db, "chatGroups")),
  ]);
  const card = (n, label, tab) => `<div class="stat" data-goto="${tab}"><b>${esc(n)}</b><span>${esc(label)}</span></div>`;
  $("stats").innerHTML =
    card(people, "Signed-in app users", "users") +
    card(verified, "Verified students", "verify") +
    card(pending, "Waiting for verification", "verify") +
    card(reports, "Open chat reports", "reports") +
    card(banned, "Banned from chat", "bans") +
    card(groups, "Private groups", "groups");
}

/* ── Bans ─────────────────────────────────────────────────── */
async function loadBans() {
  const snap = await getDocs(collection(db, "chatBans"));
  bans = new Map(snap.docs.map((d) => [d.id, d.data()]));
  $("n-bans").textContent = bans.size;
  const box = $("bans");
  if (!bans.size) { box.innerHTML = `<p class="empty">Nobody is banned.</p>`; return; }
  box.innerHTML = [...bans.entries()].map(([uid, b]) => `<div class="item" data-uid="${esc(uid)}">
      <div class="hd"><span class="nm">${esc(b.name || "Student")}</span><span class="sm">banned ${esc(when(b.created))} · uid ${esc(uid.slice(0, 10))}…</span></div>
      <div class="row"><button class="btn btn-sm btn-ghost" data-unban>Unban</button></div></div>`).join("");
  box.querySelectorAll("[data-unban]").forEach((b) => (b.onclick = () => unban(b.closest(".item").dataset.uid)));
}
async function ban(uid, name) {
  if (!uid) return;
  if (!confirm(`Ban ${name || "this student"} from sending chat messages?`)) return;
  try {
    await setDoc(doc(db, "chatBans", uid), { name: name || "", by: auth.currentUser.uid, created: serverTimestamp() });
    toast(`${name || "Student"} is banned from chat.`); await loadBans(); loadOverview();
  } catch (e) { fail(e); }
}
async function unban(uid) {
  try { await deleteDoc(doc(db, "chatBans", uid)); toast("Unbanned."); await loadBans(); loadOverview(); } catch (e) { fail(e); }
}

/* ── One message, as a row ────────────────────────────────── */
function msgBody(m) {
  if (m.kind === "sticker") return `<span class="tag">Sticker: ${esc(m.sticker)}</span>`;
  if (m.kind === "image") {
    const src = (m.thumb || "").startsWith("data:") ? m.thumb : "data:image/jpeg;base64," + (m.thumb || "");
    return `<img class="thumb" src="${esc(src)}" alt="Photo">`;
  }
  if (m.kind === "pdf") return `<span class="tag">PDF: ${esc(m.fileName)}</span>`;
  return `<div class="body">${esc(m.text)}</div>`;
}
async function deleteMessage(path, id, file) {
  if (!confirm("Delete this message for everyone? This can't be undone.")) return false;
  try {
    await deleteDoc(doc(db, path, id));
    if (file) { try { await deleteDoc(doc(db, "chatFiles", file)); } catch {} }
    toast("Message deleted.");
    return true;
  } catch (e) { fail(e); return false; }
}

/* ── Reports ──────────────────────────────────────────────── */
async function loadReports() {
  const box = $("reports");
  box.innerHTML = `<p class="meta">Loading…</p>`;
  let snap;
  try { snap = await getDocs(query(collection(db, "chatReports"), orderBy("created", "desc"), limit(200))); } catch (e) { box.innerHTML = `<p class="empty">Couldn't load reports: ${esc(e.code || e.message)}</p>`; return; }
  $("n-reports").textContent = snap.size;
  if (!snap.size) { box.innerHTML = `<p class="empty">No reports. 🎉</p>`; return; }
  box.innerHTML = snap.docs.map((d) => {
    const r = d.data();
    return `<div class="item" data-id="${esc(d.id)}">
      <div class="hd"><span class="tag">${esc(r.reason)}</span><span class="nm">${esc(r.authorName || "Student")}</span>
        ${bans.has(r.author) ? '<span class="tag ban">banned</span>' : ""}
        <span class="sm">${esc(when(r.created))} · ${esc(r.path)}</span></div>
      <div class="body">${esc(r.text)}</div>
      <div class="row">
        <button class="btn btn-sm btn-bad" data-act="del">Delete message</button>
        <button class="btn btn-sm btn-bad" data-act="ban">Delete + ban sender</button>
        <button class="btn btn-sm btn-ghost" data-act="ok">Dismiss</button>
      </div></div>`;
  }).join("");
  box.querySelectorAll(".item").forEach((it) => {
    const d = snap.docs.find((x) => x.id === it.dataset.id);
    const r = d.data();
    it.querySelectorAll("button").forEach((b) => (b.onclick = async () => {
      const act = b.dataset.act;
      if (act === "del" || act === "ban") {
        // The message may already be gone; deleting a missing doc is fine.
        const ok = await deleteMessage(r.path, r.msg, "");
        if (!ok) return;
        if (act === "ban") await ban(r.author, r.authorName);
      }
      try { await deleteDoc(d.ref); it.remove(); $("n-reports").textContent = Number($("n-reports").textContent) - 1; if (act === "ok") toast("Report dismissed."); loadOverview(); } catch (e) { fail(e); }
    }));
  });
}

/* ── Chat rooms (live) ────────────────────────────────────── */
let unsub = null;
$("room-kind").onchange = () => ($("sem-pick").hidden = $("room-kind").value !== "sem");
$("room-open").onclick = () => {
  if ($("room-kind").value === "ktu") return openRoom("chat/ktu/msgs", "KTU-wide room");
  const branch = $("room-branch").value.trim().toUpperCase().replace(/[^A-Z]/g, "");
  if (!branch) return toast("Type a branch code, e.g. CSE.");
  const id = `sem_${$("room-scheme").value}_${$("room-sem").value}_${branch}`;
  openRoom(`chat/${id}/msgs`, `${$("room-sem").value} ${branch} (${$("room-scheme").value} scheme)`);
};
function openRoom(path, title) {
  if (unsub) unsub();
  show("chat");
  $("room-title").textContent = `${title} · latest 100 messages, live`;
  const box = $("msgs");
  box.innerHTML = `<p class="meta">Loading…</p>`;
  unsub = onSnapshot(query(collection(db, path), orderBy("created", "desc"), limit(100)), (snap) => {
    if (!snap.size) { box.innerHTML = `<p class="empty">No messages in this room yet.</p>`; return; }
    box.innerHTML = snap.docs.map((d) => {
      const m = d.data();
      return `<div class="item" data-id="${esc(d.id)}">
        <div class="hd"><span class="nm">${esc(m.name || "Student")}</span>${m.pro ? " ⭐" : ""}
          ${bans.has(m.uid) ? '<span class="tag ban">banned</span>' : ""}
          <span class="sm">${esc(collegeName(m.college) || m.college)} · ${esc(when(m.created))}${m.edited ? " · edited" : ""}</span></div>
        ${msgBody(m)}
        <div class="row">
          <button class="btn btn-sm btn-bad" data-act="del">Delete</button>
          ${bans.has(m.uid) ? '<button class="btn btn-sm btn-ghost" data-act="unban">Unban sender</button>' : '<button class="btn btn-sm btn-bad" data-act="ban">Ban sender</button>'}
        </div></div>`;
    }).join("");
    box.querySelectorAll(".item").forEach((it) => {
      const m = snap.docs.find((x) => x.id === it.dataset.id).data();
      it.querySelectorAll("button").forEach((b) => (b.onclick = async () => {
        if (b.dataset.act === "del") await deleteMessage(path, it.dataset.id, m.file);
        else if (b.dataset.act === "ban") { await ban(m.uid, m.name); openRoom(path, title); }
        else { await unban(m.uid); openRoom(path, title); }
      }));
    });
  }, (e) => (box.innerHTML = `<p class="empty">Couldn't open the room: ${esc(e.code || e.message)}</p>`));
}

/* ── Verifications ────────────────────────────────────────── */
async function loadVerifications() {
  const box = $("verify");
  box.innerHTML = `<p class="meta">Loading…</p>`;
  const snap = await getDocs(collection(db, "verifications"));
  $("n-verify").textContent = snap.size;
  if (!snap.size) { box.innerHTML = `<p class="empty">No ID photos waiting.</p>`; return; }
  box.innerHTML = snap.docs.map((d) => {
    const v = d.data();
    return `<div class="item" data-id="${esc(d.id)}">
      <div class="hd"><span class="nm">Claims: ${esc(collegeName(v.college))}</span><span class="sm">${esc(when(v.created))}</span></div>
      <img class="id" src="${esc(v.img)}" alt="Submitted college ID">
      <div class="row"><button class="btn btn-sm" data-act="ok">Verify</button>
        <select data-reason><option>Unclear photo</option><option>Different college</option><option>Not a college ID</option><option>Expired ID</option></select>
        <button class="btn btn-sm btn-bad" data-act="no">Reject</button></div></div>`;
  }).join("");
  box.querySelectorAll(".item").forEach((it) => {
    const uid = it.dataset.id;
    const v = snap.docs.find((d) => d.id === uid).data();
    it.querySelectorAll("button").forEach((b) => (b.onclick = async () => {
      b.disabled = true;
      try {
        if (b.dataset.act === "ok") {
          await setDoc(doc(db, "members", uid), { verified: true, college: v.college, at: serverTimestamp() });
          // Badge any college reviews this student already wrote for that college.
          try {
            const rs = await getDocs(query(collection(db, "reviews"), where("uid", "==", uid)));
            for (const d of rs.docs) if (d.data().college === v.college && !d.data().verified) await updateDoc(d.ref, { verified: true });
          } catch {}
        } else {
          await setDoc(doc(db, "members", uid), { verified: false, rejected: true, reason: it.querySelector("[data-reason]").value, at: serverTimestamp() });
        }
        await deleteDoc(doc(db, "verifications", uid)); // the photo is never kept
        it.remove();
        $("n-verify").textContent = Number($("n-verify").textContent) - 1;
        toast(b.dataset.act === "ok" ? "Verified. Photo deleted." : "Rejected. Photo deleted.");
        loadOverview();
      } catch (e) { fail(e); b.disabled = false; }
    }));
  });
}

/* ── Private groups ───────────────────────────────────────── */
async function loadGroups() {
  const box = $("groups");
  box.innerHTML = `<p class="meta">Loading…</p>`;
  let snap;
  try { snap = await getDocs(collection(db, "chatGroups")); } catch (e) { box.innerHTML = `<p class="empty">Couldn't load groups: ${esc(e.code || e.message)}</p>`; return; }
  $("n-groups").textContent = snap.size;
  if (!snap.size) { box.innerHTML = `<p class="empty">No private groups yet.</p>`; return; }
  box.innerHTML = snap.docs.map((d) => {
    const g = d.data();
    return `<div class="item" data-id="${esc(d.id)}">
      <div class="hd"><span class="nm">${esc(g.name || "Group")}</span><span class="sm">${(g.members || []).length} members · created ${esc(when(g.created))} · code ${esc(d.id)}</span></div>
      <div class="row"><button class="btn btn-sm" data-act="open">View messages</button>
        <button class="btn btn-sm btn-bad" data-act="del">Delete group</button></div></div>`;
  }).join("");
  box.querySelectorAll(".item").forEach((it) => {
    const id = it.dataset.id;
    const g = snap.docs.find((d) => d.id === id).data();
    it.querySelector('[data-act="open"]').onclick = () => openRoom(`chatGroups/${id}/msgs`, `Group: ${g.name}`);
    it.querySelector('[data-act="del"]').onclick = async () => {
      if (!confirm(`Delete the group "${g.name}" and all its messages? This can't be undone.`)) return;
      try {
        for (;;) {
          const ms = await getDocs(query(collection(db, `chatGroups/${id}/msgs`), limit(300)));
          if (!ms.size) break;
          await Promise.all(ms.docs.map((m) => deleteDoc(m.ref)));
        }
        await deleteDoc(doc(db, "chatGroups", id));
        it.remove(); toast("Group deleted."); loadOverview();
      } catch (e) { fail(e); }
    };
  });
}

/* ── Users (profiles written by the app) ──────────────────── */
let users = [];
let verifiedSet = new Set();
const semLabel = (t) => { const m = /^sem_(\d+)_(S\d)_([A-Z]+)$/.exec(t || ""); return m ? `${m[2]} ${m[3]} (${m[1]})` : ""; };
async function loadUsers() {
  $("users").innerHTML = `<tr><td class="meta">Loading…</td></tr>`;
  try {
    const [ps, ms] = await Promise.all([
      getDocs(query(collection(db, "profiles"), orderBy("seen", "desc"), limit(1000))),
      getDocs(query(collection(db, "members"), where("verified", "==", true))),
    ]);
    verifiedSet = new Set(ms.docs.map((d) => d.id));
    users = ps.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (e) { $("users").innerHTML = `<tr><td class="empty">Couldn't load users: ${esc(e.code || e.message)}</td></tr>`; return; }
  $("n-users").textContent = users.length;
  renderUsers();
}
function renderUsers() {
  const q = $("user-q").value.trim().toLowerCase();
  const f = $("user-f").value;
  const now = Date.now();
  const list = users.filter((u) => {
    const earned = (u.rewardUntil || 0) > now;
    if (f === "verified" && !verifiedSet.has(u.id)) return false;
    if (f === "premium" && !(u.premium || earned)) return false;
    return !q || [u.name, u.email, semLabel(u.sem)].join(" ").toLowerCase().includes(q);
  });
  $("user-count").textContent = `${list.length} of ${users.length}`;
  $("users").innerHTML = `<tr><th>Student</th><th>Email</th><th>Class</th><th>Verified</th><th>Premium</th><th>Invites</th><th>App</th><th>First seen</th><th>Last seen</th><th></th></tr>` +
    list.map((u) => {
      const earned = (u.rewardUntil || 0) > now;
      const prem = u.premium ? "⭐ Paid" : earned ? `⭐ Earned (to ${new Date(u.rewardUntil).toLocaleDateString("en-IN", { day: "numeric", month: "short" })})` : "—";
      return `<tr data-id="${esc(u.id)}">
        <td>${u.photo ? `<img src="${esc(u.photo)}" alt="" referrerpolicy="no-referrer">` : ""}${esc(u.name || "—")}${bans.has(u.id) ? ' <span class="tag ban">banned</span>' : ""}</td>
        <td>${u.email ? `<a href="mailto:${esc(u.email)}">${esc(u.email)}</a>` : "—"}</td>
        <td>${esc(semLabel(u.sem) || "—")}</td>
        <td>${verifiedSet.has(u.id) ? '<span class="ok">✓</span>' : "—"}</td>
        <td>${esc(prem)}</td>
        <td>${u.invites || 0}</td><td>${esc(u.app || "")}</td>
        <td>${esc(when(u.first))}</td><td>${esc(when(u.seen))}</td>
        <td>${bans.has(u.id) ? '<button class="btn btn-sm btn-ghost" data-act="unban">Unban</button>' : '<button class="btn btn-sm btn-bad" data-act="ban">Ban from chat</button>'}</td>
      </tr>`;
    }).join("");
  $("users").querySelectorAll("button[data-act]").forEach((b) => (b.onclick = async () => {
    const id = b.closest("tr").dataset.id;
    const u = users.find((x) => x.id === id);
    if (b.dataset.act === "ban") await ban(id, u.name); else await unban(id);
    renderUsers();
  }));
}
$("user-q").oninput = renderUsers;
$("user-f").onchange = renderUsers;

/* ── Messages to app users (Firestore appMessages) ─────────── */
// to = "all" or a class topic "sem_<scheme>_<S#>_<BRANCH>", the same topic the
// app builds from the student's chosen class (Selection.topic).
let msgConfig = { schemes: ["2024", "2019"], semesters: ["S1","S2","S3","S4","S5","S6","S7","S8"], branches: [] };
async function loadMessages() {
  try {
    const c = await fetch("https://ktunotes.in/wp-json/ktunotes/v1/config").then((r) => r.json());
    if (c && c.branches) msgConfig = c;
  } catch { /* keep the defaults */ }
  const opt = (v, l) => `<option value="${esc(v)}">${esc(l ?? v)}</option>`;
  $("msg-scheme").innerHTML = msgConfig.schemes.map((v) => opt(v)).join("");
  $("msg-sem").innerHTML = msgConfig.semesters.map((v) => opt(v)).join("");
  $("msg-branch").innerHTML = msgConfig.branches.map((b) => opt(b.code, b.label || b.code)).join("");
  $("msg-to").onchange = () => { $("msg-class").hidden = $("msg-to").value !== "class"; };
  await listMessages();
}
function msgTopic() {
  if ($("msg-to").value !== "class") return "all";
  const digits = (v) => String(v).replace(/\D/g, "");
  const alnum = (v) => String(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
  return `sem_${digits($("msg-scheme").value)}_${alnum($("msg-sem").value)}_${alnum($("msg-branch").value)}`;
}
async function listMessages() {
  const box = $("msgs");
  try {
    const snap = await getDocs(query(collection(db, "appMessages"), orderBy("n", "desc"), limit(50)));
    if (snap.empty) { box.innerHTML = `<p class="empty">No messages sent yet.</p>`; return; }
    box.innerHTML = snap.docs.map((d) => { const m = d.data(); return `<div class="item" data-id="${esc(d.id)}">
      <div class="hd"><span class="nm">${esc(m.title)}</span><span class="sm">${esc(new Date((m.n || 0) * 1000).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }))} · ${esc(m.to === "all" ? "Everyone" : (semLabel(m.to) || m.to))}</span></div>
      <div class="bd">${esc(m.body)}${m.url ? `<br><a href="${esc(m.url)}" target="_blank" rel="noopener">${esc(m.url)}</a>` : ""}</div>
      <div class="row"><button class="btn btn-sm btn-ghost" data-del>Delete</button></div></div>`; }).join("");
    box.querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => {
      const id = b.closest(".item").dataset.id;
      if (!confirm("Delete this message? It disappears from everyone's inbox.")) return;
      try { await deleteDoc(doc(db, "appMessages", id)); toast("Deleted."); listMessages(); } catch (e) { fail(e); }
    }));
  } catch (e) { box.innerHTML = `<p class="empty">Couldn't load messages.</p>`; fail(e); }
}
$("msg-form").onsubmit = async (e) => {
  e.preventDefault();
  const title = $("msg-title").value.trim(), body = $("msg-body").value.trim(), url = $("msg-url").value.trim();
  if (!title || !body) return;
  if (url && !url.startsWith("https://")) { toast("The link must start with https://"); return; }
  const to = msgTopic();
  const who = to === "all" ? "every app user" : (semLabel(to) || to);
  if (!confirm(`Send "${title}" to ${who}?`)) return;
  $("msg-send").disabled = true;
  try {
    await setDoc(doc(collection(db, "appMessages")), { title, body, url, to, n: Math.floor(Date.now() / 1000), at: serverTimestamp(), by: auth.currentUser.uid });
    $("msg-form").reset(); $("msg-class").hidden = true;
    toast("Sent."); listMessages();
  } catch (err) { fail(err); }
  $("msg-send").disabled = false;
};
