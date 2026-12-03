import assert from "node:assert/strict";
import { test } from "node:test";

import { createEngine, ownBookName } from "../src/lib/engine.js";
import { extractVCardEmails } from "../src/lib/vcard.js";
import { createFakeApi } from "./fake-api.js";

const quiet = { log() {}, warn() {}, error() {} };
const noSleep = async () => {};
const DAY = 24 * 60 * 60 * 1000;
let nextMsg = 1;

const msg = (author, date, extra = {}) => ({
  id: nextMsg++,
  author,
  recipients: [],
  ccList: [],
  bccList: [],
  date: new Date(date),
  ...extra,
});

const folder = (accountId, id, specialUse) => ({
  id, name: id, accountId, specialUse,
});

/**
 * Two accounts: "work" (inbox, sent, junk, trash) and "home" (inbox).
 *
 * @returns {object} Fake API and data.
 */
function setup() {
  return createFakeApi({
    accounts: [
      { id: "work", name: "Work", type: "imap",
        identities: [{ email: "Me@Work.com" }] },
      { id: "home", name: "Home", type: "imap",
        identities: [{ email: "me@home.com" }] },
      { id: "feeds", name: "Feeds", type: "rss", identities: [] },
    ],
    folders: {
      inbox: {
        folder: folder("work", "inbox", ["inbox"]),
        messages: [
          msg("ann@x.com", 1 * DAY),
          msg("Ann <ann@x.com>", 2 * DAY),
          msg("No Reply <noreply@x.com>", 3 * DAY),
          msg("Spammer <spam@x.com>", 4 * DAY, { junk: true }),
          msg("Old Friend <old@x.com>", 5 * DAY),
        ],
      },
      sent: {
        folder: folder("work", "sent", ["sent"]),
        messages: [msg("me@work.com", 6 * DAY, {
          recipients: ["Bob <bob@x.com>"], bccList: ["carl@x.com"],
        })],
      },
      junk: {
        folder: folder("work", "junk", ["junk"]),
        messages: [msg("junk@x.com", 1 * DAY)],
      },
      trash: {
        folder: folder("work", "trash", ["trash"]),
        messages: [msg("gone@x.com", 1 * DAY)],
      },
      homeInbox: {
        folder: folder("home", "homeInbox", ["inbox"]),
        messages: [
          msg("Ann Lee <ann@x.com>", 1 * DAY),
          msg("Me <me@work.com>", 1 * DAY),
          msg("Dora <dora@y.com>", 1 * DAY),
        ],
      },
    },
    books: [{
      id: "pab", name: "Personal Address Book", readOnly: false,
      remote: false,
      contacts: [{ id: "c0", vCard: "BEGIN:VCARD\r\nEMAIL:OLD@x.com\r\n" +
        "END:VCARD" }],
    }],
  });
}

const bookNamed = (fake, name) => fake.bookList.find((b) => b.name === name);
const emailsIn = (fake, bookId) => (fake.contacts.get(bookId) || [])
  .flatMap((c) => extractVCardEmails(c.vCard)).sort();
const engineFor = (fake, opts = {}) =>
  createEngine(fake.api, { log: quiet, sleep: noSleep, ...opts });

test("long jobs pause regularly to keep Thunderbird responsive",
  async () => {
    const fake = setup();
    let t = 0;
    const pauses = [];
    const engine = createEngine(fake.api, {
      log: quiet,
      clock: () => (t += 30), // every check costs 30 ms of "work"
      sleep: async (ms) => {
        pauses.push(ms);
      },
    });
    await engine.scanAll();
    assert.ok(pauses.length >= 3, `paused ${pauses.length} times`);
  });

test("new mail searches only the addresses it needs", async () => {
  const fake = setup();
  const engine = engineFor(fake);
  await engine.handleMessages([msg("Old <old@x.com>", 1, {
    folder: folder("work", "inbox", ["inbox"]),
  }), msg("Eve <eve@x.com>", 1, {
    folder: folder("work", "inbox", ["inbox"]),
  })]);
  assert.equal(fake.calls.list, 0, "no address book loaded in full");
  assert.equal(fake.calls.query, 2);
  const work = bookNamed(fake, ownBookName({ name: "Work" }));
  assert.deepEqual(emailsIn(fake, work.id), ["eve@x.com"]);
});

