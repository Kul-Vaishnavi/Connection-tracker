import { useState, useEffect, useMemo, useRef } from "react";

// ---------- config ----------
const FOLLOW_UP_WAIT_DAYS = 4; // days to wait after a follow-up before nudging again
const MAX_FOLLOWUPS = 3;
const CLOSE_AFTER_DAYS = 7; // after 3rd follow-up, suggest closing

const TYPES = ["Recruiter", "Industry", "UB Alum", "Hiring Manager", "Other"];
const TYPE_COLORS = {
  Recruiter: "#7C3AED",
  Industry: "#0E7C8C",
  "UB Alum": "#1D4ED8",
  "Hiring Manager": "#B45309",
  Other: "#64748B",
};

const STORAGE_KEY = "outreach-contacts-v1";
const SCRIPT_URL_KEY = "outreach-script-url";
const CUTOFF_KEY = "outreach-csv-cutoff";
const DEFAULT_CUTOFF = "2026-06-15";
const PUSH_DEBOUNCE_MS = 900;

// ---------- helpers ----------
const todayISO = () => new Date().toISOString().slice(0, 10);
const daysSince = (iso) => {
  if (!iso) return 0;
  const d = new Date(iso + "T00:00:00");
  return Math.floor((Date.now() - d.getTime()) / 86400000);
};
const fmt = (iso) => {
  if (!iso) return "";
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const getCutoffDate = () => (typeof window !== "undefined" && localStorage.getItem(CUTOFF_KEY)) || DEFAULT_CUTOFF;
const setCutoffDate = (d) => { if (typeof window !== "undefined") localStorage.setItem(CUTOFF_KEY, d); };

// storage adapter: three backends, checked in priority order —
// 1. a Google Apps Script web app URL (Google Sheets sync), if configured
// 2. window.storage, when running inside Claude
// 3. plain browser localStorage, when running standalone (VS Code / GitHub Pages)
const store = {
  getScriptUrl() {
    if (typeof window === "undefined") return "";
    return localStorage.getItem(SCRIPT_URL_KEY) || "";
  },
  setScriptUrl(url) {
    if (typeof window === "undefined") return;
    if (url) localStorage.setItem(SCRIPT_URL_KEY, url);
    else localStorage.removeItem(SCRIPT_URL_KEY);
  },
  async get(key) {
    const scriptUrl = store.getScriptUrl();
    if (scriptUrl) {
      const res = await fetch(scriptUrl, { method: "GET" });
      if (!res.ok) throw new Error(`sheet load failed: ${res.status}`);
      const data = await res.json();
      return JSON.stringify(data.contacts || []);
    }
    if (typeof window !== "undefined" && window.storage) {
      try {
        const r = await window.storage.get(key);
        return r ? r.value : null;
      } catch {
        return null;
      }
    }
    return localStorage.getItem(key);
  },
  async set(key, value) {
    const scriptUrl = store.getScriptUrl();
    if (scriptUrl) {
      const res = await fetch(scriptUrl, {
        method: "POST",
        // text/plain avoids a CORS preflight against the Apps Script endpoint;
        // the body is still JSON and parsed as such server-side
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ contacts: JSON.parse(value) }),
      });
      if (!res.ok) throw new Error(`sheet sync failed: ${res.status}`);
      // Apps Script's ContentService always answers with HTTP 200, even when
      // doPost caught an internal error — the real result is in the body.
      const data = await res.json();
      if (data.ok === false) throw new Error(`sheet sync failed: ${data.error || "unknown error"}`);
      return;
    }
    if (typeof window !== "undefined" && window.storage) return window.storage.set(key, value);
    localStorage.setItem(key, value);
  },
};

