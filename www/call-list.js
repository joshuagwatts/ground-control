/**
 * Ground Control — Call List tab (v1)
 * Skip trace + call a neighborhood / houses of choice.
 *
 * Flow: pick houses (manual address, or the house currently selected on
 * HailScope — app.js passes it in via opts.getSelectedHouse, which reads
 * its wxState pin) -> export a skip-trace CSV -> upload it to any
 * pay-per-hit provider -> import the enriched CSV back (phones merge on,
 * DNC / litigator rows are suppressed) -> Start Calling steps the Ready
 * queue one house at a time, or export a dialer CSV for BatchDialer /
 * Mojo / PhoneBurner.
 *
 * Provider-agnostic on purpose: no provider is signed up for, no money is
 * spent, and nothing dials from here — calling is a tel: link the user taps.
 * One FORMAT preset sits on top of the generic CSV: DirectSkip (Joshua's
 * tracer pick, 2026-12-17) — its exact upload headers on export, and its
 * wide return file (~266 cols, Input Property * rejoin key, Phone1-7 +
 * PhoneN Type, ResultCode) on import. Still just files in/out, no API.
 *
 * Pure helpers are exported at the top and have NO DOM dependency so
 * tests/call-list.test.mjs can import this file in Node. All DOM / storage
 * code lives below and only runs when mountCallList() is called.
 */

import { parseStreetAddress, formatPhone, phoneDigits } from "./contacts.js";
import { lookupAssessorParcel, formatOwnerName } from "./assessor.js";
import { loadIdentityStore, currentProfile, stampOf, mountIdentityPicker, profileById } from "./identity.js";
import { geocodeCandidates } from "./geocode.js";

// ---------------------------------------------------------------------------
// Pure helpers (Node-safe)
// ---------------------------------------------------------------------------

export const CALL_LIST_STORAGE_KEY = "gc-call-list-v1";

export const DISPOSITIONS = [
  "No Answer",
  "Voicemail",
  "Interested",
  "Not Interested",
  "Wrong Number",
  "Do Not Call",
];

/** Dispositions that close a house out of the Ready queue. */
export const TERMINAL_DISPOSITIONS = ["Interested", "Not Interested", "Wrong Number", "Do Not Call"];

