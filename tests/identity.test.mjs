import {
  IDENTITY_STORAGE_KEY,
  PROFILE_COLORS,
  initialsFor,
  normalizeProfile,
  createProfile,
  seedIdentityStore,
  normalizeIdentityStore,
  addProfileToRoster,
  setCurrentProfile,
  currentProfile,
  profileById,
  stampOf,
} from "../www/identity.js";

function assert(cond, msg) { if (!cond) throw new Error(msg); }

assert(IDENTITY_STORAGE_KEY === "gc-identity-v1", "storage key");
assert(initialsFor("Ali Mehdi") === "AM", "initials two names");
assert(initialsFor("Joshua") === "JO", "initials single name");
assert(initialsFor("") === "?", "initials empty");

// seed: Joshua on the roster, nobody picked yet
const seed = seedIdentityStore();
assert(seed.roster.length === 1 && seed.roster[0].name === "Joshua", "seed roster has Joshua");
assert(seed.currentId === "" && currentProfile(seed) === null, "seed has no current profile — first visit prompts a pick");

// add person: initials auto, color from palette, becomes pickable
const added = addProfileToRoster(seed, "Ali Mehdi");
assert(added.added && added.profile.name === "Ali Mehdi", "roster add lands");
assert(added.profile.initials === "AM", "initials auto-generated");
assert(PROFILE_COLORS.includes(added.profile.color), "color from the palette");
assert(added.store.roster.length === 2, "roster grew");
assert(seed.roster.length === 1, "add does not mutate the input store");

// duplicate name (any case) is a no-op returning the existing profile
const dupe = addProfileToRoster(added.store, "ali mehdi");
assert(!dupe.added && dupe.profile.id === added.profile.id && dupe.store.roster.length === 2, "duplicate name no-op");

// pick + persistence shape: JSON round-trip keeps roster + current
const picked = setCurrentProfile(added.store, added.profile.id);
assert(currentProfile(picked)?.name === "Ali Mehdi", "pick sets current");
const roundTrip = normalizeIdentityStore(JSON.parse(JSON.stringify(picked)));
assert(roundTrip.roster.length === 2 && currentProfile(roundTrip)?.id === added.profile.id, "persistence shape round-trips");
assert(profileById(roundTrip, "joshua")?.name === "Joshua", "lookup by id");

// picking a bogus id clears instead of sticking
assert(setCurrentProfile(picked, "nope").currentId === "", "bogus pick does not stick");

// explicit color wins; stamp shape is exactly {id,name}
const wes = createProfile("Wesley", PROFILE_COLORS[3]);
assert(wes.color === PROFILE_COLORS[3] && wes.initials === "WE", "explicit color + initials");
const stamp = stampOf(wes);
assert(stamp.id === wes.id && stamp.name === "Wesley" && Object.keys(stamp).length === 2, "stamp is {id,name}");
assert(stampOf(null) === null, "no profile -> no stamp");
assert(normalizeProfile({ name: "  " }) === null, "blank name rejected");

console.log("identity.test.mjs ok");
