# Chronolog Browser

Use one website together. Everyone in a Chronolog room runs their own live copy of the page, so it is sharp, responds at once and costs far less data than a screen share. What people click and type is passed on and happens in every copy. A session can be recorded and played back later, or leave no trace.

It is a view inside another app, such as a call or a Chronolog OS Desktop, plus a small companion program on the computer of whoever shares.

> Version 0.1 is not published to npm and has had no outside security review. Read [the limits](#limits) before you share an account that matters.

## Share a site

You need Node.js 22 or later. In this repository:

```sh
npm install
npm run build
npm link      # puts `chronolog-browser` on your PATH
chronolog-browser share https://example.com
```

Then open the shared browser in your call or Desktop, on the same computer, and enter the code the program prints. Share from Chrome or Edge. Firefox should work but is not tested, and Safari blocks the connection to the program.

| You want to | Use |
| --- | --- |
| Use your login on a site | `--allow-creds https://example.com` with `--profile` or `--cdp` |
| Let it be read there, never submitted | `--allow-creds https://example.com=read-only` |
| Sign in in a window opened for this | `--profile` |
| Use the Chrome you already have open | `--cdp`, after starting Chrome with remote debugging |
| Let others submit without asking you | `--no-write-approval` |
| Share a site on your own network | `--allow-private-net` |
| Pretty-print shared scripts so others can read them | `--readable` |
| Keep the fast rewrite-only share path | `--fast` (default) |

## Recorded, or not

Whoever shares chooses when they start, and everyone sees which it is.

| | **Record it** | **Do not record** |
| --- | --- | --- |
| Actions | In the room's log | Only between the open tabs |
| Page contents | In the room's log, encrypted like its other contents | Only between the open tabs |
| Afterwards | Anyone in the room can play it back under **Recordings** | Nothing is left, not even that it happened |
| Someone comes later | They catch up from the log | They catch up from the hoster's tab |

A recording is the page itself, not a video: it runs again in the same sandbox, gets the answers it got then, and never asks the site for anything. You can step through it action by action, or play it.

## How it works

```
 site ⇄ companion ⇄ hoster's tab ⇄ (WebRTC) ⇄ everyone else's tab
                          └──────── the room's log ────────┘
```

1. **The companion loads the site** and rewrites its HTML, CSS and scripts so that they run in a sandbox. Each file goes to each person once.
2. **Every copy is live.** It runs the site's own scripts and asks the site for data by itself. Its requests go through the hoster's computer. Copies that ask for the same thing within three seconds share one answer.
3. **Actions are shared.** Clicks, typing, drawing and navigation are anchored to page elements and put in one order for everyone: the room's log, or the hoster's tab when nothing is recorded. Letters also travel over the direct link while you type; a stretch of typing is one entry. Scrolling, hovering and selecting text stay private.
4. **A submission reaches the site once**, from the copy of whoever made it, and everyone gets that answer.
5. **Someone who comes later** opens the same page, with the answers the hoster's copy got, and repeats the actions so far. After that their copy is live too.

Live page contents travel over WebRTC only, with no server in between. A recording is stored where the room's log is.

### Two people at the same moment

You see your own click at once, before its place in the order is known. If someone else's action turns out to come first, and the two can affect each other, your copy starts over out of sight, repeats everything in the agreed order and takes the old one's place, with your scrolling and caret where they were. So everyone ends up with the same page. If you typed a password into it, you get a **Catch up** button instead, since only your computer has that password.

### When copies differ

They may. A feed can load other posts for you than for me. If someone uses something your copy does not have, **Catch up** appears; it opens the page again as it is for the others.

**Just me** lets you use the page alone for a while. Your copy stays as it is, what you do is not shared, and nothing is submitted. Links and the address bar lead only you. Switch it off to be back with the others at once.

## Who may do what

- **People** decides who may click and type and who may only watch.
- **Submissions by others wait for you**: **Allow once**, **Allow here** or **Deny**. This covers requests that may change something. A site that changes things on a plain GET request is not caught.
- **Passwords and card fields** are never sent or logged, and only the hoster can fill them in.
- **Where you are signed in**, others get only what your own copy asked for too, and parts of their page can stay empty. Under **People** you can let their copies load from a site with your account. Their pages then work fully, but someone who tampers with their copy could read anything that account can see there.

## Security

- **The site is boxed in.** It runs in a sandboxed frame with no origin, no storage and no network access. It cannot see the app around it.
- **Cookies stay with the companion.** Scripts see only cookies the site itself lets them read. Values of HttpOnly cookies are removed from answers.
- **Private addresses are blocked**, also after redirects and DNS changes, unless you pass `--allow-private-net`.
- **The companion listens on `127.0.0.1`** and needs the code. Ten wrong codes lock it, and the first page that pairs fixes which website may connect.
- **Members see what the page contains.** Do not open anything you would not show them.
- **The log is permanent.** A recording holds addresses, clicks, typed text and everything the page showed. In a public room anyone can read it. Choose **Do not record** where that is not wanted.
- **Kept out of recordings:** passwords and card fields, cookies of sites you are signed in to, and what a site answers to a submission once a password was typed on the page. What such a page shows afterwards is recorded.

## Limits

- **Half-typed text:** if someone clicks a button that reads a field while another person is still typing in it, what it reads can differ for a moment, until the copies settle on the agreed order.
- **Not shared:** video position, wheel zoom, native drag and drop, and file uploads.
- **Storage starts from the hoster's.** Copies open with the hoster's `localStorage` and `sessionStorage`. Later writes from the hoster's copy are kept for the next open. IndexedDB does not survive a reload.
- **Recordings** stop taking in contents after 96 MB per page. A page that draws from the time or chance outside the usual browser functions can look different when played back.
- **A second tab of the hoster's browser profile** cannot follow, since a device does not link to itself.
- **Strict networks** need a TURN server from the app; there is no other fallback.

[Benchmarks](docs/BENCHMARKS.md) · [Put it in your app](docs/EMBEDDING.md)

## Development

```sh
npm run typecheck
npm run test:unit
npm run test:e2e     # once before: npx playwright install chromium
npm run bench        # visits public websites
```

| Path | Contents |
| --- | --- |
| `src/companion` | The program: requests, cookies, approvals, connections, the local bridge |
| `src/rewriter` | Makes HTML, CSS and scripts run in the sandbox |
| `src/page` | What runs inside the page: its surroundings, noticing actions and repeating them |
| `src/client` | The view: the room, direct links, copies, recording and playing back |
| `src/reducer.ts` | The topic: who hosts, who may act, the open page and its actions. The hoster's tab runs the same code when nothing is recorded |
