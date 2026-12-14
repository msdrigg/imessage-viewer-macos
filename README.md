# imessage-viewer

Export a one-to-one iMessage conversation from your local macOS Messages
database and render it as a **pixel-faithful mock of the iOS Messages UI** in
HTML/CSS — then capture per-date screenshots.

It reproduces, as closely as possible, what the conversation looks like inside
the Messages app: blue/gray bubbles with tails and grouping, tapback reactions
(including emoji & sticker reactions), replies, **subject lines**, inline
images, rich link previews, **rich app cards** (Apple Cash, Photos slideshows,
Find My, GamePigeon…), file/contact/location chips, **playable voice messages
with their waveform and transcript**, **edit history**, **send-effect labels**,
date separators, and delivered/read receipts.

## What it does

1. **Reads `~/Library/Messages/chat.db`** directly (read-only). It decodes the
   modern `attributedBody` (Apple `typedstream`) format itself, so messages
   whose `text` column is empty are still recovered. The decoder is validated
   against the `text` column at 100% over the entire message history.
2. **Resolves the contact's name & photo** from your macOS Contacts, with a
   `--name` override.
3. **Transcodes attachments** for the web: HEIC/TIFF/etc → JPEG via `sips`,
   video poster frames via `ffmpeg`/`qlmanage`, rich-link preview images, and
   **voice messages** (`.caf`) → playable `.m4a` via `afconvert`, with a real
   amplitude waveform extracted via `ffmpeg`.
4. **Renders** an iMessage-styled HTML document (dark or light). Voice messages
   become an **interactive player** (tap to play/pause, scrub the waveform,
   elapsed-time readout) with Apple's on-device **transcript** shown beneath in
   small, searchable text (it appears in the screenshots too).
5. **Screenshots** each date at Retina resolution: one tall image per day and a
   set of phone-screen-sized pages (broken at message boundaries so bubbles are
   never cut).

## Requirements

- **macOS** (uses `sips`, `qlmanage`, `plutil`, `afconvert`/`afinfo` for voice
  messages; `ffmpeg` optional — used for video posters and real audio
  waveforms, with a graceful fallback when absent).
- **Node.js ≥ 22** (uses the built-in `node:sqlite`).
- **Full Disk Access** for your terminal app so it can read `chat.db` and the
  Contacts databases. (System Settings → Privacy & Security → Full Disk Access.)

## Install

```bash
npm install                 # installs puppeteer
node node_modules/puppeteer/install.mjs   # downloads Chromium (if blocked by npm scripts)
```

## Usage

```bash
# List your 1:1 conversations (address, message count, last date)
node src/cli.js list

# Set CONTACT to a phone number or email address before running the examples.
# Whole-history single HTML file
node src/cli.js export "$CONTACT" --name "Example"

# A date range, plus screenshots of the range
node src/cli.js export "$CONTACT" --from 2026-05-01 --to 2026-06-15 --shots both

# Mass per-date export: one folder per day, each with index.html + screenshots
node src/cli.js days "$CONTACT" --from 2026-06-01 --to 2026-06-15
node src/cli.js days "$CONTACT"                       # entire history, day by day

# Interactive activity chart: messages sent/received per day or per month
node src/cli.js graph "$CONTACT" --by month
node src/cli.js graph "$CONTACT" --by day --chart line --from 2026-01-01
```

The address can be a phone number or an email. All of a contact's handles (SMS + iMessage, multiple numbers) are
merged into one conversation.

### Options

| Flag | Description |
|------|-------------|
| `--name "Display Name"` | Override the header name (otherwise looked up in Contacts) |
| `--no-contacts` | Don't read macOS Contacts; use the raw address |
| `--theme dark\|light` | Render theme (default `dark`) |
| `--from YYYY-MM-DD` / `--to YYYY-MM-DD` | Inclusive date range |
| `--out <dir>` | Output directory (default `./out`) |
| `--shots none\|tall\|pages\|both` | Screenshots: tall per-day image, phone-screen pages, or both (`days` defaults to `both`; `export` defaults to none) |
| `--inline` | Embed images as base64 → a single self-contained HTML file (`export` only) |
| `--by day\|month` | Initial bucket size for `graph` (default `day`; toggle in-page anytime) |
| `--chart bar\|line` | Initial chart type for `graph` (default `bar`; toggle in-page anytime) |
| `--width` / `--height` / `--scale` | Phone logical size & retina factor for screenshots (default `390` × `844` @ `3`) |
| `--db <path>` | Use a different `chat.db` |
| `--copy-db` | Copy the database before reading (use if Messages has it locked) |
| `--no-deleted` | Don't render "Recently Deleted" messages (they're still used to resolve replies to deleted messages) |
| `--gap <minutes>` | Minutes of silence that triggers a new time separator (default `60`) |

