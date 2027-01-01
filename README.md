# Happy New Square

A bingo card for your year: 24 things you want to do, a free square in the middle. Cross them off as they happen, alone or as a race with family and friends.

![A group's board with a finished line](docs/card.png)

[Make a card](https://happy-new-square.youssef3698.workers.dev) or [try the demo](https://youssef3698.github.io/happy-new-square/) with made-up players.

Free, no ads, no accounts. Inspired by [a YouTube short by magnify](https://www.youtube.com/shorts/cy5NJ4cNy1M). This is an independent project, not made or endorsed by the channel.

## Run it

Needs Node 22.19 or newer.

    npm install
    npm run dev     # http://localhost:3000, on Cloudflare's own runtime, data in ./.wrangler
    npm test        # needs Chromium, CHROMIUM=/path/to/it if it's not /usr/bin/chromium

## How it works

- **Alone:** the card stays in the browser's storage. The page makes no API calls, so most visitors only cost static files.
- **Saved:** the card moves to the server and you get a private link. That link is the only key, and only its hash is stored.
- **Groups:** up to 30 people join by invite link. Everyone sees every card but can only change their own. One card per person, shared with all their groups.

The demo is the same page without a server. `node scripts/make-demo.js` rebuilds it into `docs/` after a change.

The rules live in `public/game.js`. The browser runs them for cards on the device, the server for saved ones.

- First finished line wins the bingo prize, first 24 of 24 wins the big one. Winners come from crossing times, so undoing a square can pass a prize on.
- A line finished before joining a group counts from the moment of joining.
- You can cheer for a square someone in your group crossed off. Undoing the square removes its cheers.
- Crossed squares can't be reworded. Changing others after you've started is allowed, and shown to the group.
- A square can count up to a goal and take dated notes. The layout is fixed once you've started.
- Cards open for crossing off from 1 January to 3 January of the next year.

## Limits and data

| Limit | |
| --- | --- |
| New saved cards | 60 an hour per network, 1,000 a day for the whole site (`MAX_NEW_PLAYERS_PER_DAY`) |
| Changes to a card | 200 an hour |
| Groups | 30 people each, 10 per person |
| Unused cards | cleaned up after 400 days |
| Recent changes | cleaned up after 60 days |

Network addresses are only used as a keyed hash that changes daily. "Delete all my data" removes a person's rows at once. Cleanup runs in small steps, at most once an hour when a saved player visits, so there is no cron job.

## Host your own (Cloudflare, free plan)

`wrangler.jsonc` and the links in `public/` point at the original site, so change those first.

1. Run `npx wrangler login`, then `npx wrangler d1 create happy-new-square --jurisdiction eu`. Put the id it prints in `wrangler.jsonc`, in place of the one there.
2. Set `APP_ORIGIN` in `wrangler.jsonc` to your address and in the `og:image` line of `public/index.html`.
3. Read `public/privacy.html` and make it true for you: your contact, host and region.
4. Run `npm run deploy`, then `npx wrangler secret put PEPPER` with a long random value. It scrambles network addresses for the abuse limits. Saving cards fails until it's set.

The free plan allows 100,000 API calls and 100,000 written rows a day. A change to a card writes about 5 rows. It also allows 5 million read rows a day, and a look at a full, busy group of 30 reads about 1,500. Past any of these, saved cards and groups stop until midnight UTC, while cards kept in the browser carry on.

## Licence

[MIT](LICENSE). The fonts have [their own licence](public/fonts/LICENSE.txt) (SIL Open Font License).
