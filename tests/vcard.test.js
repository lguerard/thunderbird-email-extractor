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
