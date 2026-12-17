"""Local test web site with RSS and Atom feeds for the browser demo (THE-732).

The demo's browser tests add feeds from this server, never from the internet.
Every page accepts an optional ?run=<id> that is carried into the feeds it
links and into their titles, so each test run gets its own sources.

- GET /site/       HTML page advertising one RSS feed
- GET /multi/      HTML page advertising two feeds (RSS and Atom)
- GET /plain/      HTML page without any feed
- GET /feeds/news.xml, /feeds/world.xml (RSS 2.0), /feeds/tech.atom (Atom)
- GET /feeds/ticker.xml  RSS whose every fetch adds one new item
- GET /feeds/alerts.xml  RSS for the keyword alert tests: every item carries the run
                         id as a word, one about a storm and one about a flower market
- GET /feeds/bulk.xml?source=<n>&items=<k>  RSS of k synthetic articles (at most 500), the
                         same on every fetch, for the demo's performance corpus (make demo-perf)

All content is synthetic.
"""
import email.utils, html, http.server, json, random, threading, time, urllib.parse


class Handler(http.server.BaseHTTPRequestHandler):
    hits = {}
    lock = threading.Lock()

    def log_message(self, *args):
        pass

    def send(self, status, content_type, body):
        data = body.encode()
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(url.query)
        run = query.get('run', [''])[0][:40]
        suffix = f' {run}' if run else ''
        tail = f'?run={urllib.parse.quote(run)}' if run else ''
        with self.lock:
            key = (url.path, run)
            self.hits[key] = self.hits.get(key, 0) + 1
            count = self.hits[key]
        if url.path == '/site/':
            return self.send(200, 'text/html; charset=utf-8', page('The Example Journal' + suffix, [
                ('application/rss+xml', '/feeds/news.xml' + tail, 'The Example Journal — Top stories' + suffix)]))
        if url.path == '/multi/':
            return self.send(200, 'text/html; charset=utf-8', page('The Example Review' + suffix, [
                ('application/rss+xml', '/feeds/world.xml' + tail, 'The Example Review — World' + suffix),
                ('application/atom+xml', '/feeds/tech.atom' + tail, 'The Example Review — Technology' + suffix)]))
        if url.path == '/plain/':
            return self.send(200, 'text/html; charset=utf-8', page('Page without a feed', []))
        if url.path == '/feeds/news.xml':
            return self.send(200, 'application/rss+xml; charset=utf-8', rss('The Example Journal — Top stories' + suffix, [
                ('news-1', 'The Kerlouan lighthouse is repainted in ochre', 'The lighthouse keepers chose a new shade of ochre for the front.'),
                ('news-2', 'A floating market opens on the canal', 'Growers sell their vegetables from moored boats.')], run))
        if url.path == '/feeds/world.xml':
            return self.send(200, 'application/rss+xml; charset=utf-8', rss('The Example Review — World' + suffix, [
                # Markup in the description: the reader shows its text, never its HTML.
                ('world-1', 'Cartographers redraw the lagoon', 'A <b>sonar</b> survey corrects the old maps of the lagoon.')], run))
        if url.path == '/feeds/tech.atom':
            return self.send(200, 'application/atom+xml; charset=utf-8', atom('The Example Review — Technology' + suffix, [
                ('tech-1', 'A loom programmed with punched cards', 'A workshop restores a loom and its punched cards.')], run))
        if url.path == '/feeds/alerts.xml':
            return self.send(200, 'application/rss+xml; charset=utf-8', rss('The Example Lookout' + suffix, [
                ('alert-1', f'Hail and storm over the vineyard {run}', f'A hail storm flattened the vines on the hillside ({run}).'),
                ('alert-2', f'The flower market reopens {run}', f'The florists are back on the quay ({run}).')], run))
        if url.path == '/feeds/bulk.xml':
            source = int(query.get('source', ['0'])[0] or 0)
            items = min(500, int(query.get('items', ['100'])[0] or 100))
            return self.send(200, 'application/rss+xml; charset=utf-8', bulk(source, items))
        if url.path == '/feeds/ticker.xml':
            items = [(f'tick-{n}', f'Bulletin number {n}', f'Automatic bulletin number {n} of the continuous feed.') for n in range(max(1, count - 4), count + 1)]
            return self.send(200, 'application/rss+xml; charset=utf-8', rss('Example continuous feed' + suffix, items, run))
        self.send(404, 'text/plain; charset=utf-8', 'not found')


def page(title, links):
    head = ''.join(f'<link rel="alternate" type="{t}" href="{html.escape(h)}" title="{html.escape(n)}">' for t, h, n in links)
    return f'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{html.escape(title)}</title>{head}</head><body><h1>{html.escape(title)}</h1></body></html>'


def rss(title, items, run):
    now = email.utils.formatdate(time.time(), usegmt=True)
    body = ''.join(
        f'<item><guid isPermaLink="false">{key}-{html.escape(run)}</guid><title>{html.escape(t)}</title>'
        f'<description>{html.escape(d)}</description><pubDate>{now}</pubDate></item>' for key, t, d in items)
    return f'<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>{html.escape(title)}</title><link>http://example.invalid/</link><description>Test feed</description>{body}</channel></rss>'


WORDS = ('port quay strike market storm vineyard lighthouse lagoon canal harvest council budget school hospital '
         'train station road bridge tunnel energy solar wind dam river forest fire rain snow '
         'festival museum theatre concert book author prize vote election mayor region minister law reform '
         'factory job wage company bank exchange export fishing boat ship research university '
         'laboratory health vaccine climate temperature drought flood').split()
BULK_EPOCH = 1790000000  # fixed dates: a later fetch re-dates nothing


def bulk(source, count):
    """count articles of a synthetic news source, identical on every fetch."""
    rng = random.Random(source)
    sentence = lambda n: ' '.join(rng.choice(WORDS) for _ in range(n)).capitalize() + '.'
    items = []
    for k in range(count):
        title = sentence(rng.randint(6, 14))
        body = ' '.join(sentence(rng.randint(10, 25)) for _ in range(rng.randint(3, 8)))
        date = email.utils.formatdate(BULK_EPOCH - k * 1800 - source * 60, usegmt=True)
        items.append(f'<item><guid isPermaLink="false">bulk-{source}-{k}</guid><title>{html.escape(title)}</title>'
                     f'<link>https://news{source}.example.org/a/{k}</link><description>{html.escape(body)}</description>'
                     f'<pubDate>{date}</pubDate></item>')
    return (f'<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Example source {source}</title>'
            f'<link>https://news{source}.example.org/</link><description>Synthetic feed</description>{"".join(items)}</channel></rss>')


def atom(title, items, run):
    now = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
    body = ''.join(
        f'<entry><id>urn:quivr-test:{key}-{html.escape(run)}</id><title>{html.escape(t)}</title><updated>{now}</updated>'
        f'<summary>{html.escape(d)}</summary></entry>' for key, t, d in items)
    return f'<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>{html.escape(title)}</title><id>urn:quivr-test:{html.escape(run)}</id><updated>{now}</updated>{body}</feed>'


def start(host='127.0.0.1', port=0):
    """Serves in a daemon thread; returns (server, base URL)."""
    server = http.server.ThreadingHTTPServer((host, port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f'http://{host}:{server.server_address[1]}'


if __name__ == '__main__':
    server, base = start(port=int(__import__('os').environ.get('PORT', '0')))
    print('Fake feeds:', base, flush=True)
    threading.Event().wait()
