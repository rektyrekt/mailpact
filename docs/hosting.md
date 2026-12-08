# Hosting the Mailpact vocabulary

Agents read the `@context` URL in every Mailpact intent, so that URL must never change.

## Now: free, permanent address

- **Permanent address:** `https://w3id.org/mailpact/ns/0.1`
  - w3id.org is a free redirect service run by the W3C Permanent Identifier Community Group. Its redirect rules live in the public repo `perma-id/w3id.org`, under `mailpact/.htaccess`.
- **Files:** the public repo `rektyrekt/mailpact-ns`, served free by GitHub Pages at `https://rektyrekt.github.io/mailpact-ns/`. It is a separate public repo because free GitHub accounts can only use Pages on public repos, and this spec repo is private for now.
- w3id.org redirects `/mailpact/ns/...` to the GitHub Pages copy. JSON-LD clients that ask for `application/ld+json` get `0.1/context.jsonld`; browsers get the human-readable `0.1/index.html`.

## Later: if mailpact.org is registered

The `@context` URL in the spec stays `https://w3id.org/mailpact/ns/0.1`. Only the w3id.org redirect target changes, so no message or implementation breaks. Steps:

1. Register `mailpact.org` (and optionally `mailpact.dev`).
2. Point DNS at GitHub Pages: `A`/`AAAA` records for the apex domain and a `CNAME` for `www`, then set the custom domain in the `mailpact-ns` repo's Pages settings (it moves to `https://mailpact.org/ns/` if the Pages site is rebuilt with an `ns/` folder) and turn on HTTPS.
3. Update `mailpact/.htaccess` in `perma-id/w3id.org` to redirect to `https://mailpact.org/ns/`.
4. Optionally publish a `_mailpact` TXT record and `/.well-known/mailpact.json` on mailpact.org as a live example of Layer 3.