// ---------- LinkedIn CSV import ----------
// minimal CSV parser that handles quoted fields and commas inside quotes
function parseCSV(text) {
  const rows = [];
  let row = [], field = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

// detects which LinkedIn export a CSV is, by its header row, and dispatches
// to the matching importer. Connections.csv has a "First Name" column;
// Invitations.csv (from the full data archive) has "Direction" + "Sent At".
function importLinkedInCSV(text, existing, cutoff) {
  const rows = parseCSV(text);

  const connIdx = rows.findIndex((r) => r.some((c) => c.trim().toLowerCase() === "first name"));
  if (connIdx !== -1) return importConnectionsCSV(rows, connIdx, existing, cutoff);

  const invIdx = rows.findIndex((r) => {
    const lower = r.map((c) => c.trim().toLowerCase());
    return lower.includes("direction") && lower.includes("sent at");
  });
  if (invIdx !== -1) return importInvitationsCSV(rows, invIdx, existing, cutoff);

  return {
    added: [], skipped: 0,
    error: "Couldn't recognize this file — is it LinkedIn's Connections.csv or Invitations.csv export?",
  };
}

// parses LinkedIn's Connections.csv export (skips its preamble notes,
// dedupes against existing contacts by name+company). If a row matches an
// existing contact by name who hasn't accepted yet (e.g. imported earlier
// from Invitations.csv as pending), upgrades them to accepted instead of
// adding a duplicate.
function importConnectionsCSV(rows, hIdx, existing, cutoff) {
  const header = rows[hIdx].map((h) => h.trim().toLowerCase());
  const col = (n) => header.indexOf(n);
  const iF = col("first name"), iL = col("last name"), iC = col("company"), iP = col("position"), iD = col("connected on");

  const seenKeys = new Set(existing.map((c) => (c.name + "|" + (c.company || "")).toLowerCase()));
  const pendingByName = new Map();
  existing.forEach((c) => {
    if (!c.acceptedDate) {
      const key = c.name.toLowerCase();
      if (!pendingByName.has(key)) pendingByName.set(key, c);
    }
  });

  const added = [];
  const updated = [];
  let skipped = 0;
  let skippedCutoff = 0;

  for (const r of rows.slice(hIdx + 1)) {
    const name = [(r[iF] || "").trim(), (r[iL] || "").trim()].filter(Boolean).join(" ");
    if (!name) continue;
    const company = iC >= 0 ? (r[iC] || "").trim() : "";
    const role = iP >= 0 ? (r[iP] || "").trim() : "";
    const key = (name + "|" + company).toLowerCase();
    if (seenKeys.has(key)) { skipped++; continue; }

    let date = todayISO();
    let dateParsed = false;
    if (iD >= 0 && r[iD]) {
      const d = new Date(r[iD]);
      if (!isNaN(d)) { date = d.toISOString().slice(0, 10); dateParsed = true; }
    }
    // rows with a missing/unparseable date always import — the cutoff only
    // applies once we actually know the date
    if (cutoff && dateParsed && date < cutoff) { skippedCutoff++; continue; }

    const pending = pendingByName.get(name.toLowerCase());
    if (pending) {
      updated.push({ id: pending.id, patch: { acceptedDate: date, company: pending.company || company, role: pending.role || role } });
      pendingByName.delete(name.toLowerCase());
      seenKeys.add(key);
      continue;
    }

    seenKeys.add(key);
    added.push({
      id: uid(), name, company, role,
      type: "Other", notes: "", invitedDate: date,
      acceptedDate: date, // they're in Connections.csv, so they accepted
      followUps: [], imported: true,
    });
  }
  return { kind: "connections", added, updated, skipped, skippedCutoff };
}

// parses LinkedIn's Invitations.csv export (from the full data archive).
// Only OUTGOING invites become contacts — they're pending (no acceptedDate)
// until a later Connections.csv import (or manual action) confirms them.
function importInvitationsCSV(rows, hIdx, existing, cutoff) {
  const header = rows[hIdx].map((h) => h.trim().toLowerCase());
  const col = (n) => header.indexOf(n);
  const iTo = col("to"), iDir = col("direction"), iSent = col("sent at"), iMsg = col("message");

  const seen = new Set(existing.map((c) => c.name.toLowerCase()));
  const added = [];
  let skipped = 0;
  let skippedCutoff = 0;

  for (const r of rows.slice(hIdx + 1)) {
    const direction = (iDir >= 0 ? r[iDir] : "").trim().toUpperCase();
    if (direction !== "OUTGOING") { skipped++; continue; }
    const name = (iTo >= 0 ? r[iTo] : "").trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) { skipped++; continue; } // never downgrade an existing (e.g. already-accepted) contact to pending
    seen.add(key);

    let date = todayISO();
    let dateParsed = false;
    if (iSent >= 0 && r[iSent]) {
      const d = new Date(r[iSent]);
      if (!isNaN(d)) { date = d.toISOString().slice(0, 10); dateParsed = true; }
    }
    // rows with a missing/unparseable date always import — the cutoff only
    // applies once we actually know the date
    if (cutoff && dateParsed && date < cutoff) { skippedCutoff++; continue; }

    added.push({
      id: uid(), name, company: "", role: "", type: "Other",
      notes: iMsg >= 0 ? (r[iMsg] || "").trim() : "",
      invitedDate: date, acceptedDate: null,
      followUps: [], imported: true,
    });
  }
  return { kind: "invitations", added, skipped, skippedCutoff };
}

function buildImportMessage(res) {
  if (res.kind === "connections") {
    const parts = [`Imported ${res.added.length} new connection${res.added.length === 1 ? "" : "s"} from Connections.csv`];
    if (res.updated.length) parts.push(`upgraded ${res.updated.length} pending invite${res.updated.length === 1 ? "" : "s"} to accepted`);
    if (res.skipped) parts.push(`${res.skipped} skipped (already tracked)`);
    if (res.skippedCutoff) parts.push(`${res.skippedCutoff} skipped (before cutoff)`);
    return parts.join(", ") + `. New imports come in as "Accepted" with type "Other" — tap a card to reclassify (Recruiter, UB Alum…).`;
  }
  const parts = [`Imported ${res.added.length} pending invite${res.added.length === 1 ? "" : "s"} from Invitations.csv`];
  if (res.skipped) parts.push(`${res.skipped} skipped (already tracked or not outgoing)`);
  if (res.skippedCutoff) parts.push(`${res.skippedCutoff} skipped (before cutoff)`);
  return parts.join(", ") + `. They come in as pending, type "Other" — tap "They accepted" once they connect.`;
}

// derive stage + next action from a contact's data
function getStatus(c) {
  if (c.closed) return { stage: "Closed", action: null, color: "#94A3B8" };
  if (c.chatDoneDate) return { stage: "Chat done", action: null, color: "#059669" };
  if (c.chatScheduledDate) {
    const past = daysSince(c.chatScheduledDate) > 0;
    return {
      stage: `Chat ${fmt(c.chatScheduledDate)}`,
      action: past ? "Mark chat done" : null,
      bucket: past ? "chat-passed" : "chat-upcoming",
      color: "#059669",
    };
  }
  if (c.respondedDate)
    return { stage: "Responded", action: "Schedule coffee chat", bucket: "schedule", color: "#0E7C8C" };
  if (c.acceptedDate) {
    const fu = c.followUps || [];
    if (fu.length === 0)
      return { stage: "Accepted", action: "Send follow-up #1", bucket: "fu1", color: "#B45309" };
    const last = fu[fu.length - 1];
    const waited = daysSince(last);
    if (fu.length >= MAX_FOLLOWUPS) {
      if (waited >= CLOSE_AFTER_DAYS)
        return { stage: `${fu.length} follow-ups sent`, action: "Consider closing", bucket: "close", color: "#DC2626" };
      return { stage: `${fu.length} follow-ups sent`, action: null, color: "#B45309" };
    }
    if (waited >= FOLLOW_UP_WAIT_DAYS)
      return { stage: `Follow-up ${fu.length} sent ${fmt(last)}`, action: `Send follow-up #${fu.length + 1}`, bucket: "fu-next", color: "#B45309" };
    return { stage: `Follow-up ${fu.length} sent ${fmt(last)}`, action: null, color: "#B45309" };
  }
  return { stage: `Invited ${fmt(c.invitedDate)}`, action: null, bucket: "waiting", color: "#64748B" };
}