let uidCounter = 0;
export function callRowId() {
  uidCounter += 1;
  return `cl-${Date.now().toString(36)}-${uidCounter.toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

/** "123 Main St" street line (house + street) from a full address string. */
export function streetLine(address) {
  const p = parseStreetAddress(address);
  return [p.house, p.street].filter(Boolean).join(" ") || String(address || "").split(",")[0].trim();
}

/** Normalized dedupe key: house number + street key + ZIP. */
export function addressKey(address) {
  const p = address && typeof address === "object" && address.house != null
    ? address
    : parseStreetAddress(typeof address === "object" ? address?.address || "" : address || "");
  const house = String(p.house || "").toLowerCase();
  const street = String(p.street || "")
    .toLowerCase()
    .replace(/\./g, "")
    .replace(/\b(street|avenue|drive|lane|road|court|place|circle|boulevard|parkway|highway)\b/g, (m) =>
      ({ street: "st", avenue: "ave", drive: "dr", lane: "ln", road: "rd", court: "ct", place: "pl", circle: "cir", boulevard: "blvd", parkway: "pkwy", highway: "hwy" })[m],
    )
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  const zip = String(p.zip || "").slice(0, 5);
  const city = String(p.city || "").toLowerCase().replace(/[^a-z]+/g, "");
  return [house, street, zip || city].filter(Boolean).join("|");
}

/** Title-case a name ONLY when it is ALL CAPS ("JOHN SMITH" -> "John Smith"). */
export function titleCaseCaps(name) {
  const s = String(name || "").replace(/\s+/g, " ").trim();
  if (!s || s !== s.toUpperCase() || !/[A-Z]/.test(s)) return s;
  return formatOwnerName(s);
}

/**
 * DirectSkip name split: a person splits first/last; an entity (LLC, trust,
 * corp, public) goes ENTIRELY in Last Name (their company field), no first.
 */
export function directSkipNameSplit(name, ownerKind = "") {
  const raw = String(name || "").replace(/\s+/g, " ").trim();
  if (!raw) return { firstName: "", lastName: "" };
  const isEntity = (ownerKind && ownerKind !== "person") || /\b(LLC|INC|CORP|TRUST|TRS|LP|LLP|COMPANY|HOLDINGS)\b/i.test(raw);
  if (isEntity) return { firstName: "", lastName: raw }; // company as-is, entirely in Last Name
  const s = titleCaseCaps(raw);
  const bits = s.split(" ");
  if (bits.length === 1) return { firstName: bits[0], lastName: "" };
  return { firstName: bits[0], lastName: bits.slice(1).join(" ") };
}

/** Split a person owner name into first / last; entities keep blanks. */
export function splitOwnerName(name, ownerKind = "") {
  const s = String(name || "").replace(/\s+/g, " ").trim();
  if (!s) return { firstName: "", lastName: "" };
  if (ownerKind && ownerKind !== "person") return { firstName: "", lastName: "" };
  if (/\b(LLC|INC|CORP|TRUST|TRS|LP|LLP|COMPANY|HOLDINGS)\b/i.test(s)) return { firstName: "", lastName: "" };
  const bits = s.split(" ");
  if (bits.length === 1) return { firstName: bits[0], lastName: "" };
  return { firstName: bits[0], lastName: bits.slice(1).join(" ") };
}

function parseMailing(mailing) {
  const raw = String(mailing || "").replace(/\s+/g, " ").trim();
  if (!raw) return { mailingStreet: "", mailingCity: "", mailingState: "", mailingZip: "" };
  const p = parseStreetAddress(raw);
  return {
    mailingStreet: [p.house, p.street].filter(Boolean).join(" ") || raw.split(",")[0].trim(),
    mailingCity: p.city || "",
    mailingState: p.state ? p.state.toUpperCase() : "",
    mailingZip: p.zip || "",
  };
}

/** Attribution stamp {id,name} or null. */
export function normalizeStamp(stamp) {
  if (!stamp || typeof stamp !== "object") return null;
  const name = String(stamp.name || "").trim();
  if (!name) return null;
  return { id: String(stamp.id || ""), name };
}

export function isoAt(at) {
  if (typeof at === "string" && at) return at;
  const n = Number(at);
  return new Date(Number.isFinite(n) && n > 0 ? n : Date.now()).toISOString();
}

/** One history event: { type, by, at (ISO), disposition?, note?, detail? } */
export function historyEvent(type, by = null, at = Date.now(), extra = {}) {
  return {
    type: String(type || "note"),
    by: normalizeStamp(by),
    at: isoAt(at),
    ...(extra.disposition ? { disposition: String(extra.disposition) } : {}),
    ...(extra.note ? { note: String(extra.note) } : {}),
    ...(extra.detail ? { detail: String(extra.detail) } : {}),
  };
}

export function normalizeHistory(events) {
  if (!Array.isArray(events)) return [];
  return events
    .map((e) => (e && typeof e === "object"
      ? historyEvent(e.type, e.by, e.at, { disposition: e.disposition, note: e.note, detail: e.detail })
      : null))
    .filter(Boolean);
}

/** Normalize any partial input into a full call-list row. */
export function normalizeCallRow(input = {}) {
  const address = String(input.address || input.situs || "").replace(/\s+/g, " ").trim();
  const p = parseStreetAddress(address);
  const ownerName = String(input.ownerName || input.owner || "").replace(/\s+/g, " ").trim();
  const ownerKind = String(input.ownerKind || input.owner_kind || "person").toLowerCase();
  const split = splitOwnerName(ownerName, ownerKind);
  const mail = input.mailingStreet != null || input.mailingCity != null
    ? {
        mailingStreet: String(input.mailingStreet || ""),
        mailingCity: String(input.mailingCity || ""),
        mailingState: String(input.mailingState || "").toUpperCase(),
        mailingZip: String(input.mailingZip || ""),
      }
    : parseMailing(input.mailing || input.mail || "");
  const phones = [];
  const seenPhone = new Set();
  for (const ph of input.phones || []) {
    const number = typeof ph === "string" ? ph : ph?.number || "";
    const pretty = formatPhone(number);
    const digits = phoneDigits(number);
    if (!pretty || !digits || seenPhone.has(digits)) continue;
    seenPhone.add(digits);
    const label = String((typeof ph === "object" && ph?.label) || "").toLowerCase();
    phones.push({ number: pretty, label: /mobile|cell/.test(label) ? "mobile" : /land/.test(label) ? "landline" : "unknown" });
    if (phones.length >= 10) break;
  }
  const emails = [...new Set((input.emails || []).map((e) => String(e || "").trim().toLowerCase()).filter((e) => /.+@.+\..+/.test(e)))].slice(0, 5);
  return {
    id: String(input.id || callRowId()),
    address,
    street: [p.house, p.street].filter(Boolean).join(" ") || streetLine(address),
    city: String(input.city || p.city || ""),
    state: String(input.state || p.state || "").toUpperCase(),
    zip: String(input.zip || p.zip || ""),
    lat: Number.isFinite(Number(input.lat)) ? Number(input.lat) : null,
    lon: Number.isFinite(Number(input.lon)) ? Number(input.lon) : null,
    ownerName,
    firstName: String(input.firstName || split.firstName),
    lastName: String(input.lastName || split.lastName),
    ownerKind,
    absentee: Boolean(input.absentee),
    ...mail,
    phones,
    emails,
    dnc: Boolean(input.dnc),
    litigator: Boolean(input.litigator),
    resultCode: String(input.resultCode || "").trim().toUpperCase(),
    lowConfidence: Boolean(input.lowConfidence),
    traceNoMatch: Boolean(input.traceNoMatch),
    hasRelatives: Boolean(input.hasRelatives),
    addedBy: normalizeStamp(input.addedBy),
    addedAt: input.addedAt ? isoAt(input.addedAt) : isoAt(Number(input.createdAt) || Date.now()),
    tracedBy: normalizeStamp(input.tracedBy),
    tracedAt: input.tracedAt ? isoAt(input.tracedAt) : "",
    lastCalledBy: normalizeStamp(input.lastCalledBy),
    lastCalledAt: input.lastCalledAt ? isoAt(input.lastCalledAt) : "",
    history: normalizeHistory(input.history),
    selected: input.selected !== false,
    done: Boolean(input.done),
    log: Array.isArray(input.log) ? input.log.map((l) => ({ at: Number(l?.at) || 0, disposition: String(l?.disposition || ""), note: String(l?.note || "") })).filter((l) => l.disposition) : [],
    note: String(input.note || ""),
    source: String(input.source || ""),
    createdAt: Number(input.createdAt) || Date.now(),
    updatedAt: Number(input.updatedAt) || Date.now(),
  };
}

export function normalizeCallList(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows || []) {
    const row = normalizeCallRow(r);
    if (!row.address) continue;
    const key = addressKey(row.address);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(row);
  }
  return out;
}

/** Add a row unless its address is already listed. Returns { list, added, row }. */
export function addRowToList(list, input) {
  const row = normalizeCallRow(input);
  if (!row.history.length) {
    row.history = [historyEvent("added", row.addedBy, row.addedAt, { detail: row.source || "" })];
  }
  const key = addressKey(row.address);
  const dupe = (list || []).find((r) => key && addressKey(r.address) === key);
  if (dupe) return { list: [...(list || [])], added: false, row: dupe };
  return { list: [...(list || []), row], added: true, row };
}

/** House + street only — fallback match when a provider drops city/ZIP. */
export function addressStreetKey(address) {
  const full = addressKey(address);
  return full.split("|").slice(0, 2).join("|");
}

export function isSuppressed(row) {
  return Boolean(row?.dnc || row?.litigator);
}

export function isTraced(row) {
  return Boolean((row?.phones || []).length || (row?.emails || []).length);
}

export function isReady(row) {
  return Boolean((row?.phones || []).length) && !isSuppressed(row) && !row?.done;
}

/** Filters: "all" | "not-traced" | "ready" | "done" | "mine" (added by currentId). Public owners excluded unless includePublic. */
export function filterCallRows(rows, filter = "all", { includePublic = false, currentId = "" } = {}) {
  return (rows || []).filter((r) => {
    if (!includePublic && r.ownerKind === "public") return false;
    if (filter === "mine") return Boolean(currentId) && r.addedBy?.id === currentId;
    if (filter === "not-traced") return !isTraced(r);
    if (filter === "ready") return isReady(r);
    if (filter === "done") return Boolean(r.done);
    return true;
  });
}

export function bestPhone(row) {
  const phones = row?.phones || [];
  return phones.find((p) => p.label === "mobile") || phones[0] || null;
}

// --- CSV --------------------------------------------------------------------

export function csvEscape(value) {
  const s = String(value ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(headers, rows) {
  return [headers.join(","), ...rows.map((r) => headers.map((h, i) => csvEscape(Array.isArray(r) ? r[i] : r[h])).join(","))].join("\r\n") + "\r\n";
}

/** Small RFC-4180 parser: quotes, embedded commas/newlines, CRLF or LF. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const s = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else cell += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(cell); cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => String(c).trim())) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => String(c).trim())) rows.push(row);
  return rows;
}

export const SKIP_TRACE_HEADERS = [
  "FirstName", "LastName", "OwnerName", "PropertyAddress", "PropertyCity",
  "PropertyState", "PropertyZIP", "MailingAddress", "MailingCity", "MailingState", "MailingZIP",
  "AddedBy", "LastCalledBy",
];

export function buildSkipTraceCsv(rows) {
  const body = (rows || []).map((r) => [
    r.firstName || "", r.lastName || "", r.ownerName || "",
    r.street || streetLine(r.address), r.city || "", r.state || "", r.zip || "",
    r.mailingStreet || "", r.mailingCity || "", r.mailingState || "", r.mailingZip || "",
    r.addedBy?.name || "", r.lastCalledBy?.name || "",
  ]);
  return toCsv(SKIP_TRACE_HEADERS, body);
}

export const DIRECTSKIP_HEADERS = [
  "First Name", "Last Name", "Property Address", "Property City",
  "Property State", "Property ZIP", "Mailing Address", "Mailing City", "Mailing State", "Mailing ZIP",
];

/** DirectSkip upload file: their exact mapper headers, entity -> Last Name only. */
export function buildDirectSkipCsv(rows) {
  const body = (rows || []).map((r) => {
    const { firstName, lastName } = directSkipNameSplit(r.ownerName || "", r.ownerKind || "");
    return [
      firstName, lastName,
      r.street || streetLine(r.address), r.city || "", r.state || "", String(r.zip || "").slice(0, 5),
      r.mailingStreet || "", r.mailingCity || "", r.mailingState || "", String(r.mailingZip || "").slice(0, 5),
    ];
  });
  return toCsv(DIRECTSKIP_HEADERS, body);
}

export const DIALER_HEADERS = ["Name", "Phone", "Address", "City", "State", "ZIP", "Owner", "Notes", "AddedBy", "LastCalledBy"];

/** One row per phone, Ready rows only, DNC/litigator suppressed. */
export function buildDialerCsv(rows) {
  const body = [];
  for (const r of rows || []) {
    if (!isReady(r)) continue;
    for (const ph of r.phones || []) {
      body.push([r.ownerName || "", ph.number || "", r.street || streetLine(r.address), r.city || "", r.state || "", r.zip || "", r.ownerName || "", r.note || "", r.addedBy?.name || "", r.lastCalledBy?.name || ""]);
    }
  }
  return toCsv(DIALER_HEADERS, body);
}

// --- Enriched CSV import ------------------------------------------------------

function headerKey(h) {
  return String(h || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function truthy(v) {
  return /^(y|yes|true|1|x)$/i.test(String(v || "").trim());
}

function phoneLabelFor(header, value) {
  const h = String(header || "").toLowerCase();
  if (/mobile|cell|wireless/.test(h)) return "mobile";
  if (/landline|land|home|house/.test(h)) return "landline";
  const v = String(value || "").toLowerCase();
  if (/\bmobile\b|\bcell\b/.test(v)) return "mobile";
  if (/\blandline\b/.test(v)) return "landline";
  return "unknown";
}

/**
 * DirectSkip return file: ~266 columns. The rejoin key is the INPUT property
 * address + ZIP (they offer no custom ID passthrough) — ZIP+4 truncates to 5.
 * Only Phone1..Phone7 (+ PhoneN Type), Email1/2, ResultCode and the matched
 * name are read; Relative* / Person2 / Person3 blocks are ignored except a
 * hasRelatives note. ResultCode: CI = matched, AB1/AB2 = address-only match
 * (low confidence — a different person is possible), blank = no match.
 */
export function parseDirectSkipCsv(text) {
  const table = parseCsv(text);
  if (table.length < 2) return [];
  const headers = table[0].map(headerKey);
  const idx = (names) => headers.findIndex((h) => names.includes(h));
  const iAddr = idx(["inputpropertyaddress"]);
  if (iAddr < 0) return [];
  const iCity = idx(["inputpropertycity"]);
  const iState = idx(["inputpropertystate"]);
  const iZip = idx(["inputpropertyzip", "inputpropertyzipcode"]);
  const iCode = idx(["resultcode"]);
  const iFirst = idx(["matchedfirstname"]);
  const iLast = idx(["matchedlastname"]);
  const iDnc = headers.findIndex((h) => h === "dnc" || h.includes("donotcall"));
  const iLit = headers.findIndex((h) => h.includes("litigator"));
  const phoneCols = [];
  for (let n = 1; n <= 7; n++) {
    const i = headers.findIndex((h) => h === `phone${n}`);
    if (i >= 0) phoneCols.push({ i, typeI: headers.findIndex((h) => h === `phone${n}type`) });
  }
  const emailCols = [1, 2].map((n) => headers.findIndex((h) => h === `email${n}`)).filter((i) => i >= 0);
  const relCols = headers.map((h, i) => (/^relative/.test(h) ? i : -1)).filter((i) => i >= 0);
  const out = [];
  for (const cells of table.slice(1)) {
    const get = (i) => (i >= 0 ? String(cells[i] || "").trim() : "");
    const address = get(iAddr);
    if (!address) continue;
    const phones = [];
    const seen = new Set();
    for (const { i, typeI } of phoneCols) {
      const v = get(i);
      if (!v) continue;
      for (const part of v.split(/[;|]/)) {
        const digits = phoneDigits(part);
        if (!digits || seen.has(digits)) continue;
        seen.add(digits);
        phones.push({ number: formatPhone(part), label: phoneLabelFor(get(typeI), part) });
        if (phones.length >= 10) break;
      }
      if (phones.length >= 10) break;
    }
    const emails = [];
    for (const i of emailCols) {
      for (const part of get(i).split(/[;|,\s]+/)) {
        const e = part.trim().toLowerCase();
        if (/.+@.+\..+/.test(e) && !emails.includes(e)) emails.push(e);
      }
    }
    const resultCode = get(iCode).toUpperCase();
    const ownerName = titleCaseCaps([get(iFirst), get(iLast)].filter(Boolean).join(" "));
    out.push({
      address,
      city: get(iCity),
      state: get(iState).toUpperCase(),
      zip: get(iZip).slice(0, 5),
      ownerName,
      phones,
      emails: emails.slice(0, 5),
      dnc: truthy(get(iDnc)),
      litigator: truthy(get(iLit)),
      resultCode,
      lowConfidence: /^AB[12]$/.test(resultCode),
      traceNoMatch: resultCode === "",
      hasRelatives: relCols.some((i) => get(i) !== ""),
    });
  }
  return out;
}

/**
 * Parse a provider's enriched CSV into records:
 * { address, city, state, zip, ownerName, phones:[{number,label}], emails, dnc, litigator }
 * Headers are matched case-insensitively; Phone/Phone1/Mobile/Phone2…,
 * Email/Email1…, DNC, Litigator are all recognised.
 */
export function parseEnrichedCsv(text) {
  const table = parseCsv(text);
  if (table.length < 2) return [];
  // DirectSkip return files carry "Input Property Address" — use the preset.
  if (table[0].map(headerKey).includes("inputpropertyaddress")) return parseDirectSkipCsv(text);
  const headers = table[0].map(headerKey);
  const rawHeaders = table[0];
  const idx = (names) => headers.findIndex((h) => names.includes(h));
  const iAddr = idx(["propertyaddress", "address", "streetaddress", "propertyaddress1", "situs", "situsaddress"]);
  const iCity = idx(["propertycity", "city"]);
  const iState = idx(["propertystate", "state"]);
  const iZip = idx(["propertyzip", "propertyzipcode", "zip", "zipcode", "postalcode"]);
  const iOwner = idx(["ownername", "owner", "name", "fullname"]);
  const iFirst = idx(["firstname", "first"]);
  const iLast = idx(["lastname", "last"]);
  const iDnc = headers.findIndex((h) => h === "dnc" || h.includes("donotcall"));
  const iLit = headers.findIndex((h) => h.includes("litigator"));
  const phoneCols = [];
  const emailCols = [];
  headers.forEach((h, i) => {
    if (/(phone|mobile|cell|telephone|landline)/.test(h) && !/type/.test(h)) phoneCols.push(i);
    if (/^emails?$/.test(h) || h === "emailaddress" || /^email\d+$/.test(h)) emailCols.push(i);
  });
  const out = [];
  for (const cells of table.slice(1)) {
    const get = (i) => (i >= 0 ? String(cells[i] || "").trim() : "");
    const address = get(iAddr);
    if (!address) continue;
    const phones = [];
    const seen = new Set();
    for (const i of phoneCols) {
      const v = get(i);
      if (!v) continue;
      // A cell may carry several numbers separated by ; or |
      for (const part of v.split(/[;|]/)) {
        const digits = phoneDigits(part);
        if (!digits || seen.has(digits)) continue;
        seen.add(digits);
        phones.push({ number: formatPhone(part), label: phoneLabelFor(part ? rawHeaders[i] : "", part) });
        if (phones.length >= 10) break;
      }
      if (phones.length >= 10) break;
    }
    const emails = [];
    for (const i of emailCols) {
      for (const part of get(i).split(/[;|,\s]+/)) {
        const e = part.trim().toLowerCase();
        if (/.+@.+\..+/.test(e) && !emails.includes(e)) emails.push(e);
      }
    }
    const ownerName = get(iOwner) || [get(iFirst), get(iLast)].filter(Boolean).join(" ");
    out.push({
      address,
      city: get(iCity),
      state: get(iState).toUpperCase(),
      zip: get(iZip),
      ownerName,
      phones,
      emails: emails.slice(0, 5),
      dnc: truthy(get(iDnc)),
      litigator: truthy(get(iLit)),
    });
  }
  return out;
}

/**
 * Merge enriched records onto list rows matched by normalized property
 * address. Returns { list, matched, unmatched } — inputs are not mutated.
 */
export function mergeEnriched(list, records, { by = null, at = Date.now() } = {}) {
  const stamp = normalizeStamp(by);
  const out = (list || []).map((r) => ({ ...r, phones: [...(r.phones || [])], emails: [...(r.emails || [])], log: [...(r.log || [])], history: [...(r.history || [])] }));
  const byKey = new Map();
  const byStreet = new Map();
  out.forEach((r, i) => {
    const k = addressKey(r.address);
    if (k && !byKey.has(k)) byKey.set(k, i);
    const sk = addressStreetKey(r.address);
    if (sk && !byStreet.has(sk)) byStreet.set(sk, i);
  });
  let matched = 0;
  let unmatched = 0;
  for (const rec of records || []) {
    const k = addressKey(rec.address);
    let i = k ? byKey.get(k) : undefined;
    if (i == null) {
      const sk = addressStreetKey(rec.address);
      i = sk ? byStreet.get(sk) : undefined;
    }
    if (i == null) { unmatched++; continue; }
    matched++;
    const row = out[i];
    const seen = new Set(row.phones.map((p) => phoneDigits(p.number)));
    for (const ph of rec.phones || []) {
      const d = phoneDigits(ph.number);
      if (!d || seen.has(d)) continue;
      seen.add(d);
      row.phones.push({ number: formatPhone(ph.number), label: ph.label || "unknown" });
      if (row.phones.length >= 10) break;
    }
    // Mobile first for calling.
    row.phones.sort((a, b) => (a.label === "mobile" ? 0 : 1) - (b.label === "mobile" ? 0 : 1));
    for (const e of rec.emails || []) if (!row.emails.includes(e)) row.emails.push(e);
    row.emails = row.emails.slice(0, 5);
    if (rec.dnc) row.dnc = true;
    if (rec.litigator) row.litigator = true;
    if ("resultCode" in rec) {
      row.resultCode = rec.resultCode || "";
      row.lowConfidence = Boolean(rec.lowConfidence);
      if (rec.traceNoMatch) row.traceNoMatch = true;
      else if ((rec.phones || []).length || (rec.emails || []).length) row.traceNoMatch = false;
    }
    if (rec.hasRelatives) row.hasRelatives = true;
    // Attribution: who ran/imported this trace, and when — appended, never overwritten.
    row.tracedBy = stamp || row.tracedBy || null;
    row.tracedAt = isoAt(at);
    row.history = [...row.history, historyEvent("traced", stamp, at, {
      detail: [rec.resultCode ? `Result ${rec.resultCode}` : "", rec.phones?.length ? `${rec.phones.length} phones` : "", rec.emails?.length ? `${rec.emails.length} emails` : ""].filter(Boolean).join(" · "),
    })];
    if (rec.ownerName && !row.ownerName) {
      row.ownerName = rec.ownerName;
      const split = splitOwnerName(rec.ownerName, row.ownerKind);
      row.firstName = split.firstName;
      row.lastName = split.lastName;
    }
    row.updatedAt = Date.now();
  }
  return { list: out, matched, unmatched };
}

/** Log a disposition on a row (pure — returns a new row). `by` = caller's profile stamp. */
export function applyDisposition(row, disposition, note = "", at = Date.now(), by = null) {
  const out = normalizeCallRow({ ...row, phones: row?.phones || [], emails: row?.emails || [] });
  out.log = [...out.log, { at, disposition, note: String(note || "") }];
  const stamp = normalizeStamp(by);
  out.lastCalledBy = stamp || out.lastCalledBy || null;
  out.lastCalledAt = isoAt(at);
  out.history = [...out.history, historyEvent("call", stamp, at, { disposition, note: String(note || "") })];
  if (TERMINAL_DISPOSITIONS.includes(disposition)) out.done = true;
  if (disposition === "Do Not Call") out.dnc = true;
  if (disposition === "Interested") {
    const stamp = new Date(at).toLocaleDateString("en-US");
    const line = `Book Inspection — interested ${stamp}${note ? `: ${note}` : ""}`;
    out.note = out.note ? `${out.note} · ${line}` : line;
  } else if (note) {
    out.note = out.note ? `${out.note} · ${note}` : String(note);
  }
  out.updatedAt = at;
  return out;
}

/** Next Ready row after `afterId` (or the first Ready row). */
export function nextReadyRow(rows, afterId = "") {
  const ready = (rows || []).filter(isReady);
  if (!ready.length) return null;
  if (!afterId) return ready[0];
  const i = ready.findIndex((r) => r.id === afterId);
  return ready[i + 1] || ready[0] || null;
}

// ---------------------------------------------------------------------------
// Storage (browser only)
// ---------------------------------------------------------------------------

function loadRows() {
  try {
    const raw = localStorage.getItem(CALL_LIST_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return normalizeCallList(parsed);
      if (parsed && Array.isArray(parsed.rows)) return normalizeCallList(parsed.rows);
    }
  } catch { /* fall through */ }
  return [];
}

function saveRows(rows) {
  try { localStorage.setItem(CALL_LIST_STORAGE_KEY, JSON.stringify(rows)); } catch { /* quota */ }
}

// ---------------------------------------------------------------------------
// UI (browser only)
// ---------------------------------------------------------------------------

let mounted = null;

function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function downloadCsv(filename, text) {
  const blob = new Blob([text], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function unmountCallList() {
  mounted = null;
}

/**
 * opts.getSelectedHouse(): () => ({ address, lat, lon } | null)
 * — the house currently selected on HailScope (app.js wxState pin).
 * opts.geocode / opts.assessor let tests or hosts override the lookups.
 */
export function mountCallList(viewEl, opts = {}) {
  unmountCallList();
  const st = {
    el: viewEl,
    rows: loadRows(),
    filter: "all",
    includePublic: false,
    callingId: null,
    msg: "",
    busy: false,
    expandedHistory: new Set(),
  };
  mounted = st;
  const getSelectedHouse = typeof opts.getSelectedHouse === "function" ? opts.getSelectedHouse : () => null;

  const persist = () => saveRows(st.rows);
  const me = () => currentProfile(loadIdentityStore());
  const visible = () => filterCallRows(st.rows, st.filter, { includePublic: st.includePublic, currentId: me()?.id || "" });
  const fmtDay = (iso) => {
    const d = new Date(iso || "");
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  };
  const fmtWhen = (iso) => {
    const d = new Date(iso || "");
    return Number.isNaN(d.getTime()) ? "" : `${fmtDay(iso)}, ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
  };
  const readyRows = () => st.rows.filter((r) => isReady(r) && (st.includePublic || r.ownerKind !== "public"));

  function render() {
    if (mounted !== st) return;
    const vis = visible();
    const ready = readyRows();
    const untracedSelected = st.rows.filter((r) => r.selected && !isTraced(r) && (st.includePublic || r.ownerKind !== "public"));
    const estLow = (untracedSelected.length * 0.1).toFixed(2);
    const estHigh = (untracedSelected.length * 0.15).toFixed(2);
    const calling = st.callingId ? st.rows.find((r) => r.id === st.callingId) : null;
    const sel = getSelectedHouse();

    const filterPill = (id, label) =>
      `<button type="button" data-cl-filter="${id}" class="${st.filter === id ? "on" : ""}">${label}</button>`;

    const rowHtml = (r) => {
      const badges = [
        r.absentee ? `<span class="cl-badge">Absentee</span>` : "",
        r.ownerKind && r.ownerKind !== "person" ? `<span class="cl-badge">${escHtml(r.ownerKind)}</span>` : "",
        r.dnc ? `<span class="cl-badge cl-badge-bad">DNC — suppressed</span>` : "",
        r.litigator ? `<span class="cl-badge cl-badge-bad">Litigator — suppressed</span>` : "",
        r.lowConfidence ? `<span class="cl-badge cl-badge-warn">Low confidence — different person possible${r.resultCode ? ` (${escHtml(r.resultCode)})` : ""}</span>` : "",
        r.traceNoMatch ? `<span class="cl-badge">Skip trace: no match</span>` : "",
        r.hasRelatives ? `<span class="cl-badge">Relatives on file</span>` : "",
        r.done ? `<span class="cl-badge">Done</span>` : isReady(r) ? `<span class="cl-badge cl-badge-ok">Ready</span>` : isTraced(r) ? `<span class="cl-badge">Traced</span>` : `<span class="cl-badge">Not traced</span>`,
      ].join("");
      const lastLog = r.log[r.log.length - 1];
      const addedColor = r.addedBy ? (profileById(loadIdentityStore(), r.addedBy.id)?.color || "#666") : "#666";
      const addedInitials = r.addedBy ? r.addedBy.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase() : "";
      const historyHtml = st.expandedHistory.has(r.id) ? `<div class="cl-history">${(r.history || []).length ? r.history.map((h) => `<p class="muted">${escHtml(fmtWhen(h.at))} — <strong>${escHtml(h.type)}</strong>${h.by ? ` by ${escHtml(h.by.name)}` : ""}${h.disposition ? `: ${escHtml(h.disposition)}` : ""}${h.detail ? ` · ${escHtml(h.detail)}` : ""}${h.note ? ` — ${escHtml(h.note)}` : ""}</p>`).join("") : `<p class="muted">No history yet.</p>`}</div>` : "";
      return `<article class="cl-row">
        <label class="cl-check"><input type="checkbox" data-cl-sel="${escHtml(r.id)}" ${r.selected ? "checked" : ""}></label>
        <div class="cl-row-main">
          <strong>${escHtml(r.address)}</strong>
          ${r.addedBy ? `<p class="cl-addedby"><span class="id-avatar" style="background:${escHtml(addedColor)}">${escHtml(addedInitials)}</span> Added by ${escHtml(r.addedBy.name)} · ${escHtml(fmtDay(r.addedAt))}</p>` : ""}
          ${r.tracedBy ? `<p class="muted">Traced by ${escHtml(r.tracedBy.name)} · ${escHtml(fmtDay(r.tracedAt))}</p>` : ""}
          ${historyHtml}
          <p><button type="button" class="cl-history-btn" data-cl-history="${escHtml(r.id)}">History (${(r.history || []).length})</button></p>
          <p class="muted">${escHtml(r.ownerName || "Owner unknown")}${r.mailingStreet ? ` · Mail: ${escHtml([r.mailingStreet, r.mailingCity, r.mailingState, r.mailingZip].filter(Boolean).join(", "))}` : ""}</p>
          ${r.phones.length ? `<p class="cl-phones">${r.phones.map((p) => `${escHtml(p.number)} <span class="muted">(${escHtml(p.label)})</span>`).join(" · ")}</p>` : ""}
          ${r.emails.length ? `<p class="muted">${escHtml(r.emails.join(" · "))}</p>` : ""}
          <p class="cl-badges">${badges}</p>
          ${lastLog ? `<p class="muted">Last: ${escHtml(lastLog.disposition)}${lastLog.note ? ` — ${escHtml(lastLog.note)}` : ""}</p>` : ""}
          ${r.note ? `<p class="muted">${escHtml(r.note)}</p>` : ""}
        </div>
        <button type="button" class="cl-del" data-cl-del="${escHtml(r.id)}" aria-label="Remove">✕</button>
      </article>`;
    };

    const callingHtml = calling ? (() => {
      const best = bestPhone(calling);
      const queuePos = ready.findIndex((r) => r.id === calling.id);
      return `<section class="cl-calling">
        <p class="cl-calling-kicker">Calling ${queuePos >= 0 ? queuePos + 1 : "—"} of ${ready.length} ready · Window 8am–9pm local</p>
        <p class="muted">Calling as: <strong>${escHtml(me()?.name || "— pick a profile above —")}</strong></p>
        <h3>${escHtml(calling.address)}</h3>
        <p class="muted">${escHtml(calling.ownerName || "Owner unknown")}${calling.absentee ? " · Absentee owner" : ""}</p>
        ${best ? `<p class="cl-bigphone">${escHtml(best.number)} <span class="muted">(${escHtml(best.label)})</span></p>
        <div class="cl-callphones">${calling.phones.map((p) => `<a class="cl-callbtn" href="tel:${escHtml(phoneDigits(p.number))}">Call ${escHtml(p.number)}</a>`).join("")}</div>`
        : `<p class="muted">No phone on this house yet.</p>`}
        <p class="muted">“Hi, this is High Ground Roofing — we’re checking roofs in your neighborhood after the recent hail. Free inspection, no pressure.”</p>
        <input type="text" id="cl-call-note" placeholder="Note (optional)">
        <div class="cl-dispo">
          ${DISPOSITIONS.map((d) => `<button type="button" data-cl-dispo="${escHtml(d)}">${escHtml(d)}</button>`).join("")}
        </div>
        <div class="cl-callactions">
          <button type="button" id="cl-call-skip">Skip</button>
          <button type="button" id="cl-call-end">End calling</button>
        </div>
      </section>`;
    })() : "";

    st.el.innerHTML = `<div class="cl-wrap">
      <h3>Call List</h3>
      <div id="cl-identity"></div>
      <p class="muted">${st.rows.length} houses · ${ready.length} ready to call · ${untracedSelected.length} selected not traced (est. $${estLow}–$${estHigh} at $0.10–0.15/trace — you pay the provider, not here)</p>
      ${st.msg ? `<p class="cl-msg">${escHtml(st.msg)}</p>` : ""}
      <div class="cl-add">
        <input type="text" id="cl-addr" placeholder="123 Main St, Edmond, OK 73034" autocomplete="off">
        <button type="button" id="cl-add-btn" class="primary" ${st.busy ? "disabled" : ""}>${st.busy ? "Looking up…" : "Add house"}</button>
        <button type="button" id="cl-add-sel" ${sel ? "" : "disabled"} title="${sel ? escHtml(sel.address || "") : "Select a house on HailScope first"}">Add selected house</button>
      </div>
      ${sel ? `<p class="muted">Selected on HailScope: ${escHtml(sel.address || `${sel.lat}, ${sel.lon}`)}</p>` : `<p class="muted">Tip: tap a house on HailScope, then Add selected house here. Or type any address.</p>`}
      <div class="cl-actions">
        <select id="cl-export-format" aria-label="Skip trace export format">
          <option value="generic">Generic CSV</option>
          <option value="directskip">DirectSkip</option>
        </select>
        <button type="button" id="cl-export-skip">Export Skip Trace CSV</button>
        <label class="cl-import-btn">Import Enriched CSV<input type="file" id="cl-import" accept=".csv,text/csv" hidden></label>
        <button type="button" id="cl-export-dialer">Export Dialer CSV</button>
        <button type="button" id="cl-start" class="primary" ${ready.length ? "" : "disabled"}>Start Calling (${ready.length})</button>
      </div>
      <p class="muted">Calling window 8am–9pm local. DNC + litigator rows are suppressed from the queue and the dialer export.</p>
      <div class="cl-filters">
        ${filterPill("all", "All")}${filterPill("mine", "Mine")}${filterPill("not-traced", "Not Traced")}${filterPill("ready", "Ready to Call")}${filterPill("done", "Done")}
        <button type="button" id="cl-public-tog" class="${st.includePublic ? "on" : ""}">Public owners ${st.includePublic ? "shown" : "hidden"}</button>
      </div>
      ${callingHtml}
      <div class="cl-list">${vis.length ? vis.map(rowHtml).join("") : `<p class="muted">No houses in this view yet.</p>`}</div>
    </div>`;

    // --- bind ---
    mountIdentityPicker(st.el.querySelector("#cl-identity"), { compact: true, onChange: () => render() });
    st.el.querySelectorAll("[data-cl-history]").forEach((b) => {
      b.onclick = () => {
        const id = b.getAttribute("data-cl-history");
        if (st.expandedHistory.has(id)) st.expandedHistory.delete(id); else st.expandedHistory.add(id);
        render();
      };
    });
    st.el.querySelectorAll("[data-cl-filter]").forEach((b) => {
      b.onclick = () => { st.filter = b.getAttribute("data-cl-filter"); render(); };
    });
    st.el.querySelector("#cl-public-tog").onclick = () => { st.includePublic = !st.includePublic; render(); };
    st.el.querySelectorAll("[data-cl-sel]").forEach((box) => {
      box.onchange = () => {
        const row = st.rows.find((r) => r.id === box.getAttribute("data-cl-sel"));
        if (row) { row.selected = box.checked; persist(); render(); }
      };
    });
    st.el.querySelectorAll("[data-cl-del]").forEach((b) => {
      b.onclick = () => {
        st.rows = st.rows.filter((r) => r.id !== b.getAttribute("data-cl-del"));
        if (st.callingId === b.getAttribute("data-cl-del")) st.callingId = null;
        persist(); render();
      };
    });
    st.el.querySelector("#cl-add-btn").onclick = () => addFromInput();
    st.el.querySelector("#cl-addr").addEventListener("keydown", (e) => { if (e.key === "Enter") addFromInput(); });
    const addSelBtn = st.el.querySelector("#cl-add-sel");
    if (addSelBtn && sel) addSelBtn.onclick = () => addHouse(sel);
    st.el.querySelector("#cl-export-skip").onclick = () => {
      const rows = st.rows.filter((r) => r.selected && (st.includePublic || r.ownerKind !== "public"));
      if (!rows.length) { st.msg = "Nothing selected to export."; render(); return; }
      const fmt = st.el.querySelector("#cl-export-format")?.value || "generic";
      if (fmt === "directskip") {
        downloadCsv("skip-trace-directskip.csv", buildDirectSkipCsv(rows));
        st.msg = `Exported ${rows.length} houses in DirectSkip format. Upload it there, then Import Enriched CSV with their return file.`;
      } else {
        downloadCsv("skip-trace.csv", buildSkipTraceCsv(rows));
        st.msg = `Exported ${rows.length} houses for skip tracing (generic). Upload to your provider, then Import Enriched CSV with the result.`;
      }
      render();
    };
    st.el.querySelector("#cl-export-dialer").onclick = () => {
      const csv = buildDialerCsv(readyRows());
      const count = csv.trim().split("\r\n").length - 1;
      if (!count) { st.msg = "No ready rows to export."; render(); return; }
      downloadCsv("dialer-list.csv", csv);
      st.msg = `Dialer CSV exported (${count} numbers). Works for BatchDialer / Mojo / PhoneBurner.`;
      render();
    };
    st.el.querySelector("#cl-import").onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const records = parseEnrichedCsv(text);
        const res = mergeEnriched(st.rows, records, { by: stampOf(me()) });
        st.rows = res.list;
        persist();
        st.msg = `Imported: ${res.matched} houses matched, ${res.unmatched} rows didn't match an address on the list.`;
      } catch (err) {
        st.msg = `Import failed: ${String(err?.message || err)}`;
      }
      render();
    };
    const startBtn = st.el.querySelector("#cl-start");
    if (startBtn) startBtn.onclick = () => {
      if (!me()) { st.msg = "Pick who you are first (profile at the top) — calls are logged under your name."; render(); return; }
      const first = nextReadyRow(readyRows());
      st.callingId = first?.id || null;
      render();
    };
    if (calling) {
      st.el.querySelectorAll("[data-cl-dispo]").forEach((b) => {
        b.onclick = () => {
          if (!me()) { st.msg = "Pick who you are first (profile at the top) — calls are logged under your name."; render(); return; }
          const note = st.el.querySelector("#cl-call-note")?.value || "";
          const updated = applyDisposition(calling, b.getAttribute("data-cl-dispo"), note, Date.now(), stampOf(me()));
          st.rows = st.rows.map((r) => (r.id === updated.id ? updated : r));
          persist();
          const next = nextReadyRow(readyRows(), updated.id);
          st.callingId = next && next.id !== updated.id ? next.id : null;
          if (!st.callingId) st.msg = "Queue done — every ready house has a disposition.";
          render();
        };
      });
      const skipBtn = st.el.querySelector("#cl-call-skip");
      if (skipBtn) skipBtn.onclick = () => {
        const next = nextReadyRow(readyRows(), calling.id);
        st.callingId = next && next.id !== calling.id ? next.id : null;
        render();
      };
      const endBtn = st.el.querySelector("#cl-call-end");
      if (endBtn) endBtn.onclick = () => { st.callingId = null; render(); };
    }
  }

  async function addHouse({ address = "", lat = null, lon = null }) {
    if (!me()) { st.msg = "Pick who you are first (profile at the top) — houses are stamped with who added them. Viewing is open."; render(); return; }
    const addr = String(address || "").trim();
    if (!addr && !Number.isFinite(Number(lat))) { st.msg = "Type an address first."; render(); return; }
    if (addr && st.rows.some((r) => addressKey(r.address) === addressKey(addr))) {
      st.msg = "That house is already on the list.";
      render();
      return;
    }
    st.busy = true; st.msg = ""; render();
    try {
      let la = Number(lat), lo = Number(lon), display = addr;
      if (!Number.isFinite(la) || !Number.isFinite(lo)) {
        const hits = await geocodeCandidates(addr);
        const hit = (hits || [])[0];
        if (!hit) throw new Error("address not found");
        la = Number(hit.lat); lo = Number(hit.lon);
        display = hit.address || addr;
      }
      let assessor = null;
      try { assessor = await lookupAssessorParcel(la, lo, display); } catch { assessor = null; }
      const situs = assessor?.situs ? `${assessor.situs}` : display;
      // Assessor situs often lacks city/state/zip — borrow them from the typed/geocoded address.
      const typed = parseStreetAddress(display);
      const situsParts = parseStreetAddress(situs);
      const fullAddress = situsParts.house
        ? [situs, [typed.city, typed.state, typed.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ").replace(/,\s*,/g, ",")
        : display;
      const res = addRowToList(st.rows, {
        address: fullAddress,
        lat: la,
        lon: lo,
        addedBy: stampOf(me()),
        ownerName: assessor?.name || "",
        ownerKind: assessor?.owner_kind || "person",
        absentee: Boolean(assessor?.absentee),
        mailing: assessor?.mail || "",
        source: assessor ? `assessor:${assessor.source || ""}` : "manual",
      });
      st.rows = res.list;
      persist();
      st.msg = res.added
        ? `Added ${res.row.address}${res.row.ownerName ? ` — ${res.row.ownerName}` : ""}${assessor ? "" : " (no county record found — owner blank, still exportable)"}.`
        : "That house is already on the list.";
    } catch (err) {
      st.msg = `Couldn't add that house: ${String(err?.message || err)}`;
    }
    st.busy = false;
    render();
  }

  function addFromInput() {
    const v = st.el.querySelector("#cl-addr")?.value || "";
    addHouse({ address: v });
  }

  render();
  return { unmount: unmountCallList };
}

export const renderCallList = mountCallList;
