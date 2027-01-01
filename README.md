# Happy New Square

A bingo card for your year: 24 things you want to do, a free square in the middle. Cross them off as they happen, alone or as a race with family and friends.

![A group's board with a finished line](docs/card.png)

Free, no ads, no accounts. Inspired by [a YouTube short by magnify](https://www.youtube.com/shorts/cy5NJ4cNy1M). This is an independent project, not made or endorsed by the channel.

## Run it

Needs Node 22 or newer.

    npm install
    npm run dev     # http://localhost:3000, data in ./.data
    npm test        # needs Chromium, CHROMIUM=/path/to/it if it's not /usr/bin/chromium

## How it works

- **Alone:** the card stays in the browser's storage. The page makes no API calls, so most visitors only cost static files.
- **Saved:** the card moves to the server and you get a private link. That link is the only key, and only its hash is stored.
- **Groups:** up to 30 people join by invite link. Everyone sees every card but can only change their own. One card per person, shared with all their groups.

The rules live in `public/game.js`. The browser runs them for cards on the device, the server for saved ones.

- First finished line wins the bingo prize, first 24 of 24 wins the big one. Winners come from crossing times, so undoing a square can pass a prize on.
- A line finished before joining a group counts from the moment of joining.
- Crossed squares can't be reworded. Changing others after you've started is allowed, and shown to the group.
- A square can count up to a goal and take dated notes. The layout is fixed once you've started.
- Cards open for crossing off from 1 January to 3 January of the next year.

## Limits and data

| Limit | |
| --- | --- |
| New saved cards | 60 an hour per network, 20,000 a day for the whole site (`MAX_NEW_PLAYERS_PER_DAY`) |
| Changes to a card | 600 an hour |
| Groups | 30 people each, 10 per person |
| Unused cards | deleted after 400 days |
| Recent changes | deleted after 60 days |

Network addresses are only used as a keyed hash that changes daily. "Delete all my data" removes a person's rows at once. Cleanup runs on the first visit of a saved player each day, so there is no cron job.

## Host your own (Vercel and Postgres)

1. Replace `example.com` and `github.com/example` in `public/index.html`, `public/privacy.html` and `public/app.js`. `npm run launch-check` lists what's left, and a production deploy stops until it's done.
2. Read `public/privacy.html` and make it true for you: your contact address, hosts and region.
3. Set `DATABASE_URL` (pooled) and `APP_ORIGIN`, then run `vercel --prod`. Each deploy creates any missing tables.

On another host, make sure your proxy sets `x-real-ip` itself. The abuse limits rely on it.

## Licence

[MIT](LICENSE). The fonts have [their own licence](public/fonts/LICENSE.txt) (SIL Open Font License).