// coarse stage classification for the Connections tab's stage filter —
// same precedence as getStatus, but a stable key instead of a display string
function getConnectionStage(c) {
  if (c.closed) return "closed";
  if (c.chatDoneDate) return "chat-done";
  if (c.chatScheduledDate) return "chat-scheduled";
  if (c.respondedDate) return "responded";
  if ((c.followUps || []).length > 0) return "following-up";
  return "accepted";
}

const STAGE_FILTERS = [
  ["All", "All stages"],
  ["accepted", "Accepted"],
  ["following-up", "Following up"],
  ["responded", "Responded"],
  ["chat-scheduled", "Chat scheduled"],
  ["chat-done", "Chat done"],
  ["closed", "Closed"],
];

// ---------- main component ----------
export default function OutreachTracker() {
  const [contacts, setContacts] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState("todo");
  const [showAdd, setShowAdd] = useState(false);
  const [expanded, setExpanded] = useState(null);
  const [connSearch, setConnSearch] = useState("");
  const [connTypeFilter, setConnTypeFilter] = useState("All");
  const [connStageFilter, setConnStageFilter] = useState("All");
  const [inviteSearch, setInviteSearch] = useState("");
  const [inviteTypeFilter, setInviteTypeFilter] = useState("All");
  const [inviteStaleOnly, setInviteStaleOnly] = useState(false);
  const [scriptUrl, setScriptUrlState] = useState(() => store.getScriptUrl());
  const [showSettings, setShowSettings] = useState(false);
  const [syncStatus, setSyncStatus] = useState(scriptUrl ? "syncing" : "local"); // "synced" | "syncing" | "offline" | "local"
  const pushTimer = useRef(null);

  // load — re-runs whenever the configured script URL changes (e.g. right after saving it in settings)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoaded(false);
      setSyncStatus(scriptUrl ? "syncing" : "local");
      try {
        const v = await store.get(STORAGE_KEY);
        if (!cancelled) {
          if (v) setContacts(JSON.parse(v));
          setSyncStatus(scriptUrl ? "synced" : "local");
        }
      } catch (e) {
        console.error("load failed", e);
        if (!cancelled) setSyncStatus(scriptUrl ? "offline" : "local");
      }
      if (!cancelled) setLoaded(true);
    })();
    return () => { cancelled = true; };
  }, [scriptUrl]);

  const pushToStore = async (data) => {
    setSyncStatus(scriptUrl ? "syncing" : "local");
    try {
      await store.set(STORAGE_KEY, JSON.stringify(data));
      setSyncStatus(scriptUrl ? "synced" : "local");
    } catch (e) {
      console.error("save failed", e);
      setSyncStatus(scriptUrl ? "offline" : "local");
    }
  };

  // updates local state immediately, debounces the network/storage push
  const persist = (next) => {
    setContacts(next);
    if (pushTimer.current) clearTimeout(pushTimer.current);
    pushTimer.current = setTimeout(() => pushToStore(next), PUSH_DEBOUNCE_MS);
  };

  const update = (id, patch) =>
    persist(contacts.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  const addContact = (data) => {
    persist([{ id: uid(), followUps: [], ...data }, ...contacts]);
    setShowAdd(false);
  };

  const removeContact = (id) => persist(contacts.filter((c) => c.id !== id));

  const bulkDeleteOld = (ids) => persist(contacts.filter((c) => !ids.has(c.id)));

  const deleteAllContacts = () => persist([]);

  const saveScriptUrl = (url) => {
    store.setScriptUrl(url);
    setScriptUrlState(url);
    setShowSettings(false);
  };

  // CSV import — file selection just queues the file; the cutoff dialog
  // gates the actual parse/import
  const fileRef = useRef(null);
  const [importMsg, setImportMsg] = useState(null);
  const [pendingCsvFile, setPendingCsvFile] = useState(null);
  const [cutoffDate, setCutoffDateState] = useState(() => getCutoffDate());

  const handleFile = (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    setPendingCsvFile(file);
  };

  const runImport = async (cutoff) => {
    const file = pendingCsvFile;
    setPendingCsvFile(null);
    if (!file) return;
    setCutoffDateState(cutoff);
    setCutoffDate(cutoff);

    const text = await file.text();
    const res = importLinkedInCSV(text, contacts, cutoff);
    if (res.error) { setImportMsg(res.error); return; }

    let next = contacts;
    if (res.updated && res.updated.length) {
      next = next.map((c) => {
        const u = res.updated.find((x) => x.id === c.id);
        return u ? { ...c, ...u.patch } : c;
      });
    }
    if (res.added.length) next = [...res.added, ...next];
    if (next !== contacts) persist(next);

    setImportMsg(buildImportMessage(res));
  };

  // one-tap actions
  const act = (c) => {
    const s = getStatus(c);
    if (s.bucket === "fu1" || s.bucket === "fu-next")
      update(c.id, { followUps: [...(c.followUps || []), todayISO()] });
    else if (s.bucket === "schedule") {
      const d = prompt("Coffee chat date (YYYY-MM-DD):", todayISO());
      if (d) update(c.id, { chatScheduledDate: d });
    } else if (s.bucket === "chat-passed") update(c.id, { chatDoneDate: todayISO() });
    else if (s.bucket === "close") update(c.id, { closed: true });
  };

  // buckets for to-do view
  const buckets = useMemo(() => {
    const b = { fu1: [], "fu-next": [], schedule: [], "chat-passed": [], close: [], "chat-upcoming": [] };
    contacts.forEach((c) => {
      const s = getStatus(c);
      if (s.bucket && b[s.bucket]) b[s.bucket].push(c);
    });
    return b;
  }, [contacts]);

  const todoCount =
    buckets.fu1.length + buckets["fu-next"].length + buckets.schedule.length +
    buckets["chat-passed"].length + buckets.close.length;

  // stats
  const stats = useMemo(() => {
    const total = contacts.length;
    const accepted = contacts.filter((c) => c.acceptedDate).length;
    const responded = contacts.filter((c) => c.respondedDate).length;
    const chatsSched = contacts.filter((c) => c.chatScheduledDate || c.chatDoneDate).length;
    const chatsDone = contacts.filter((c) => c.chatDoneDate).length;
    const byType = {};
    TYPES.forEach((t) => {
      const list = contacts.filter((c) => c.type === t);
      if (list.length)
        byType[t] = { total: list.length, accepted: list.filter((c) => c.acceptedDate).length };
    });
    return { total, accepted, responded, chatsSched, chatsDone, byType };
  }, [contacts]);

  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

  // Connections vs Invites is purely derived from acceptedDate — no stored
  // list membership, so promoting someone moves them automatically.
  const connections = useMemo(() => contacts.filter((c) => c.acceptedDate), [contacts]);
  const invites = useMemo(() => contacts.filter((c) => !c.acceptedDate), [contacts]);

  const filteredConnections = useMemo(() => {
    const q = connSearch.toLowerCase();
    return connections.filter((c) => {
      const matchQ = !q || c.name.toLowerCase().includes(q) || (c.company || "").toLowerCase().includes(q);
      const matchT = connTypeFilter === "All" || c.type === connTypeFilter;
      const matchS = connStageFilter === "All" || getConnectionStage(c) === connStageFilter;
      return matchQ && matchT && matchS;
    });
  }, [connections, connSearch, connTypeFilter, connStageFilter]);

  const filteredInvites = useMemo(() => {
    const q = inviteSearch.toLowerCase();
    return invites
      .filter((c) => {
        const matchQ = !q || c.name.toLowerCase().includes(q) || (c.company || "").toLowerCase().includes(q);
        const matchT = inviteTypeFilter === "All" || c.type === inviteTypeFilter;
        const matchStale = !inviteStaleOnly || daysSince(c.invitedDate) > 14;
        return matchQ && matchT && matchStale;
      })
      .slice()
      .sort((a, b) => (b.invitedDate || "").localeCompare(a.invitedDate || ""));
  }, [invites, inviteSearch, inviteTypeFilter, inviteStaleOnly]);

  if (!loaded)
    return <div style={{ fontFamily: "system-ui", padding: 40, color: "#64748B" }}>Loading your pipeline…</div>;

  return (
    <div style={S.app}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;700&family=Inter:wght@400;500;600&display=swap');
        button { cursor: pointer; font-family: inherit; }
        input, select, textarea { font-family: inherit; }
        @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
      `}</style>

      {/* masthead */}
      <header style={S.header}>
        <div>
          <div style={S.eyebrow}>NETWORKING PIPELINE</div>
          <h1 style={S.h1}>Outreach HQ</h1>
        </div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 8 }}>
          <div style={{ display: "flex", gap: 8 }}>
            <button style={S.ghostBtn} onClick={() => fileRef.current && fileRef.current.click()}>Import CSV</button>
            <button style={S.addBtn} onClick={() => setShowAdd(true)}>+ Add person</button>
            <button style={S.iconBtn} title="Sync settings" onClick={() => setShowSettings((v) => !v)}>⚙</button>
            <input ref={fileRef} type="file" accept=".csv,text/csv" style={{ display: "none" }} onChange={handleFile} />
          </div>
          <SyncBadge status={syncStatus} />
        </div>
      </header>

      {showSettings && (
        <SettingsPanel
          scriptUrl={scriptUrl}
          onSaveScriptUrl={saveScriptUrl}
          contacts={contacts}
          onBulkDelete={bulkDeleteOld}
          onDeleteAll={deleteAllContacts}
          onClose={() => setShowSettings(false)}
        />
      )}

      {pendingCsvFile && (
        <CutoffDialog
          initialDate={cutoffDate}
          onImport={runImport}
          onCancel={() => setPendingCsvFile(null)}
        />
      )}

      {importMsg && (
        <div style={S.banner}>
          {importMsg}
          <button style={S.bannerX} onClick={() => setImportMsg(null)}>✕</button>
        </div>
      )}

      {/* tabs */}
      <nav style={S.tabs}>
        {[
          ["todo", `To-do${todoCount ? ` · ${todoCount}` : ""}`],
          ["connections", `Connections · ${connections.length}`],
          ["invites", `Invites · ${invites.length}`],
          ["stats", "Stats"],
        ].map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)}
            style={{ ...S.tab, ...(tab === k ? S.tabActive : {}) }}>{label}</button>
        ))}
      </nav>

      {showAdd && <AddForm onSave={addContact} onCancel={() => setShowAdd(false)} />}

      {/* ---------- TO-DO ---------- */}
      {tab === "todo" && (
        <div>
          {todoCount === 0 && buckets["chat-upcoming"].length === 0 && (
            <div style={S.empty}>
              Nothing needs action right now. Add people as you send invites, and tap "Accepted" when they connect — action items will show up here.
            </div>
          )}
          <Bucket title="Send follow-up #1" sub="They accepted — strike while it's warm" list={buckets.fu1} act={act} onUpdate={update} onExpand={setExpanded} expanded={expanded} onRemove={removeContact} />
          <Bucket title="Send next follow-up" sub={`No reply for ${FOLLOW_UP_WAIT_DAYS}+ days`} list={buckets["fu-next"]} act={act} onUpdate={update} onExpand={setExpanded} expanded={expanded} onRemove={removeContact} />
          <Bucket title="Schedule coffee chat" sub="They responded — lock in a time" list={buckets.schedule} act={act} onUpdate={update} onExpand={setExpanded} expanded={expanded} onRemove={removeContact} />
          <Bucket title="Chat date passed" sub="Mark done (and send a thank-you!)" list={buckets["chat-passed"]} act={act} onUpdate={update} onExpand={setExpanded} expanded={expanded} onRemove={removeContact} />
          <Bucket title="Consider closing" sub={`${MAX_FOLLOWUPS} follow-ups, still quiet`} list={buckets.close} act={act} onUpdate={update} onExpand={setExpanded} expanded={expanded} onRemove={removeContact} />
          <Bucket title="Upcoming chats" sub="No action needed — just don't miss them" list={buckets["chat-upcoming"]} act={act} onUpdate={update} onExpand={setExpanded} expanded={expanded} onRemove={removeContact} quiet />
        </div>
      )}

      {/* ---------- CONNECTIONS ---------- */}
      {tab === "connections" && (
        <div>
          <div style={S.filterRow}>
            <input style={S.search} placeholder="Search name or company…" value={connSearch} onChange={(e) => setConnSearch(e.target.value)} />
            <select style={S.select} value={connTypeFilter} onChange={(e) => setConnTypeFilter(e.target.value)}>
              <option>All</option>
              {TYPES.map((t) => <option key={t}>{t}</option>)}
            </select>
          </div>
          <div style={S.filterRow}>
            <select style={{ ...S.select, flex: 1 }} value={connStageFilter} onChange={(e) => setConnStageFilter(e.target.value)}>
              {STAGE_FILTERS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </div>
          {filteredConnections.length === 0 && <div style={S.empty}>No connections match yet. They'll show up here once someone accepts your invite.</div>}
          {filteredConnections.map((c) => (
            <Card key={c.id} c={c} act={act} onUpdate={update} onExpand={setExpanded} expanded={expanded} onRemove={removeContact} />
          ))}
        </div>
      )}

      {/* ---------- INVITES ---------- */}
      {tab === "invites" && (
        <div>
          <div style={S.filterRow}>
            <input style={S.search} placeholder="Search name or company…" value={inviteSearch} onChange={(e) => setInviteSearch(e.target.value)} />
            <select style={S.select} value={inviteTypeFilter} onChange={(e) => setInviteTypeFilter(e.target.value)}>
              <option>All</option>
              {TYPES.map((t) => <option key={t}>{t}</option>)}
            </select>
          </div>
          <label style={{ ...S.check, marginBottom: 4 }}>
            <input type="checkbox" checked={inviteStaleOnly} onChange={(e) => setInviteStaleOnly(e.target.checked)} />
            Older than 2 weeks only
          </label>
          {filteredInvites.length === 0 && <div style={S.empty}>No pending invites match. Tap "+ Add person" or import a CSV to log some.</div>}
          {filteredInvites.map((c) => (
            <Card key={c.id} c={c} act={act} onUpdate={update} onExpand={setExpanded} expanded={expanded} onRemove={removeContact} />
          ))}
        </div>
      )}

      {/* ---------- STATS ---------- */}
      {tab === "stats" && (
        <div>
          <div style={S.statGrid}>
            <Stat label="Invites logged" value={stats.total} />
            <Stat label="Accepted" value={stats.accepted} sub={`${pct(stats.accepted, stats.total)}% of invites`} />
            <Stat label="Responded" value={stats.responded} sub={`${pct(stats.responded, stats.accepted)}% of accepted`} />
            <Stat label="Coffee chats" value={stats.chatsSched} sub={`${stats.chatsDone} done`} />
          </div>
          <h3 style={S.h3}>Acceptance by contact type</h3>
          {Object.keys(stats.byType).length === 0 && <div style={S.empty}>Add a few people and this fills in.</div>}
          {Object.entries(stats.byType).map(([t, v]) => (
            <div key={t} style={{ marginBottom: 14 }}>
              <div style={S.barLabel}>
                <span style={{ fontWeight: 600 }}>{t}</span>
                <span style={{ color: "#64748B" }}>{v.accepted}/{v.total} accepted</span>
              </div>
              <div style={S.barTrack}>
                <div style={{ ...S.barFill, width: `${pct(v.accepted, v.total)}%`, background: TYPE_COLORS[t] }} />
              </div>
            </div>
          ))}
          <p style={{ color: "#64748B", fontSize: 13, marginTop: 20 }}>
            Tip: if one type is accepting way more (alumni usually do), tilt your daily 50 toward them.
          </p>
        </div>
      )}
    </div>
  );
}

// ---------- sub-components ----------
function SyncBadge({ status }) {
  const map = {
    synced: { label: "Synced", color: "#059669", dot: "#059669" },
    syncing: { label: "Syncing…", color: "#B45309", dot: "#B45309" },
    offline: { label: "Offline", color: "#DC2626", dot: "#DC2626" },
    local: { label: "Local only", color: "#64748B", dot: "#94A3B8" },
  };
  const m = map[status] || map.local;
  return (
    <div style={S.syncBadge}>
      <span style={{ ...S.syncDot, background: m.dot }} />
      <span style={{ color: m.color }}>{m.label}</span>
    </div>
  );
}

function SettingsPanel({ scriptUrl, onSaveScriptUrl, contacts, onBulkDelete, onDeleteAll, onClose }) {
  const [value, setValue] = useState(scriptUrl || "");
  return (
    <div style={S.form}>
      <div style={S.formTitle}>Google Sheets sync</div>
      <p style={{ fontSize: 12.5, color: "#64748B", margin: 0, lineHeight: 1.5 }}>
        Paste your deployed Apps Script web app URL to sync contacts to a Google Sheet across
        devices. Leave blank to use local storage only. See README.md for setup steps.
      </p>
      <input
        style={S.input}
        placeholder="https://script.google.com/macros/s/.../exec"
        value={value}
        onChange={(e) => setValue(e.target.value.trim())}
      />
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button style={S.addBtn} onClick={() => onSaveScriptUrl(value)}>Save</button>
        {scriptUrl && <button style={S.ghostBtn} onClick={() => onSaveScriptUrl("")}>Disconnect</button>}
      </div>

      <BulkDeleteSection contacts={contacts} onDelete={onBulkDelete} onDeleteAll={onDeleteAll} />

      <button style={S.ghostBtn} onClick={onClose}>Close</button>
    </div>
  );
}

// a contact counts as "no activity logged" if nothing has happened past the
// initial invite — used to guard bulk delete from ever touching a live thread
const hasNoActivity = (c) =>
  (c.followUps || []).length === 0 &&
  !(c.notes && c.notes.trim()) &&
  !c.respondedDate && !c.chatScheduledDate && !c.chatDoneDate && !c.closed;

function BulkDeleteSection({ contacts, onDelete, onDeleteAll }) {
  const [date, setDate] = useState(todayISO());
  const [confirming, setConfirming] = useState(false);

  const matches = () => contacts.filter((c) => c.invitedDate && c.invitedDate < date && hasNoActivity(c));

  const handleConfirm = () => {
    onDelete(new Set(matches().map((c) => c.id)));
    setConfirming(false);
  };

  return (
    <div style={{ borderTop: "1px solid #EEF1F6", paddingTop: 12, display: "flex", flexDirection: "column", gap: 9 }}>
      <div style={S.formTitle}>Bulk delete</div>
      <p style={{ fontSize: 12.5, color: "#64748B", margin: 0, lineHeight: 1.5 }}>
        Deletes contacts invited before this date that have no activity logged — no follow-ups,
        notes, responses, or chats. Anything with activity is never touched.
      </p>
      <input style={S.input} type="date" value={date} onChange={(e) => { setDate(e.target.value); setConfirming(false); }} />
      {!confirming ? (
        <button style={{ ...S.ghostBtn, color: "#DC2626", borderColor: "#DC2626" }} disabled={!date} onClick={() => setConfirming(true)}>
          Delete old contacts
        </button>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 13.5, fontWeight: 600, color: "#DC2626" }}>
            Delete {matches().length} contact{matches().length === 1 ? "" : "s"} from before {date}?
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button style={{ ...S.addBtn, background: "#DC2626" }} onClick={handleConfirm}>Confirm</button>
            <button style={S.ghostBtn} onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        </div>
      )}

      <DeleteAllSection totalCount={contacts.length} onDeleteAll={onDeleteAll} />
    </div>
  );
}

function DeleteAllSection({ totalCount, onDeleteAll }) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");

  const cancel = () => { setConfirming(false); setTyped(""); };
  const handleConfirm = () => { onDeleteAll(); cancel(); };

  return (
    <div style={{ borderTop: "1px dashed #E2E8F0", marginTop: 4, paddingTop: 12, display: "flex", flexDirection: "column", gap: 9 }}>
      <div style={{ fontSize: 13.5, fontWeight: 700, color: "#DC2626" }}>Full reset</div>
      <p style={{ fontSize: 12.5, color: "#64748B", margin: 0, lineHeight: 1.5 }}>
        Deletes every contact, regardless of date or activity. This cannot be undone.
      </p>
      {!confirming ? (
        <button style={{ ...S.addBtn, background: "#DC2626", opacity: totalCount ? 1 : 0.4 }} disabled={!totalCount} onClick={() => setConfirming(true)}>
          Delete ALL contacts
        </button>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 13.5, fontWeight: 600, color: "#DC2626" }}>
            Delete all {totalCount} contact{totalCount === 1 ? "" : "s"}? This cannot be undone.
          </div>
          <input
            style={S.input}
            placeholder="Type DELETE to confirm"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
          <div style={{ display: "flex", gap: 8 }}>
            <button
              style={{ ...S.addBtn, background: "#DC2626", opacity: typed === "DELETE" ? 1 : 0.4 }}
              disabled={typed !== "DELETE"}
              onClick={handleConfirm}
            >Confirm</button>
            <button style={S.ghostBtn} onClick={cancel}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

function CutoffDialog({ initialDate, onImport, onCancel }) {
  const [date, setDate] = useState(initialDate);
  return (
    <div style={S.form}>
      <div style={S.formTitle}>Import people from after this date:</div>
      <input style={S.input} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
        <button style={{ ...S.addBtn, opacity: date ? 1 : 0.4 }} disabled={!date} onClick={() => onImport(date)}>Import</button>
        <button style={S.ghostBtn} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function Bucket({ title, sub, list, act, onUpdate, onExpand, expanded, onRemove, quiet }) {
  if (!list.length) return null;
  return (
    <section style={{ marginBottom: 26 }}>
      <div style={S.bucketHead}>
        <span style={{ ...S.bucketTitle, color: quiet ? "#64748B" : "#111827" }}>{title}</span>
        <span style={S.bucketCount}>{list.length}</span>
      </div>
      <div style={S.bucketSub}>{sub}</div>
      {list.map((c) => (
        <Card key={c.id} c={c} act={act} onUpdate={onUpdate} onExpand={onExpand} expanded={expanded} onRemove={onRemove} />
      ))}
    </section>
  );
}

function Card({ c, act, onUpdate, onExpand, expanded, onRemove }) {
  const s = getStatus(c);
  const open = expanded === c.id;
  return (
    <div style={S.card}>
      <div style={S.cardTop} onClick={() => onExpand(open ? null : c.id)}>
        <div style={{ minWidth: 0 }}>
          <div style={S.name}>
            {c.name}
            <span style={{ ...S.typeChip, background: (TYPE_COLORS[c.type] || "#64748B") + "18", color: TYPE_COLORS[c.type] || "#64748B" }}>
              {c.type}
            </span>
          </div>
          <div style={S.meta}>{[c.role, c.company].filter(Boolean).join(" · ")}</div>
          <div style={{ ...S.stage, color: s.color }}>{s.stage}</div>
        </div>
        {s.action && <button style={S.actionBtn} onClick={(e) => { e.stopPropagation(); act(c); }}>{s.action}</button>}
      </div>

      {open && (
        <div style={S.cardBody}>
          {!c.acceptedDate && (
            <button style={S.miniBtn} onClick={() => onUpdate(c.id, { acceptedDate: todayISO() })}>✓ They accepted</button>
          )}
          {c.acceptedDate && !c.respondedDate && !c.closed && (
            <button style={S.miniBtn} onClick={() => onUpdate(c.id, { respondedDate: todayISO() })}>💬 They responded</button>
          )}
          {c.respondedDate && !c.chatScheduledDate && !c.chatDoneDate && (
            <button style={S.miniBtn} onClick={() => {
              const d = prompt("Coffee chat date (YYYY-MM-DD):", todayISO());
              if (d) onUpdate(c.id, { chatScheduledDate: d });
            }}>📅 Chat scheduled</button>
          )}
          {c.chatScheduledDate && !c.chatDoneDate && (
            <button style={S.miniBtn} onClick={() => onUpdate(c.id, { chatDoneDate: todayISO() })}>✓ Chat done</button>
          )}
          {!c.closed && <button style={{ ...S.miniBtn, color: "#DC2626" }} onClick={() => onUpdate(c.id, { closed: true })}>Close out</button>}
          {c.closed && <button style={S.miniBtn} onClick={() => onUpdate(c.id, { closed: false })}>Reopen</button>}
          <button style={{ ...S.miniBtn, color: "#94A3B8" }} onClick={() => { if (confirm(`Delete ${c.name}?`)) onRemove(c.id); }}>Delete</button>
          <select style={S.typeSelect} value={c.type} onChange={(e) => onUpdate(c.id, { type: e.target.value })}>
            {TYPES.map((t) => <option key={t}>{t}</option>)}
          </select>

          <textarea
            style={S.notes}
            placeholder="Notes — what you talked about, referral asks, links…"
            value={c.notes || ""}
            onChange={(e) => onUpdate(c.id, { notes: e.target.value })}
          />
          <div style={S.timeline}>
            Invited {fmt(c.invitedDate)}
            {c.acceptedDate && ` → accepted ${fmt(c.acceptedDate)}`}
            {(c.followUps || []).map((f, i) => ` → FU${i + 1} ${fmt(f)}`)}
            {c.respondedDate && ` → responded ${fmt(c.respondedDate)}`}
            {c.chatScheduledDate && ` → chat ${fmt(c.chatScheduledDate)}`}
            {c.chatDoneDate && ` → done ${fmt(c.chatDoneDate)}`}
          </div>
        </div>
      )}
    </div>
  );
}

function AddForm({ onSave, onCancel }) {
  const [f, setF] = useState({ name: "", company: "", role: "", type: "Recruiter", invitedDate: todayISO(), accepted: false, notes: "" });
  const set = (k, v) => setF({ ...f, [k]: v });
  return (
    <div style={S.form}>
      <div style={S.formTitle}>Add person</div>
      <input style={S.input} placeholder="Name *" value={f.name} onChange={(e) => set("name", e.target.value)} />
      <div style={{ display: "flex", gap: 8 }}>
        <input style={{ ...S.input, flex: 1 }} placeholder="Company" value={f.company} onChange={(e) => set("company", e.target.value)} />
        <input style={{ ...S.input, flex: 1 }} placeholder="Role / title" value={f.role} onChange={(e) => set("role", e.target.value)} />
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <select style={{ ...S.input, flex: 1 }} value={f.type} onChange={(e) => set("type", e.target.value)}>
          {TYPES.map((t) => <option key={t}>{t}</option>)}
        </select>
        <input style={{ ...S.input, flex: 1 }} type="date" value={f.invitedDate} onChange={(e) => set("invitedDate", e.target.value)} />
      </div>
      <label style={S.check}>
        <input type="checkbox" checked={f.accepted} onChange={(e) => set("accepted", e.target.checked)} />
        Already accepted my invite
      </label>
      <input style={S.input} placeholder="Notes (optional)" value={f.notes} onChange={(e) => set("notes", e.target.value)} />
      <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
        <button
          style={{ ...S.addBtn, opacity: f.name.trim() ? 1 : 0.4 }}
          disabled={!f.name.trim()}
          onClick={() =>
            onSave({
              name: f.name.trim(), company: f.company.trim(), role: f.role.trim(), type: f.type,
              invitedDate: f.invitedDate, notes: f.notes,
              acceptedDate: f.accepted ? todayISO() : null,
            })
          }
        >Save</button>
        <button style={S.ghostBtn} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function Stat({ label, value, sub }) {
  return (
    <div style={S.stat}>
      <div style={S.statValue}>{value}</div>
      <div style={S.statLabel}>{label}</div>
      {sub && <div style={S.statSub}>{sub}</div>}
    </div>
  );
}

// ---------- styles ----------
const S = {
  app: { fontFamily: "'Inter', system-ui, sans-serif", background: "#F2F4F8", minHeight: "100vh", padding: "20px 16px 60px", maxWidth: 640, margin: "0 auto", color: "#111827" },
  header: { display: "flex", justifyContent: "space-between", alignItems: "flex-end", marginBottom: 18, gap: 12, flexWrap: "wrap" },
  eyebrow: { fontSize: 11, letterSpacing: "0.14em", fontWeight: 600, color: "#0E7C8C" },
  h1: { fontFamily: "'Space Grotesk', sans-serif", fontSize: 28, fontWeight: 700, margin: "2px 0 0" },
  h3: { fontFamily: "'Space Grotesk', sans-serif", fontSize: 16, margin: "26px 0 14px" },
  addBtn: { background: "#111827", color: "#fff", border: "none", borderRadius: 10, padding: "10px 16px", fontSize: 14, fontWeight: 600 },
  ghostBtn: { background: "transparent", border: "1px solid #CBD5E1", borderRadius: 10, padding: "10px 16px", fontSize: 14, fontWeight: 500, color: "#475569" },
  iconBtn: { background: "transparent", border: "1px solid #CBD5E1", borderRadius: 10, padding: "10px 12px", fontSize: 14, color: "#475569", lineHeight: 1 },
  syncBadge: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 },
  syncDot: { width: 7, height: 7, borderRadius: 99, display: "inline-block" },
  tabs: { display: "flex", gap: 6, marginBottom: 20, background: "#E5E9F0", padding: 4, borderRadius: 12 },
  tab: { flex: 1, border: "none", background: "transparent", padding: "9px 4px", borderRadius: 9, fontSize: 13.5, fontWeight: 500, color: "#475569", transition: "all .15s" },
  tabActive: { background: "#fff", color: "#111827", fontWeight: 600, boxShadow: "0 1px 2px rgba(0,0,0,0.06)" },
  bucketHead: { display: "flex", alignItems: "baseline", gap: 8 },
  bucketTitle: { fontFamily: "'Space Grotesk', sans-serif", fontSize: 17, fontWeight: 700 },
  bucketCount: { background: "#0E7C8C", color: "#fff", fontSize: 12, fontWeight: 700, borderRadius: 99, padding: "1px 8px" },
  bucketSub: { fontSize: 12.5, color: "#64748B", margin: "2px 0 10px" },
  card: { background: "#fff", borderRadius: 14, padding: "14px 16px", marginBottom: 10, boxShadow: "0 1px 2px rgba(16,24,40,0.05)" },
  cardTop: { display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", cursor: "pointer" },
  name: { fontWeight: 600, fontSize: 15, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
  typeChip: { fontSize: 11, fontWeight: 600, borderRadius: 6, padding: "2px 7px" },
  meta: { fontSize: 13, color: "#64748B", marginTop: 2 },
  stage: { fontSize: 12.5, fontWeight: 600, marginTop: 5 },
  actionBtn: { background: "#0E7C8C", color: "#fff", border: "none", borderRadius: 9, padding: "9px 12px", fontSize: 12.5, fontWeight: 600, whiteSpace: "nowrap", flexShrink: 0 },
  cardBody: { borderTop: "1px solid #EEF1F6", marginTop: 12, paddingTop: 12, display: "flex", flexWrap: "wrap", gap: 8 },
  miniBtn: { background: "#F2F4F8", border: "none", borderRadius: 8, padding: "8px 11px", fontSize: 12.5, fontWeight: 600, color: "#111827" },
  notes: { width: "100%", minHeight: 60, border: "1px solid #E2E8F0", borderRadius: 10, padding: 10, fontSize: 13, resize: "vertical", boxSizing: "border-box" },
  timeline: { width: "100%", fontSize: 11.5, color: "#94A3B8", lineHeight: 1.5 },
  form: { background: "#fff", borderRadius: 14, padding: 16, marginBottom: 20, display: "flex", flexDirection: "column", gap: 9, boxShadow: "0 4px 14px rgba(16,24,40,0.08)" },
  formTitle: { fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: 16 },
  input: { border: "1px solid #E2E8F0", borderRadius: 10, padding: "10px 12px", fontSize: 14, width: "100%", boxSizing: "border-box", background: "#fff" },
  check: { display: "flex", gap: 8, alignItems: "center", fontSize: 13.5, color: "#475569" },
  filterRow: { display: "flex", gap: 8, marginBottom: 14 },
  search: { flex: 1, border: "1px solid #E2E8F0", borderRadius: 10, padding: "10px 12px", fontSize: 14 },
  select: { border: "1px solid #E2E8F0", borderRadius: 10, padding: "10px 8px", fontSize: 13.5, background: "#fff" },
  empty: { background: "#fff", borderRadius: 14, padding: "22px 18px", color: "#64748B", fontSize: 14, lineHeight: 1.55, textAlign: "center" },
  statGrid: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 },
  stat: { background: "#fff", borderRadius: 14, padding: "16px 14px", boxShadow: "0 1px 2px rgba(16,24,40,0.05)" },
  statValue: { fontFamily: "'Space Grotesk', sans-serif", fontSize: 30, fontWeight: 700, lineHeight: 1 },
  statLabel: { fontSize: 12.5, color: "#64748B", marginTop: 6, fontWeight: 500 },
  statSub: { fontSize: 12, color: "#0E7C8C", marginTop: 3, fontWeight: 600 },
  banner: { background: "#0E7C8C", color: "#fff", borderRadius: 12, padding: "12px 14px", fontSize: 13.5, lineHeight: 1.45, marginBottom: 16, display: "flex", gap: 10, alignItems: "flex-start", justifyContent: "space-between" },
  bannerX: { background: "transparent", border: "none", color: "#fff", fontSize: 14, padding: 0, lineHeight: 1, flexShrink: 0 },
  typeSelect: { border: "1px solid #E2E8F0", borderRadius: 8, padding: "7px 8px", fontSize: 12.5, background: "#fff", fontWeight: 600 },
  barLabel: { display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 5 },
  barTrack: { height: 8, background: "#E5E9F0", borderRadius: 99 },
  barFill: { height: 8, borderRadius: 99, transition: "width .3s" },
};
