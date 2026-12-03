import assert from "node:assert/strict";
import { test } from "node:test";

import {
  cleanName,
  isAutomatedEmail,
  isExcluded,
  isValidEmail,
  normalizeEmail,
  parseAddressList,
  parseExclusions,
  splitName,
} from "../src/lib/addresses.js";

test("parses the common mailbox forms", () => {
  assert.deepEqual(parseAddressList("John Doe <John.Doe@Example.com>"), [
    { name: "John Doe", email: "john.doe@example.com" },
  ]);
  assert.deepEqual(parseAddressList("jane@example.org"), [
    { name: "", email: "jane@example.org" },
  ]);
  assert.deepEqual(parseAddressList("jane@example.org (Jane Roe)"), [
    { name: "Jane Roe", email: "jane@example.org" },
  ]);
  assert.deepEqual(parseAddressList("<bob+tag@example.net>"), [
    { name: "", email: "bob+tag@example.net" },
  ]);
});

test("keeps commas inside quoted names", () => {
  assert.deepEqual(
    parseAddressList('"Doe, John" <j@x.com>, "A \\"B\\" C" <abc@x.com>'),
    [
      { name: "Doe, John", email: "j@x.com" },
      { name: 'A "B" C', email: "abc@x.com" },
    ],
  );
});

test("accepts arrays, groups and drops junk", () => {
  assert.deepEqual(
    parseAddressList(["Team: a@x.com, b@x.com;", "", "not an address"]),
    [
      { name: "", email: "a@x.com" },
      { name: "", email: "b@x.com" },
    ],
  );
  assert.deepEqual(parseAddressList(undefined), []);
  assert.deepEqual(parseAddressList("Undisclosed recipients:;"), []);
});

test("drops names that are just an address", () => {
  assert.equal(cleanName("'a@x.com'", "a@x.com"), "");
  assert.equal(cleanName("  \"Ann  Lee\" ", "a@x.com"), "Ann Lee");
});

test("normalises and validates", () => {
  assert.equal(normalizeEmail(" MAILTO:A@B.CO "), "a@b.co");
  assert.equal(isValidEmail("a@b.co"), true);
  assert.equal(isValidEmail("a@b"), false);
  assert.equal(isValidEmail("a b@c.com"), false);
});

test("recognises robots", () => {
  for (const e of [
    "noreply@x.com", "no-reply@x.com", "do-not-reply@x.com",
    "donotreply@x.com", "mailer-daemon@x.com", "bounces+123@x.com",
    "info.noreply@x.com", "postmaster@x.com",
  ]) {
    assert.equal(isAutomatedEmail(e), true, e);
  }
  for (const e of ["norma@x.com", "replyhazy@x.com", "john@noreply.dev"]) {
    assert.equal(isAutomatedEmail(e), false, e);
  }
});

test("exclusions match addresses, domains and sub-domains", () => {
  const rules = parseExclusions("spam@x.com\n@lists.org, example.com");
  assert.equal(isExcluded("spam@x.com", rules), true);
  assert.equal(isExcluded("other@x.com", rules), false);
  assert.equal(isExcluded("a@lists.org", rules), true);
  assert.equal(isExcluded("a@mail.example.com", rules), true);
  assert.equal(isExcluded("a@notexample.com", rules), false);
});

test("splits names for vCard N", () => {
  assert.deepEqual(splitName("Doe, John"), { given: "John", family: "Doe" });
  assert.deepEqual(splitName("Mary Ann Smith"),
    { given: "Mary Ann", family: "Smith" });
  assert.deepEqual(splitName("Cher"), { given: "Cher", family: "" });
});
