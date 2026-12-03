/**
 * In-memory stand-in for the parts of the Thunderbird API the engine uses.
 */

/**
 * Build a fake `messenger` object.
 *
 * @param {object} options Accounts, folders (id -> messages), books and
 *     page size of message lists.
 * @returns {object} Fake API plus the underlying data.
 */
export function createFakeApi({
  accounts, folders, books = [], pageSize = 2,
}) {
  const store = {};
  const contacts = new Map(); // bookId -> [{id, vCard}]
  for (const b of books) contacts.set(b.id, b.contacts || []);
  const bookList = books.map(({ contacts: _, ...b }) => b);
  const lists = new Map();
  let nextId = 1;
  const queries = [];
  const calls = { list: 0, query: 0 };

  const page = (messages) => {
    const pages = [];
    for (let i = 0; i < messages.length; i += pageSize) {
      pages.push(messages.slice(i, i + pageSize));
    }
    if (!pages.length) return { id: null, messages: [] };
    const listId = `list${nextId++}`;
    lists.set(listId, pages.slice(1));
    return { id: pages.length > 1 ? listId : null, messages: pages[0] };
  };

  const api = {
    storage: {
      local: {
        async get(key) {
          const keys = Array.isArray(key) ? key : [key];
          const out = {};
          for (const k of keys) {
            if (k in store) out[k] = structuredClone(store[k]);
          }
          return out;
        },
        async set(values) {
          Object.assign(store, structuredClone(values));
        },
      },
    },
    accounts: { list: async () => accounts },
    folders: {
      getFolderInfo: async (id) =>
        ({ totalMessageCount: folders[id].messages.length }),
      query: async ({ accountId }) =>
        Object.values(folders).filter((f) => f.folder.accountId === accountId)
          .map((f) => f.folder),
    },
    messages: {
      async list(folderId) {
        return api.messages.query({ folderId });
      },
      async query({ folderId, fromDate }) {
        queries.push({ folderId, fromDate });
        const f = folders[folderId];
        const all = f.messages.map((m) => ({ ...m, folder: f.folder }));
        return page(fromDate ? all.filter((m) => m.date >= fromDate) : all);
      },
      async get(id) {
        for (const f of Object.values(folders)) {
          const m = f.messages.find((x) => x.id === id);
          if (m) return { ...m, folder: f.folder };
        }
        throw new Error(`no message ${id}`);
      },
      async continueList(id) {
        const rest = lists.get(id);
        const messages = rest.shift();
        return { id: rest.length ? id : null, messages };
      },
    },
    addressBooks: {
      list: async () => [...bookList],
      async create({ name }) {
        const id = `book${nextId++}`;
        bookList.push({ id, name, readOnly: false, remote: false });
        contacts.set(id, []);
        return id;
      },
      contacts: {
        list: async (bookId) => {
          calls.list++;
          return contacts.get(bookId) || [];
        },
        async get(id) {
          for (const [parentId, list] of contacts) {
            const c = list.find((x) => x.id === id);
            if (c) return { ...c, parentId };
          }
          return null;
        },
        async query({ searchString }) {
          calls.query++;
          const out = [];
          for (const [parentId, list] of contacts) {
            for (const c of list) {
              if (c.vCard.toLowerCase().includes(searchString)) {
                out.push({ ...c, parentId });
              }
            }
          }
          return out;
        },
        async create(bookId, vCard) {
          const id = `c${nextId++}`;
          contacts.get(bookId).push({ id, vCard });
          return id;
        },
        async update(id, vCard) {
          for (const list of contacts.values()) {
            const c = list.find((x) => x.id === id);
            if (c) c.vCard = vCard;
          }
        },
        async delete(id) {
          for (const list of contacts.values()) {
            const i = list.findIndex((c) => c.id === id);
            if (i >= 0) list.splice(i, 1);
          }
        },
      },
    },
  };
  return { api, store, contacts, bookList, queries, calls };
}
