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
 * Fill the form from the stored settings.
 *
 * @returns {Promise<void>}
 */
async function load() {
  const [settings, books] = await Promise.all([
    ask({ type: "getSettings" }),
    ask({ type: "listBooks" }),
  ]);
  const select = $("targetBookId");
  for (const book of books) {
    if (book.name === "Auto Address Book") continue;
    select.append(new Option(book.name, book.id));
  }
  for (const el of form.elements) {
    if (!(el.name in settings)) continue;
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
  const settings = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    settings[el.name] = el.type === "checkbox" ? el.checked : el.value;
  }
  await ask({ type: "saveSettings", settings });
  $("saved").textContent = "Saved.";
  setTimeout(() => ($("saved").textContent = ""), 1500);
}

form.addEventListener("change", save);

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
