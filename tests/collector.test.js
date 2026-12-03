import assert from "node:assert/strict";
import { test } from "node:test";

import { parseExclusions } from "../src/lib/addresses.js";
import { collectFromMessage } from "../src/lib/collector.js";
import { DEFAULT_SETTINGS } from "../src/lib/settings.js";

const ctx = (overrides = {}) => ({
  settings: { ...DEFAULT_SETTINGS, ...overrides },
  ownEmails: new Set(["me@home.com"]),
  exclusions: parseExclusions("blocked.com"),
});

const emails = (list) => list.map((c) => c.email);

test("incoming mail gives the sender", () => {
  const header = {
    author: "Ann <ann@x.com>",
    recipients: ["me@home.com", "bob@x.com"],
    ccList: ["carl@x.com"],
  };
  assert.deepEqual(collectFromMessage(header, ctx()), [
    { name: "Ann", email: "ann@x.com" },
  ]);
  assert.deepEqual(
    emails(collectFromMessage(header, ctx({ incomingOtherRecipients: true }))),
    ["ann@x.com", "bob@x.com", "carl@x.com"],
  );
  assert.deepEqual(
    collectFromMessage(header, ctx({ incomingSenders: false })), []);
});

test("mail from me gives every recipient, in any folder", () => {
  const header = {
    author: "Me <ME@home.com>",
    recipients: ["Ann <ann@x.com>", "me@home.com"],
    ccList: ["bob@x.com"],
    bccList: ["carl@x.com"],
  };
  assert.deepEqual(emails(collectFromMessage(header, ctx())),
    ["ann@x.com", "bob@x.com", "carl@x.com"]);
  assert.deepEqual(
    collectFromMessage(header, ctx({ outgoingRecipients: false })), []);
});

test("filters robots and exclusions, keeps the best name", () => {
  const header = {
    author: "me@home.com",
    recipients: ["noreply@x.com", "a@blocked.com", "dan@x.com",
      "Dan Brown <dan@x.com>"],
  };
  assert.deepEqual(collectFromMessage(header, ctx()), [
    { name: "Dan Brown", email: "dan@x.com" },
  ]);
  assert.deepEqual(
    emails(collectFromMessage(header, ctx({ skipAutomated: false }))),
    ["noreply@x.com", "dan@x.com"],
  );
});
