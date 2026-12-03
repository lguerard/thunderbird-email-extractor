/**
 * User settings, stored in storage.local under one key.
 */

export const SETTINGS_KEY = "settings";

/** Default settings for a fresh install. */
export const DEFAULT_SETTINGS = Object.freeze({
  /** Master switch: add contacts automatically (new mail, sent, hourly). */
  autoAdd: true,
  /** Address book to write to; "" = the extension's own book. */
  targetBookId: "",
  /** Add the sender of mail you receive. */
  incomingSenders: true,
  /** Add the people you write to (To, Cc, Bcc of mail you send). */
  outgoingRecipients: true,
  /** Add the other people on mail you receive (To and Cc). */
  incomingOtherRecipients: false,
  /** Skip no-reply, bounce and mailer-daemon addresses. */
  skipAutomated: true,
  /** Scan the Trash folder too. */
  includeTrash: false,
  /** Addresses or domains never to add, one per line. */
  exclusions: "",
});

/**
 * Read the settings, filling in defaults for anything missing.
 *
 * @param {object} storage A storage area (messenger.storage.local).
 * @returns {Promise<object>} Settings.
 */
export async function loadSettings(storage) {
  const stored = await storage.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] || {}) };
}

/**
 * Merge and save settings.
 *
 * @param {object} storage A storage area (messenger.storage.local).
 * @param {object} changes Keys to change.
 * @returns {Promise<object>} The full new settings.
 */
export async function saveSettings(storage, changes) {
  const current = await loadSettings(storage);
  const next = { ...current };
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key in changes) next[key] = changes[key];
  }
  await storage.set({ [SETTINGS_KEY]: next });
  return next;
}
