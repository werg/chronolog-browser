# Benchmarks

One run on 22 December 2026, with Chromium 1200 pixels wide. All members' browsers, the companion and the room ran on one Linux computer, so times leave out the network between people. Sites change, and results with them.

## Opening a page

What the second person's tab received over its direct link, against opening the site in an ordinary browser with an empty cache. `npm run bench` measures this again.

| Site | Shared page, second person | Opened directly | Same data as video of | First content |
| --- | --- | --- | --- | --- |
| Wikipedia, Alan Turing | 711 kB | 876 kB | 4 s | 2.2 s |
| GitHub, facebook/react | 2.07 MB | 1.96 MB | 11 s | 4.5 s |
| Excalidraw | 811 kB | 877 kB | 4 s | 4.3 s |
| react.dev | 947 kB | 1.09 MB | 5 s | 4.3 s |

The video column assumes a sharp 1080p screen share at 1.5 Mbit/s. That is an assumption, not a measurement.

Files are kept between pages, so the next page of the same site costs less: following a link on Wikipedia took 167 kB.

## Using a page

While nobody does anything, each tab says every five seconds that it is still there, in under 100 bytes. Pointers and scrolling are sent while they move, at most 20 times a second. Neither was there when the figures below were taken. Actions, as sent by the person who acted:

| Action | Sent |
| --- | --- |
| Open or close a menu on GitHub | 17 bytes |
| Draw a rectangle in Excalidraw | 1.5 kB |
| Draw a freehand line in Excalidraw | 3.0 kB |
| Add two to-dos in TodoMVC | 0.9 kB |

These are the bytes on the direct link. Each action is also an entry in the room's log, which the app syncs in its own way and which is not counted here. Neither are the page contents that a recorded session puts there.

The hoster sends every page to each other member, so their upload grows with the number of people.
