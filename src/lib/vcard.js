/**
 * Minimal vCard helpers: read every EMAIL of a card, build a new card.
 */

import { normalizeEmail, splitName } from "./addresses.js";

/** NOTE written on every card the extension creates. */
export const AUTO_NOTE = "Added by Auto Address Book";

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
  lines.push(`NOTE:${AUTO_NOTE}`);
  lines.push("END:VCARD");
  return lines.join("\r\n") + "\r\n";
}

/**
 * Unfold a vCard and split it into lines.
 *
 * @param {string} vCard vCard text.
 * @returns {string[]} Non-empty logical lines.
 */
function vCardLines(vCard) {
  return vCard.replace(/\r?\n[ \t]/g, "").split(/\r?\n/).filter(Boolean);
}

/**
 * Tell whether a card was created by this extension without a real name
 * (its FN is just the address), so it may be renamed later.
 *
 * @param {string} vCard vCard text.
 * @param {string} email Normalised address.
 * @returns {boolean} True if the card can safely get a name.
 */
export function isUnnamedAutoCard(vCard, email) {
  if (typeof vCard !== "string") return false;
  const lines = vCardLines(vCard);
  const note = lines.some((l) => /^NOTE(?:;[^:]*)?:/i.test(l) &&
    l.includes(AUTO_NOTE));
  const fn = lines.find((l) => /^FN(?:;[^:]*)?:/i.test(l));
  const fnValue = fn ? normalizeEmail(fn.slice(fn.indexOf(":") + 1)) : "";
  return note && (!fnValue || fnValue === email);
}

/**
 * Give a card a display name, keeping every other property (UID...).
 *
 * @param {string} vCard vCard text.
 * @param {string} name New display name.
 * @returns {string} Updated vCard text.
 */
export function renameVCard(vCard, name) {
  const { given, family } = splitName(name);
  const out = [];
  for (const line of vCardLines(vCard)) {
    if (/^N(?:;[^:]*)?:/i.test(line)) continue;
    if (/^FN(?:;[^:]*)?:/i.test(line)) continue;
    out.push(line);
    if (/^VERSION:/i.test(line)) {
      out.push(`FN:${escapeText(name)}`);
      out.push(`N:${escapeText(family)};${escapeText(given)};;;`);
    }
  }
  return out.join("\r\n") + "\r\n";
}
