# fplpeek.com on the VPS

On 30 November 2026 fplpeek.com moved from Netlify to the VPS (207.148.106.109), because the Netlify
account was paused for going over its usage limit. Caddy serves the site and HTTPS. A small Node
server runs the Netlify functions as they are.

| File | On the VPS | Purpose |
|---|---|---|
| `server.mjs` | `/opt/fplpeek/server.mjs` | Runs `netlify/functions/*` at `/.netlify/functions/<name>` and `/insights/*`, caches GET responses for their `s-maxage` like Netlify's CDN, and runs `transfer-snapshot` every 15 minutes |
| `blobs-shim/` | `/opt/fplpeek/node_modules/@netlify/blobs/` | Stand-in for Netlify Blobs that stores each key as a file in `/var/lib/fplpeek/blobs` |
| `fplpeek.service` | `/etc/systemd/system/` | systemd service on 127.0.0.1:8096 (memory capped at 250 MB) |
| `Caddyfile.fplpeek` | the end of `/etc/caddy/Caddyfile` | The headers, routes and redirects from `netlify.toml`, a `www` → apex redirect, and private folders hidden |
| (repo files) | `/opt/fplpeek/site/` | The site itself, without `.git`, `node_modules` or `deploy` |

The function files are unchanged, so the site still runs on Netlify if you ever go back.

DNS is managed in the Onamae.com rental server control panel (cp.onamae.ne.jp → Domains → fplpeek.com
→ DNS). `fplpeek.com` and `www` are A records pointing to 207.148.106.109. MX and TXT are unchanged.

## Updating the site or functions

Pushing to GitHub no longer deploys anything. After committing and pushing, run from the repo on the Mac:

```bash
./deploy/vps/deploy.sh
```

It syntax-checks the functions, copies the site (removing files you deleted), restarts the
`fplpeek` service only when something under `netlify/` or `deploy/vps/` changed, and checks the live
site. It warns about uncommitted changes and asks before deploying if GitHub has commits you haven't pulled.

## Checking it

```bash
ssh -i ~/.ssh/kagoya_fplnepal root@207.148.106.109 'systemctl status fplpeek --no-pager; journalctl -u fplpeek -n 30 --no-pager; ls /var/lib/fplpeek/blobs/*'
```

The log shows a `transfer-snapshot:` line every 15 minutes. A snapshot file appears only in the
45 minutes before each deadline.

## Known gaps

- Transfer snapshots saved on Netlify (GW4 onward) stayed in Netlify Blobs and weren't copied.
  GW3's archive is built into `transfer-outcomes.mjs`, and new snapshots save from the next deadline.
- The site calls `/.netlify/functions/unsubscribe`, but that function isn't in the repo. It was
  already missing on Netlify.

## Going back to Netlify

Point both records back to Netlify (`fplpeek.com` A `75.2.60.5`, `www` CNAME
`fplnepalteamviewer.netlify.app`) once the account is active again.
