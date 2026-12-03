import assert from "node:assert/strict";
import { test } from "node:test";

import { buildVCard, extractVCardEmails } from "../src/lib/vcard.js";

test("builds a vCard 4.0 that round-trips", () => {
  const card = buildVCard("Doe, John", "j@x.com");
  assert.match(card, /^BEGIN:VCARD\r\nVERSION:4\.0\r\n/);
  assert.match(card, /\r\nFN:Doe\\, John\r\n/);
  assert.match(card, /\r\nN:Doe;John;;;\r\n/);
  assert.deepEqual(extractVCardEmails(card), ["j@x.com"]);
});

test("uses the address as name when there is none", () => {
  assert.match(buildVCard("", "j@x.com"), /\r\nFN:j@x\.com\r\n/);
});

test("reads every address, folded and grouped lines", () => {
  const card = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "EMAIL;TYPE=work:A@X.com",
    "item1.EMAIL:b@x",
    " .com",
    "email:c@x.com",
    "END:VCARD",
  ].join("\r\n");
  assert.deepEqual(extractVCardEmails(card), ["a@x.com", "b@x.com",
    "c@x.com"]);
  assert.deepEqual(extractVCardEmails(undefined), []);
});

test("renames only unnamed cards made by the extension", async () => {
  const { isUnnamedAutoCard, renameVCard } = await import(
    "../src/lib/vcard.js");
  const card = buildVCard("", "j@x.com").replace("VERSION:4.0",
    "VERSION:4.0\r\nUID:abc");
  assert.equal(isUnnamedAutoCard(card, "j@x.com"), true);
  assert.equal(isUnnamedAutoCard(buildVCard("J", "j@x.com"), "j@x.com"),
    false);
  assert.equal(isUnnamedAutoCard("BEGIN:VCARD\r\nFN:j@x.com\r\nEND:VCARD",
    "j@x.com"), false, "not ours");
  const renamed = renameVCard(card, "Jo Ann");
  assert.match(renamed, /FN:Jo Ann\r\nN:Ann;Jo;;;\r\n/);
  assert.match(renamed, /UID:abc/);
  assert.deepEqual(extractVCardEmails(renamed), ["j@x.com"]);
});
