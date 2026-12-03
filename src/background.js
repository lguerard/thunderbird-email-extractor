/**
 * Background (event page): wires Thunderbird events to the engine.
 *
 * Listeners are registered synchronously at the top level, as required
 * for Manifest V3 event pages that Thunderbird may unload when idle.
 */

import { createEngine } from "./lib/engine.js";
import { loadSettings, saveSettings } from "./lib/settings.js";

const PERIODIC_ALARM = "periodic-scan";
const STARTUP_ALARM = "startup-scan";
const PERIOD_MINUTES = 60;
const MENU_ID = "scan-folder";

const engine = createEngine(messenger);

// A scan that was running when the page was unloaded did not finish; the
// next scan resumes it (folders already done are remembered).
engine.clearStaleStatus();

/**
 * Make sure the hourly alarm exists and queue a scan shortly after start,
 * once accounts have finished loading.
 *
 * @returns {Promise<void>}
 */
async function scheduleScans() {
  if (!(await messenger.alarms.get(PERIODIC_ALARM))) {
    messenger.alarms.create(PERIODIC_ALARM, {
      periodInMinutes: PERIOD_MINUTES,
    });
  }
  messenger.alarms.create(STARTUP_ALARM, { delayInMinutes: 1 });
}

/**
 * Log scan failures instead of leaving unhandled rejections.
 *
 * @param {Promise<any>} promise Job.
 */
function background(promise) {
  promise.catch((e) => console.error("Auto Address Book:", e));
}

messenger.runtime.onInstalled.addListener(async ({ reason }) => {
  await messenger.menus.create({
    id: MENU_ID,
    title: "Add every address in this folder to the address book",
    contexts: ["folder_pane"],
  });
  await scheduleScans();
  if (reason === "install") {
    messenger.runtime.openOptionsPage();
  }
});

messenger.runtime.onStartup.addListener(scheduleScans);

messenger.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PERIODIC_ALARM || alarm.name === STARTUP_ALARM) {
    background(engine.scanAll({ onlyIfEnabled: true }));
  }
});

// New mail in any folder, not only the inbox (monitorAllFolders = true).
messenger.messages.onNewMailReceived.addListener((folder, messageList) => {
  background(engine.handleNewMail(folder, messageList));
}, true);

// Mail you send: add its recipients right away.
messenger.compose.onAfterSend.addListener((tab, sendInfo) => {
  if (sendInfo.error || !sendInfo.messages?.length) return;
  background(engine.handleMessages(sendInfo.messages));
});

// A contact you delete by hand stays deleted.
messenger.addressBooks.contacts.onDeleted.addListener((parentId, id) => {
  background(engine.handleContactDeleted(parentId, id));
});

messenger.menus.onClicked.addListener((info) => {
  if (info.menuItemId !== MENU_ID) return;
  const folders = info.selectedFolders ||
    (info.selectedFolder ? [info.selectedFolder] : []);
  if (folders.length) background(engine.scanFolders(folders));
});

messenger.runtime.onMessage.addListener((message) => {
  switch (message?.type) {
    case "scan":
      // Long job: answer at once, progress goes through storage.
      background(engine.scanAll({ full: !!message.full }));
      return Promise.resolve({ started: true });
    case "removeDuplicates":
      return engine.removeDuplicates();
    case "describeSetup":
      return engine.describeSetup();
    case "getSettings":
      return loadSettings(messenger.storage.local);
    case "saveSettings":
      return saveSettings(messenger.storage.local, message.settings || {});
    default:
      return undefined;
  }
});
