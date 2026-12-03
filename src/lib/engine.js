/**
 * The collection engine: scans folders, reacts to new and sent mail and
 * writes contacts. Every Thunderbird call goes through the `api` object
 * passed to createEngine(), so the engine can be tested with a fake.
 */

import { normalizeEmail, parseExclusions } from "./addresses.js";
import { collectFromMessage } from "./collector.js";
import { loadSettings, saveSettings } from "./settings.js";
import {
  buildVCard,
  extractVCardEmails,
  isUnnamedAutoCard,
  renameVCard,
} from "./vcard.js";

/** Prefix of the address books the extension creates. */
export const BOOK_PREFIX = "Auto Address Book";

export const STATE_KEY = "folderState";
export const STATS_KEY = "stats";
export const STATUS_KEY = "scanStatus";
export const OWN_BOOKS_KEY = "ownBooks";
export const CREATED_KEY = "createdContacts";

/** Re-read this far back on incremental scans, for late-arriving mail. */
export const RESCAN_MARGIN_MS = 7 * 24 * 60 * 60 * 1000;
/** Wait this long before reading new mail, so junk filters run first. */
export const NEW_MAIL_DELAY_MS = 15 * 1000;
/** Wait this long after a contact is deleted before deciding why. */
export const DELETE_SETTLE_MS = 3 * 1000;

const RECENT_LIMIT = 25;
const PROGRESS_EVERY = 250;
const SKIPPED_ACCOUNT_TYPES = new Set(["rss", "nntp", "im"]);
const SKIPPED_FOLDER_USES = ["junk", "drafts", "templates", "outbox"];

/**
 * Name of the address book created for an account.
 *
 * @param {object} account MailAccount.
 * @returns {string} Book name.
 */
export function ownBookName(account) {
  return `${BOOK_PREFIX} – ${account.name || account.id}`;
}

/**
 * Writable, local address books.
 *
 * @param {object[]} books Address books.
 * @returns {object[]} Books the extension may write to.
 */
function writable(books) {
  return books.filter((b) => !b.readOnly && !b.remote);
}

/**
 * Create an engine bound to a Thunderbird API object.
 *
 * @param {object} api The `messenger` namespace (or a fake).
 * @param {object} [options] Options.
 * @param {() => number} [options.now] Clock, for tests.
 * @param {(ms: number) => Promise<void>} [options.sleep] Timer, for tests.
 * @param {object} [options.log] Logger with log/warn/error.
 * @returns {object} Engine methods.
 */
