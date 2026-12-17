# Landing page (draft, not published)

`index.html` is a one-file landing page for Mailpact. It isn't hosted anywhere yet.

When it goes live, it could be hosted:

- free on GitHub Pages, which needs a public repository;
- on Cloudflare Pages with the free service, at `mailpact.dpdns.org`;
- on `mailpact.org`, if that domain is bought later (see [docs/hosting.md](../docs/hosting.md)).

All of these are Rekt's decision. The GitHub links on the page work only once this repository is public.

To look at it, open `index.html` in a browser. It loads fonts from Google Fonts; everything else is in the file.

## Security headers

`_headers` gives the page strict browser security settings when it is hosted on
Cloudflare Pages or Netlify: it may load only its own inline script and the
Google Fonts it uses, can't be put inside another site's frame, and always
uses HTTPS. If you change the `<script>` in `index.html`, its hash in `_headers`
must change too. Get the new one with:

```sh
python3 -c "import re,hashlib,base64;s=open('index.html').read();print(base64.b64encode(hashlib.sha256(re.search(r'<script>(.*?)</script>',s,re.S).group(1).encode()).digest()).decode())"
```

Privacy note: loading fonts from Google Fonts tells Google each visitor's IP
address. To avoid that, the fonts can be copied into this folder and served
from the site itself.
