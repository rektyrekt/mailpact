# CarrierBots homepage

The static homepage for [carrierbots.com](https://carrierbots.com). Everything the browser gets is in `public/`:
plain HTML, one stylesheet, one small script, and a self-hosted font (Figtree, SIL Open Font License, see `public/fonts/OFL.txt`).
No trackers, no third-party scripts, no cookies.

- **Hosting:** a Cloudflare Worker that serves files only (`wrangler.jsonc`), free. It answers on `carrierbots.com` and `www.carrierbots.com`. The email service is a separate Worker on `api.carrierbots.com`, and the site never touches the domain's mail records.
- **Deploying:** Actions tab → "Deploy CarrierBots homepage" → Run workflow (`.github/workflows/deploy-site.yml`). It uses the same `CLOUDFLARE_API_TOKEN` secret as the service.
- **Security headers:** `public/_headers` (strict Content-Security-Policy, HSTS, no framing, no sniffing). If you add a script or style, keep it in its own file under `public/`; inline ones are blocked on purpose.
- **Waitlist form:** posts `{"email": ...}` to `https://api.carrierbots.com/v0/waitlist`. The service stores only the email and the time.
- **Looking at it locally:** `npx wrangler dev` in this folder, then open the address it prints.
