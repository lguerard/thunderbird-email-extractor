/**
 * Popup: shows what the extension has done and starts manual scans.
 */

const $ = (id) => document.getElementById(id);

/**
 * Render the scan status line.
 *
 * @param {object | undefined} status Stored scan status.
 */
function renderStatus(status) {
  const el = $("status");
  el.className = "muted";
  $("scan").disabled = !!status?.running;
  if (!status) {
    el.textContent = "";
  } else if (status.running) {
    const where = status.folder ? ` in ${status.folder}` : "";
    el.textContent = `Scanning${where}… ${status.messages || 0} ` +
      `messages read, ${status.added || 0} contacts added.`;
  } else if (status.interrupted) {
    el.textContent = "The last scan was interrupted. It resumes at the " +
      "next hourly pass, or click Scan now.";
  } else if (status.error) {
    el.className = "err";
    el.textContent = `Last scan failed: ${status.error}`;
  } else if (status.finished) {
    el.className = "ok";
    const renamed = status.renamed ? `, ${status.renamed} names filled in` :
      "";
    el.textContent = `Done: ${status.added} new contacts${renamed} from ` +
      `${status.messages} messages.`;
  }
}

/**
 * Render totals and the list of recently added contacts.
 *
 * @param {object | undefined} stats Stored stats.
 */
function renderStats(stats) {
  $("total").textContent = String(stats?.totalAdded || 0);
  $("lastScan").textContent = stats?.lastScan ?
    new Date(stats.lastScan).toLocaleString([], {
      dateStyle: "short",
      timeStyle: "short",
    }) :
    "never";
  const list = $("recent");
  list.replaceChildren();
  for (const c of stats?.recent || []) {
    const li = document.createElement("li");
    li.textContent = c.name || c.email;
    li.title = c.email;
    const detail = [c.name ? c.email : "", c.account].filter(Boolean);
    if (detail.length) {
      const small = document.createElement("small");
      small.textContent = detail.join(" · ");
      li.append(small);
    }
    list.append(li);
  }
  $("empty").hidden = !!stats?.recent?.length;
}

/**
 * Show whether automatic adding is on.
 *
 * @param {object} settings Settings.
 */
function renderMode(settings) {
  const badge = $("mode");
  badge.textContent = settings.autoAdd ? "Automatic" : "Paused";
  badge.className = "badge " + (settings.autoAdd ? "on" : "off");
}

/**
 * Load everything and keep it in sync with storage.
 *
 * @returns {Promise<void>}
 */
async function init() {
  const stored = await messenger.storage.local.get(["stats", "scanStatus"]);
  renderStats(stored.stats);
  renderStatus(stored.scanStatus);
  renderMode(await messenger.runtime.sendMessage({ type: "getSettings" }));

  messenger.storage.local.onChanged.addListener((changes) => {
    if (changes.stats) renderStats(changes.stats.newValue);
    if (changes.scanStatus) renderStatus(changes.scanStatus.newValue);
    if (changes.settings) renderMode(changes.settings.newValue);
  });

  $("scan").addEventListener("click", async () => {
    $("scan").disabled = true;
    await messenger.runtime.sendMessage({ type: "scan" });
  });
  $("options").addEventListener("click", () => {
    messenger.runtime.openOptionsPage();
    window.close();
  });
}

init();
