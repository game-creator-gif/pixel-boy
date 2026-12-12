# Pixel Boy

## Local server

Run `start-server.bat`, then open <http://127.0.0.1:3000>.

## Public preview from this computer

Run `start-public-server.bat`. Keep its tunnel window open and share the `https://…trycloudflare.com` address printed there. Anyone with the link can open the game and use its shared leaderboard. The game and scores are served from this computer; scores are stored in `data/leaderboards.json`.

Cloudflare Quick Tunnels create temporary links that stop working when the tunnel closes and change when restarted. They are intended for previews. GitHub Pages remains a separate site; to make that exact address use this backend, deploy the updated `index.html` and append `?api=<public-tunnel-url>` to the page URL. The tunnel must stay running while visitors use it.

Profiles are saved in each browser. The name and a resized avatar are copied into a score when it is submitted. Public score submissions are rate limited; there is no sign-in or server-side verification that a score was earned in the game.
