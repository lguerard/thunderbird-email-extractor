<p align="center">
  <img src="docs/logo.svg" alt="Auto Address Book logo" width="96">
</p>

# Auto Address Book

Auto Address Book is a Thunderbird extension that adds everyone you
exchange e-mail with to your address book, without you lifting a finger.

On first run it reads your existing mail once. After that it adds the
sender of every message you receive, a few seconds after it arrives, and
the recipients of every message you send. An hourly pass catches anything
the live events missed. Each mail account gets its own address book.

## Requirements

- Thunderbird 128 or newer (Manifest V3).
- No other dependency. Node.js 20+ is only needed to run the tests or
  build the package.

## Input and Expected Output

**Input:** the messages in all your mail accounts. RSS and newsgroup
accounts are skipped, and so are Junk, Drafts, Templates and Outbox
folders (and Trash unless you turn it on).

**Output:** one contact per new address, in the address book of the
account the message belongs to. By default each account gets a book of
its own, "Auto Address Book – *account name*", created the first time
there is someone to add. In the settings you can point an account to any
writable book (several accounts may share one), or switch an account off.
Each contact has:

- `FN` and `N`: the display name from the message header, split into
  first and last name ("Doe, John" and "John Doe" both work);
- `EMAIL`: the address, lower-cased;
- `NOTE`: "Added by Auto Address Book", so you can find these contacts
  later.

If someone was first added without a name (a bare address in the
header), the name is filled in the next time a message shows it.

The toolbar button shows how many contacts were added, the progress of a
running scan and the most recently added people.

## Installation

1. Download the latest `.xpi` from the
   [releases page](https://github.com/lguerard/thunderbird-email-extractor/releases).
2. In Thunderbird open *Add-ons and Themes*, click the gear icon, then
   *Install Add-on From File…* and pick the file.
3. The settings page opens. Check them, and the first scan starts within a
   minute.

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| Add contacts automatically | on | Live and hourly adding |
| Address book, per account | own book | Where new contacts go, or off |
| People who write to you | on | Sender of received mail |
| People you write to | on | To, Cc and Bcc of mail you send |
| Everyone else on mail you receive | off | To and Cc of received mail |
| Skip robots | on | Ignores no-reply, bounce, mailer-daemon… |
| Also read the Trash folder | off | Includes Trash in scans |
| Remember deleted contacts | on | A contact you delete stays deleted |
| Never add | empty | Addresses or domains to ignore |

Maintenance buttons: *Scan now*, *Re-read all mail* (ignores previous
scans) and *Remove duplicate contacts*. Right-click a folder and choose
*Add every address in this folder to the address book* to scan just that
folder.

When you delete a contact the extension added, its address goes to the
*Never add* list, so it does not come back with the next message. To undo
everything for an account, delete its "Auto Address Book – …" book (that
does not fill the *Never add* list).

## Detailed Explanation

### Sources of addresses

| Event | API | What is read |
| --- | --- | --- |
| New mail in any folder | `messages.onNewMailReceived` | the new messages |
| You delete a contact | `addressBooks.contacts.onDeleted` | its address |
| You send a message | `compose.onAfterSend` | the saved sent copy |
| Every hour, and 1 min after start | `alarms` | changed folders |
| Folder pane menu | `menus` | the chosen folder, in full |

### Incoming or outgoing?

The folder does not decide. A message whose author is one of your own
identities is outgoing, and its To, Cc and Bcc are collected. This means
sent mail filed in archives counts too. Any other message is incoming,
and its sender is collected. Junk-flagged messages are ignored.

### Received mail and spam

New mail is read 15 seconds after it arrives, then each message is read
again: if the junk filter flagged it, or a filter moved it to Junk or
Trash, its sender is left out.

### One address book per account

A message belongs to the account of its folder. A sent copy whose folder
is unknown belongs to the account owning the sender identity. Contacts
are de-duplicated per destination book: the same person can be in the
book of two accounts. Addresses in books the extension does not write to
(your Personal Address Book, CardDAV books...) are never added again.

### Incremental scans

The extension stores, per folder, the time of the last complete scan and
its message count. The hourly pass skips a folder whose count has not
changed (at most once a day it reads it anyway). Otherwise it only
queries messages dated after the last scan, minus a two-day margin for
mail that arrives late. *Re-read all mail* clears this state.

### Staying light

Extensions run on Thunderbird's main thread, so the work is kept small
and spread out:

- **New mail** costs a few address-book searches (one per new address),
  never a full read of your address books.
- **Big jobs** (first scan, *Re-read all mail*) read each address book
  once, and only past 100 distinct addresses.
- **Long loops pause** for 40 ms after every 100 ms of work, so the
  window stays responsive during the first scan.
- **Writes are batched**: progress and stats at most every 5 seconds;
  deleting a whole address book is handled as one job.
- **Unchanged folders** are skipped by the hourly pass (see above).

On a synthetic mailbox of 50,000 messages and 5,000 contacts, the
extension's own work for the first scan is about a quarter of a second
of CPU, the rest being Thunderbird's message reading; a new message
costs a few milliseconds.

### No duplicates

Before each job the extension reads the e-mail addresses of every local
address book (all `EMAIL` lines of every card, folded or grouped). Jobs
run one after another in a queue, so two scans can never add the same
person twice. If Thunderbird unloads the background page mid-scan, the
folders already done are remembered and the next pass resumes.

### Code layout

```text
src/
├── manifest.json
├── background.js       # wires Thunderbird events to the engine
├── lib/
│   ├── addresses.js    # header parsing, filters (pure)
│   ├── collector.js    # which addresses of a message to keep (pure)
│   ├── vcard.js        # read and build vCards (pure)
│   ├── settings.js     # defaults and storage
│   └── engine.js       # scans, queue, contact creation
├── popup/              # toolbar popup
├── options/            # settings page
├── ui/common.css
└── icons/icon.svg
tests/                  # node:test suites, with a fake Thunderbird API
```

## Development

Run the tests:

```bash
npm test
```

Build the package into `web-ext-artifacts/`:

```bash
npm run build
```

To try it live, open *Tools › Developer Tools › Debug Add-ons* in
Thunderbird, choose *Load Temporary Add-on* and pick `src/manifest.json`.

## License

MIT, see [LICENSE](LICENSE).