test("unchanged folders are skipped by the hourly pass", async () => {
  const fake = setup();
  let clock = 10 * DAY;
  const engine = engineFor(fake, { now: () => clock });
  await engine.scanAll();
  fake.queries.length = 0;
  clock += 60 * 60 * 1000;
  await engine.scanAll();
  assert.equal(fake.queries.length, 0, "nothing changed: nothing read");

  const real = fake.api.folders.getFolderInfo;
  fake.api.folders.getFolderInfo = async (id) =>
    id === "sent" ? { totalMessageCount: 99 } : real(id);
  await engine.scanAll();
  assert.deepEqual(fake.queries.map((q) => q.folderId), ["sent"]);
});

test("each account gets its own book with its own correspondents",
  async () => {
    const fake = setup();
    const summary = await engineFor(fake, { now: () => 10 * DAY }).scanAll();

    const work = bookNamed(fake, ownBookName({ name: "Work" }));
    const home = bookNamed(fake, ownBookName({ name: "Home" }));
    assert.ok(work && home, "one book per mail account");
    assert.ok(!bookNamed(fake, ownBookName({ name: "Feeds" })));
    // Received mail (ann) and sent mail (bob, carl); not robots, junk,
    // the Junk/Trash folders, own addresses or the Personal book's "old".
    assert.deepEqual(emailsIn(fake, work.id),
      ["ann@x.com", "bob@x.com", "carl@x.com"]);
    // ann is in both: the books are per account.
    assert.deepEqual(emailsIn(fake, home.id), ["ann@x.com", "dora@y.com"]);
    assert.equal(summary.added, 5);
    assert.equal(fake.store.stats.totalAdded, 5);
    assert.equal(fake.store.scanStatus.running, false);
    assert.deepEqual(Object.keys(fake.store.folderState).sort(),
      ["homeInbox", "inbox", "sent"]);
  });

test("a name seen later fills in a contact added without one", async () => {
  const fake = setup();
  const summary = await engineFor(fake).scanAll();
  const work = bookNamed(fake, ownBookName({ name: "Work" }));
  const ann = fake.contacts.get(work.id)
    .find((c) => c.vCard.includes("ann@x.com"));
  assert.match(ann.vCard, /\r\nFN:Ann\r\n/);
  assert.equal(summary.renamed, 1);
});

test("later scans are incremental and add nothing twice", async () => {
  const fake = setup();
  let clock = 10 * DAY;
  const engine = engineFor(fake, { now: () => clock });
  await engine.scanAll();
  fake.queries.length = 0;

  clock = 30 * DAY;
  assert.equal((await engine.scanAll()).added, 0);
  for (const q of fake.queries) {
    assert.equal(q.fromDate.getTime(), 8 * DAY, "10 days minus margin");
  }
  const full = await engine.scanAll({ full: true });
  assert.equal(full.added, 0);
  assert.equal(full.messages, 9);
});

test("accounts can share a book or be switched off", async () => {
  const fake = setup();
  await fake.api.storage.local.set({
    settings: {
      accountBooks: { work: "pab", home: "off" }, includeTrash: true,
    },
  });
  await engineFor(fake).scanAll();
  assert.equal(fake.bookList.length, 1, "no book created");
  assert.deepEqual(emailsIn(fake, "pab"),
    ["ann@x.com", "bob@x.com", "carl@x.com", "gone@x.com", "old@x.com"]);
  assert.ok(!fake.queries.some((q) => q.folderId === "homeInbox"));
});

test("new mail is re-checked for junk before being added", async () => {
  const fake = setup();
  const engine = engineFor(fake);
  const fresh = msg("Zoe <zoe@z.com>", 1);
  const spam = msg("Spam <spam@z.com>", 1);
  fake.api.messages.get = async (id) => ({
    ...(id === fresh.id ? fresh : spam),
    junk: id === spam.id, // flagged by the junk filter meanwhile
    folder: folder("home", "homeInbox", ["inbox"]),
  });
  const list = { id: null, messages: [fresh, spam] };
  const inbox = folder("home", "homeInbox", ["inbox"]);
  assert.equal(await engine.handleNewMail(inbox, list), 1);
  assert.equal(await engine.handleNewMail(inbox, list), 0);
  const junkFolder = folder("home", "j", ["junk"]);
  assert.equal(await engine.handleNewMail(junkFolder, list), 0);

  await fake.api.storage.local.set({ settings: { autoAdd: false } });
  const other = msg("yan@z.com", 1);
  fake.api.messages.get = async () => other;
  assert.equal(await engine.handleNewMail(inbox,
    { id: null, messages: [other] }), 0);
  assert.equal((await engine.scanAll({ onlyIfEnabled: true })).disabled,
    true);
});

