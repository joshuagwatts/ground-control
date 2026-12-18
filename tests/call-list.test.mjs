import {
  CALL_LIST_STORAGE_KEY,
  SKIP_TRACE_HEADERS,
  DIALER_HEADERS,
  normalizeCallRow,
  normalizeCallList,
  addRowToList,
  addressKey,
  splitOwnerName,
  isReady,
  isSuppressed,
  filterCallRows,
  buildSkipTraceCsv,
  buildDialerCsv,
  parseCsv,
  parseEnrichedCsv,
  mergeEnriched,
  applyDisposition,
  nextReadyRow,
} from "../www/call-list.js";

function assert(cond, msg) { if (!cond) throw new Error(msg); }

assert(CALL_LIST_STORAGE_KEY === "gc-call-list-v1", "storage key");

// --- dedupe -----------------------------------------------------------------
const smith = {
  address: "123 Main St, Edmond, OK 73034",
  ownerName: "John Smith",
  mailing: "123 Main St, Edmond, OK 73034",
};
let list = [];
let res = addRowToList(list, smith);
assert(res.added && res.list.length === 1, "first add lands");
list = res.list;
res = addRowToList(list, { address: "123 main street, Edmond, OK 73034", ownerName: "John Smith" });
assert(!res.added && res.list.length === 1, "dedupe: same house, different case/suffix not added twice");
res = addRowToList(list, { address: "124 Main St, Edmond, OK 73034", ownerName: "Jane Doe" });
assert(res.added && res.list.length === 2, "different house number is a different row");
list = res.list;
assert(addressKey("123 Main St, Edmond, OK 73034") === addressKey("123 MAIN STREET, Edmond, OK 73034"), "addressKey normalizes case + suffix");
assert(normalizeCallList([smith, smith]).length === 1, "normalizeCallList dedupes");

// owner split: person splits, entity does not
assert(splitOwnerName("John A Smith", "person").firstName === "John", "split first");
assert(splitOwnerName("John A Smith", "person").lastName === "A Smith", "split last");
assert(splitOwnerName("Smith Family Trust", "trust").firstName === "", "trust keeps blanks");
assert(splitOwnerName("Acme Holdings LLC", "llc").lastName === "", "llc keeps blanks");

// --- skip trace CSV export ----------------------------------------------------
const row = normalizeCallRow({
  address: "123 Main St, Edmond, OK 73034",
  ownerName: "Smith, John", // comma in the name must be quoted
  mailing: "PO Box 9, Norman, OK 73070",
  ownerKind: "person",
});
const skipCsv = buildSkipTraceCsv([row]);
const skipLines = skipCsv.trim().split("\r\n");
assert(skipLines[0] === SKIP_TRACE_HEADERS.join(","), `skip header exact: ${skipLines[0]}`);
assert(skipLines[1].includes('"Smith, John"'), "comma value is CSV-quoted");
const parsed = parseCsv(skipCsv);
assert(parsed[1][3] === "123 Main St", `property address round-trips: ${parsed[1][3]}`);
assert(parsed[1][4] === "Edmond" && parsed[1][5] === "OK" && parsed[1][6] === "73034", "property city/state/zip split");
assert(parsed[1][7] === "PO Box 9" && parsed[1][8] === "Norman" && parsed[1][10] === "73070", "mailing split");

// --- enriched import merge + DNC suppression ----------------------------------
const base = normalizeCallList([
  { address: "123 Main St, Edmond, OK 73034", ownerName: "John Smith" },
  { address: "124 Main St, Edmond, OK 73034", ownerName: "Jane Doe" },
  { address: "125 Main St, Edmond, OK 73034", ownerName: "Bob Ray" },
]);
const enrichedText = [
  "Property Address,Property City,Property State,Property ZIP,Phone,Phone2,Mobile,Email,DNC,Litigator",
  "123 Main St,Edmond,OK,73034,(405) 555-0101,(405) 555-0102,(405) 555-0103,john@example.com,N,N",
  "124 Main St,Edmond,OK,73034,(405) 555-0201,,,,Y,N",
  "999 Nowhere Rd,Edmond,OK,73034,(405) 555-9999,,,,",
].join("\n");
const records = parseEnrichedCsv(enrichedText);
assert(records.length === 3, `parsed 3 enriched records, got ${records.length}`);
assert(records[0].phones.length === 3, "phone/phone2/mobile columns all collected");
assert(records[0].phones.some((p) => p.label === "mobile"), "Mobile column labelled mobile");
assert(records[0].emails[0] === "john@example.com", "email parsed");
assert(records[1].dnc === true && records[0].dnc === false, "DNC flag parsed");

