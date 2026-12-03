/**
 * Decide which addresses of a message should become contacts.
 */

import {
  isAutomatedEmail,
  isExcluded,
  parseAddressList,
} from "./addresses.js";

/**
 * Collect the candidate contacts of one message.
 *
 * A message written by one of your own identities is treated as outgoing
 * (its To/Cc/Bcc are your correspondents), whatever folder it is in. Any
 * other message is incoming (its sender is your correspondent).
 *
 * @param {object} header Thunderbird MessageHeader (author, recipients,
 *     ccList, bccList).
 * @param {object} ctx Context: settings, ownEmails (Set) and exclusions.
 * @returns {{name: string, email: string}[]} Unique candidates.
 */
export function collectFromMessage(header, ctx) {
  const { settings, ownEmails, exclusions } = ctx;
  const authors = parseAddressList(header.author);
  const fromMe = authors.some((a) => ownEmails.has(a.email));

  let boxes = [];
  if (fromMe) {
    if (settings.outgoingRecipients) {
      boxes = parseAddressList([
        ...(header.recipients || []),
        ...(header.ccList || []),
        ...(header.bccList || []),
      ]);
    }
  } else {
    if (settings.incomingSenders) boxes.push(...authors);
    if (settings.incomingOtherRecipients) {
      boxes.push(
        ...parseAddressList([
          ...(header.recipients || []),
          ...(header.ccList || []),
        ]),
      );
    }
  }

  const unique = new Map();
  for (const box of boxes) {
    if (ownEmails.has(box.email)) continue;
    if (settings.skipAutomated && isAutomatedEmail(box.email)) continue;
    if (isExcluded(box.email, exclusions)) continue;
    const seen = unique.get(box.email);
    if (!seen || (!seen.name && box.name)) unique.set(box.email, box);
  }
  return [...unique.values()];
}
