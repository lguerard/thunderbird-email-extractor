/**
 * The collection engine: scans folders, reacts to new and sent mail and
 * writes contacts. Every Thunderbird call goes through the `api` object
 * passed to createEngine(), so the engine can be tested with a fake.
 */

import { normalizeEmail, parseExclusions } from "./addresses.js";
import { collectFromMessage } from "./collector.js";
import { loadSettings } from "./settings.js";
import { buildVCard, extractVCardEmails } from "./vcard.js";

/** Name of the address book the extension creates when none is chosen. */
export const BOOK_NAME = "Auto Address Book";

export const STATE_KEY = "folderState";
export const STATS_KEY = "stats";
export const STATUS_KEY = "scanStatus";

/** Re-read this far back on incremental scans, for late-arriving mail. */
export const RESCAN_MARGIN_MS = 7 * 24 * 60 * 60 * 1000;

const RECENT_LIMIT = 25;
const PROGRESS_EVERY = 250;
const SKIPPED_ACCOUNT_TYPES = new Set(["rss", "nntp", "im"]);
const SKIPPED_FOLDER_USES = ["junk", "drafts", "templates", "outbox"];

/**
 * Create an engine bound to a Thunderbird API object.
 *
 * @param {object} api The `messenger` namespace (or a fake).
 * @param {object} [options] Options.
 * @param {() => number} [options.now] Clock, for tests.
 * @param {object} [options.log] Logger with log/warn/error.
 * @returns {object} Engine methods.
 */
