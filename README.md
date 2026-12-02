# Live bid

Live video auctions on [Agora](https://www.agora.io). A host goes on camera and runs timed lots. Bidders watch, chat, and bid. Everyone sees the same price and the same clock.

- **Video:** Agora RTC Web SDK in `live` mode. The host publishes camera and microphone. Bidders join as audience.
- **Bids, lots, and the countdown:** Agora Signaling (RTM 2.x) channel metadata, written with compare-and-set so two bids at the same moment cannot both win.
- **Chat:** Signaling channel messages.
- **Tokens:** a small token endpoint, run by the Vite dev server locally and by Vercel Functions when deployed. The App Certificate stays on the server.

The storage layout follows the [RTM 2.x bidding sample](https://github.com/Bac1314/APIExample_AgoraRTM2x/tree/main/APIExample_RTM2x/Examples/Advanced/Bidding).

## Serverless by design

Live bid runs without an auction backend. Each browser enforces the rules and writes bids straight to Signaling channel metadata, and the compare-and-set check on `majorRevision` keeps concurrent bids consistent. The only server code issues tokens. That keeps the app small and quick to deploy, which suits a proof of concept.

A production auction would add a backend that owns the auction state. Bids would go to that service, which checks identity and bid rules, closes lots on its own clock, and records results for payments and auditing. Signaling would still push updates to every viewer in real time, so the live experience stays the same.

## Requirements

- Node.js 22.12 or later
- An Agora project with an App ID and App Certificate (token authentication on)
- Signaling enabled on that project, with **storage** turned on. Bids are channel metadata, so joining fails without it.

## Setup

```bash
npm install
cp .env.example .env.local
```

Fill in `.env.local`:

```bash
AGORA_APP_ID=your-app-id
AGORA_APP_CERTIFICATE=your-app-certificate
```

Or let the [Agora CLI](https://github.com/AgoraIO/cli) write it for you:

```bash
agora login
agora project use <your-project>
agora project env write .env.local
```

`.env.local` is gitignored. Never commit it.

## Run

```bash
npm run dev
```

Open `http://127.0.0.1:5173`. One window joins as **Host**. Other windows join as **Bidder**, each with a different name, in the same room. Camera and microphone need `localhost`/`127.0.0.1` or HTTPS.

```bash
npm test        # unit tests
npm run build   # production bundle in dist/
```

### Sharing with someone else

To let a friend join from another network, put the dev server behind an HTTPS tunnel, for example a Cloudflare quick tunnel:

```bash
cloudflared tunnel --url http://127.0.0.1:5173
```

`vite.config.js` allows `*.trycloudflare.com` hosts. Anyone with the tunnel link can load the page and get tokens until you stop the tunnel. Audio and video still go through Agora, not through the tunnel.

## Deploy to Vercel

The static page builds with Vite, and `api/config.js` and `api/token.js` run as Vercel Functions using the same handlers as the dev server.

```bash
vercel link
vercel env add AGORA_APP_ID production --sensitive
vercel env add AGORA_APP_CERTIFICATE production --sensitive
vercel deploy --prod
```

Repeat the `env add` lines for `preview` if you use preview deployments. `.vercelignore` keeps local `.env` files and the optional Jokker fonts out of the upload. The token endpoint is public, so anyone with the URL can join rooms on your App ID.

## Auction rules

- The host names the lot, sets a starting bid, and picks a 15, 30, or 60 second timer.
- The first bid may take the starting price. After that, each bid steps up ($1 under $25, $5 under $100, $10 under $500, $25 under $1,000, then $50).
- The host cannot bid. The top bidder cannot raise their own bid.
- A bid in the last 10 seconds resets the clock to 10 seconds.
- At zero the lot goes to the top bidder. With no bids it closes unsold.
- The host can sell early, remove a lot, or clear a lot left over from an earlier session.

These rules are enforced in each browser and by the compare-and-set write. See [Serverless by design](#serverless-by-design) for what a production setup would add.

## How it works

### Tokens

`POST /api/token` with `{ channel, userId, role, uid? }` returns `{ appId, uid, rtcToken, rtmToken, expireSeconds }`.

- RTC token: publisher for the host, subscriber for bidders, bound to a numeric uid.
- Signaling token: bound to the display name, which is the Signaling user ID.
- Both last one hour. The page asks for fresh ones before they expire.

`GET /api/config` returns `{ appId, now }`. Every browser syncs its countdown to `now`, the server's clock, so the timer hits zero at the same moment everywhere.

### Channel metadata

| Key | Meaning |
| --- | --- |
| `auctionName` | Lot name |
| `startingPrice` | Opening price |
| `currentBid` | Current price |
| `highestBidder` | Top bidder. Equals `seller` until the first bid. |
| `lastUpdatedTimeStamp` | Last write, in seconds |
| `seller` | Host who opened the lot |
| `endsAt` | Close time, in server milliseconds |
| `duration` | Timer length, in seconds |
| `status` | `live` or `sold` |

A bid calls `updateChannelMetadata` with the `majorRevision` last seen. If another bid landed first, the revision no longer matches, the write is rejected, and the page reloads the new price. When the clock runs out, the host writes `status: sold` with the same check, so a bid that landed first (and pushed the clock back) wins instead.

### Names

The display name is the Signaling user ID. Two people with the same name in one room knock each other offline, so the page asks for a different name.

## Project layout

```text
index.html            lobby and room markup
src/main.js           UI, state, and wiring
src/auction.js        auction rules and metadata parsing
src/rtmSession.js     Signaling: login, storage, chat, presence
src/rtcSession.js     RTC: host publish, bidder subscribe
src/issueTokens.js    RTC and Signaling token builder
server/handlers.js    /api/token and /api/config logic shared by dev and Vercel
api/                  Vercel Functions
vite.config.js        dev server with /api/token and /api/config
```

## Fonts

The UI uses Instrument Sans from Google Fonts. Agora's internal Jokker typeface loads only if `src/brand/fonts/jokker.css` and its font files exist locally. They are gitignored and not part of this repo.
