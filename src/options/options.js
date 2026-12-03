/**
 * Options page: edit settings (saved on every change) and run
 * maintenance tasks.
 */

const form = document.getElementById("form");
const $ = (id) => document.getElementById(id);

/**
 * Send a message to the background page.
 *
 * @param {object} message Message.
 * @returns {Promise<any>} Reply.
 */
function ask(message) {
  return messenger.runtime.sendMessage(message);
}

/**
 * Add one address book picker per account.
 *
 * @param {object} setup {accounts, books} from the background.
 * @param {object} accountBooks Saved choice per account.
 */
function renderAccounts(setup, accountBooks) {
  const container = $("accounts");
  container.replaceChildren();
  for (const account of setup.accounts) {
    const label = document.createElement("span");
    label.textContent = account.name;
    const select = document.createElement("select");
    select.dataset.account = account.id;
    select.setAttribute("aria-label", `Address book for ${account.name}`);
    select.append(new Option(`Its own: “${account.ownBook}”`, ""));
    for (const book of setup.books) {
      if (book.name === account.ownBook) continue;
      select.append(new Option(book.name, book.id));
    }
    select.append(new Option("Don’t add contacts from this account", "off"));
    select.value = accountBooks[account.id] || "";
    if (select.selectedIndex < 0) select.value = "";
    container.append(label, select);
  }
}

/**
 * Fill the form from the stored settings.
 *
 * @returns {Promise<void>}
 */
async function load() {
  const [settings, setup] = await Promise.all([
    ask({ type: "getSettings" }),
    ask({ type: "describeSetup" }),
  ]);
  renderAccounts(setup, settings.accountBooks || {});
  for (const el of form.elements) {
    if (!el.name || !(el.name in settings)) continue;
    if (el.type === "checkbox") el.checked = !!settings[el.name];
    else el.value = settings[el.name];
  }
}

/**
 * Save the whole form.
 *
 * @returns {Promise<void>}
 */
async function save() {
  const settings = { accountBooks: {} };
  for (const el of form.elements) {
    if (el.dataset.account) {
      if (el.value) settings.accountBooks[el.dataset.account] = el.value;
    } else if (el.name) {
      settings[el.name] = el.type === "checkbox" ? el.checked : el.value;
    }
  }
  await ask({ type: "saveSettings", settings });
  $("saved").textContent = "Saved.";
  setTimeout(() => ($("saved").textContent = ""), 1500);
}

form.addEventListener("change", save);

// Keep the exclusion list in sync when a deleted contact is added to it.
messenger.storage.local.onChanged.addListener((changes) => {
  const next = changes.settings?.newValue;
  if (next && document.activeElement !== $("exclusions")) {
    $("exclusions").value = next.exclusions;
  }
});

$("scan").addEventListener("click", async () => {
  await ask({ type: "scan" });
  $("result").textContent = "Scan started. Follow it from the toolbar button.";
});

$("fullScan").addEventListener("click", async () => {
  await ask({ type: "scan", full: true });
  $("result").textContent =
    "Re-reading all mail. Follow it from the toolbar button.";
});

$("dedupe").addEventListener("click", async () => {
  const ok = confirm("Delete duplicate contacts (same single address in " +
    "the same address book)? The most complete card is kept.");
  if (!ok) return;
  $("result").textContent = "Looking for duplicates…";
  const { removed } = await ask({ type: "removeDuplicates" });
  $("result").textContent = `${removed} duplicate contacts removed.`;
});

load();
