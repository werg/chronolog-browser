# Chronolog Browser

Use one website together: look for a place to stay, find it on the map, go through a feed in a meeting. Everyone in a Chronolog room runs their own live copy of the page, so it is sharp, responds at once and costs far less data than a screen share. What people click and type is passed on and happens in every copy, and everyone sees where the others point. A session can be recorded and played back later, or leave no trace.

It is a view inside another app, such as a call or a Chronolog OS Desktop, plus a small companion program on the computer of whoever shares. The program loads the site in a real browser there: Chrome, Chromium, Firefox or Safari's engine.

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

### The browser that loads the site

The program opens a browser of its own on your computer, driven with [Playwright](https://playwright.dev), and leaves its window open while you share. Every request to the site comes from there, with that browser's own identity and cookies. Nothing is made up, and the browser does not hide that a program drives it.

| `--browser` | What runs | Comes from |
| --- | --- | --- |
| `chrome` | The Google Chrome you have installed | [google.com/chrome](https://www.google.com/chrome/) |
| `chromium` | Chromium | `npx playwright install chromium` |
| `firefox` | Playwright's build of Firefox, not the one you have installed | `npx playwright install firefox` |
| `safari` | WebKit, the engine of Safari, on any system. The Safari app itself cannot be driven this way | `npx playwright install webkit` |

Without `--browser`, the first of these that is installed. If a site wants to check who is visiting, you are told, and can answer it in that window. `--headless` works without a window, but more sites turn such a browser away.

### Options

| You want to | Use |
| --- | --- |
| Use your login on a site | `--allow-creds https://example.com` with `--profile` or `--cdp` |
| Let it be read there, never submitted | `--allow-creds https://example.com=read-only` |
| Sign in in the window that opens, and stay signed in | `--profile` |
| Use the Chrome you already have open, with its sign-ins | `--cdp`, after starting Chrome with remote debugging |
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
 site ⇄ real browser ⇄ companion ⇄ hoster's tab ⇄ (WebRTC) ⇄ everyone else's tab
                                         └──────── the room's log ────────┘
```

1. **The companion loads the site in a real browser** on the hoster's computer. Pages are opened in a tab of it; what a page then asks for is asked for from a tab at the same address, so cookies and the rules between sites are the browser's own. The companion rewrites the HTML, CSS and scripts so that they run in a sandbox. Each file goes to each person once.
2. **Every copy is live.** It runs the site's own scripts and asks the site for data by itself. Its requests go through the hoster's browser. Copies that ask for the same thing within three seconds share one answer, also from windows of different sizes.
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
- **Your upload** carries only what the others cannot get themselves. Their tabs load public scripts, styles, pictures and videos straight from the site; from you come the page, what your sign-in shows, and the small changes that make a script run here. The site then sees the others' internet addresses and which app they use; they are told so. If you do not want that, open **People** and switch off **Others load public parts of the page straight from the site**; it then stays off for the next time, and everything goes through your upload.
- **Passwords and card fields** are never sent or logged, and only the hoster can fill them in.
- **Where you are signed in**, others get only what your own copy asked for too, and parts of their page can stay empty. Under **People** you can let their copies load from a site with your account. Their pages then work fully, but someone who tampers with their copy could read anything that account can see there.

## Security

- **The site is boxed in.** It runs in a sandboxed frame with no origin, no storage and no network access. It cannot see the app around it.
- **Cookies stay in the hoster's browser.** Scripts see only cookies the site itself lets them read. Values of HttpOnly cookies are removed from answers.
- **Private addresses are blocked**, also after redirects and DNS changes, unless you pass `--allow-private-net`. The browser has no other way out than through this check. A Chrome used with `--cdp` does for the sites you lend: what it gets from a private address is withheld, but a redirect can still make it ask there.
- **Only the hoster's computer talks to the site**, except for files that anyone can load: scripts, styles, pictures, fonts, sound and video. The others' tabs load those by themselves, unless the hoster switches that off. Scripts and styles have to be rewritten before they can run here, so for those the hoster sends the changes. The site's scripts still have no network access. The tabs send no cookies, take nothing from sites where the hoster is signed in, and use only what comes out exactly as the hoster has it. Anything else still comes from the hoster.
- **Your sign-ins are used for the sites you name, and nowhere else.** Everything else loads signed out, apart from your profile.
- **The companion listens on `127.0.0.1`** and needs the code. Ten wrong codes lock it, and the first page that pairs fixes which website may connect.
- **Kept on the sharer's computer:** what was taken off each site, by anyone taking part, with its first words, whether to refuse cookies, and whether the others load public parts by themselves. That is in `~/.chronolog-browser/kept.json`; delete the file to forget it all.
- **Members see what the page contains.** Do not open anything you would not show them.
- **The log is permanent.** A recording holds addresses, clicks, typed text and everything the page showed. In a public room anyone can read it. Choose **Do not record** where that is not wanted.
- **Kept out of recordings:** passwords and card fields, cookies of sites you are signed in to, and what a site answers to a submission once a password was typed on the page. What such a page shows afterwards is recorded.

## Limits

- **Half-typed text:** if someone clicks a button that reads a field while another person is still typing in it, what it reads can differ for a moment, until the copies settle on the agreed order.
- **Not shared:** video position, zooming with two fingers on a touch screen, native drag and drop, and file uploads. Pointers do not show inside embedded pages.
- **Maps** zoom by each copy's own clock. A copy that ends up a step off corrects itself, if the map writes its zoom into the address. Otherwise **Bring everyone here** puts it right.
- **Real sites** differ, and change without notice. Tried in December 2026 with two people, no sign-in, and Chrome:

  | | |
  | --- | --- |
  | The same on both screens | Airbnb, Booking, Google Maps, Google Flights, Google Hotels, YouTube, Bluesky, X |
  | The same, behind the site's own sign-in window | Instagram, LinkedIn, Pinterest. Close the window or take it off with **Clean up**, or share with your sign-in |
  | Do not work | TikTok profiles stay empty. Reddit, Vrbo, Expedia and Tripadvisor turn away browsers that a program drives |

- **Answering a cookie box** may be a submission to the site. When someone else than the person sharing answers it, that waits to be allowed, and until then the box can come back. Better answer it while getting the page ready, or switch on **Refuse cookies**, which knows the usual buttons in English, German, French, Spanish, Portuguese, Italian and Dutch.
- **Sites that check their visitors** do so in the browser that loads them, or in the shared page. The companion lets such a check run and does nothing to get around it. Some sites turn the page away, and then it cannot be shared.
- **Not quite like a visit by hand:** pictures and scripts are asked for by the browser's `fetch`, not by a tag, and embedded pages are opened as pages of their own. A strict site can notice.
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
COMPANION=firefox npm test   # the site loads in chrome, chromium, firefox or safari
npm run bench        # visits public websites
```

| Path | Contents |
| --- | --- |
| `src/companion` | The program: the browser it drives, who may ask for what, the local bridge |
| `src/rewriter` | Makes HTML, CSS and scripts run in the sandbox |
| `src/page` | What runs inside the page: its surroundings, noticing actions and repeating them |
| `src/client` | The view: the room, direct links, copies, recording and playing back |
| `src/reducer.ts` | The topic: who hosts, who may act, the open page and its actions. The hoster's tab runs the same code when nothing is recorded |