const merged = mergeEnriched(base, records);
assert(merged.matched === 2 && merged.unmatched === 1, `matched 2 / unmatched 1, got ${merged.matched}/${merged.unmatched}`);
const mSmith = merged.list.find((r) => r.address.startsWith("123"));
const mDoe = merged.list.find((r) => r.address.startsWith("124"));
const mRay = merged.list.find((r) => r.address.startsWith("125"));
assert(mSmith.phones.length === 3, "merge landed 3 phones");
assert(mSmith.phones[0].label === "mobile", "mobile sorts first after merge");
assert(isReady(mSmith), "traced + clean = ready");
assert(mDoe.dnc && isSuppressed(mDoe) && !isReady(mDoe), "DNC row suppressed from queue");
assert(!isReady(mRay), "untraced row is not ready");
assert(base[0].phones.length === 0, "merge does not mutate the input list");

// litigator suppression via a second import dialect (different header casing)
const litRecords = parseEnrichedCsv("address,phone1,litigator\n125 Main St,(405) 555-0301,yes");
const merged2 = mergeEnriched(merged.list, litRecords);
const mRay2 = merged2.list.find((r) => r.address.startsWith("125"));
assert(mRay2.litigator && isSuppressed(mRay2) && !isReady(mRay2), "litigator row suppressed even with a phone");

// phone cap: 12 numbers in, 10 kept
const manyPhones = Array.from({ length: 12 }, (_, i) => `(405) 555-04${String(i).padStart(2, "0")}`).join(";");
const capRec = parseEnrichedCsv(`Property Address,Phone\n123 Main St,"${manyPhones}"`);
assert(capRec[0].phones.length === 10, `phones capped at 10, got ${capRec[0].phones.length}`);

// --- filters ------------------------------------------------------------------
const pub = normalizeCallRow({ address: "1 City Hall Pl, Oklahoma City, OK 73102", ownerName: "City of Oklahoma City", ownerKind: "public" });
const withPub = [...merged2.list, pub];
assert(filterCallRows(withPub, "all").length === 3, "public owners excluded by default");
assert(filterCallRows(withPub, "all", { includePublic: true }).length === 4, "public toggle includes them");
assert(filterCallRows(merged2.list, "ready").every(isReady), "ready filter only returns ready rows");
assert(filterCallRows(merged2.list, "not-traced").length === 0, "all merged rows traced or suppressed-with-phone counts as traced");

// --- dialer CSV -----------------------------------------------------------------
const dialer = buildDialerCsv(merged.list);
const dLines = dialer.trim().split("\r\n");
assert(dLines[0] === DIALER_HEADERS.join(","), "dialer header exact");
assert(dLines.length === 1 + 3, `one row per phone for the single ready house (3), got ${dLines.length - 1}`);
assert(!dialer.includes("555-0201"), "DNC number never reaches the dialer export");
assert(dLines[1].includes("John Smith") && dLines[1].includes("123 Main St"), "dialer row carries name + address");

// --- dispositions -----------------------------------------------------------------
let d = applyDisposition(mSmith, "No Answer", "", 1700000000000);
assert(!d.done && d.log.length === 1 && d.log[0].disposition === "No Answer", "no-answer logs, stays open");
d = applyDisposition(d, "Interested", "wants Tuesday", 1700000001000);
assert(d.done && d.note.includes("Book Inspection") && d.note.includes("wants Tuesday"), "interested -> done + Book Inspection note");
assert(filterCallRows([d], "done").length === 1, "done filter catches interested");
const dncRow = applyDisposition(mSmith, "Do Not Call");
assert(dncRow.dnc && !isReady(dncRow), "Do Not Call disposition suppresses the row");
const next = nextReadyRow(merged.list, mDoe.id);
assert(next && next.id === mSmith.id, "nextReadyRow skips suppressed rows");

console.log("call-list.test.mjs ok");
