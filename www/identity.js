/**
 * Ground Control — Identity (local device profiles, v1)
 *
 * "Know who is who and who added what within the app" (Joshua, 2026-12-17).
 *
 * HONEST SCOPE: this is a static GitHub Pages app with no backend, so these
 * are THIS DEVICE's profiles — a roster + "who am I" picker stored in
 * localStorage (gc-identity-v1). It is NOT login: no passwords, no Google
 * auth, no Supabase. Real accounts are phase 2 (see SPEC). The point of v1
 * is attribution: every Call List row / trace import / call event is
 * stamped with the current profile so the team can see who did what.
 *
 * Pure helpers are exported at the top (Node-safe) for tests; storage + the
 * picker UI live below.
 */

export const IDENTITY_STORAGE_KEY = "gc-identity-v1";

export const PROFILE_COLORS = [
  "#ffcc00", "#4fc3f7", "#ff8a65", "#aed581", "#ba68c8",
  "#f06292", "#4db6ac", "#ffb74d", "#90a4ae", "#7986cb",
];

export function initialsFor(name) {
  const bits = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!bits.length) return "?";
  if (bits.length === 1) return bits[0].slice(0, 2).toUpperCase();
  return (bits[0][0] + bits[bits.length - 1][0]).toUpperCase();
}

let profileCounter = 0;
export function profileIdFor(name) {
  profileCounter += 1;
  const slug = String(name || "person").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "person";
  return `${slug}-${Date.now().toString(36)}${profileCounter.toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
}

export function normalizeProfile(input = {}) {
  const name = String(input.name || "").replace(/\s+/g, " ").trim();
  if (!name) return null;
  const color = PROFILE_COLORS.includes(input.color) ? input.color : PROFILE_COLORS[0];
  return {
    id: String(input.id || profileIdFor(name)),
    name,
    initials: String(input.initials || initialsFor(name)).slice(0, 3).toUpperCase(),
    color,
    createdAt: Number(input.createdAt) || Date.now(),
  };
}

export function createProfile(name, color = "") {
  return normalizeProfile({ name, color: color || PROFILE_COLORS[Math.floor(Math.random() * PROFILE_COLORS.length)] });
}

/** The seed roster: Joshua is always there; currentId starts unset (pick who you are). */
export function seedIdentityStore() {
  const joshua = normalizeProfile({ id: "joshua", name: "Joshua", color: PROFILE_COLORS[0], createdAt: Date.now() });
  return { roster: [joshua], currentId: "" };
}

export function normalizeIdentityStore(raw) {
  const store = raw && typeof raw === "object" ? raw : {};
  const roster = [];
  const seen = new Set();
  for (const p of Array.isArray(store.roster) ? store.roster : []) {
    const prof = normalizeProfile(p);
    if (!prof || seen.has(prof.id)) continue;
    seen.add(prof.id);
    roster.push(prof);
  }
  if (!roster.length) return seedIdentityStore();
  const currentId = roster.some((p) => p.id === store.currentId) ? String(store.currentId) : "";
  return { roster, currentId };
}

/** Add a person to the roster (no-op if the name is already there). Returns a NEW store. */
export function addProfileToRoster(store, name, color = "") {
  const s = normalizeIdentityStore(store);
  const clean = String(name || "").replace(/\s+/g, " ").trim();
  if (!clean) return { store: s, profile: null, added: false };
  const existing = s.roster.find((p) => p.name.toLowerCase() === clean.toLowerCase());
  if (existing) return { store: s, profile: existing, added: false };
  const profile = createProfile(clean, color || PROFILE_COLORS[s.roster.length % PROFILE_COLORS.length]);
  return { store: { ...s, roster: [...s.roster, profile] }, profile, added: true };
}

export function setCurrentProfile(store, id) {
  const s = normalizeIdentityStore(store);
  return { ...s, currentId: s.roster.some((p) => p.id === id) ? String(id) : "" };
}

export function currentProfile(store) {
  const s = normalizeIdentityStore(store);
  return s.roster.find((p) => p.id === s.currentId) || null;
}

export function profileById(store, id) {
  const s = normalizeIdentityStore(store);
  return s.roster.find((p) => p.id === id) || null;
}

/** The {id,name} stamp written onto rows and history events. */
export function stampOf(profile) {
  if (!profile) return null;
  return { id: String(profile.id), name: String(profile.name) };
}

// ---------------------------------------------------------------------------
// Storage (browser only)
// ---------------------------------------------------------------------------

export function loadIdentityStore() {
  try {
    const raw = localStorage.getItem(IDENTITY_STORAGE_KEY);
    if (raw) return normalizeIdentityStore(JSON.parse(raw));
  } catch { /* fall through */ }
  return seedIdentityStore();
}

export function saveIdentityStore(store) {
  try { localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(normalizeIdentityStore(store))); } catch { /* quota */ }
}

// ---------------------------------------------------------------------------
// Picker UI (browser only) — used by Settings and the Call List tab.
// Renders roster chips + an add-person row; calls onChange(store) on pick/add.
// ---------------------------------------------------------------------------

function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function mountIdentityPicker(container, { onChange = null, compact = false } = {}) {
  if (!container) return null;
  let store = loadIdentityStore();
  const render = () => {
    const cur = currentProfile(store);
    container.innerHTML = `<div class="id-picker${compact ? " id-picker-compact" : ""}">
      <p class="id-picker-label">${cur ? "This device profile:" : "Who are you on this device? Pick or add yourself — viewing stays open either way."}</p>
      <div class="id-roster">
        ${store.roster.map((p) => `<button type="button" class="id-chip${cur && cur.id === p.id ? " on" : ""}" data-id-pick="${escHtml(p.id)}"><span class="id-avatar" style="background:${escHtml(p.color)}">${escHtml(p.initials)}</span>${escHtml(p.name)}</button>`).join("")}
      </div>
      <div class="id-add">
        <input type="text" class="id-add-name" placeholder="Add person — name" autocomplete="off">
        <select class="id-add-color" aria-label="Color">${PROFILE_COLORS.map((c) => `<option value="${c}" style="background:${c}">${c}</option>`).join("")}</select>
        <button type="button" class="id-add-btn">Add</button>
      </div>
      <p class="muted id-note">Device profile only — not a login. Real accounts come later.</p>
    </div>`;
    container.querySelectorAll("[data-id-pick]").forEach((b) => {
      b.onclick = () => {
        store = setCurrentProfile(store, b.getAttribute("data-id-pick"));
        saveIdentityStore(store);
        render();
        if (onChange) onChange(store);
      };
    });
    const addBtn = container.querySelector(".id-add-btn");
    const nameInput = container.querySelector(".id-add-name");
    const doAdd = () => {
      const res = addProfileToRoster(store, nameInput.value, container.querySelector(".id-add-color")?.value || "");
      if (!res.profile) return;
      store = setCurrentProfile(res.store, res.profile.id);
      saveIdentityStore(store);
      render();
      if (onChange) onChange(store);
    };
    if (addBtn) addBtn.onclick = doAdd;
    if (nameInput) nameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") doAdd(); });
  };
  render();
  return { getStore: () => store, render };
}