export function createEngine(api, {
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console,
} = {}) {
  const storage = api.storage.local;
  let chain = Promise.resolve();
  let pendingScan = null;

  /**
   * Run jobs one after the other so two jobs never write at once.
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
   * Load everything a job needs: settings, identities and the addresses
   * already in the address books.
   *
   * Addresses in books the extension writes to are tracked per book, so
   * each account's book gets its own correspondents. Addresses in any
   * other book (e.g. your Personal Address Book) are never added again.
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
    const ownBooks = await read(OWN_BOOKS_KEY, {});
    const targetIds = new Set(Object.values(ownBooks));
    for (const v of Object.values(settings.accountBooks || {})) {
      if (v && v !== "off") targetIds.add(v);
    }
    for (const b of books) {
      if (b.name.startsWith(BOOK_PREFIX)) targetIds.add(b.id);
    }

    const shared = new Set();
    const perBook = new Map();
    for (const book of books) {
      if (book.remote) continue;
      let contacts = [];
      try {
        contacts = await api.addressBooks.contacts.list(book.id);
      } catch (e) {
        log.warn(`Cannot read address book ${book.name}:`, e);
        continue;
      }
      const isTarget = targetIds.has(book.id);
      const index = new Map();
      for (const c of contacts) {
        for (const email of extractVCardEmails(c.vCard)) {
          if (isTarget) index.set(email, { id: c.id, vCard: c.vCard });
          else shared.add(email);
        }
      }
      if (isTarget) perBook.set(book.id, index);
    }

    return {
      settings,
      accounts,
      accountById: new Map(accounts.map((a) => [a.id, a])),
      ownEmails,
      books,
      ownBooks,
      shared,
      perBook,
      targets: new Map(),
      exclusions: parseExclusions(settings.exclusions),
      added: [],
      created: {},
      addedTotal: 0,
      renamed: 0,
      errors: 0,
      messages: 0,
    };
  }

  /**
   * Find the address book of an account, creating the account's own book
   * on first use. Returns null when collection is off for the account.
   *
   * @param {object} ctx Job context.
   * @param {string} accountId Account id.
   * @returns {Promise<string | null>} Address book id.
   */
  async function targetFor(ctx, accountId) {
    if (ctx.targets.has(accountId)) return ctx.targets.get(accountId);
    const choice = ctx.settings.accountBooks?.[accountId] || "";
    const books = writable(ctx.books);
    let id = null;
    if (choice === "off") {
      id = null;
    } else if (choice && books.some((b) => b.id === choice)) {
      id = choice;
    } else {
      if (choice) log.warn(`Address book ${choice} is gone, using own book`);
      const account = ctx.accountById.get(accountId) || { id: accountId };
      const name = ownBookName(account);
      const book = books.find((b) => b.id === ctx.ownBooks[accountId]) ||
        books.find((b) => b.name === name);
      if (book) {
        id = book.id;
      } else {
        const created = await api.addressBooks.create({ name });
        id = typeof created === "string" ? created : created.id;
        ctx.books.push({ id, name, readOnly: false, remote: false });
      }
      if (ctx.ownBooks[accountId] !== id) {
        ctx.ownBooks[accountId] = id;
        await storage.set({ [OWN_BOOKS_KEY]: ctx.ownBooks });
      }
    }
    if (id && !ctx.perBook.has(id)) ctx.perBook.set(id, new Map());
    ctx.targets.set(accountId, id);
    return id;
  }

  /**
   * Work out which account a message belongs to.
   *
   * @param {object} ctx Job context.
   * @param {object} header MessageHeader.
   * @param {string} [fallback] Account id given by the caller.
   * @returns {string | undefined} Account id.
   */
  function accountOf(ctx, header, fallback) {
    const fromFolder = header.folder?.accountId;
    if (fromFolder && ctx.accountById.has(fromFolder)) return fromFolder;
    if (fallback && ctx.accountById.has(fallback)) return fallback;
    // A sent message: the account owning the author identity.
    const author = normalizeEmail(
      (String(header.author || "").match(/<([^>]+)>/) || [])[1] ||
        header.author,
    );
    const owner = ctx.accounts.find((a) => (a.identities || [])
      .some((i) => normalizeEmail(i.email) === author));
    return owner?.id || ctx.accounts[0]?.id;
  }

  /**
   * Add one address to a book, or give an existing card the name it was
   * missing.
   *
   * @param {object} ctx Job context.
   * @param {string} bookId Address book id.
   * @param {{name: string, email: string}} person Candidate.
   * @param {string} accountId Account the message belongs to.
   * @returns {Promise<void>}
   */
  async function addPerson(ctx, bookId, { name, email }, accountId) {
    if (ctx.shared.has(email)) return;
    const index = ctx.perBook.get(bookId);
    const existing = index.get(email);
    if (existing) {
      if (name && isUnnamedAutoCard(existing.vCard, email)) {
        const vCard = renameVCard(existing.vCard, name);
        await api.addressBooks.contacts.update(existing.id, vCard);
        existing.vCard = vCard;
        ctx.renamed++;
      }
      return;
    }
    const vCard = buildVCard(name, email);
    const id = await api.addressBooks.contacts.create(bookId, vCard);
    index.set(email, { id, vCard });
    if (id) ctx.created[id] = email;
    ctx.added.push({
      name,
      email,
      account: ctx.accountById.get(accountId)?.name || "",
      date: now(),
    });
  }

  /**
   * Save what was added since the last flush: stats and the ids of the
   * contacts created (to notice when you delete one).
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
    const created = await read(CREATED_KEY, {});
    Object.assign(created, ctx.created);
    ctx.addedTotal += ctx.added.length;
    ctx.added = [];
    ctx.created = {};
    await storage.set({ [STATS_KEY]: stats, [CREATED_KEY]: created });
  }

  /**
   * Turn messages into contacts.
   *
   * @param {object} ctx Job context.
   * @param {object[]} headers MessageHeaders.
   * @param {string} [accountId] Account the messages come from.
   * @returns {Promise<void>}
   */
  async function processHeaders(ctx, headers, accountId) {
    for (const header of headers) {
      ctx.messages++;
      if (header.junk) continue;
      const people = collectFromMessage(header, ctx);
      if (!people.length) continue;
      const account = accountOf(ctx, header, accountId);
      let bookId;
      try {
        bookId = await targetFor(ctx, account);
      } catch (e) {
        ctx.errors++;
        log.error(`No address book for account ${account}:`, e);
        continue;
      }
      if (!bookId) continue;
      for (const person of people) {
        try {
          await addPerson(ctx, bookId, person, account);
        } catch (e) {
          ctx.errors++;
          log.error(`Cannot add ${person.email}:`, e);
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
   * Tell whether a folder must be skipped (Junk, Drafts, Templates,
   * Outbox, saved searches, and Trash unless enabled).
   *
   * @param {object} folder MailFolder.
   * @param {object} settings Settings.
   * @returns {boolean} True to skip it.
   */
  function isSkippedFolder(folder, settings) {
    if (!folder) return false;
    const skip = settings.includeTrash ? SKIPPED_FOLDER_USES :
      [...SKIPPED_FOLDER_USES, "trash"];
    return !!folder.isVirtual ||
      (folder.specialUse || []).some((u) => skip.includes(u));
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
    if (settings.accountBooks?.[account.id] === "off") return [];
    const folders = await api.folders.query({ accountId: account.id });
    return folders.filter((f) => !f.isRoot && !isSkippedFolder(f, settings));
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
        await processHeaders(ctx, messages, folder.accountId);
        sinceReport += messages.length;
        if (sinceReport >= PROGRESS_EVERY) {
          sinceReport = 0;
          await flushStats(ctx);
          await setStatus({
            running: true,
            folder: folder.name,
            messages: ctx.messages,
            added: ctx.addedTotal,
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
   * @returns {Promise<object>} Summary {added, renamed, messages, errors}.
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
          added: ctx.addedTotal + ctx.added.length,
        });
        await scanFolder(ctx, folder, state, full || !!folders);
      }
      await flushStats(ctx, true);
      const summary = {
        added: ctx.addedTotal,
        renamed: ctx.renamed,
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
   * Handle messages (e.g. sent copies) if autoAdd is on.
   *
   * @param {object | object[]} source MessageList or MessageHeaders.
   * @param {string} [accountId] Account the messages come from.
   * @returns {Promise<number>} Contacts added.
   */
  function handleMessages(source, accountId) {
    return enqueue(async () => {
      const settings = await loadSettings(storage);
      if (!settings.autoAdd) return 0;
      const ctx = await buildContext();
      if (Array.isArray(source)) {
        await processHeaders(ctx, source, accountId);
      } else {
        await eachPage(source, (m) => processHeaders(ctx, m, accountId));
      }
      const count = ctx.added.length;
      await flushStats(ctx);
      return count;
    });
  }

  /**
   * Handle newly received mail. Waits a little first, then re-reads each
   * message so that mail the junk filter flagged, or that filters moved
   * to Junk or Trash meanwhile, is left out.
   *
   * @param {object} folder MailFolder the mail arrived in.
   * @param {object} messageList MessageList of the new messages.
   * @returns {Promise<number>} Contacts added.
   */
  async function handleNewMail(folder, messageList) {
    const settings = await loadSettings(storage);
    if (!settings.autoAdd || isSkippedFolder(folder, settings)) return 0;
    const headers = [];
    await eachPage(messageList, async (m) => {
      headers.push(...m);
    });
    if (!headers.length) return 0;
    await sleep(NEW_MAIL_DELAY_MS);
    const fresh = [];
    for (const header of headers) {
      let current;
      try {
        current = await api.messages.get(header.id);
      } catch {
        continue; // deleted meanwhile
      }
      if (!current || current.junk) continue;
      if (isSkippedFolder(current.folder, settings)) continue;
      fresh.push(current);
    }
    return handleMessages(fresh, folder.accountId);
  }

  /**
   * React to a deleted contact: if the extension added it and you deleted
   * it by hand, add its address to the exclusions so it stays deleted.
   * Deleting a whole address book does not count.
   *
   * @param {string} parentId Address book id.
   * @param {string} id Contact id.
   * @returns {Promise<boolean>} True if the address is now excluded.
   */
  async function handleContactDeleted(parentId, id) {
    await sleep(DELETE_SETTLE_MS);
    return enqueue(async () => {
      const created = await read(CREATED_KEY, {});
      const email = created[id];
      if (!email) return false;
      delete created[id];
      await storage.set({ [CREATED_KEY]: created });
      const settings = await loadSettings(storage);
      if (!settings.rememberDeleted) return false;
      const books = await api.addressBooks.list(false);
      if (!books.some((b) => b.id === parentId)) return false;
      const rules = parseExclusions(settings.exclusions);
      if (rules.emails.has(email)) return true;
      const exclusions = [settings.exclusions.trim(), email]
        .filter(Boolean).join("\n");
      await saveSettings(storage, { exclusions });
      return true;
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
      const books = writable(await api.addressBooks.list(false));
      const created = await read(CREATED_KEY, {});
      let removed = 0;
      for (const book of books) {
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
            // Not a deletion by hand: do not exclude the address.
            delete created[extra.id];
            await storage.set({ [CREATED_KEY]: created });
            await api.addressBooks.contacts.delete(extra.id);
            removed++;
          }
        }
      }
      return { removed };
    });
  }

  /**
   * Accounts and writable books, for the options page.
   *
   * @returns {Promise<object>} {accounts: [{id, name, ownBook}],
   *     books: [{id, name}]}.
   */
  async function describeSetup() {
    const [accounts, books] = await Promise.all([
      api.accounts.list(false),
      api.addressBooks.list(false),
    ]);
    return {
      accounts: accounts.filter((a) => !SKIPPED_ACCOUNT_TYPES.has(a.type))
        .map((a) => ({ id: a.id, name: a.name, ownBook: ownBookName(a) })),
      books: writable(books).map((b) => ({ id: b.id, name: b.name })),
    };
  }

  /**
   * Mark a scan that was cut short (background page unloaded) as stopped.
   *
   * @returns {Promise<void>}
   */
  function clearStaleStatus() {
    // Queued, so it can never overwrite the status of a scan started now.
    return enqueue(async () => {
      const status = await read(STATUS_KEY, null);
      if (status?.running) {
        await setStatus({ ...status, running: false, interrupted: true });
      }
    });
  }

  return {
    scanAll,
    scanFolders,
    handleMessages,
    handleNewMail,
    handleContactDeleted,
    removeDuplicates,
    describeSetup,
    clearStaleStatus,
  };
}
