/**
 * Pure helpers for parsing, normalising and filtering e-mail addresses.
 *
 * Nothing in this module touches the Thunderbird API, so it can be unit
 * tested with Node.
 */

const EMAIL_RE = /^[^\s@<>()[\]",;:\\]+@[^\s@<>()[\]",;:\\]+\.[^\s@<>()[\]",;:\\]{2,}$/;

/**
 * Local parts (or whole addresses) that belong to robots rather than people.
 * Matched against the part before the "@", split on common separators.
 */
const AUTOMATED_LOCAL_RE = new RegExp(
  "(^|[._+-])(" +
    [
      "no-?reply",
      "do-?not-?reply",
      "do_not_reply",
      "donotreply",
      "mailer-daemon",
      "postmaster",
      "bounces?",
      "auto-?confirm",
      "auto-?reply",
    ].join("|") +
    ")([._+-]|$)",
  "i",
);

/**
 * Normalise an address for comparison: trim, drop "mailto:", lower-case.
 *
 * @param {string} email Raw address.
 * @returns {string} Normalised address, or "" if empty.
 */
export function normalizeEmail(email) {
  if (typeof email !== "string") return "";
  return email
    .trim()
    .replace(/^mailto:/i, "")
    .replace(/^<|>$/g, "")
    .toLowerCase();
}

/**
 * Check that a (normalised) string looks like a deliverable address.
 *
 * @param {string} email Normalised address.
 * @returns {boolean} True if it is a plausible address.
 */
export function isValidEmail(email) {
  return typeof email === "string" && email.length <= 254 &&
    EMAIL_RE.test(email);
}

/**
 * Tell whether an address belongs to an automated sender (no-reply,
 * bounces, mailer daemons...).
 *
 * @param {string} email Normalised address.
 * @returns {boolean} True for robot addresses.
 */
export function isAutomatedEmail(email) {
  const local = email.split("@")[0] || "";
  return AUTOMATED_LOCAL_RE.test(local);
}

/**
 * Parse a user-supplied exclusion list. One entry per line or separated by
 * commas/spaces. An entry is either a full address or a domain (with or
 * without a leading "@").
 *
 * @param {string} text Raw text from the options page.
 * @returns {{emails: Set<string>, domains: string[]}} Parsed rules.
 */
export function parseExclusions(text) {
  const emails = new Set();
  const domains = [];
  for (const raw of String(text || "").split(/[\s,;]+/)) {
    const entry = normalizeEmail(raw);
    if (!entry) continue;
    if (entry.startsWith("@")) {
      domains.push(entry.slice(1));
    } else if (entry.includes("@")) {
      emails.add(entry);
    } else {
      domains.push(entry);
    }
  }
  return { emails, domains };
}

/**
 * Test an address against parsed exclusion rules. A domain rule also
 * covers its sub-domains ("example.com" excludes "mail.example.com").
 *
 * @param {string} email Normalised address.
 * @param {{emails: Set<string>, domains: string[]}} rules Exclusions.
 * @returns {boolean} True if the address must be ignored.
 */
export function isExcluded(email, rules) {
  if (!rules) return false;
  if (rules.emails.has(email)) return true;
  const domain = email.split("@")[1] || "";
  return rules.domains.some(
    (d) => domain === d || domain.endsWith("." + d),
  );
}

/**
 * Clean a display name: strip quotes, collapse spaces and drop names that
 * are just the address repeated.
 *
 * @param {string} name Raw display name.
 * @param {string} email Address the name belongs to.
 * @returns {string} Cleaned name, possibly "".
 */
export function cleanName(name, email) {
  if (typeof name !== "string") return "";
  let n = name.trim();
  // Strip one level of surrounding quotes (straight or typographic).
  n = n.replace(/^["'‘“]+|["'’”]+$/g, "").trim();
  n = n.replace(/\\(.)/g, "$1").replace(/\s+/g, " ");
  if (!n) return "";
  if (n.includes("@")) {
    // "john@example.com" or "'john@example.com' via List" are not names.
    return "";
  }
  if (email && normalizeEmail(n) === email) return "";
  return n;
}

/**
 * Split a header value on top-level commas, ignoring commas inside quotes,
 * angle brackets and comments.
 *
 * @param {string} value Header value.
 * @returns {string[]} Raw mailbox strings.
 */
function splitAddressList(value) {
  const parts = [];
  let current = "";
  let inQuotes = false;
  let angle = 0;
  let paren = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\" && inQuotes && i + 1 < value.length) {
      current += ch + value[++i];
      continue;
    }
    if (ch === '"' && !paren) inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === "(") paren++;
      else if (ch === ")" && paren) paren--;
      else if (ch === "<" && !paren) angle++;
      else if (ch === ">" && angle && !paren) angle--;
      else if ((ch === "," || ch === ";") && !angle && !paren) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/**
 * Parse one mailbox ("Name <a@b>", "a@b (Name)", "a@b").
 *
 * @param {string} raw Mailbox string.
 * @returns {{name: string, email: string} | null} Parsed mailbox.
 */
function parseMailbox(raw) {
  let text = raw;
  // Drop an RFC 5322 group label ("Team: a@b, c@d;").
  const group = text.match(/^([^"<@]*?):\s*(.*)$/);
  if (group && !group[1].includes("(")) text = group[2];
  text = text.trim();
  if (!text) return null;

  const angle = text.match(/^(.*)<([^<>]*)>\s*(\(.*\))?\s*$/);
  if (angle) {
    const email = normalizeEmail(angle[2]);
    return { name: cleanName(angle[1], email), email };
  }
  const comment = text.match(/^([^\s()]+)\s*\((.*)\)\s*$/);
  if (comment) {
    const email = normalizeEmail(comment[1]);
    return { name: cleanName(comment[2], email), email };
  }
  // Last resort: pick anything that looks like an address.
  const found = text.match(/[^\s<>()",;:]+@[^\s<>()",;:]+/);
  if (!found) return null;
  return { name: "", email: normalizeEmail(found[0]) };
}

/**
 * Parse an address header (or an array of them) into mailboxes. Invalid
 * entries are dropped.
 *
 * @param {string | string[] | undefined} value Header value(s).
 * @returns {{name: string, email: string}[]} Parsed mailboxes.
 */
export function parseAddressList(value) {
  const values = Array.isArray(value) ? value : [value];
  const result = [];
  for (const v of values) {
    if (typeof v !== "string" || !v.trim()) continue;
    for (const part of splitAddressList(v)) {
      const box = parseMailbox(part);
      if (box && isValidEmail(box.email)) result.push(box);
    }
  }
  return result;
}

/**
 * Split a display name into vCard N components.
 *
 * "Doe, John" -> family "Doe", given "John";
 * "John Ronald Doe" -> family "Doe", given "John Ronald".
 *
 * @param {string} name Display name.
 * @returns {{given: string, family: string}} Name parts.
 */
export function splitName(name) {
  const n = (name || "").trim();
  if (!n) return { given: "", family: "" };
  const comma = n.match(/^([^,]+),\s*(.+)$/);
  if (comma) return { given: comma[2].trim(), family: comma[1].trim() };
  const words = n.split(/\s+/);
  if (words.length === 1) return { given: words[0], family: "" };
  return {
    given: words.slice(0, -1).join(" "),
    family: words[words.length - 1],
  };
}