export function createEngine(api, { now = () => Date.now(), log = console } =
  {}) {
  const storage = api.storage.local;
  let chain = Promise.resolve();
  let pendingScan = null;

  /**
   * Run jobs one after the other so two scans never write at once.
   *
   * @param {() => Promise<any>} fn Job.
   * @returns {Promise<any>} Result of the job.
   */
  function enqueue(fn) {
    const run = chain.then(() => fn());
    chain = run.catch(() => {});
    return run;
  }

  /**
   * Read a single storage key.
   *
   * @param {string} key Key.
   * @param {any} fallback Value when missing.
   * @returns {Promise<any>} Stored value.
   */
  async function read(key, fallback) {
    const stored = await storage.get(key);
    return stored[key] ?? fallback;
  }

  /**
   * Pick (or create) the address book to write to.
   *
   * @param {object} settings Settings.
   * @param {object[]} books Address books.
   * @returns {Promise<string>} Address book id.
   */
  async function resolveTargetBook(settings, books) {
    const writable = books.filter((b) => !b.readOnly && !b.remote);
    if (settings.targetBookId) {
      if (writable.some((b) => b.id === settings.targetBookId)) {
        return settings.targetBookId;
      }
      log.warn(`Address book ${settings.targetBookId} is gone, ` +
        `falling back to "${BOOK_NAME}"`);
    }
    const own = writable.find((b) => b.name === BOOK_NAME);
    if (own) return own.id;
    const created = await api.addressBooks.create({ name: BOOK_NAME });
    return typeof created === "string" ? created : created.id;
  }

  /**
   * Every address already in any local address book.
   *
   * @param {object[]} books Address books.
   * @returns {Promise<Set<string>>} Known addresses.
   */
  async function knownEmails(books) {
    const known = new Set();
    for (const book of books) {
      if (book.remote) continue;
      let contacts = [];
      try {
        contacts = await api.addressBooks.contacts.list(book.id);
      } catch (e) {
        log.warn(`Cannot read address book ${book.name}:`, e);
        continue;
      }
      for (const c of contacts) {
        for (const email of extractVCardEmails(c.vCard)) known.add(email);
        // Older contact shape (properties instead of vCard).
        for (const k of ["PrimaryEmail", "SecondEmail"]) {
          const e = normalizeEmail(c.properties?.[k]);
          if (e) known.add(e);
        }
      }
    }
    return known;
  }

  /**
   * Load everything a job needs: settings, identities, known addresses
   * and the target address book.
   *
   * @returns {Promise<object>} Job context.
   */
  async function buildContext() {
    const settings = await loadSettings(storage);
    const accounts = await api.accounts.list(false);
    const ownEmails = new Set();
    for (const account of accounts) {
      for (const identity of account.identities || []) {
        const e = normalizeEmail(identity.email);
        if (e) ownEmails.add(e);
      }
    }
    const books = await api.addressBooks.list(false);
    const known = await knownEmails(books);
    const bookId = await resolveTargetBook(settings, books);
    // A freshly created book is not in `books`: nothing to read from it.
    return {
      settings,
      accounts,
      ownEmails,
      known,
      bookId,
      exclusions: parseExclusions(settings.exclusions),
      added: [],
      errors: 0,
      messages: 0,
    };
  }

  /**
   * Save the contacts added since the last flush into the stats.
   *
   * @param {object} ctx Job context.
   * @param {boolean} [finished] True at the end of a scan.
   * @returns {Promise<void>}
   */
  async function flushStats(ctx, finished = false) {
    if (!ctx.added.length && !finished) return;
    const stats = await read(STATS_KEY, { totalAdded: 0, recent: [] });
    stats.totalAdded = (stats.totalAdded || 0) + ctx.added.length;
    stats.recent = [...ctx.added.reverse(), ...(stats.recent || [])]
      .slice(0, RECENT_LIMIT);
    if (finished) stats.lastScan = now();
    ctx.addedTotal = (ctx.addedTotal || 0) + ctx.added.length;
    ctx.added = [];
    await storage.set({ [STATS_KEY]: stats });
  }

  /**
   * Turn messages into contacts.
   *
   * @param {object} ctx Job context.
   * @param {object[]} headers MessageHeaders.
   * @returns {Promise<void>}
   */
  async function processHeaders(ctx, headers) {
    for (const header of headers) {
      ctx.messages++;
      if (header.junk) continue;
      for (const { name, email } of collectFromMessage(header, ctx)) {
        if (ctx.known.has(email)) continue;
        try {
          await api.addressBooks.contacts.create(
            ctx.bookId,
            buildVCard(name, email),
          );
          ctx.known.add(email);
          ctx.added.push({ name, email, date: now() });
        } catch (e) {
          ctx.errors++;
          log.error(`Cannot add ${email}:`, e);
        }
      }
    }
  }

  /**
   * Walk every page of a MessageList.
   *
   * @param {object} page First page.
   * @param {(messages: object[]) => Promise<void>} onPage Callback.
   * @returns {Promise<void>}
   */
  async function eachPage(page, onPage) {
    while (page) {
      await onPage(page.messages || []);
      if (!page.id) break;
      page = await api.messages.continueList(page.id);
    }
  }

  /**
   * Publish scan progress for the popup.
   *
   * @param {object} status Status fields.
   * @returns {Promise<void>}
   */
  function setStatus(status) {
    return storage.set({ [STATUS_KEY]: { ...status, updated: now() } });
  }

  /**
   * List the folders worth scanning in an account.
   *
   * @param {object} account MailAccount.
   * @param {object} settings Settings.
   * @returns {Promise<object[]>} Folders.
   */
  async function foldersToScan(account, settings) {
    if (SKIPPED_ACCOUNT_TYPES.has(account.type)) return [];
    const skip = [...SKIPPED_FOLDER_USES];
    if (!settings.includeTrash) skip.push("trash");
    const folders = await api.folders.query({ accountId: account.id });
    return folders.filter((f) => !f.isRoot && !f.isVirtual &&
      !(f.specialUse || []).some((u) => skip.includes(u)));
  }

  /**
   * Scan one folder. Without `full`, only messages dated after the last
   * scan of that folder (minus a safety margin) are read.
   *
   * @param {object} ctx Job context.
   * @param {object} folder MailFolder.
   * @param {object} state Folder id -> time of last scan.
   * @param {boolean} full Read the whole folder.
   * @returns {Promise<void>}
   */
  async function scanFolder(ctx, folder, state, full) {
    const startedAt = now();
    const query = { folderId: folder.id };
    const last = full ? 0 : state[folder.id];
    if (last) query.fromDate = new Date(last - RESCAN_MARGIN_MS);
    let sinceReport = 0;
    try {
      await eachPage(await api.messages.query(query), async (messages) => {
        await processHeaders(ctx, messages);
        sinceReport += messages.length;
        if (sinceReport >= PROGRESS_EVERY) {
          sinceReport = 0;
          await flushStats(ctx);
          await setStatus({
            running: true,
            folder: folder.name,
            messages: ctx.messages,
            added: (ctx.addedTotal || 0),
          });
        }
      });
    } catch (e) {
      log.error(`Cannot scan folder ${folder.name}:`, e);
      ctx.errors++;
      return;
    }
    state[folder.id] = startedAt;
    await flushStats(ctx);
    await storage.set({ [STATE_KEY]: state });
  }

  /**
   * Scan folders of every account (or only the given folders).
   *
   * @param {object} [options] Options.
   * @param {boolean} [options.full] Ignore previous scans.
   * @param {object[]} [options.folders] Only scan these folders.
   * @returns {Promise<object>} Summary {added, messages, errors}.
   */
  async function runScan({ full = false, folders = null } = {}) {
    await setStatus({ running: true, messages: 0, added: 0 });
    let ctx;
    try {
      ctx = await buildContext();
      const state = full && !folders ? {} : await read(STATE_KEY, {});
      let targets = folders;
      if (!targets) {
        targets = [];
        for (const account of ctx.accounts) {
          targets.push(...await foldersToScan(account, ctx.settings));
        }
      }
      for (const folder of targets) {
        await setStatus({
          running: true,
          folder: folder.name,
          messages: ctx.messages,
          added: (ctx.addedTotal || 0) + ctx.added.length,
        });
        await scanFolder(ctx, folder, state, full || !!folders);
      }
      await flushStats(ctx, true);
      const summary = {
        added: ctx.addedTotal || 0,
        messages: ctx.messages,
        errors: ctx.errors,
      };
      await setStatus({ running: false, ...summary, finished: now() });
      log.log("Scan finished:", summary);
      return summary;
    } catch (e) {
      log.error("Scan failed:", e);
      if (ctx) await flushStats(ctx, true).catch(() => {});
      await setStatus({ running: false, error: String(e?.message || e) });
      throw e;
    }
  }

  /**
   * Queue a scan of all accounts. A second request while one is waiting
   * returns the waiting one instead of queueing a duplicate.
   *
   * @param {object} [options] Options.
   * @param {boolean} [options.full] Re-read every message.
   * @param {boolean} [options.onlyIfEnabled] Skip when autoAdd is off.
   * @returns {Promise<object>} Summary.
   */
  function scanAll({ full = false, onlyIfEnabled = false } = {}) {
    if (pendingScan && !full) return pendingScan;
    const job = enqueue(async () => {
      if (pendingScan === job) pendingScan = null;
      if (onlyIfEnabled && !(await loadSettings(storage)).autoAdd) {
        return { added: 0, messages: 0, errors: 0, disabled: true };
      }
      return runScan({ full });
    });
    pendingScan = job;
    return job;
  }

  /**
   * Queue a full scan of chosen folders (folder pane menu).
   *
   * @param {object[]} folders MailFolders.
   * @returns {Promise<object>} Summary.
   */
  function scanFolders(folders) {
    return enqueue(() => runScan({ folders }));
  }

  /**
   * Handle messages, e.g. new mail or sent copies, if autoAdd is on.
   *
   * @param {object | object[]} source MessageList or MessageHeaders.
   * @returns {Promise<number>} Contacts added.
   */
  function handleMessages(source) {
    return enqueue(async () => {
      const settings = await loadSettings(storage);
      if (!settings.autoAdd) return 0;
      const ctx = await buildContext();
      if (Array.isArray(source)) {
        await processHeaders(ctx, source);
      } else {
        await eachPage(source, (m) => processHeaders(ctx, m));
      }
      const count = ctx.added.length;
      await flushStats(ctx);
      return count;
    });
  }

  /**
   * Remove duplicate contacts (same address, same address book) from
   * writable local books, keeping the most complete card.
   *
   * @returns {Promise<{removed: number}>} Number of deleted contacts.
   */
  function removeDuplicates() {
    return enqueue(async () => {
      const books = await api.addressBooks.list(false);
      let removed = 0;
      for (const book of books) {
        if (book.readOnly || book.remote) continue;
        const contacts = await api.addressBooks.contacts.list(book.id);
        const byEmail = new Map();
        for (const contact of contacts) {
          const emails = extractVCardEmails(contact.vCard);
          // Only single-address cards are safe to merge away.
          if (emails.length !== 1) continue;
          const list = byEmail.get(emails[0]) || [];
          list.push(contact);
          byEmail.set(emails[0], list);
        }
        for (const list of byEmail.values()) {
          if (list.length < 2) continue;
          list.sort((a, b) => (b.vCard || "").length -
            (a.vCard || "").length);
          for (const extra of list.slice(1)) {
            await api.addressBooks.contacts.delete(extra.id);
            removed++;
          }
        }
      }
      return { removed };
    });
  }

  /**
   * Writable local address books, for the options page.
   *
   * @returns {Promise<{id: string, name: string}[]>} Books.
   */
  async function writableBooks() {
    const books = await api.addressBooks.list(false);
    return books.filter((b) => !b.readOnly && !b.remote)
      .map((b) => ({ id: b.id, name: b.name }));
  }

  return {
    scanAll,
    scanFolders,
    handleMessages,
    removeDuplicates,
    writableBooks,
    foldersToScan,
  };
}
