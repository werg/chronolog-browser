# Chronolog Browser

Use one website together: look for a place to stay, find it on the map, go through a feed in a meeting. Everyone in a Chronolog room runs their own live copy of the page, so it is sharp, responds at once and costs far less data than a screen share. What people click and type is passed on and happens in every copy, and everyone sees where the others point. A session can be recorded and played back later, or leave no trace.

It is a view inside another app, such as a call or a Chronolog OS Desktop, plus a small companion program on the computer of whoever shares. The program loads the site in a real browser there: Chrome, Chromium, Firefox or Safari's engine.

> Version 0.1 has had no outside security review. Read [the limits](#limits) before you share an account that matters.

Install the package in the app that shows the shared page:

```sh
npm install @chronolog/browser
```

The view and the room topic are `@chronolog/browser/viewer` and `@chronolog/browser/domain`. A canary snapshot is `npm install @chronolog/browser@canary` (`0.1.0-canary.<shortsha>`). [Put it in your app](docs/EMBEDDING.md) shows the binding.

## Share a site

The shared-browser companion is integrated directly into **`tendril`** — no separate CLI installation is needed:

```sh
tendril share https://example.com
```

Then open the shared browser in your call or Desktop, on the same computer, and enter the code `tendril` prints. The view also puts the command together for you: name the site, and say whether your account there may be used. Share from Chrome or Edge. Firefox should work but is not tested, and Safari blocks the connection to the program.

To enable 1-click launching from the view or browser extension, run `tendril share install-handler` once.

### The browser that loads the site

The program opens a browser of its own on your computer, driven with [Playwright](https://playwright.dev). The browser stays headed, so sites see a normal window. Chrome and Chromium move that window aside when the system allows it, and bring it back if a site wants to check who is visiting or you need to sign in. Firefox and Safari’s engine keep the window on screen. Every request to the site comes from there, with that browser's own identity and cookies. Nothing is made up, and the browser does not hide that a program drives it.

| `--browser` | What runs | Comes from |
| --- | --- | --- |
| `chrome` | The Google Chrome you have installed | [google.com/chrome](https://www.google.com/chrome/) |
| `chromium` | Chromium | `npx playwright install chromium` |
| `firefox` | Playwright's build of Firefox, not the one you have installed | `npx playwright install firefox` |
| `safari` | WebKit, the engine of Safari, on any system. The Safari app itself cannot be driven this way | `npx playwright install webkit` |

Without `--browser`, the first of these that is installed. If a site wants to check who is visiting, you are told, and can answer it in that window. The companion stays headed whenever this computer has a display: more sites accept that than a headless browser. `--headless` works without a window, but more sites turn such a browser away.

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

Sharing starts with the page for you alone; the others read that you are getting it ready. Answer the cookie box, close the pop-ups, sign in, go where you want to begin. Then press **Show everyone**. A consent page that stands in front of the site, such as Google’s, is answered with only what is necessary, and the page that follows is the one shared.

- **Refuse cookies** answers cookie boxes for you, always with only what is necessary, on every page while you share. It never agrees to more: a box that offers no such choice stays for you. It is off until you switch it on, and then stays on for the next time.
- **If something still covers the page** when you press **Show everyone**, you are told what, and can go back or show it anyway.
- **The others get that very page**, not a new one: their copies repeat what you did on it, so what you closed is closed and what you filled in is filled in. This goes into the recording too.
- **What came before stays yours:** pages you opened on the way are neither shared nor recorded.
- **If you typed a password on the page**, nobody could repeat that. It then opens anew for everyone, signed in, and what you typed there is dropped.
- **They see it once it is as you have it.** Until their copy has repeated everything, they read that it is opening.
- **You hear whether it arrived.** Each copy is compared with yours. One that came out different opens again by itself, and if that does not help, you are told whose it is.
- **Prepare** takes you back there at any time, for the next site.

## Looking at it together

- **Pointers, Spotlight & Ephemeral Drawing.** You see where everyone points, with their name, and a ring where they press. Off-screen pointers appear as clickable edge pills so you can jump straight to where someone is looking. Click **Point** (or hold **Alt** and click) — or click while watching only — to send a prominent spotlight ring without clicking the page. Click **Draw** to sketch temporary circles or arrows that fade away after 8 seconds. Selecting text stays private unless you click **Highlight for everyone**. Under **People** you can keep your pointer to yourself.
- **Shared tabs, Pins & Back/Forward.** Open multiple pages side-by-side with **+** (and links that open a new tab open in the shared tab bar instead of replacing your search results). Back and Forward work across both single-page navigation and full page loads. Use **Pins** to save favorite rentals, flights, posts, or albums to a shared shortlist with notes and 👍 voting.
- **Following & Match Screen.** Whoever comes scrolls along with the person sharing. Scroll by yourself and you are free; **Follow** takes you back, to anyone you like. Click **Match screen** to match the sharer's exact screen width so responsive menus and grids line up 1-for-1 (especially helpful when guiding a relative on a smaller laptop).
- **Host DOM Mirror & Browser Extension.** If a strict site turns away shared browsing or a personalized social feed diverges across copies, switch on **Mirror my exact view** (under **People** or in the site dialog) to stream a crisp script-free DOM view straight from the sharer's browser with remote input forwarding. You can also load the unpacked `extension/` in Chrome/Edge/Firefox to share or mirror any already-open tab in 1 click, or run `tendril share install-handler` to enable 1-click `tendril://share?...` launching.
- **Data Saver & P2P Blob Mesh.** Under **People**, switch on **Data saver** to downscale large 4K photos to crisp WebP before sending, and critical CSS/JS/HTML is prioritized ahead of background media. In larger meetings, guests automatically swarm SHA-256-verified blobs peer-to-peer across the room's WebRTC mesh to save the hoster's upload.
- **Clean up & Privacy Blur.** Anyone who may click can point at something to remove it, **Blur something** to redact emails/booking refs/balances without breaking layout, unlock a scroll-locked page, and put items back.
- **People & Seamless Handoff.** Shows who is here, who is following whom, and which sites are allowed without asking (with one-click **Revoke**). The sharer can click **Hand off** next to anyone present to pass hosting cleanly without losing the room or shortlist. Who may only watch can still spotlight and draw, and can **Ask for control**. During recorded sessions, **Mark** bookmarks key moments for one-click chapter/moment jumping in **Recordings**.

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

1. **The companion loads the site in a real browser** on the hoster's computer. The page runs there as it would for a person: scripts, styles, pictures and the requests the page makes by itself. Cookie notices, annoyances, ads and trackers are left out with the EasyList and uBlock Origin lists, for every copy. What is shared is the DOM the hoster is looking at, the files that produced it, the answers the page got, and the listeners and timers those scripts installed. Each file goes to each person once.
2. **Every copy is live.** It starts from that DOM, then hooks in the scripts that drove the page, so maps, feeds, booking and articles stay interactive. Files the hoster's browser already loaded are reused. Its requests go through the hoster's browser. Answers the hoster's browser already got are reused. Copies that ask for the same thing within three seconds share one answer, also from windows of different sizes.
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
- **Not shared:** zooming with two fingers on a touch screen and file uploads (only the hoster can choose files from their computer). Pointers do not show inside embedded pages.
- **Maps** zoom by each copy's own clock. A copy that ends up a step off corrects itself, if the map writes its zoom into the address. Otherwise **Bring everyone here** puts it right.


- **Answering a cookie box** may be a submission to the site. When someone else than the person sharing answers it, that waits to be allowed, and until then the box can come back. Better answer it while getting the page ready, or switch on **Refuse cookies**, which knows the usual buttons in English, German, French, Spanish, Portuguese, Italian and Dutch.
- **Sites that check their visitors** do so in the browser that loads them, or in the shared page. The companion lets such a check run and does nothing to get around it. Some sites turn the page away, and then it cannot be shared.
- **Not quite like a visit by hand:** after the page has loaded, later pictures and scripts a copy asks for go out as `fetch`. An embedded page that was already on the hoster's page is reused from that load; one that opens later is loaded as a page of its own. A strict site can notice.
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
