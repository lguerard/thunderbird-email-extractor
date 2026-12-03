/**
 * Minimal vCard helpers: read every EMAIL of a card, build a new card.
 */

import { normalizeEmail, splitName } from "./addresses.js";

/**
 * Escape a vCard text value (RFC 6350, section 3.4).
 *
 * @param {string} value Raw text.
 * @returns {string} Escaped text.
 */
function escapeText(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/([,;])/g, "\\$1");
}

/**
 * Return every e-mail address stored in a vCard, normalised.
 *
 * Handles folded lines, grouped properties ("item1.EMAIL") and parameters
 * ("EMAIL;TYPE=work:").
 *
 * @param {string} vCard vCard text.
 * @returns {string[]} Addresses found.
 */
export function extractVCardEmails(vCard) {
  if (typeof vCard !== "string" || !vCard) return [];
  const unfolded = vCard.replace(/\r?\n[ \t]/g, "");
  const emails = [];
  for (const line of unfolded.split(/\r?\n/)) {
    const m = line.match(/^(?:[\w-]+\.)?EMAIL(?:;[^:]*)?:(.*)$/i);
    if (!m) continue;
    const email = normalizeEmail(m[1].replace(/\\(.)/g, "$1"));
    if (email) emails.push(email);
  }
  return emails;
}

/**
 * Build a vCard 4.0 (the format Thunderbird stores natively) for a person.
 *
 * @param {string} name Display name, may be empty.
 * @param {string} email Address.
 * @returns {string} vCard text.
 */
export function buildVCard(name, email) {
  const lines = ["BEGIN:VCARD", "VERSION:4.0"];
  if (name) {
    const { given, family } = splitName(name);
    lines.push(`FN:${escapeText(name)}`);
    lines.push(`N:${escapeText(family)};${escapeText(given)};;;`);
  } else {
    lines.push(`FN:${escapeText(email)}`);
  }
  lines.push(`EMAIL;PREF=1:${email}`);
  lines.push("NOTE:Added by Auto Address Book");
  lines.push("END:VCARD");
  return lines.join("\r\n") + "\r\n";
}
