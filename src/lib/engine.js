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
export const RESCAN_MARGIN_MS = 2 * 24 * 60 * 60 * 1000;
/** Re-read a folder at least this often even if it looks unchanged. */
export const FORCE_RESCAN_MS = 24 * 60 * 60 * 1000;
/**
 * Past this many address look-ups in one job, load all address books at
 * once instead of searching them one address at a time.
 */
export const LOOKUP_LIMIT = 100;
/** Work at most this long before giving Thunderbird's UI a break... */
export const SLICE_MS = 100;
/** ...of this long. */
export const PAUSE_MS = 40;
/** Save progress and stats at most this often during a scan. */
export const FLUSH_EVERY_MS = 5000;
/** Wait this long before reading new mail, so junk filters run first. */
export const NEW_MAIL_DELAY_MS = 15 * 1000;
/** Wait this long after a contact is deleted before deciding why. */
export const DELETE_SETTLE_MS = 3 * 1000;

const RECENT_LIMIT = 25;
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
  clock = () => Date.now(),
  log = console,
} = {}) {
  const storage = api.storage.local;
  let chain = Promise.resolve();
  let pendingScan = null;
  let pendingDeletes = null;
  let sliceStart = clock();

  /**
   * Extensions run on Thunderbird's main thread: after SLICE_MS of work,
   * pause briefly so the UI stays responsive during long jobs.
   *
   * @returns {Promise<void>}
   */
  async function breathe() {
    if (clock() - sliceStart < SLICE_MS) return;
    await sleep(PAUSE_MS);
    sliceStart = clock();
  }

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
   * Load what a job needs: settings, identities and address books.
   * Contacts are not loaded here: see lookup().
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

    return {
      settings,
      accounts,
      accountById: new Map(accounts.map((a) => [a.id, a])),
      ownEmails,
      books,
      ownBooks,
      targetIds,
      // Address -> {shared, books: Map(bookId -> {id, unnamed})}.
      entries: new Map(),
      fullIndex: false,
      lookups: 0,
      targets: new Map(),
      exclusions: parseExclusions(settings.exclusions),
      added: [],
      created: {},
      addedTotal: 0,
      renamed: 0,
      errors: 0,
      messages: 0,
      lastFlush: clock(),
    };
  }

  /**
   * Record one contact in the job's address index.
   *
   * @param {object} ctx Job context.
   * @param {object} contact ContactNode (id, parentId, vCard).
   * @param {string} [onlyEmail] Only index this address.
   */
  function indexContact(ctx, contact, onlyEmail) {
    const isTarget = ctx.targetIds.has(contact.parentId);
    for (const email of extractVCardEmails(contact.vCard)) {
      if (onlyEmail && email !== onlyEmail) continue;
      let entry = ctx.entries.get(email);
      if (!entry) {
        entry = { shared: false, books: new Map() };
        ctx.entries.set(email, entry);
      }
      if (isTarget) {
        entry.books.set(contact.parentId, {
          id: contact.id,
          unnamed: isUnnamedAutoCard(contact.vCard, email),
        });
      } else {
        entry.shared = true;
      }
    }
  }

  /**
   * Load every local address book into the index, pausing regularly.
   *
   * @param {object} ctx Job context.
   * @returns {Promise<void>}
   */
  async function loadFullIndex(ctx) {
    ctx.entries = new Map();
    for (const book of ctx.books) {
      if (book.remote) continue;
      let contacts = [];
      try {
        contacts = await api.addressBooks.contacts.list(book.id);
      } catch (e) {
        log.warn(`Cannot read address book ${book.name}:`, e);
        continue;
      }
      for (let i = 0; i < contacts.length; i++) {
        indexContact(ctx, { parentId: book.id, ...contacts[i] });
        if (i % 200 === 199) await breathe();
      }
    }
    ctx.fullIndex = true;
  }

  /**
   * Where an address already is. A job with few addresses (new mail, a
   * sent message) searches the address books for each one; a big job
   * loads all address books once.
   *
   * @param {object} ctx Job context.
   * @param {string} email Normalised address.
   * @returns {Promise<object>} {shared, books: Map(bookId -> card)}.
   */
  async function lookup(ctx, email) {
    const known = ctx.entries.get(email);
    if (known) return known;
    if (ctx.fullIndex) {
      // Not in any book: remember the (empty) entry for this job.
      const entry = { shared: false, books: new Map() };
      ctx.entries.set(email, entry);
      return entry;
    }
    if (!api.addressBooks.contacts.query || ++ctx.lookups > LOOKUP_LIMIT) {
      await loadFullIndex(ctx);
      return lookup(ctx, email);
    }
    let results;
    try {
      results = await api.addressBooks.contacts.query({
        searchString: email,
        includeLocal: true,
        includeRemote: false,
        includeReadOnly: true,
      });
    } catch (e) {
      log.warn("Address search failed, loading all address books:", e);
      await loadFullIndex(ctx);
      return lookup(ctx, email);
    }
    ctx.entries.set(email, { shared: false, books: new Map() });
    for (const contact of results || []) indexContact(ctx, contact, email);
    return ctx.entries.get(email);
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
    if (id) ctx.targetIds.add(id);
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
    const entry = await lookup(ctx, email);
    if (entry.shared) return;
    const existing = entry.books.get(bookId);
    if (existing) {
      if (name && existing.unnamed) {
        const card = await api.addressBooks.contacts.get(existing.id);
        if (card && isUnnamedAutoCard(card.vCard, email)) {
          await api.addressBooks.contacts.update(existing.id,
            renameVCard(card.vCard, name));
          ctx.renamed++;
        }
        existing.unnamed = false;
      }
      return;
    }
    const vCard = buildVCard(name, email);
    const id = await api.addressBooks.contacts.create(bookId, vCard);
    entry.books.set(bookId, { id, unnamed: !name });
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
    ctx.lastFlush = clock();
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
      await breathe();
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
   * Message count of a folder, or null if Thunderbird cannot tell.
   *
   * @param {object} folder MailFolder.
   * @returns {Promise<number | null>} Total message count.
   */
  async function messageCount(folder) {
    try {
      const info = await api.folders.getFolderInfo(folder.id);
      return info?.totalMessageCount ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Scan one folder. Without `full`, a folder whose message count did not
   * change since its last scan (less than a day ago) is skipped, and
   * otherwise only messages dated after that scan (minus a margin) are
   * read.
   *
   * @param {object} ctx Job context.
   * @param {object} folder MailFolder.
   * @param {object} state Folder id -> {scanned, count}.
   * @param {boolean} full Read the whole folder.
   * @returns {Promise<void>}
   */
  async function scanFolder(ctx, folder, state, full) {
    const startedAt = now();
    const count = await messageCount(folder);
    const last = full ? null : state[folder.id];
    if (last && count !== null && count === last.count &&
      startedAt - last.scanned < FORCE_RESCAN_MS) {
      return;
    }
    let page;
    try {
      if (last) {
        page = await api.messages.query({
          folderId: folder.id,
          fromDate: new Date(last.scanned - RESCAN_MARGIN_MS),
        });
      } else {
        page = await api.messages.list(folder.id);
      }
      await eachPage(page, async (messages) => {
        await processHeaders(ctx, messages, folder.accountId);
        if (clock() - ctx.lastFlush >= FLUSH_EVERY_MS) {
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
    state[folder.id] = { scanned: startedAt, count };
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
        if (clock() - ctx.lastFlush >= FLUSH_EVERY_MS) {
          await flushStats(ctx);
          await setStatus({
            running: true,
            folder: folder.name,
            messages: ctx.messages,
            added: ctx.addedTotal,
          });
        }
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
   * Handle a batch of deleted contacts: an address the extension added
   * and that you deleted by hand goes to the exclusions, so it stays
   * deleted. Deleting a whole address book does not count.
   *
   * @param {Map<string, string>} items Contact id -> address book id.
   * @returns {Promise<Set<string>>} Ids whose address is now excluded.
   */
  async function processDeletes(items) {
    const excludedIds = new Set();
    const created = await read(CREATED_KEY, {});
    const settings = await loadSettings(storage);
    const books = new Set((await api.addressBooks.list(false))
      .map((b) => b.id));
    const rules = parseExclusions(settings.exclusions);
    const newEmails = [];
    let changed = false;
    for (const [id, parentId] of items) {
      const email = created[id];
      if (!email) continue;
      delete created[id];
      changed = true;
      if (!settings.rememberDeleted || !books.has(parentId)) continue;
      excludedIds.add(id);
      if (!rules.emails.has(email)) {
        rules.emails.add(email);
        newEmails.push(email);
      }
    }
    if (changed) await storage.set({ [CREATED_KEY]: created });
    if (newEmails.length) {
      const exclusions = [settings.exclusions.trim(), ...newEmails]
        .filter(Boolean).join("\n");
      await saveSettings(storage, { exclusions });
    }
    return excludedIds;
  }

  /**
   * React to a deleted contact. Deletions are gathered for a few seconds
   * and handled together, so deleting a whole address book costs one
   * job, not one per contact.
   *
   * @param {string} parentId Address book id.
   * @param {string} id Contact id.
   * @returns {Promise<boolean>} True if the address is now excluded.
   */
  function handleContactDeleted(parentId, id) {
    if (!pendingDeletes) {
      const batch = { items: new Map() };
      batch.done = sleep(DELETE_SETTLE_MS).then(() => {
        if (pendingDeletes === batch) pendingDeletes = null;
        return enqueue(() => processDeletes(batch.items));
      });
      pendingDeletes = batch;
    }
    pendingDeletes.items.set(id, parentId);
    return pendingDeletes.done.then((excluded) => excluded.has(id));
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
          const extras = list.slice(1);
          // Not a deletion by hand: do not exclude these addresses.
          for (const extra of extras) delete created[extra.id];
          await storage.set({ [CREATED_KEY]: created });
          for (const extra of extras) {
            await api.addressBooks.contacts.delete(extra.id);
            removed++;
            await breathe();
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
