<p align="center">
  <img src="docs/logo.svg" alt="Auto Address Book logo" width="96">
</p>

# Auto Address Book

Auto Address Book is a Thunderbird extension that adds everyone you
exchange e-mail with to your address book, without you lifting a finger.

On first run it reads your existing mail once. After that it adds the
sender of every new message as it arrives, and the recipients of every
message you send. An hourly pass catches anything the live events missed.
An address that is already in any of your address books is never added
again.

## Requirements

- Thunderbird 128 or newer (Manifest V3).
- No other dependency. Node.js 20+ is only needed to run the tests or
  build the package.

## Input and Expected Output

**Input:** the messages in all your mail accounts. RSS and newsgroup
accounts are skipped, and so are Junk, Drafts, Templates and Outbox
folders (and Trash unless you turn it on).

**Output:** one contact per new address, written by default to an address
book called "Auto Address Book" that the extension creates for you. You
can pick another writable address book in the settings. Each contact has:

- `FN` and `N`: the display name from the message header, split into
  first and last name ("Doe, John" and "John Doe" both work);
- `EMAIL`: the address, lower-cased;
- `NOTE`: "Added by Auto Address Book", so you can find these contacts later.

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
| Address book | own book | Where new contacts go |
| People who write to you | on | Sender of received mail |
| People you write to | on | To, Cc and Bcc of mail you send |
| Everyone else on mail you receive | off | To and Cc of received mail |
| Skip robots | on | Ignores no-reply, bounce, mailer-daemon… |
| Also read the Trash folder | off | Includes Trash in scans |
| Never add | empty | Addresses or domains to ignore |

Maintenance buttons: *Scan now*, *Re-read all mail* (ignores previous
scans) and *Remove duplicate contacts*. Right-click a folder and choose
*Add every address in this folder to the address book* to scan just that
folder.

To undo everything, delete the "Auto Address Book" address book.

## Detailed Explanation

### Sources of addresses

| Event | API | What is read |
| --- | --- | --- |
| New mail in any folder | `messages.onNewMailReceived` | the new messages |
| You send a message | `compose.onAfterSend` | the saved sent copy |
| Every hour, and 1 min after start | `alarms` | all folders |
| Folder pane menu | `menus` | the chosen folder, in full |

### Incoming or outgoing?

The folder does not decide. A message whose author is one of your own
identities is outgoing, and its To, Cc and Bcc are collected. This means
sent mail filed in archives counts too. Any other message is incoming,
and its sender is collected. Junk-flagged messages are ignored.

### Incremental scans

The extension stores, per folder, the time of the last complete scan.
The next scan only queries messages dated after that time minus a
seven-day margin (for mail that arrives late). This makes the hourly
pass cheap. *Re-read all mail* clears this state.

### No duplicates

Before each job the extension reads the e-mail addresses of every local
address book (all `EMAIL` lines of every card, folded or grouped). It
adds an address only if it is not already there. Jobs run one after
another in a queue, so two scans can never add the same person twice.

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