test("a contact deleted by hand is never added again", async () => {
  const fake = setup();
  const engine = engineFor(fake);
  await engine.scanAll();
  const work = bookNamed(fake, ownBookName({ name: "Work" }));
  const bob = fake.contacts.get(work.id)
    .find((c) => c.vCard.includes("bob@x.com"));

  await fake.api.addressBooks.contacts.delete(bob.id);
  assert.equal(await engine.handleContactDeleted(work.id, bob.id), true);
  assert.match(fake.store.settings.exclusions, /^bob@x\.com$/m);
  const again = await engine.scanAll({ full: true });
  assert.equal(again.added, 0);

  // Deleting a whole book is not a reason to exclude its contacts.
  const carl = fake.contacts.get(work.id)
    .find((c) => c.vCard.includes("carl@x.com"));
  fake.bookList.splice(fake.bookList.indexOf(work), 1);
  assert.equal(await engine.handleContactDeleted(work.id, carl.id), false);
  assert.doesNotMatch(fake.store.settings.exclusions, /carl/);
});

test("queued scans are not duplicated", async () => {
  const fake = setup();
  const engine = engineFor(fake);
  const first = engine.scanAll();
  assert.equal(engine.scanAll(), first);
  await first;
});

test("an interrupted scan is reported, not left running", async () => {
  const fake = setup();
  await fake.api.storage.local.set({
    scanStatus: { running: true, messages: 10 },
  });
  await engineFor(fake).clearStaleStatus();
  assert.equal(fake.store.scanStatus.running, false);
  assert.equal(fake.store.scanStatus.interrupted, true);
});

test("removes duplicates without excluding them", async () => {
  const fake = setup();
  fake.contacts.get("pab").push(
    { id: "d1", vCard: "BEGIN:VCARD\r\nEMAIL:old@x.com\r\nEND:VCARD" },
    { id: "d2", vCard: "BEGIN:VCARD\r\nFN:Old\r\nEMAIL:old@x.com\r\n" +
      "END:VCARD" },
  );
  await fake.api.storage.local.set({ createdContacts: { d1: "old@x.com" } });
  const engine = engineFor(fake);
  assert.deepEqual(await engine.removeDuplicates(), { removed: 2 });
  assert.deepEqual(fake.contacts.get("pab").map((c) => c.id), ["d2"]);
  assert.equal(await engine.handleContactDeleted("pab", "d1"), false);
});

test("big jobs load the address books once, same result", async () => {
  const fake = setup();
  delete fake.api.addressBooks.contacts.query; // force the full index
  await engineFor(fake).scanAll();
  const work = bookNamed(fake, ownBookName({ name: "Work" }));
  const home = bookNamed(fake, ownBookName({ name: "Home" }));
  assert.deepEqual(emailsIn(fake, work.id),
    ["ann@x.com", "bob@x.com", "carl@x.com"]);
  assert.deepEqual(emailsIn(fake, home.id), ["ann@x.com", "dora@y.com"]);
  assert.equal(fake.calls.list, 2, "each book listed once");
});

test("many deletions at once are handled in one batch", async () => {
  const fake = setup();
  const engine = engineFor(fake);
  await engine.scanAll();
  const work = bookNamed(fake, ownBookName({ name: "Work" }));
  const ids = fake.contacts.get(work.id).map((c) => c.id);
  let writes = 0;
  const set = fake.api.storage.local.set;
  fake.api.storage.local.set = (v) => {
    writes++;
    return set(v);
  };
  const results = await Promise.all(
    ids.map((id) => engine.handleContactDeleted(work.id, id)));
  assert.deepEqual(results, [true, true, true]);
  assert.equal(writes, 2, "one write for the ids, one for the settings");
  assert.deepEqual(
    fake.store.settings.exclusions.split("\n").sort(),
    ["ann@x.com", "bob@x.com", "carl@x.com"],
  );
});
