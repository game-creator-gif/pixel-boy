# Pixel Boy

## Local server

Run `start-server.bat`, then open <http://127.0.0.1:3000>.

## Public preview from this computer

Run `start-public-server.bat`. It downloads Cloudflare Tunnel into `work/` the first time if needed. Keep its tunnel window open. The game and scores are served from this computer; scores are stored in `data/leaderboards.json`.

The GitHub Pages site is configured to use the current public tunnel URL in `index.html`. Quick Tunnel URLs are temporary: if you stop and restart the tunnel, copy the new URL into `PUBLIC_API_URL` in `index.html`, then publish that update. You can also pass a URL override as `?api=<public-tunnel-url>`. The computer and tunnel must stay running while visitors use the leaderboard.

Profiles are saved in each browser. The name and a resized avatar are copied into a score when it is submitted. Public score submissions are rate limited; there is no sign-in or server-side verification that a score was earned in the game.


The admin panel opens by clicking the Pixel Boy logo. Its password is read only by the local game server from `data/admin-password.txt` or from the `PIXELBOY_ADMIN_PASSWORD` environment variable. Keep the password file private; Git excludes it. Admin sessions last up to eight hours. Unique names and bans are stored in the local `data/` folder and apply to visitors using this server.

The community game poll stores anonymous vote totals and hashed browser voter IDs in `data/poll.json`. Voting is open through January 12, 2027 (Kyiv time); only an authenticated admin can view vote totals.
