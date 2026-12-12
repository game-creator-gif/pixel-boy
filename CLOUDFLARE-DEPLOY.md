# Free Cloudflare hosting

Cloudflare Pages serves the game and its `/api/*` Functions. A Cloudflare D1 database stores scores, profiles, moderation, admin IDs, and poll votes. The game then runs at a `*.pages.dev` address; visitors do not connect to the home computer.

## One-time setup

1. Sign in to Cloudflare and create a Pages project connected to `game-creator-gif/pixel-boy`. Use the `main` branch, the repository root, no build command, and `.` as the build output directory. Name the project `pixel-boy` if Cloudflare says that name is available.
2. Create a D1 database, for example `pixel-boy-db`. In its SQL console, run the contents of `d1-schema.sql`.
3. In the Pages project settings, add a production D1 binding named `DB` pointing to that database. Pages Functions use this binding to keep the site's data in the cloud.
4. Add `PIXELBOY_ADMIN_PASSWORD` as a secret in the Pages project settings. Use the private password you want for the in-game admin panel.
5. Add a temporary, randomly generated `MIGRATION_SECRET` secret. Deploy the project and wait for its `*.pages.dev` address to become available.
6. From the repository folder on the computer that currently has `data/`, run `./work/migrate-to-cloudflare.ps1 -SiteUrl https://YOUR-PROJECT.pages.dev`. Enter the temporary migration secret when prompted. This imports current scores, profiles, bans, admin IDs, and votes once.
7. Remove `MIGRATION_SECRET` from the Pages settings and redeploy. Keep `PIXELBOY_ADMIN_PASSWORD` configured.

The temporary import endpoint is disabled when `MIGRATION_SECRET` is absent and refuses a second import. Never put either secret in Git or send it in chat.

## Free plan notes

Pages static file requests are free and unlimited. Pages Functions count against Workers Free usage (100,000 requests per day); D1 Free includes 5 GB total storage, 5 million rows read per day, and 100,000 rows written per day. If limits are reached, API operations can stop until the daily reset. See Cloudflare's [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/).

The game is served from Cloudflare instead of the home PC. It remains subject to Cloudflare's free-plan limits and availability.
