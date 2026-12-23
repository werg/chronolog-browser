# Chronolog Browser

Use one website together: look for a place to stay, find it on the map, go through a feed in a meeting. Everyone in a Chronolog room runs their own live copy of the page, so it is sharp, responds at once and costs far less data than a screen share. What people click and type is passed on and happens in every copy, and everyone sees where the others point. A session can be recorded and played back later, or leave no trace.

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

Then open the shared browser in your call or Desktop, on the same computer, and enter the code the program prints. The view also puts the command together for you: name the site, and say whether your account there may be used. Share from Chrome or Edge. Firefox should work but is not tested, and Safari blocks the connection to the program.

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

## Get it ready, then show it

Sharing starts with the page for you alone; the others read that you are getting it ready. Answer the cookie box, close the pop-ups, sign in, go where you want to begin. Then press **Show everyone**.

- **Refuse cookies** answers cookie boxes for you, always with only what is necessary, on every page while you share. It never agrees to more: a box that offers no such choice stays for you. It is off until you switch it on, and then stays on for the next time.
- **If something still covers the page** when you press **Show everyone**, you are told what, and can go back or show it anyway.
- **The others get that very page**, not a new one: their copies repeat what you did on it, so what you closed is closed and what you filled in is filled in. This goes into the recording too.
- **What came before stays yours:** pages you opened on the way are neither shared nor recorded.
- **If you typed a password on the page**, nobody could repeat that. It then opens anew for everyone, signed in, and what you typed there is dropped.
- **They see it once it is as you have it.** Until their copy has repeated everything, they read that it is opening.
- **You hear whether it arrived.** Each copy is compared with yours. One that came out different opens again by itself, and if that does not help, you are told whose it is.
- **Prepare** takes you back there at any time, for the next site.

## Looking at it together

- **Pointers.** You see where everyone points, with their name, and a ring where they press. Under **People** you can keep yours to yourself.
- **Following.** Whoever comes scrolls along with the person sharing. Scroll by yourself and you are free; **Follow** takes you back, to anyone you like. It goes by what is on the page, so it works between windows of different sizes.
- **Bring everyone here** scrolls everyone to what you have in view. If copies went apart, as maps can, the page opens again for everyone at the address yours has now.
- **Maps.** Dragging and zooming with the wheel move the map for everyone. Scrolling a page with the wheel stays your own.
- **Clean up.** Anyone who may click can point at something that annoys, and it is gone for everyone; the same list puts it back. What has a name of its own on the page stays off on the whole site, also the next time you share it: whoever shares is told so, and can put it back.
- **The address bar** also takes words to search for.
- **People** shows who is here. Who may only watch can still point, and can **Ask for control**.

Pointers and scrolling go over the direct links only. They are never recorded.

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
3. **Actions are shared.** Clicks, typing, drawing and navigation are anchored to page elements and put in one order for everyone: the room's log, or the hoster's tab when nothing is recorded. Letters also travel over the direct link while you type; a stretch of typing is one entry. Pointers and scrolling go over the direct link only, and into no log. Selecting text stays private.
4. **A submission reaches the site once**, from the copy of whoever made it, and everyone gets that answer.
5. **Someone who comes later** opens the same page, with the answers the hoster's copy got, and repeats the actions so far. After that their copy is live too.

Live page contents travel over WebRTC only, with no server in between. A recording is stored where the room's log is.

### Two people at the same moment

You see your own click at once, before its place in the order is known. If someone else's action turns out to come first, and the two can affect each other, your copy starts over out of sight, repeats everything in the agreed order and takes the old one's place, with your scrolling and caret where they were. So everyone ends up with the same page. If you typed a password into it, you get a **Catch up** button instead, since only your computer has that password.

### When copies differ

They may. A feed can load other posts for you than for me. If someone uses something your copy does not have, **Catch up** appears; it opens the page again as it is for the others.

**Just me** lets you use the page alone for a while. Your copy stays as it is, what you do is not shared, nor where you point or scroll, and nothing is submitted. Links and the address bar lead only you. Switch it off to be back with the others at once.

## Who may do what

- **People** decides who may click and type and who may only watch.
- **Submissions by others wait for you**: **Allow once**, **Always allow here** or **Deny**. This covers requests that may change something. A site that changes things on a plain GET request is not caught.
- **Passwords and card fields** are never sent or logged, and only the hoster can fill them in.
- **Where you are signed in**, others get only what your own copy asked for too, and parts of their page can stay empty. Under **People** you can let their copies load from a site with your account. Their pages then work fully, but someone who tampers with their copy could read anything that account can see there.

## Security

- **The site is boxed in.** It runs in a sandboxed frame with no origin, no storage and no network access. It cannot see the app around it.
- **Cookies stay with the companion.** Scripts see only cookies the site itself lets them read. Values of HttpOnly cookies are removed from answers.
- **Private addresses are blocked**, also after redirects and DNS changes, unless you pass `--allow-private-net`.
- **The companion listens on `127.0.0.1`** and needs the code. Ten wrong codes lock it, and the first page that pairs fixes which website may connect.
- **Kept on the sharer's computer:** what was taken off each site, by anyone taking part, with its first words, and whether to refuse cookies. That is in `~/.chronolog-browser/kept.json`; delete the file to forget it all.
- **Members see what the page contains.** Do not open anything you would not show them.
- **The log is permanent.** A recording holds addresses, clicks, typed text and everything the page showed. In a public room anyone can read it. Choose **Do not record** where that is not wanted.
- **Kept out of recordings:** passwords and card fields, cookies of sites you are signed in to, and what a site answers to a submission once a password was typed on the page. What such a page shows afterwards is recorded.

## Limits

- **Half-typed text:** if someone clicks a button that reads a field while another person is still typing in it, what it reads can differ for a moment, until the copies settle on the agreed order.
- **Not shared:** video position, zooming with two fingers on a touch screen, native drag and drop, and file uploads. Pointers do not show inside embedded pages.
- **Maps** zoom by each copy's own clock. A copy that ends up a step off corrects itself, if the map writes its zoom into the address. Otherwise **Bring everyone here** puts it right.
- **Real sites** differ, and change without notice. Tried with two people and no sign-in in December 2026: Google Maps, Airbnb (search and a listing), Booking.com (search results) and a Bluesky profile looked the same on both screens. They took 20 to 50 seconds to open for the person sharing, on a busy computer, and 5 to 18 more for the other. On Google Maps, small things around the map can differ, such as the traffic box. **OpenStreetMap does not work:** its servers refuse the map pictures, because the companion gives itself out as an ordinary browser.
- **Answering a cookie box** may be a submission to the site. When someone else than the person sharing answers it, that waits to be allowed, and until then the box can come back. Better answer it while getting the page ready, or switch on **Refuse cookies**, which knows the usual buttons in English, German, French, Spanish, Portuguese, Italian and Dutch.
- **Sites that check their visitors** run that check in the shared page, as in any browser. Some turn the page away, and then it cannot be shared.
- **Following** goes by where things are on the page. Where a feed shows you other posts than me, it leads to the same spot, not the same post.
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