## Output layout

```
out/<Contact_Name>/
  assets/                     # transcoded images & posters (shared, cached)
  full.html                   # `export` with no range
  range_<from>_<to>.html      # `export` with a range
  range_..._pages/page-NN.png # `export --shots`
  activity_day.html           # `graph` (interactive; toggles day/month, bar/line)
  days/
    2026-06-15/
      index.html              # browsable, references ../../assets/
      full-day.png            # one tall image of the whole day
      page-01.png … page-NN.png   # phone-screen-sized pages
    2026-06-14/
      …
```

The `assets/` folder is a persistent cache — re-running is fast because images
are only transcoded once.

## Fidelity notes & caveats

- **Dates in separators are absolute** (e.g. *“Sun, Jun 15, 2026 7:53 PM”*)
  rather than relative *“Today/Yesterday”*, which would be meaningless in an
  archive. The styling matches the iMessage separator.
- **Offloaded / missing attachments**: if an image/video/voice message was
  never downloaded to this Mac (common for old messages), the file isn't on
  disk and renders as a small labeled placeholder (e.g. *“Photo · Not
  downloaded”*) — its bytes simply aren't available locally.
- **Voice messages** are exported as playable `.m4a` assets and embedded as an
  interactive player. **Kept** voice messages survive on disk and play; an
  expirable one that was never kept (and has expired) shows an *“Audio Message
  · Not kept · expired”* placeholder instead.
- **Deleted messages**: messages you deleted still live in the Messages
  *Recently Deleted* store for ~30 days. They're rendered inline, faded, with a
  small *“Deleted”* tag (pass `--no-deleted` to hide them). Either way they're
  used to resolve **replies to deleted messages** — the reply still shows, with
  the original quoted (faded) when recoverable, or a *“Deleted message”*
  placeholder when it's gone entirely.
- **Unsent messages** (retracted) render as a centered *“You unsent a
  message.”* note, as in Messages.
- **Edited messages** show the current text plus the prior version(s) beneath in
  small faded italics, and an *“Edited”* tag (decoded from `message_summary_info`).
- **Subject lines** (MMS/iMessage) render as a bold first line above the body.
- **App messages** (Apple Cash, Photos slideshows, Find My, GamePigeon, Business
  Chat…) decode their `payload_data` into a card with the caption/subtitle and
  preview image, instead of a generic chip.
- **Send effects** (invisible ink, loud, confetti, lasers…) can't animate in a
  static render, so the bubble is labeled *“sent with <effect>”* and the text is
  shown normally.
- **Oversized messages**: in paginated screenshots, a single bubble taller than
  one phone screen is sliced across consecutive pages (with a small overlap so no
  line is bisected), rather than being cut off.
- The render targets a **1:1 conversation**. Group chats aren't a goal here, but
  system/group events (name changes, participant add/remove) are labeled if
  encountered.

## How it's structured

```
src/
  cli.js              command-line entry (list / export / days / graph)
  lib/
    typedstream.js    decoder for the attributedBody binary format
    db.js             read-only chat.db queries + chat resolution
    contacts.js       name/photo lookup from AddressBook
    model.js          builds the render model (grouping, reactions, replies, days)
    attachments.js    sips/ffmpeg transcoding + asset cache
    plist.js          plist parser + NSKeyedArchiver unarchiver
    balloons.js       rich-link (LPLinkMetadata) extraction
    styles.js         the iMessage CSS (dark/light)
    render.js         model → HTML
    graph.js          message-activity time series → interactive HTML chart
    screenshots.js    headless-Chromium capture (tall + paginated)
scripts/
  validate_decode.mjs validates the typedstream decoder vs the text column
```

Validate the decoder against your own database any time:

```bash
npm run validate-decode
```
