import assert from "node:assert/strict";
import { test } from "node:test";

import { BOOK_NAME, createEngine } from "../src/lib/engine.js";
import { extractVCardEmails } from "../src/lib/vcard.js";
import { createFakeApi } from "./fake-api.js";

const quiet = { log() {}, warn() {}, error() {} };
const DAY = 24 * 60 * 60 * 1000;

const msg = (author, date, extra = {}) => ({
  author,
  recipients: [],
  ccList: [],
  bccList: [],
  date: new Date(date),
  ...extra,
});

/**
 * A mailbox with an inbox, sent, junk and trash folder.
 *
 * @returns {object} Fake API and data.
 */
function setup() {
  const folder = (id, specialUse) => ({
    id, name: id, accountId: "acc1", specialUse,
  });
  return createFakeApi({
    accounts: [{
      id: "acc1", type: "imap", identities: [{ email: "Me@Home.com" }],
    }],
    folders: {
      inbox: {
        folder: folder("inbox", ["inbox"]),
        messages: [
          msg("Ann <ann@x.com>", 1 * DAY),
          msg("ann@x.com", 2 * DAY),
          msg("No Reply <noreply@x.com>", 3 * DAY),
          msg("Spammer <spam@x.com>", 4 * DAY, { junk: true }),
          msg("Old Friend <old@x.com>", 5 * DAY),
        ],
      },
      sent: {
        folder: folder("sent", ["sent"]),
        messages: [msg("me@home.com", 6 * DAY, {
          recipients: ["Bob <bob@x.com>"], bccList: ["carl@x.com"],
        })],
      },
      junk: {
        folder: folder("junk", ["junk"]),
        messages: [msg("junk@x.com", 1 * DAY)],
      },
      trash: {
        folder: folder("trash", ["trash"]),
        messages: [msg("gone@x.com", 1 * DAY)],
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

const allEmails = (contacts, bookId) =>
  (contacts.get(bookId) || []).flatMap((c) => extractVCardEmails(c.vCard));

test("first scan adds every correspondent once, to its own book", async () => {
  const fake = setup();
  const engine = createEngine(fake.api, { now: () => 10 * DAY, log: quiet });
  const summary = await engine.scanAll();

  const book = fake.bookList.find((b) => b.name === BOOK_NAME);
  assert.ok(book, "creates its own address book");
  assert.deepEqual(allEmails(fake.contacts, book.id).sort(),
    ["ann@x.com", "bob@x.com", "carl@x.com"]);
  assert.deepEqual(summary, { added: 3, messages: 6, errors: 0 });
  assert.equal(fake.store.stats.totalAdded, 3);
  assert.equal(fake.store.stats.recent[0].email, "carl@x.com");
  assert.equal(fake.store.scanStatus.running, false);
  assert.deepEqual(Object.keys(fake.store.folderState).sort(),
    ["inbox", "sent"]);
});

test("later scans are incremental and add nothing twice", async () => {
  const fake = setup();
  let clock = 10 * DAY;
  const engine = createEngine(fake.api, { now: () => clock, log: quiet });
  await engine.scanAll();
  fake.queries.length = 0;

  clock = 30 * DAY;
  const again = await engine.scanAll();
  assert.equal(again.added, 0);
  for (const q of fake.queries) {
    assert.equal(q.fromDate.getTime(), 3 * DAY, "10 days minus margin");
  }

  const full = await engine.scanAll({ full: true });
  assert.equal(full.added, 0);
  assert.equal(full.messages, 6);
});

test("uses the chosen book and the trash setting", async () => {
  const fake = setup();
  await fake.api.storage.local.set({
    settings: { targetBookId: "pab", includeTrash: true },
  });
  const engine = createEngine(fake.api, { log: quiet });
  await engine.scanAll();
  assert.ok(!fake.bookList.some((b) => b.name === BOOK_NAME));
  assert.ok(allEmails(fake.contacts, "pab").includes("gone@x.com"));
});

test("new mail is handled only when enabled", async () => {
  const fake = setup();
  const engine = createEngine(fake.api, { log: quiet });
  const list = { id: null, messages: [msg("Zoe <zoe@x.com>", 1)] };
  assert.equal(await engine.handleMessages(list), 1);
  assert.equal(await engine.handleMessages(list), 0);

  await fake.api.storage.local.set({ settings: { autoAdd: false } });
  const other = [msg("yan@x.com", 1)];
  assert.equal(await engine.handleMessages(other), 0);
  const skipped = await engine.scanAll({ onlyIfEnabled: true });
  assert.equal(skipped.disabled, true);
});

test("queued scans are not duplicated", async () => {
  const fake = setup();
  const engine = createEngine(fake.api, { log: quiet });
  const first = engine.scanAll();
  const second = engine.scanAll();
  assert.equal(first, second);
  await first;
});

test("removes duplicates, keeping the fuller card", async () => {
  const fake = setup();
  fake.contacts.get("pab").push(
    { id: "d1", vCard: "BEGIN:VCARD\r\nEMAIL:old@x.com\r\nEND:VCARD" },
    { id: "d2", vCard: "BEGIN:VCARD\r\nFN:Old\r\nEMAIL:old@x.com\r\n" +
      "END:VCARD" },
  );
  const engine = createEngine(fake.api, { log: quiet });
  assert.deepEqual(await engine.removeDuplicates(), { removed: 2 });
  assert.deepEqual(fake.contacts.get("pab").map((c) => c.id), ["d2"]);
});
