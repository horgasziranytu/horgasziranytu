/**
 * HorgászIránytű – kulcs nélküli haltelepítési kereső TESZT
 * Külön Workerhez készült; nem módosítja a production worker.js fájlt.
 * Nincs automatikus publikálás, csak JSON teszteredmény.
 */
const QUERIES = [
  '"haltelepítés" Magyarország horgászegyesület',
  '"pontytelepítés" horgászegyesület',
  '"süllőtelepítés" horgászegyesület',
  '"csuka telepítés" horgászegyesület',
  '"haltelepítés" horgásztó vízkezelő'
];

function decodeXml(value = '') {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function tag(block, name) {
  const re = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i');
  return decodeXml((block.match(re) || [,''])[1]);
}

function parseFeed(xml, engine, query) {
  const blocks = [...xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)].map(m => m[0]);
  return blocks.map(block => {
    let link = tag(block, 'link');
    if (!link) {
      const href = block.match(/<link[^>]+href=["']([^"']+)["']/i);
      link = href ? href[1] : '';
    }
    const sourceMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
    const source = sourceMatch ? decodeXml(sourceMatch[1]) : '';
    const title = tag(block, 'title');
    const description = tag(block, 'description') || tag(block, 'content');
    const published = tag(block, 'pubDate') || tag(block, 'published') || tag(block, 'updated');
    return { title, description, link, published, source, engine, query };
  }).filter(x => x.title && x.link);
}

function classify(text) {
  const s = text.toLowerCase();
  if (/tervezett|tervezik|fogják telepíteni|kerül sor|telepítésre kerül|telepíteni fognak/.test(s)) return 'planned';
  if (/megtörtént|telepítettek|telepített|kihelyeztek|kihelyezett|került kihelyezésre|kihelyezésre került/.test(s)) return 'completed';
  return 'pending_verification';
}

function relevant(item) {
  const s = (item.title + ' ' + item.description).toLowerCase();
  return /haltelepít|pontytelepít|süllőtelepít|csuka.?telepít|telepít.*hal|hal.*telepít|ivadék.*kihelyez|hal.*kihelyez/.test(s);
}

function normalizeUrl(value) {
  try {
    const u = new URL(value);
    u.hash = '';
    for (const key of ['utm_source','utm_medium','utm_campaign','utm_content','utm_term']) u.searchParams.delete(key);
    return u.toString().replace(/\/$/, '');
  } catch { return value; }
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/' && url.pathname !== '/search') {
      return new Response('Not found', { status: 404 });
    }
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
    const requested = url.searchParams.get('q');
    const queries = requested ? [requested] : QUERIES;
    const results = [];
    const errors = [];

    await Promise.all(queries.flatMap(query => {
      const encoded = encodeURIComponent(query);
      const feeds = [
        ['Google News', 'https://news.google.com/rss/search?q=' + encoded + '&hl=hu&gl=HU&ceid=HU:hu'],
        ['Bing News', 'https://www.bing.com/news/search?q=' + encoded + '&format=rss&setlang=hu-HU']
      ];
      return feeds.map(async ([engine, feedUrl]) => {
        try {
          const response = await fetch(feedUrl, {
            headers: { 'User-Agent': 'HorgaszIranytu-Haltelepites-Test/1.0', 'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml' }
          });
          if (!response.ok) throw new Error('HTTP ' + response.status);
          const xml = await response.text();
          results.push(...parseFeed(xml, engine, query));
        } catch (error) {
          errors.push({ engine, query, error: String(error) });
        }
      });
    }));

    const seen = new Set();
    const unique = results.filter(item => {
      if (!relevant(item)) return false;
      const key = normalizeUrl(item.link);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map(item => ({
      ...item,
      status: classify(item.title + ' ' + item.description),
      published_iso: item.published && !Number.isNaN(Date.parse(item.published)) ? new Date(item.published).toISOString() : null
    })).sort((a,b) => (Date.parse(b.published_iso || '') || 0) - (Date.parse(a.published_iso || '') || 0));

    return new Response(JSON.stringify({
      mode: 'test_only',
      published_automatically: false,
      api_key_required: false,
      checked_at: new Date().toISOString(),
      query_count: queries.length,
      result_count: unique.length,
      results: unique,
      errors
    }, null, 2), {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    });
  }
};
