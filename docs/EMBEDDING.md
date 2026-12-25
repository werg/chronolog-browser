# Put a shared browser in your app

If your app runs on a Chronolog log and links its members over WebRTC, they can use a website together inside it. No extra service is needed.

## Add it

Bind the topic where your app declares its reducers:

```js
import { browserImports, browserTopics } from 'chronolog-browser/domain';

export const imports = { ...myImports, ...browserImports };
export const topics = { ...myTopics, ...browserTopics };
```

Publish this binding before the view is used. Until then the view says it is not set up in this room.

Mount the view:

```js
import { mountSharedBrowser } from 'chronolog-browser/viewer';

const view = mountSharedBrowser(element, {
  session: attachment.session,
  links: attachment.rtc,                     // the page's direct links to other members
  label: 'Ada',                              // this person's name
  nameOf: device => names.get(device),       // others' names, by device key
  canWrite: () => mayWrite,
});
view.destroy();
```

| Option | Meaning |
| --- | --- |
| `session` | The log session. Needs `submit`, `readView`, `onChange` and `publicKeyHex`. Recording and playing back also need `content` and `history`; sharing without a record needs `signals` and `isWriter`. A page's session has them all, and the view offers only the modes that work |
| `links` | `attachment.rtc` of a page, or anything with its `peers`, `getPeer`, `onPeer` and `connect`. Without it only the hoster sees the page |
| `topic` | If you bind the reducer under another name than `browser` |
| `isPublic` | Only if your session cannot say who reads the room. While that is unknown, the view warns before sharing |
| `command` | The command shown to whoever wants to share. If it has `https://example.com` in it, the view asks for the site and puts it there |
| `search` | Where words typed into the address bar are looked up, with `%s` for the words. DuckDuckGo by default |

The view is one file with no imports. It works in a Shadow DOM and follows `--ds-*` design tokens. An app that cannot install the package can copy it:

```sh
npm run build && node scripts/vendor-into.mjs ../my-app/vendor
```

**If your app sets a Content-Security-Policy**, the shared page inherits it and most sites will not run. The policy has to allow `script-src 'unsafe-inline' 'unsafe-eval' blob: data:`, `blob:` and `data:` for styles, images, fonts, media, workers and frames, and `connect-src ws://127.0.0.1:*` for the hoster. If members should be able to load public parts of a page straight from the site, it also needs `connect-src https:`; without it they come from the hoster. The shared page gets a stricter policy of its own on top.

## What happens in the room

1. Someone runs `tendril share https://example.com` on their computer and types the code into the view.
2. They choose **Record it** or **Do not record**. Members with write access join; in a public room they choose **Join in** first.
3. Whoever shares has the page alone until they press **Show everyone**. The program on their computer keeps it from the others until then, and nothing of it goes into the log.
4. The others' tabs open two streams to the hoster's tab, `app:browser` and `app:browser-bulk`. The page comes over those.
5. Every action gets its place in one order, and every copy ends up as if all had happened in that order.
6. Pointers, scrolling and who is here go over the same streams, and nowhere else.

| | Recorded | Not recorded |
| --- | --- | --- |
| The order comes from | Your log's `browser` topic: one signed entry per action | The hoster's tab, which runs the same reducer in memory |
| Who hosts, which page | In the topic | Announced with `signals`, which the log does not store |
| Page contents | Packs in the log's content store (`content.put`), and an entry in the topic for each | Nowhere |

Recordings take space in your room: about what the page took to load, once per file and sharing, and at most 96 MB per page.

If the hoster reloads, the program keeps the page and the same code reconnects. If the hoster is gone, others can share a browser of their own instead.

## Run the companion from Node

```js
import { share } from 'chronolog-browser/companion';

const shared = await share({
  url: 'https://example.com',
  browser: { name: 'firefox', headless: true },   // optional: chrome, chromium, firefox or safari. Headed is the default when a display exists; headless is turned away by more sites.
  keepIn: '/home/ada/.my-app/kept.json',   // optional: clean-ups and settings, for the next time
});
console.log(shared.code, shared.port);   // to enter in the view
await shared.close();
```
