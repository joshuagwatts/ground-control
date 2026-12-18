import {
  CALL_LIST_STORAGE_KEY,
  SKIP_TRACE_HEADERS,
  DIALER_HEADERS,
  DIRECTSKIP_HEADERS,
  buildDirectSkipCsv,
  directSkipNameSplit,
  titleCaseCaps,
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

// --- DirectSkip export ------------------------------------------------------------
const dsCsv = buildDirectSkipCsv([
  normalizeCallRow({ address: "123 Main St, Edmond, OK 73034", ownerName: "JOHN SMITH", mailing: "123 Main St, Edmond, OK 73034" }),
  normalizeCallRow({ address: "9 Industrial Rd, Oklahoma City, OK 73107", ownerName: "ACME ROOFING LLC", ownerKind: "llc" }),
]);
const dsLines = dsCsv.trim().split("\r\n");
assert(dsLines[0] === "First Name,Last Name,Property Address,Property City,Property State,Property ZIP,Mailing Address,Mailing City,Mailing State,Mailing ZIP", `DirectSkip headers exact: ${dsLines[0]}`);
assert(dsLines[0] === DIRECTSKIP_HEADERS.join(","), "DirectSkip header constant matches");
const dsPerson = parseCsv(dsCsv)[1];
assert(dsPerson[0] === "John" && dsPerson[1] === "Smith", `ALL-CAPS person title-cased + split: ${dsPerson[0]}/${dsPerson[1]}`);
assert(dsPerson[2] === "123 Main St" && dsPerson[5] === "73034", "DirectSkip property fields");
const dsEntity = parseCsv(dsCsv)[2];
assert(dsEntity[0] === "" && dsEntity[1] === "ACME ROOFING LLC", `entity goes entirely in Last Name: "${dsEntity[1]}"`);
assert(directSkipNameSplit("Smith Family Trust", "trust").lastName === "Smith Family Trust", "trust in Last Name");
assert(titleCaseCaps("JOHN SMITH") === "John Smith" && titleCaseCaps("John Smith") === "John Smith", "titleCaseCaps only touches ALL CAPS");

// --- DirectSkip import (wide return file, rejoin = Input address + ZIP) --------------
const dsHeaders = ["Input Property Address", "Input Property City", "Input Property State", "Input Property Zip", "Phone1", "Phone1 Type", "Phone2", "Phone2 Type", "Phone3", "Phone3 Type", "Email1", "Email2", "ResultCode", "Matched First Name", "Matched Last Name", "Relative1 Name", "Person2 Phone1"];
const dsRow = (vals) => dsHeaders.map((_, i) => vals[i] || "").join(",");
const dsText = [
  dsHeaders.join(","),
  dsRow(["123 Main St", "Edmond", "OK", "73034-1234", "(405) 555-0101", "Mobile", "(405) 555-0102", "Landline", "(405) 555-0103", "VoIP", "john@example.com", "", "CI", "JOHN", "SMITH", "Jane Smith", "(405) 555-7777"]),
  dsRow(["124 Main St", "Edmond", "OK", "73034", "(405) 555-0201", "Mobile", "", "", "", "", "", "", "AB1", "JANE", "DOE", "", ""]),
].join("\n");
const dsRecords = parseEnrichedCsv(dsText);
assert(dsRecords.length === 2, "DirectSkip dialect detected + parsed");
assert(dsRecords[0].zip === "73034", "ZIP+4 truncated to 5 for the rejoin key");
assert(dsRecords[0].phones.length === 3, "Phone1-3 collected");
assert(dsRecords[0].phones[0].label === "mobile" && dsRecords[0].phones[1].label === "landline", "PhoneN Type drives labels");
assert(!JSON.stringify(dsRecords).includes("555-7777"), "Person2 phones are ignored in v1");
assert(dsRecords[0].hasRelatives === true, "relatives noted, not imported");
assert(dsRecords[0].resultCode === "CI" && dsRecords[0].lowConfidence === false, "CI = matched");
assert(dsRecords[1].resultCode === "AB1" && dsRecords[1].lowConfidence === true, "AB1 = low confidence");

const dsBase = normalizeCallList([
  { address: "123 Main St, Edmond, OK 73034" },
  { address: "124 Main St, Edmond, OK 73034", ownerName: "Jane Doe" },
]);
const aliStamp = { id: "ali-1", name: "Ali" };
const dsMerged = mergeEnriched(dsBase, dsRecords, { by: aliStamp });
assert(dsMerged.matched === 2 && dsMerged.unmatched === 0, "rejoin by address + ZIP matched both rows");
const dsSmith = dsMerged.list.find((r) => r.address.startsWith("123"));
const dsDoe = dsMerged.list.find((r) => r.address.startsWith("124"));
assert(dsSmith.resultCode === "CI" && dsSmith.ownerName === "John Smith", "matched ALL-CAPS name title-cased onto an ownerless row");
assert(dsSmith.phones.length === 3 && isReady(dsSmith), "CI row ready with 3 phones");
assert(dsDoe.resultCode === "AB1" && dsDoe.lowConfidence === true && dsDoe.phones.length === 1, "AB1 phones still imported, flagged low confidence");
assert(dsSmith.tracedBy?.name === "Ali", "trace import stamped tracedBy");
assert(dsSmith.history.some((h) => h.type === "traced" && h.by?.name === "Ali"), "traced history event appended");

// --- Attribution: stamps, history, Mine filter -----------------------------------------
const stamped = addRowToList([], { address: "7 Elm St, Moore, OK 73160", ownerName: "Sam Poe", addedBy: aliStamp });
assert(stamped.added && stamped.row.addedBy.name === "Ali", "add stamps addedBy");
assert(/T/.test(stamped.row.addedAt), "addedAt is ISO");
assert(stamped.row.history.length === 1 && stamped.row.history[0].type === "added" && stamped.row.history[0].by.name === "Ali", "history opens with the added event");
let called = applyDisposition(stamped.row, "Voicemail", "left msg", 1700000000000, { id: "wes-1", name: "Wesley" });
assert(called.lastCalledBy.name === "Wesley", "disposition stamps lastCalledBy");
assert(called.history.length === 2 && called.history[1].type === "call" && called.history[1].by.name === "Wesley" && called.history[1].disposition === "Voicemail", "call event appended to history");
called = applyDisposition(called, "Interested", "", 1700000002000, aliStamp);
assert(called.history.length === 3 && called.history[0].type === "added", "history appends, never overwrites");
const mineRows = [stamped.row, addRowToList([], { address: "8 Elm St, Moore, OK 73160", addedBy: { id: "wes-1", name: "Wesley" } }).row];
assert(filterCallRows(mineRows, "mine", { currentId: "ali-1" }).length === 1, "Mine filter keeps only the current profile's adds");
assert(filterCallRows(mineRows, "mine", { currentId: "" }).length === 0, "Mine with no profile picked is empty");
const skipStamped = buildSkipTraceCsv([called]);
assert(skipStamped.split("\r\n")[0].endsWith("AddedBy,LastCalledBy") && skipStamped.includes("Ali"), "generic export carries AddedBy/LastCalledBy");
const dialerStamped = buildDialerCsv([normalizeCallRow({ address: "3 Oak Ave, Norman, OK 73069", ownerName: "Pat Q", phones: ["(405) 555-0601"], addedBy: aliStamp, lastCalledBy: { id: "wes-1", name: "Wesley" } })]);
assert(dialerStamped.split("\r\n")[0].endsWith("AddedBy,LastCalledBy") && dialerStamped.includes("Wesley"), "dialer export carries attribution columns");

console.log("call-list.test.mjs ok");
