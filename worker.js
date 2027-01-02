const WATER_CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vQMcBmzzgHjk685QzD_WTZm9pAdSqVwa6L-rllYMaY7xc8YLOWugs2enmVdHe7bsFqcfmdytgIZMkKM/pub?gid=0&single=true&output=csv";
const HALOROK_CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vQMcBmzzgHjk685QzD_WTZm9pAdSqVwa6L-rllYMaY7xc8YLOWugs2enmVdHe7bsFqcfmdytgIZMkKM/pub?gid=733208687&single=true&output=csv";
const MAIL_TO = "horgasziranytu@gmail.com";
const CSV_CACHE_SECONDS = 600;

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(collectStockingNews(env).catch(error => {
      console.error("Ütemezett haltelepítési gyűjtés sikertelen:", error);
    }));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const siteUrl = url.origin;
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const isTest = env.ENVIRONMENT === "test";
    let response;
    try {
      if (pathname === "/sitemap.xml") {
        response = await serveSitemap(request, siteUrl);
      } else if (pathname === "/robots.txt") {
        const robots = isTest
          ? "User-agent: *\nDisallow: /\n"
          : `User-agent: *\nAllow: /\nSitemap: ${siteUrl}/sitemap.xml\n`;
        response = new Response(robots, {headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=600"
        }});
      } else if (pathname === "/api/news") {
        response = await serveFishingNews(request, siteUrl);
      } else if (pathname === "/api/events") {
        response = await serveFishingEvents(request, siteUrl);
      } else if (pathname === "/api/haltelepitesek") {
        response = await serveStockingNews(request, env);
      } else if (pathname === "/vizteruletek" || pathname.startsWith("/vizteruletek/")) {
        response = await serveWaterPage(request, pathname, siteUrl);
      } else if (pathname === "/" || pathname === "/index.html") {
        response = await serveHomeWithWaterLinks(request, env);
      } else {
        response = await env.ASSETS.fetch(request);
      }
    } catch (error) {
      console.error("HorgászIránytű SEO Worker hiba:", error);
      response = htmlResponse(errorPage(
        "Az adatlap most nem érhető el",
        "A vízterületi adatok betöltése átmenetileg nem sikerült. Kérjük, próbáld újra később."
      ), 503, {"retry-after": "300"});
    }
    return isTest ? addTestNoIndex(response, siteUrl, pathname) : response;
  }
};

async function addTestNoIndex(response, siteUrl, pathname) {
  const headers = new Headers(response.headers);
  headers.set("x-robots-tag", "noindex, nofollow");
  const contentType = headers.get("content-type") || "";
  if (!contentType.includes("text/html")) {
    return new Response(response.body, {status: response.status, statusText: response.statusText, headers});
  }
  let html = await response.text();
  const canonicalUrl = `${siteUrl}${pathname === "/index.html" ? "/" : pathname}`;
  if (/<link\s+rel=["']canonical["'][^>]*>/i.test(html)) {
    html = html.replace(/<link\s+rel=["']canonical["'][^>]*>/i,
      `<link rel="canonical" href="${escapeHtml(canonicalUrl)}">`);
  }
  if (!/<meta\s+name=["']robots["']/i.test(html)) {
    html = html.replace(/<head[^>]*>/i,
      match => `${match}\n<meta name="robots" content="noindex,nofollow">`);
  } else {
    html = html.replace(/<meta\s+name=["']robots["'][^>]*>/i,
      '<meta name="robots" content="noindex,nofollow">');
  }
  headers.delete("content-length");
  headers.delete("etag");
  return new Response(html, {status: response.status, statusText: response.statusText, headers});
}

async function getWaterItems(request, siteUrl) {
  const cache = caches.default;
  const cacheKey = new Request(`${siteUrl}/__internal-cache/vizteruletek.csv`);
  let csvText = "";

  try {
    const cached = await cache.match(cacheKey);
    if (cached) csvText = await cached.text();
  } catch (error) {
    console.warn("CSV cache olvasási hiba, friss lekérés következik:", error);
  }

  if (!csvText) {
    const response = await fetch(WATER_CSV_URL, {
      headers: { "accept": "text/csv,text/plain;q=0.9,*/*;q=0.8" }
    });
    if (!response.ok) {
      throw new Error(`A Google Táblázat CSV-je nem tölthető be (${response.status}).`);
    }

    csvText = await response.text();
    if (!csvText.trim()) throw new Error("A vízterületi CSV üres.");

    try {
      await cache.put(cacheKey, new Response(csvText, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "cache-control": `public, max-age=${CSV_CACHE_SECONDS}`
        }
      }));
    } catch (error) {
      console.warn("CSV cache mentési hiba:", error);
    }
  }

  const rows = parseCSV(csvText);
  if (!rows.length) throw new Error("A vízterületi táblázatban nem található adat.");

  const items = rows.map(row => {
    const n = normalizeRow(row);
    return {
      id: value(n, "vizid"),
      name: value(n, "vizneve", "viznev", "nev"),
      type: value(n, "viztipus"),
      county: value(n, "varmegye"),
      code: value(n, "vizteruletkod"),
      manager: value(n, "kezelo"),
      permit: value(n, "engedelytipus"),
      lat: value(n, "gpslat"),
      lon: value(n, "gpslon"),
      banException: value(n, "tilalmikivetel"),
      note: value(n, "megjegyzes"),
      regulationUrl: value(n, "hivataloshorgaszrendlink"),
      ticketUrl: value(n, "napijegyvasarlasilink")
    };
  }).filter(item => item.name);

  const counts = new Map();
  for (const item of items) {
    const base = slugify(item.name) || slugify(item.id) || "vizterulet";
    counts.set(base, (counts.get(base) || 0) + 1);
  }

  return items.map(item => {
    const base = slugify(item.name) || slugify(item.id) || "vizterulet";
    const slug = counts.get(base) > 1
      ? `${base}-${slugify(item.id) || "azonosito"}`
      : base;
    return { ...item, slug };
  });
}

async function serveWaterPage(request, pathname, siteUrl) {
  if (pathname === "/vizteruletek") {
    return Response.redirect(`${siteUrl}/vizteruletek/`, 301);
  }

  const requestUrl = new URL(request.url);
  const requestedId = String(requestUrl.searchParams.get("id") || "").trim().toUpperCase();
  const requestedSlug = decodeURIComponent(pathname.slice("/vizteruletek/".length));
  if ((!requestedId && !requestedSlug) || requestedSlug.includes("/")) {
    return htmlResponse(errorPage("Az adatlap nem található", "A megadott vízterületi cím nem érvényes."), 404);
  }

  const waters = await getWaterItems(request, siteUrl);
  // Az adatlapot elsődlegesen a stabil vízterület-azonosító alapján keressük.
  // A slug csak tartalék megoldás régi, közvetlenül megosztott URL-ekhez.
  const item = requestedId
    ? waters.find(water => String(water.id || "").trim().toUpperCase() === requestedId)
    : waters.find(water => water.slug === requestedSlug);
  if (!item) {
    return htmlResponse(errorPage(
      "A vízterület nem található",
      "Ezt a vízterületi adatlapot nem találtuk. Nézd meg a főoldalon elérhető vízterületeket."
    ), 404);
  }

  const pageUrl = `${siteUrl}/vizteruletek/${item.slug}`;
  const contacts = await getWaterContacts(item.id).catch(error => {
    console.warn("Kapcsolattartói adatok nem érhetők el:", error);
    return [];
  });
  const connection = await getWaterConnection(item.id).catch(error => {
    console.warn("Vízterületi kapcsolati adatok nem érhetők el:", error);
    return null;
  });
  return htmlResponse(waterPageHtml(item, waters, pageUrl, contacts, connection), 200, {
    "cache-control": "public, max-age=300, s-maxage=600",
    "x-robots-tag": "index, follow"
  });
}

async function serveSitemap(request, siteUrl) {
  const waters = await getWaterItems(request, siteUrl);
  const urls = [siteUrl + "/", ...waters.map(item => `${siteUrl}/vizteruletek/${item.slug}`)];
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map(url => `  <url><loc>${xmlEscape(url)}</loc></url>`).join("\n") +
    `\n</urlset>`;

  return new Response(body, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=300, s-maxage=600"
    }
  });
}

async function serveHomeWithWaterLinks(request, env) {
  return env.ASSETS.fetch(request);
}

async function getWaterConnection(waterId) {
  const url = "https://docs.google.com/spreadsheets/d/e/2PACX-1vQMcBmzzgHjk685QzD_WTZm9pAdSqVwa6L-rllYMaY7xc8YLOWugs2enmVdHe7bsFqcfmdytgIZMkKM/pub?gid=119985734&single=true&output=csv";
  const response = await fetch(url, { headers: { "accept": "text/csv,text/plain;q=0.9,*/*;q=0.8" } });
  if (!response.ok) throw new Error(`A vízterületi kapcsolati CSV nem tölthető be (${response.status}).`);
  const rows = parseCSV(await response.text());
  const targetId = String(waterId || "").trim().toUpperCase();
  const row = rows.map(record => normalizeRow(record)).find(record =>
    String(value(record, "vizid")).trim().toUpperCase() === targetId
  );
  if (!row) return null;
  return {
    waterLevelStation: value(row, "vizallasmerce"),
    waterLevelStationId: value(row, "vizallasmerceazonosito"),
    waterLevelSourceUrl: value(row, "vizallasforrasurl"),
    coordinates: value(row, "szelesseghosszusag")
  };
}

async function getWaterContacts(waterId) {
  const response = await fetch(HALOROK_CSV_URL, { headers: { "accept": "text/csv,text/plain;q=0.9,*/*;q=0.8" } });
  if (!response.ok) throw new Error(`A kapcsolattartói CSV nem tölthető be (${response.status}).`);
  const rows = parseCSV(await response.text());
  const targetId = String(waterId || "").trim().toUpperCase();
  return rows.map(row => {
    const n = normalizeRow(row);
    return {
      waterId: String(value(n, "vizid")).trim().toUpperCase(),
      name: value(n, "halornev"),
      phone: value(n, "halortelefon"),
      note: value(n, "megjegyzes"),
      active: String(value(n, "aktiv")).trim().toUpperCase()
    };
  }).filter(contact => contact.waterId === targetId && contact.name && ["IGEN", "AKTÍV", "AKTIV", "TRUE", "1"].includes(contact.active));
}

function waterPageHtml(item, waters, pageUrl, contacts = [], connection = null) {
  const isBalaton = String(item.id || "").toUpperCase() === "V001" || /^balaton(?:\s|$)/i.test(item.name || "");
  const isTiszaTo = /tisza[\s-]*t[oó]/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V002";
  const isVelenceiTo = /velencei[\s-]*t[oó]/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V003";
  const isKisBalaton = /kis[\s-]*balaton/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V004";
  const isDeseda = /deseda/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V005";
  const isTuskeiTo = /t[uü]skei/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V006";
  const isLazberc = /l[aá]zb[eé]rc/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V007";
  const isRakaca = /rakac[ai]/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V008";
  const isFehervarcsurgo = /feh[eé]rv[aá]rcsurg[oó]/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V009";
  const isPatkai = /p[aá]tkai/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V010";
  const isZamolyi = /z[aá]molyi/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V011";
  const isPecsiTo = String(item.id || "").toUpperCase() === "V012" || /p[eé]csi[s-]*t[oó]/i.test(item.name || "");
  const isSzelidiTo = /szelidi[\s-]*t[oó]/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V013";
  const isAbertTo = /ab[eé]rt/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V014";
  const isSzombathelyiTo = /szombathelyi/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V015";
  const isAjkaiTo = /ajkai/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V016";
  const isTapolcaiMalomTo = /tapolcai.*malom/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V017";
  const isPapaiTavak = /p[aá]pai[s-]*tavak/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V018";
  const isGebartiTo = /g[eé]b[aá]rti/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V019";
  const isSzalkaiTo = /sz[aá]lkai/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V020";
  const isMaconkaiTo = /maconkai/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V021";
  const isMerenye = /merenye/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V022";
  const isHaromfaiTo = /h[aá]romfai/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V023";
  const isHarsanyiTo = /hars[aá]nyi/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V024";
  const isGyekenyesiTo = /gy[eé]k[eé]nyes/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V025";
  const isPalotasiTo = /palot[aá]s/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V026";
  const isEcsediTo = /ecs[eé]di/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V027";
  const isEuroAqua = /euro[\s-]*aqua/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V028";
  const isOhatIII = /ohat\s*iii/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V029";
  const isKiralyPonty = /kir[aá]ly[\s-]*ponty/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V030";
  const isPozsarTo = /pozs[aá]r/i.test(item.name || "") || String(item.id || "").toUpperCase() === "V031";
  const isSzigetkoz = String(item.id || "").toUpperCase() === "V032" || /szigetk[oö]z/i.test(item.name || "");
  const isRSD = String(item.id || "").toUpperCase() === "V033" || /r[aá]ckevei|soroks[aá]ri|\bRSD\b/i.test(item.name || "");
  const isSioChannel = String(item.id || "").toUpperCase() === "V034" || /si[oó][s-]*csatorna/i.test(item.name || "");
  const isTiszaFelso = String(item.id || "").toUpperCase() === "V035" || /tisza.*fels[oő]/i.test(item.name || "");
  const isTiszaKozepso = String(item.id || "").toUpperCase() === "V036" || /tisza.*k[oö]z[eé]ps[oő]/i.test(item.name || "");
  const isTiszaAlso = String(item.id || "").toUpperCase() === "V037" || /tisza.*als[oó]/i.test(item.name || "");
  const isRaba = String(item.id || "").toUpperCase() === "V038" || /r[aá]ba/i.test(item.name || "");
  const isDrava = String(item.id || "").toUpperCase() === "V039" || /dr[aá]va/i.test(item.name || "");
  const isHarmasKoros = String(item.id || "").toUpperCase() === "V040" || /h[aá]rmas.?k[oö]r[oö]s/i.test(item.name || "");
  const isKettosKoros = String(item.id || "").toUpperCase() === "V041" || /kett[oő]s.?k[oö]r[oö]s/i.test(item.name || "");
  const isSebesKoros = String(item.id || "").toUpperCase() === "V042" || /sebes.?k[oö]r[oö]s/i.test(item.name || "");
  const isKeletiFo = String(item.id || "").toUpperCase() === "V043" || /keleti.?f[oő]csatorna/i.test(item.name || "");
  const isHoltSzamos = String(item.id || "").toUpperCase() === "V044" || /holt.?szamos/i.test(item.name || "");
  const isAlcsi = String(item.id || "").toUpperCase() === "V045" || /alcsi.?holt.?tisza/i.test(item.name || "");
  const isAtkai = String(item.id || "").toUpperCase() === "V046" || /atkai.?holt/i.test(item.name || "");
  const isMartely = String(item.id || "").toUpperCase() === "V047" || /m[aá]rt[eé]ly/i.test(item.name || "");
  const isFaddDombori = String(item.id || "").toUpperCase() === "V048" || /fadd.?dombori/i.test(item.name || "");
  const isBelsoBeda = String(item.id || "").toUpperCase() === "V049" || /bels[oő].?b[eé]da/i.test(item.name || "");
  const isPeresi = String(item.id || "").toUpperCase() === "V050" || /peresi.?holt/i.test(item.name || "");
  const isLeveleki = String(item.id || "").toUpperCase() === "V051" || /leveleki.?v[ií]zt[aá]roz[oó]/i.test(item.name || "");
  const isBujtosi = String(item.id || "").toUpperCase() === "V052" || /bujtosi.?tavak/i.test(item.name || "");
  const isBanki = String(item.id || "").toUpperCase() === "V053" || /b[aá]nki.?t[oó]/i.test(item.name || "");
  const isBokodi = String(item.id || "").toUpperCase() === "V054" || /bokodi|oroszl[aá]nyi h[oő]er[oő]m[uű].?h[uű]t[oő]t[oó]/i.test(item.name || "");
  const isGyalai = String(item.id || "").toUpperCase() === "V056";
  const isTiszadobi = String(item.id || "").toUpperCase() === "V057";
  const isDunaBudapestPest = String(item.id || "").toUpperCase() === "V058";
  const isMosoniDuna = String(item.id || "").toUpperCase() === "V059";
  const isGemenciDuna = String(item.id || "").toUpperCase() === "V060";
  const isTataiOregTo = String(item.id || "").toUpperCase() === "V061";
  const isFenyesTavak = String(item.id || "").toUpperCase() === "V062";
  const isSostoiFehervar = String(item.id || "").toUpperCase() === "V063";
  const isSiratoHoltag = String(item.id || "").toUpperCase() === "V064";
  const isCarpDreamLake = String(item.id || "").toUpperCase() === "V065";
  const isDunaGyMS = String(item.id || "").toUpperCase() === "V066";
  const isDunaKEM = String(item.id || "").toUpperCase() === "V067";
  const isDunaPestSzob = String(item.id || "").toUpperCase() === "V068";
  const isDunaFovaros = String(item.id || "").toUpperCase() === "V069";
  const isDunaFejer = String(item.id || "").toUpperCase() === "V070";
  const isDunaPaks = String(item.id || "").toUpperCase() === "V071";
  const isDunaTolna = String(item.id || "").toUpperCase() === "V072";
  const isDunaBacsKiskun = String(item.id || "").toUpperCase() === "V073";
  const isDunaBaranya = String(item.id || "").toUpperCase() === "V074";
  const isTiszaSzSzB = String(item.id || "").toUpperCase() === "V075";
  const isTiszaBazFelso = String(item.id || "").toUpperCase() === "V076";
  const isTiszaBazAlso = String(item.id || "").toUpperCase() === "V077";
  const isTiszaToFolyoszakasz = String(item.id || "").toUpperCase() === "V078";
  const isTiszaJNSZ = String(item.id || "").toUpperCase() === "V079";
  const isTiszaBacs = String(item.id || "").toUpperCase() === "V080";
  const isTiszaCsongrad = String(item.id || "").toUpperCase() === "V081";
  const isDravaSomogy = String(item.id || "").toUpperCase() === "V082";
  const isDravaBaranya = String(item.id || "").toUpperCase() === "V083";
  const isRabaVas = String(item.id || "").toUpperCase() === "V084";
  const isRabaGyMS = String(item.id || "").toUpperCase() === "V085";
  const isRabaGyorCity = String(item.id || "").toUpperCase() === "V086";
  const isRabaGyorLower = String(item.id || "").toUpperCase() === "V087";
  const isHarmasKorosUpper = String(item.id || "").toUpperCase() === "V088";
  const isHarmasKorosLower = String(item.id || "").toUpperCase() === "V089";
  const isKettosKorosSzanazug = String(item.id || "").toUpperCase() === "V090";
  const isSebesKorosHatarszakasz = String(item.id || "").toUpperCase() === "V091";
  const isSioSiofok = String(item.id || "").toUpperCase() === "V092";
  const isSioOzora = String(item.id || "").toUpperCase() === "V093";
  const isSioTolnanemedi = String(item.id || "").toUpperCase() === "V094";
  const isSioSimontornya = String(item.id || "").toUpperCase() === "V095";
  const isSioPalfa = String(item.id || "").toUpperCase() === "V096";
  const isSioTohosz = String(item.id || "").toUpperCase() === "V097";
  const isBodrog = String(item.id || "").toUpperCase() === "V098";
  const isIpolySzecseny = String(item.id || "").toUpperCase() === "V099";
  const isIpolyOrhalom = String(item.id || "").toUpperCase() === "V100";
  const isIpolyBalassagyarmat = String(item.id || "").toUpperCase() === "V101";
  const isIpolyIpolyvece = String(item.id || "").toUpperCase() === "V102";
  const isIpolySzob = String(item.id || "").toUpperCase() === "V103";
  const locationText = item.county ? `, ${item.county} megye területén` : " Magyarországon";
  const title =   isBodrog
    ? "Bodrog folyó – horgászat, víztérkód és területi jegyek | HorgászIránytű"
    : isIpolySzecseny
    ? "Ipoly, Szécsény térsége – horgászat és helyi tudnivalók | HorgászIránytű"
    : isIpolyOrhalom
    ? "Ipoly, Őrhalom térsége – horgászat és helyi szabályok | HorgászIránytű"
    : isIpolyBalassagyarmat
    ? "Ipoly, Balassagyarmat – horgászat és területi jegyek | HorgászIránytű"
    : isIpolyIpolyvece
    ? "Ipoly, Ipolyvece – horgászat és helyi tudnivalók | HorgászIránytű"
    : isIpolySzob
    ? "Ipoly, Szob térsége – alsó szakasz és horgászati tudnivalók | HorgászIránytű"
    : isSioSiofok
    ? "Sió-csatorna Siófoki HE szakasza – 92,8–122,8 fkm | HorgászIránytű"
    : isSioOzora
    ? "Sió-csatorna Ozorai Sió HE szakasza – 82–97 fkm | HorgászIránytű"
    : isSioTolnanemedi
    ? "Sió-csatorna Tolnanémedi szakasza – horgászat és jegyek | HorgászIránytű"
    : isSioSimontornya
    ? "Sió-csatorna Simontornyai szakasza – 68–77 fkm | HorgászIránytű"
    : isSioPalfa
    ? "Sió-csatorna Pálfa szakasza – 58–68 fkm | HorgászIránytű"
    : isSioTohosz
    ? "Sió-csatorna Tolna vármegyében – 0–58 fkm, 2027-es horgászrend | HorgászIránytű"
    : isRabaGyorCity
    ? "Rába Győrben – GySEV vasúti híd és Petőfi híd közötti szakasz | HorgászIránytű"
    : isRabaGyorLower
    ? "Rába Győr alsó szakasza – Petőfi hídtól a torkolatig | HorgászIránytű"
    : isHarmasKorosUpper
    ? "Hármas-Körös felső szakasza – horgászat és területi jegyek | HorgászIránytű"
    : isHarmasKorosLower
    ? "Hármas-Körös alsó szakasza – horgászat és területi jegyek | HorgászIránytű"
    : isKettosKorosSzanazug
    ? "Kettős-Körös – Szanazugtól a Sebes-Körösig | HorgászIránytű"
    : isSebesKorosHatarszakasz
    ? "Sebes-Körös – román határtól a Kettős-Körösig | HorgászIránytű"
    : isTiszaBacs
    ? "Tisza, Bács-Kiskun vármegye – horgászat és területi jegyek | HorgászIránytű"
    : isTiszaCsongrad
    ? "Alsó-Tisza, Csongrád-Csanád vármegye – horgászat és horgászrend | HorgászIránytű"
    : isDravaSomogy
    ? "Dráva, Somogy vármegyei szakasz – horgászat és jegyek | HorgászIránytű"
    : isDravaBaranya
    ? "Dráva, Baranya vármegyei szakasz – horgászat és területi jegyek | HorgászIránytű"
    : isRabaVas
    ? "Rába, Vas vármegyei szakasz – horgászat és horgászrend | HorgászIránytű"
    : isRabaGyMS
    ? "Rába, Győr-Moson-Sopron vármegye – horgászat és jegyek | HorgászIránytű"
    : isDunaBaranya
    ? "Duna, Baranya vármegye – horgászat és területi jegyek | HorgászIránytű"
    : isTiszaSzSzB
    ? "Felső-Tisza, Szabolcs-Szatmár-Bereg – szakaszok és horgászrend | HorgászIránytű"
    : isTiszaBazFelso
    ? "Felső-borsodi Tisza – horgászat és területi jegyek | HorgászIránytű"
    : isTiszaBazAlso
    ? "Tisza Borsod-Abaúj-Zemplén vármegyében – horgászat és horgászrend | HorgászIránytű"
    : isTiszaToFolyoszakasz
    ? "Tisza-tóhoz tartozó Tisza-szakasz – horgászat és szabályok | HorgászIránytű"
    : isTiszaJNSZ
    ? "Közép-Tisza, Jász-Nagykun-Szolnok – horgászat és horgászrend | HorgászIránytű"
    : isDunaTolna
    ? "Duna, Tolna vármegyei szakasz – horgászat és 2027-es horgászrend | HorgászIránytű"
    : isDunaBacsKiskun
    ? "Duna, Bács-Kiskun vármegye – horgászat és területi jegyek | HorgászIránytű"
    : isDunaPaks
    ? "Duna-Paks – horgászat, víztérkód és horgászrend | HorgászIránytű"
    : isDunaFejer
    ? "Duna, Fejér vármegye – horgászat és területi jegyek | HorgászIránytű"
    : isDunaFovaros
    ? "Budapesti dunai horgászat – fővárosi szakasz és horgászrend | HorgászIránytű"
    : isDunaPestSzob
    ? "Duna Budapest és Szob között – horgászrend és területi jegyek | HorgászIránytű"
    : isDunaKEM
    ? "Duna, Komárom-Esztergom vármegye – horgászrend és jegyek | HorgászIránytű"
    : isDunaGyMS
    ? "Duna, Győr-Moson-Sopron vármegye – horgászat és területi jegyek | HorgászIránytű"
    : isCarpDreamLake
    ? "Carp Dream Lake – bojlis horgászat Tornyiszentmiklósnál | HorgászIránytű"
    : isSiratoHoltag
    ? "Békésszentandrási Sirató-holtág – horgászat és horgászrend | HorgászIránytű"
    : isSostoiFehervar
    ? "Sóstói-tó, Székesfehérvár – természetvédelem és horgászati tilalom | HorgászIránytű"
    : isFenyesTavak
    ? "Fényes-tavak, Tata – horgászat és helyi tudnivalók | HorgászIránytű"
    : isTataiOregTo
    ? "Tatai Öreg-tó – halgazdálkodás, természetvédelem és tudnivalók | HorgászIránytű"
    : isGemenciDuna
    ? "Gemenci dunai horgászat – szakaszok, horgászrend és jegyek | HorgászIránytű"
    : isMosoniDuna
    ? "Mosoni-Duna – horgászat, víztérkód és horgászrend | HorgászIránytű"
    : isDunaBudapestPest
    ? "Dunai horgászat Budapesten és Pest vármegyében – horgászrend és jegyek | HorgászIránytű"
    : isTiszadobi
    ? "Tiszadobi Holt-Tisza – horgászat, vízterület és tudnivalók | HorgászIránytű"
    : isGyalai
    ? "Gyálai-holtág – horgászat, szakaszok és vízterületi tudnivalók | HorgászIránytű"
    : isBalaton
    ? "Balatoni horgászat – horgászrend és jegyek | HorgászIránytű"
    : isTiszaTo
      ? "Tisza-tavi horgászat – horgászrend és jegyek | HorgászIránytű"
      : isVelenceiTo
        ? "Velencei-tavi horgászat – horgászrend és jegyek | HorgászIránytű"
        : isKisBalaton
          ? "Kis-balatoni horgászat – horgászrend és jegyek | HorgászIránytű"
          : isDeseda
            ? "Desedai horgászat – horgászrend és jegyek | HorgászIránytű"
            : isTuskeiTo
              ? "Tüskei-tavi horgászat – horgászrend és jegyek | HorgászIránytű"
              : isLazberc
                ? "Lázbérci-víztározó – horgászrend és jegyek | HorgászIránytű"
                : isRakaca
                  ? "Rakacai-víztározó – horgászat, horgászrend és jegyek | HorgászIránytű"
                  : isFehervarcsurgo
                    ? "Fehérvárcsurgói-víztározó – horgászat és horgászrend | HorgászIránytű"
                    : isPatkai
                      ? "Pátkai-víztározó – horgászat és horgászati tudnivalók | HorgászIránytű"
                      : isZamolyi
                        ? "Zámolyi-víztározó – horgászat és horgászrend | HorgászIránytű"
                        : isPecsiTo
                          ? "Pécsi-tavi horgászat Orfűn – horgászrend és jegyek | HorgászIránytű"
                          : isSzelidiTo
                            ? "Szelidi-tavi horgászat – horgászrend és jegyek | HorgászIránytű"
                            : isAbertTo
                              ? "Abért-tavi horgászat – horgászrend és C&R szabályok | HorgászIránytű"
                              : isSzombathelyiTo
                                ? "Szombathelyi Csónakázó- és Horgásztó – horgászat és szabályok | HorgászIránytű"
                                : isAjkaiTo
                                  ? "Ajkai Csónakázó-tó – horgászat és engedélyezési tudnivalók | HorgászIránytű"
                                  : isTapolcaiMalomTo
                                    ? "Tapolcai Malom-tó – horgászat és aktuális tilalmi információk | HorgászIránytű"
                                    : isPapaiTavak
                                      ? "Pápai horgászvizek – horgászrend és területi jegyek | HorgászIránytű"
                                      : isGebartiTo
                                        ? "Gébárti-tavi horgászat Zalaegerszegen – horgászrend és jegyek | HorgászIránytű"
                                        : isSzalkaiTo
                                          ? "Szálkai-víztározó – horgászat, horgászrend és jegyek | HorgászIránytű"
                                          : isMaconkaiTo
                                            ? "Maconkai-víztározó – horgászat, horgászrend és jegyek | HorgászIránytű"
                                            : isMerenye
                                              ? "Merenyei-víztározó – bojlis horgászat és horgászhely-foglalás | HorgászIránytű"
                                              : isHaromfaiTo
                                                ? "Háromfai horgásztó – bojlis horgászat és horgászhely-foglalás | HorgászIránytű"
                                                : isHarsanyiTo
                                                  ? "Harsányi horgásztó – bojlis horgászat és horgászhely-foglalás | HorgászIránytű"
                                                  : isGyekenyesiTo
                                                    ? "Gyékényesi Kavicsbánya-tó – horgászat és horgászrend | HorgászIránytű"
                                                    : isPalotasiTo
                                                      ? "Palotási-víztározó – horgászat, horgászrend és jegyek | HorgászIránytű"
                                                      : isEcsediTo
                                                        ? "Ecsédi Vég-tó – bojlis horgászat és horgászhely-foglalás | HorgászIránytű"
                                                        : isEuroAqua
                                                          ? "Euro Aqua Fishing – exkluzív bojlis horgászat Magyarországon | HorgászIránytű"
                                                          : isOhatIII
                                                            ? "Ohati III. horgásztó – bojlis horgászat és jegyek | HorgászIránytű"
                                                            : isKiralyPonty
                                                              ? "Király Ponty Horgásztó – nagyhalas pontyhorgászat Mocsán | HorgászIránytű"
                                                              : isPozsarTo
                                                                ? "Pozsár Horgásztó Lajosmizsén – horgászhelyek és vendégházak | HorgászIránytű"
                                                                : isSzigetkoz
                                                                  ? "Szigetközi horgászat – mellékágak, horgászrend és jegyek | HorgászIránytű"
                                                                  : isRSD
                                                                    ? "Ráckevei-Soroksári-Duna (RSD) – horgászrend és jegyek | HorgászIránytű"
                                                                    : isSioChannel
                                                                      ? "Sió-csatornai horgászat – szakaszok, horgászrend és jegyek | HorgászIránytű"
                                                                      : isTiszaFelso
                                                                        ? "Felső-tiszai horgászat – horgászrend és területi jegyek | HorgászIránytű"
                                                                      : isTiszaKozepso
                                                                        ? "Közép-tiszai horgászat – horgászrend és jegyek | HorgászIránytű"
                                                                      : isTiszaAlso
                                                                        ? "Alsó-tiszai horgászat – horgászrend és területi jegyek | HorgászIránytű"
                                                                      : isRaba
                                                                        ? "Rábai horgászat – szakaszok, horgászrend és területi jegyek | HorgászIránytű"
                                                                      : isDrava
                                                                        ? "Drávai horgászat – horgászrend és területi jegyek | HorgászIránytű"
                                                                      : isHarmasKoros
                                                                        ? "Hármas-körösi horgászat – horgászrend és jegyek | HorgászIránytű"
                                                                      : isKettosKoros
                                                                        ? "Kettős-körösi horgászat – horgászrend és területi jegyek | HorgászIránytű"
                                                                      : isSebesKoros
                                                                        ? "Sebes-körösi horgászat – horgászrend és területi jegyek | HorgászIránytű"
                                                                      : isKeletiFo
                                                                        ? "Keleti-főcsatornai horgászat – horgászrend és területi jegyek | HorgászIránytű"
                                                                      : isHoltSzamos
                                                                        ? "Holt-Szamosi horgászat – horgászrend és jegyek | HorgászIránytű"
                                                                      : isAlcsi
                                                                        ? "Alcsi-Holt-Tisza – horgászrend, engedélyek és tudnivalók | HorgászIránytű"
                                                                      : isAtkai
                                                                        ? "Atkai Holt-Tisza – horgászrend és területi jegyek | HorgászIránytű"
                                                                      : isMartely
                                                                        ? "Mártélyi Holt-Tisza – horgászrend és területi jegyek | HorgászIránytű"
                                                                      : isFaddDombori
                                                                        ? "Fadd-Dombori Holt-Duna – horgászat, horgászrend és jegyek | HorgászIránytű"
                                                                      : isBelsoBeda
                                                                        ? "Belső-Béda holtág – szakaszok, horgászrend és jegyek | HorgászIránytű"
                                                                      : isPeresi

                                                                        ? "Peresi-holtág – horgászat, horgászrend és jegyek | HorgászIránytű"

                                                                      : isLeveleki

                                                                        ? "Leveleki-víztározó – horgászat és horgászati tudnivalók | HorgászIránytű"

                                                                      : isBujtosi

                                                                        ? "Bujtosi-tavak – horgászrend és területi jegyek | HorgászIránytű"

                                                                      : isBanki

                                                                        ? "Bánki-tó – horgászat, stégek és horgászati szabályok | HorgászIránytű"

                                                                      : isBokodi

                                                                        ? "Bokodi-hűtőtó – horgászat és vízterületi tudnivalók | HorgászIránytű"

                                                                      : `${item.name} – horgászati információk | HorgászIránytű`;
  const description =   isBodrog
    ? "Bodrog folyó horgászat: ismerd meg a 05-004-1-1 víztérkódú, országhatártól a Tisza torkolatáig tartó szakaszt és a Tisza-Rétköz HE jegyeit!"
    : isIpolySzecseny
    ? "Ipoly-horgászat Szécsény térségében: ismerd meg az Ipolytarnóctól Hugyag határáig tartó szakaszt, a 12-015-1-1 víztérkódot és a helyi jegyeket!"
    : isIpolyOrhalom
    ? "Ipoly-horgászat Őrhalom térségében: tájékozódj az Őrhalmi Horgász Egyesület által kezelt folyószakaszról és a külön jegyes ártéri vizekről!"
    : isIpolyBalassagyarmat
    ? "Ipoly-horgászat Balassagyarmatnál: ismerd meg a 12-015-1-1 víztérkódú folyószakaszt, a Mikszáth Kálmán HE tájékoztatását és a jegyeket!"
    : isIpolyIpolyvece
    ? "Ipoly-horgászat Ipolyvece térségében: tájékozódj a Szondy György Horgász Egyesület helyi szakaszáról és az összevont folyóvízi jegyről!"
    : isIpolySzob
    ? "Ipoly-horgászat Szob térségében: ismerd meg az alsó folyószakasz helyi kezelését, a 12-015-1-1 víztérkódot és a területi jegyeket!"
    : isSioSiofok
    ? "Sió-csatornai horgászat a Siófoki Horgász Egyesület 92,8–122,8 fkm közötti, 14-025-1-1 víztérkódú szakaszán. Jegyek és tudnivalók."
    : isSioOzora
    ? "Sió-csatornai horgászat Ozora térségében: a 82–97 fkm közötti, 17-007-1-1 víztérkódú szakasz és az Ozorai Sió HE tudnivalói."
    : isSioTolnanemedi
    ? "Sió-csatorna horgászat Tolnanémedi térségében: ismerd meg a 77–82 fkm közötti, 17-006-1-1 víztérkódú szakaszt és a helyi jegyeket!"
    : isSioSimontornya
    ? "Sió-csatorna horgászat Simontornya térségében: 68–77 fkm, 17-005-1-1 víztérkód és helyi kezelői tudnivalók."
    : isSioPalfa
    ? "Sió-csatorna horgászat Pálfa térségében: ismerd meg az 58–68 fkm közötti, 17-004-1-1 víztérkódú szakaszt és a helyi előírásokat!"
    : isSioTohosz
    ? "Horgászat a Sió-csatorna 0–58 fkm közötti szakaszán: 17-003-1-1 víztérkód, TOHOSZ-kezelés és 2027-es horgászrend."
    : isRabaGyorCity
    ? "Rába-horgászat Győrben a 08-183-1-1 víztérkódú, GySEV vasúti híd és Petőfi híd közötti szakaszon. Területi jegyek és helyi előírások."
    : isRabaGyorLower
    ? "Rába-horgászat Győr alsó szakaszán: ismerd meg a 08-184-1-1 víztérkódú, Petőfi hídtól a torkolatig tartó vízterületet és a kezelői szabályokat!"
    : isHarmasKorosUpper
    ? "Hármas-Körös felső szakasza a 91,3–12 fkm között, 04-201-1-1 víztérkóddal, KHESZ-kezeléssel. Horgászati tudnivalók és jegyek."
    : isHarmasKorosLower
    ? "Hármas-Körös alsó szakasza a Szelevény gátőrháztól a Tisza torkolatáig, 06-005-1-1 víztérkóddal. Ismerd meg a közös kezelést és a szabályokat!"
    : isKettosKorosSzanazug
    ? "Kettős-Körös horgászat Szanazugtól a Sebes-Körösig: 04-202-1-1 víztérkód, KHESZ-kezelés és helyi horgászati előírások."
    : isSebesKorosHatarszakasz
    ? "Sebes-Körös horgászat a román határtól a Kettős-Körösig: 09-122-1-1 víztérkód, KHESZ-kezelés és kíméleti területek."
    : isTiszaBacs
    ? "Tisza-horgászat Bács-Kiskun vármegyében: ismerd meg a 03-080-1-1 víztérkódú, 266,5–258 fkm közötti folyószakaszt és a helyi feltételeket!"
    : isTiszaCsongrad
    ? "Alsó-tiszai horgászat Csongrád-Csanád vármegyében: ismerd meg a 06-003-1-1 víztérkódú, 258–160 fkm közötti folyószakaszt és a HECSMSZ előírásait!"
    : isDravaSomogy
    ? "Drávai horgászat Somogy vármegyében: ismerd meg a 14-012-1-1 víztérkódú szakaszt, a 2027-es jegyeket és a csónakhasználat feltételeit!"
    : isDravaBaranya
    ? "Drávai horgászat Baranya vármegyében: tájékozódj a 02-001-1-1 víztérkódú, 68–130,5 fkm közötti szakaszról és a HEBMESZ szabályairól!"
    : isRabaVas
    ? "Rábai horgászat Vas vármegyében: ismerd meg a 18-021-1-1 víztérkódú, országhatártól a Nicki gátig tartó szakaszt és a helyi előírásokat!"
    : isRabaGyMS
    ? "Rábai horgászat Győr-Moson-Sopron vármegyében: ismerd meg a 08-182-1-1 víztérkódú, Nicki gát–GySEV híd közötti szakaszt és a szövetségi jegyet!"
    : isDunaBaranya
    ? "Dunai horgászat Baranya vármegyében: ismerd meg a 02-010-1-1 víztérkódú, 1465–1433,5 fkm közötti szakaszt és a HEBMESZ tájékoztatását!"
    : isTiszaSzSzB
    ? "Felső-tiszai horgászat Szabolcs-Szatmár-Bereg vármegyében: ismerd meg a 15-164-1-1 víztérkódú, 744,85–494 fkm közötti folyószakaszt!"
    : isTiszaBazFelso
    ? "Tisza-horgászat Borsod-Abaúj-Zemplén vármegyében, a 494–477 fkm közötti, 05-002-1-1 víztérkódú szakaszon. Jegyek és fontos tudnivalók."
    : isTiszaBazAlso
    ? "Tisza-horgászat a 477–440 fkm közötti borsodi szakaszon: ismerd meg a 05-003-1-1 víztérkódot, a HEBOSZ tájékoztatását és a helyi szabályokat!"
    : isTiszaToFolyoszakasz
    ? "A Tisza-tóhoz tartozó Tisza-folyószakasz a 440,3–403,2 fkm között, 10-009-1-1 víztérkód alatt szerepel. Ismerd meg a MOHOSZ szabályait!"
    : isTiszaJNSZ
    ? "Közép-tiszai horgászat Jász-Nagykun-Szolnok vármegyében: ismerd meg a 16-225-1-1 víztérkódú, 403–266,5 fkm közötti szakaszt és a KTVHESZ előírásait!"
    : isDunaTolna
    ? "Dunai horgászat Tolna vármegyében: ismerd meg a 17-002-1-1 víztérkódú, 1493–1520 fkm közötti TOHOSZ-szakaszt és a 2027-es horgászrendet!"
    : isDunaBacsKiskun
    ? "Dunai horgászat Bács-Kiskun vármegyében: ismerd meg a 03-092-1-1 víztérkódú, 1493–1465 fkm közötti szakaszt és mellékágait!"
    : isDunaPaks
    ? "Duna-Paks horgászat: tájékozódj az 1564–1520 fkm közötti, 17-001-1-1 víztérkódú szakaszról és a BÁCSHOSZ jegyfeltételeiről!"
    : isDunaFejer
    ? "Dunai horgászat Fejér vármegyében: ismerd meg a 07-020-1-1 víztérkódú, 1630–1564 fkm közötti szakaszt és a HOFESZ előírásait!"
    : isDunaFovaros
    ? "Budapesti dunai horgászat a 1657–1630 fkm közötti fővárosi szakaszon: víztérkód, FŐHESZ-jegyek és helyi tudnivalók."
    : isDunaPestSzob
    ? "Dunai horgászat Budapest és Szob között: ismerd meg a 13-031-1-1 víztérkódú, 1708–1657 fkm közötti szakaszt és a FŐHESZ 2027-es jegyeit!"
    : isDunaKEM
    ? "Dunai horgászat Komárom-Esztergom vármegyében: ismerd meg a 11-009-1-1 víztérkódú, 1770,3–1708 fkm közötti szakaszt és a KEMHESZ szabályait!"
    : isDunaGyMS
    ? "Dunai horgászat Győr-Moson-Sopron vármegyében: ismerd meg a 08-032-1-1 víztérkódú, 1850–1770,3 fkm közötti szakaszt és a szövetségi szabályokat!"
    : isCarpDreamLake
    ? "Carp Dream Lake Tornyiszentmiklósnál: 16 hektáros bányató nagytestű pontyokkal, foglalható horgászállásokkal és C&R lehetőséggel. Ismerd meg a feltételeket!"
    : isSiratoHoltag
    ? "Békésszentandrási Sirató-holtág: ismerd meg a KHESZ 04-006-1-1 vízterületét, a 37,1 hektáros holtágat és a területi jegyeket!"
    : isSostoiFehervar
    ? "A székesfehérvári Sóstó természetvédelmi terület: a tavon tilos horgászni. Ismerd meg a védett élőhely szabályait és a korlátozás okait!"
    : isFenyesTavak
    ? "Fényes-tavak Tatán: ismerd meg a Fényesfürdő forrástavainak horgászati lehetőségeit, a 11-0013-1-5 víztérkódot és a helyi feltételeket!"
    : isTataiOregTo
    ? "Tatai Öreg-tó: ismerd meg a 11-001-1-1 víztérkódú tó halgazdálkodási és természetvédelmi sajátosságait, valamint a horgászat korlátozását!"
    : isGemenciDuna
    ? "Gemenci dunai horgászat: tájékozódj a Duna 1493–1520 fkm közötti, TOHOSZ által kezelt szakaszáról és a 2027-es horgászrendről!"
    : isMosoniDuna
    ? "Mosoni-Duna horgászat: ismerd meg a 08-140-1-1 víztérkódú fő vízrendszert, a külön kezelt győri szakaszokat és a helyi szabályokat!"
    : isDunaBudapestPest
    ? "Dunai horgászat Budapesten és Pest vármegyében: ismerd meg a FŐHESZ 2027-es jegyeit, a folyószakaszokat és a víztérkódokat!"
    : isTiszadobi
    ? "Tiszadobi Holt-Tisza: ismerd meg a 15-010-1-1 víztérkódú, négy részre tagolódó holtág adottságait és a horgászat feltételeit!"
    : isGyalai
    ? "Gyálai-holtág horgászat: ismerd meg a Görbe, Lisztes–Sárgás és Fehérpart–Szilvás szakaszok eltérő adottságait és szabályait!"
    : isBalaton
    ? "Horgászat a Balatonon: ismerd meg a balatoni horgászrend előírásait, a területi jegyeket, a vízterületi adatokat és az aktuális körülményeket!"
    : isTiszaTo
      ? "Tisza-tavi horgászat: ismerd meg a 2026-os horgászrendet, a területi jegyeket, a vízterület sajátosságait és a fontos horgászati tudnivalókat!"
      : isVelenceiTo
        ? "Velencei-tavi horgászat: ismerd meg a 2026-os horgászrendet, a területi jegyeket, a tó horgászati lehetőségeit és a fontos tudnivalókat!"
        : isKisBalaton
          ? "Kis-Balatoni horgászat: ismerd meg a horgászható partszakaszokat, a helyi horgászrend előírásait és a területi jegyek tudnivalóit!"
          : isDeseda
            ? "Desedai horgászat: ismerd meg a 2026-os horgászrendet, a kezelői tájékoztatást és a területi jegyek vásárlásának feltételeit!"
            : isTuskeiTo
              ? "Tüskei-tavi horgászat Dombóváron: ismerd meg a 2026-os helyi horgászrend főbb tudnivalóit és a napijegyes horgászat feltételeit!"
              : isLazberc
                ? "Lázbérci-víztározó: ismerd meg a 2026-os horgászrend előírásait, a parti horgászat szabályait és a területi jegyek tudnivalóit!"
                : isRakaca
                  ? "Rakacai-víztározó horgászat: ismerd meg a 2026-os horgászrendet, a csónakhasználat szabályait és a területi jegyeket!"
                  : isFehervarcsurgo
                    ? "Fehérvárcsurgói-víztározó: ismerd meg a HOFESZ horgászrendjét, a parti és csónakos jegyeket, valamint a bojlis horgászat feltételeit!"
                    : isPatkai
                      ? "Pátkai-víztározó horgászat: ismerd meg a tó vízgazdálkodási sajátosságait, a horgászat feltételeit és a területi jegyeket!"
                      : isZamolyi
                        ? "Zámolyi-víztározó Fejér vármegyében: MOHOSZ halgazdálkodási jog, vízszintfüggő vízfelület és fontos horgászati korlátozások."
                        : isPecsiTo
                          ? "Pécsi-tavi horgászat Orfűn: ismerd meg a HEBMESZ kezelésében álló tó horgászati lehetőségeit, a helyi szabályokat és a területi jegyeket!"
                          : isSzelidiTo
                            ? "Szelidi-tavi horgászat Dunapatajnál: ismerd meg a 2026-os helyi horgászrend szabályait, a parti és csónakos lehetőségeket, valamint a jegyeket!"
                            : isAbertTo
                              ? "Abért-tavi horgászat Lukácsházánál: ismerd meg a 2026-os vasi horgászrendet, a fogd meg és engedd vissza szabályait és a jegyeket!"
                              : isSzombathelyiTo
                                ? "Szombathelyi Csónakázó- és Horgásztó: ismerd meg a vasi horgászrend helyi előírásait, a parti horgászat szabályait és a jegyeket!"
                                : isAjkaiTo
                                  ? "Ajkai Csónakázó-tó: ismerd meg a városi tó halgazdálkodási hátterét, a horgászat engedélyezési feltételeit és a fontos tudnivalókat!"
                                  : isTapolcaiMalomTo
                                    ? "Tapolcai Malom-tó: ismerd meg a horgászvíz sajátosságait, a Malom-tó Horgászegyesület szabályait és a jelenleg érvényes horgászati tilalmat!"
                                    : isPapaiTavak
                                      ? "Pápa és környéke horgászvizei: ismerd meg a Pápa és Vidéke Horgászegyesület vizeit, a helyi horgászrendeket és a területi jegyeket!"
                                      : isGebartiTo
                                        ? "Gébárti-tavi horgászat Zalaegerszegen: ismerd meg a 2026-os horgászrendet, a területi jegyeket és a tó horgászati sajátosságait!"
                                        : isSzalkaiTo
                                          ? "Szálkai-víztározó horgászat: ismerd meg a 2027-es TOHOSZ horgászrendet, a parti és bojlis jegyek feltételeit, valamint a tó horgászati szabályait!"
                                          : isMaconkaiTo
                                            ? "Maconkai-víztározó: ismerd meg a 2026-os horgászrendet, a tórészek sajátos szabályait, a Rekord-tavat és a területi jegyeket!"
                                            : isMerenye
                                              ? "Merenyei horgásztó Baranyában: ismerd meg a 120 hektáros bojlis vízterületet, a horgászhelyeket, a csónakbérlést és a foglalás feltételeit!"
                                              : isHaromfaiTo
                                                ? "Háromfai horgásztó Somogyban: ismerd meg az 54 hektáros víztározót, a számozott horgászhelyeket, a csónakhasználatot és a foglalás feltételeit!"
                                                : isHarsanyiTo
                                                  ? "Harsányi horgásztó a Bükk déli lejtőin: ismerd meg a bojlis állásokat, a klubtagság feltételeit és a fogd meg és engedd vissza szabályokat!"
                                                  : isGyekenyesiTo
                                                    ? "Gyékényesi Kavicsbánya-tó: ismerd meg a 2026-os helyi horgászrend előírásait, a több mint 300 hektáros tórendszert és a jegyválasztás feltételeit!"
                                                    : isPalotasiTo
                                                      ? "Palotási-víztározó: ismerd meg a 2026-os horgászrend előírásait, a parti és bojlis jegyeket, valamint a csónakhasználat szabályait!"
                                                      : isEcsediTo
                                                        ? "Ecsédi Vég-tó: ismerd meg a 33 hektáros, tiszta vizű bányatavat, a klubtagság feltételeit és az előzetes horgászhely-foglalást!"
                                                        : isEuroAqua
                                                          ? "Euro Aqua Fishing: fedezd fel a világhírű magyarországi pontyos horgászvizet, a privát horgászhelyeket, a foglalás és a szigorú C&R szabályok feltételeit!"
                                                          : isOhatIII
                                                            ? "Ohati III. horgásztó a Hortobágyon: ismerd meg a 25,5 hektáros tavat, a bojlis horgászatot, a helyfoglalást és a 2026-os jegyeket!"
                                                            : isKiralyPonty
                                                              ? "Király Ponty Horgásztó Mocsán: ismerd meg a nagytestű pontyokra specializálódott tavat, a faházas állásokat, a foglalást és a C&R szabályokat!"
                                                              : isPozsarTo
                                                                ? "Pozsár Horgásztó Lajosmizsén: ismerd meg a 12 hektáros tavat, a 18 foglalható horgászhelyet, a faházakat és a fogd meg és engedd vissza szabályokat!"
                                                                : isSzigetkoz
                                                                  ? "Szigetközi horgászat a Duna mellékágaiban: ismerd meg a 2026-os horgászrendet, a területi jegyeket és a természetvédelmi korlátozásokat!"
                                                                  : isRSD
                                                                    ? "Ráckevei-Soroksári-Duna horgászat: ismerd meg a 2026-os RDHSZ horgászrendet, a területi jegyeket és az RSD mellékvizeinek szabályait!"
                                                                    : isSioChannel
                                                                      ? "Sió-csatornai horgászat: ismerd meg a vízterület szakaszait, a kezelői horgászrendeket és a 2027-es TOHOSZ-előírásokat!"
                                                                      : isTiszaFelso
                                                                        ? "Felső-tiszai horgászat a Szabolcs-Szatmár-Bereg vármegyei folyószakaszon: ismerd meg a vízterületet, a jegyeket és a helyi szabályokat!"
                                                                      : isTiszaKozepso
                                                                        ? "Közép-tiszai horgászat: ismerd meg a 2026-os KTVHESZ horgászrendet, a vízterület határait és a területi jegyek feltételeit!"
                                                                      : isTiszaAlso
                                                                        ? "Alsó-tiszai horgászat Csongrád-Csanád vármegyében: ismerd meg a HECSMSZ szabályait, a folyószakasz sajátosságait és a jegyeket!"
                                                                      : isRaba
                                                                        ? "Rábai horgászat: ismerd meg a folyó szakaszait, a 2027-es helyi horgászrendeket, a kezelőket és a területi jegyek érvényességét!"
                                                                      : isDrava
                                                                        ? "Drávai horgászat Somogy vármegyei szakaszán: ismerd meg a 2027-es területi jegyeket, a csónakhasználat feltételeit és a helyi előírásokat!"
                                                                      : isHarmasKoros
                                                                        ? "Hármas-körösi horgászat: ismerd meg a KHESZ által kezelt folyószakaszt, a víztérkódokat, a helyi korlátozásokat és a területi jegyeket!"
                                                                      : isKettosKoros
                                                                        ? "Kettős-körösi horgászat: ismerd meg a KHESZ kezelésében álló folyószakaszt, a 04-202-1-1 víztérkódot és a helyi korlátozásokat!"
                                                                      : isSebesKoros
                                                                        ? "Sebes-körösi horgászat: ismerd meg a KHESZ által kezelt folyószakaszt, a 09-122-1-1 víztérkódot és a különleges tilalmi területeket!"
                                                                      : isKeletiFo
                                                                        ? "Keleti-főcsatornai horgászat: ismerd meg a HBMHSZSZ kezelésében lévő szakaszokat, a víztérkódokat, a csónakhasználatot és a kíméleti területeket!"
                                                                      : isHoltSzamos
                                                                        ? "Horgászat a Szamosújlaki Holt-Szamoson: ismerd meg a 15-050-1-1 víztérkódot, a kezelőt és a horgászat főbb tudnivalóit!"
                                                                      : isAlcsi
                                                                        ? "Alcsi-Holt-Tisza horgászat Szolnokon: területi jegyek, behúzós horgászat, vízhasználati szabályok és aktuális egyesületi tájékoztatás."
                                                                      : isAtkai
                                                                        ? "Atkai Holt-Tisza horgászat: ismerd meg a 107 hektáros holtágat, a HECSMSZ kezelését, a 06-031-1-1 víztérkódot és a helyi szabályokat!"
                                                                      : isMartely
                                                                        ? "Mártélyi Holt-Tisza horgászat: ismerd meg a 46 hektáros holtágat, a Mártélyi Horgászegyesület kezelését és a területi jegyek tudnivalóit!"
                                                                      : isFaddDombori
                                                                        ? "Fadd-Dombori Holt-Duna horgászat: ismerd meg a 17-019-1-5 víztérkódú holtágat, a helyi horgászrend és a területi jegyek feltételeit!"
                                                                      : isBelsoBeda
                                                                        ? "Belső-Béda horgászat Mohács és Kölked térségében: ismerd meg a két vízterületi szakaszt, eltérő víztérkódjaikat és kezelőiket!"
                                                                      : isPeresi
        ? "Peresi-holtág horgászat: ismerd meg a KHESZ kezelésében álló 174 hektáros holtágat, a 04-033-1-1 víztérkódot és a területi jegyeket!"

                                                                      : isLeveleki
        ? "Leveleki-víztározó horgászat: tájékozódj a vízterület adatairól, a horgászati lehetőségekről és az aktuális engedélyezési feltételekről!"

                                                                      : isBujtosi
        ? "Bujtosi-tavak horgászrendje: ismerd meg a 2026-os helyi szabályokat, a tóegységek eltérő előírásait és a területi engedélyeket!"

                                                                      : isBanki
        ? "Bánki-tavi horgászat: ismerd meg a 12-003-1-5 víztérkódú tavat, a stégről történő horgászatot és a helyi szabályokat!"

                                                                      : isBokodi
        ? "Bokodi-hűtőtó horgászat: ismerd meg az Oroszlányi Hőerőmű hűtőtavát, a vízterület adatait és a horgászat feltételeit!"

                                                                      : (() => {
        const descParts = [`${item.name}${locationText}`];
        if (item.type) descParts.push(`víztípus: ${item.type}`);
        if (item.manager) descParts.push(`kezelő: ${item.manager}`);
        descParts.push("Horgászrend, jegyinformációk és vízterületi adatok a HorgászIránytűn.");
        return truncate(descParts.join(". "), 158);
      })();
  const heading =   isBodrog
    ? "Horgászat a Bodrog folyón – az országhatártól a Tisza torkolatáig"
    : isIpolySzecseny
    ? "Horgászat az Ipolyon Szécsény térségében – Ipolytarnóctól Hugyagig"
    : isIpolyOrhalom
    ? "Horgászat az Ipolyon Őrhalom térségében – helyi kezelői szakasz"
    : isIpolyBalassagyarmat
    ? "Horgászat az Ipolyon Balassagyarmat térségében – Mikszáth Kálmán HE"
    : isIpolyIpolyvece
    ? "Horgászat az Ipolyon Ipolyvece térségében – Szondy György HE"
    : isIpolySzob
    ? "Horgászat az Ipoly alsó szakaszán – Szob térsége"
    : isSioSiofok
    ? "Horgászat a Sió-csatorna Siófoki HE által kezelt szakaszán – 92,8–122,8 fkm"
    : isSioOzora
    ? "Horgászat a Sió-csatorna Ozorai Sió HE szakaszán – 82–97 fkm"
    : isSioTolnanemedi
    ? "Horgászat a Sió-csatornán Tolnanémedi térségében – 77–82 fkm"
    : isSioSimontornya
    ? "Horgászat a Sió-csatornán Simontornya térségében – 68–77 fkm"
    : isSioPalfa
    ? "Horgászat a Sió-csatornán Pálfa térségében – 58–68 fkm"
    : isSioTohosz
    ? "Horgászat a Sió-csatornán a Dunától az 58. folyamkilométerig – TOHOSZ"
    : isRabaGyorCity
    ? "Horgászat a Rába győri városi szakaszán – GySEV híd–Petőfi híd"
    : isRabaGyorLower
    ? "Horgászat a Rába alsó győri szakaszán – Petőfi hídtól a torkolatig"
    : isHarmasKorosUpper
    ? "Horgászat a Hármas-Körös felső szakaszán – 91,3–12 fkm"
    : isHarmasKorosLower
    ? "Horgászat a Hármas-Körös alsó szakaszán – 12–0 fkm"
    : isKettosKorosSzanazug
    ? "Horgászat a Kettős-Körösön – Szanazugtól a Sebes-Körösig"
    : isSebesKorosHatarszakasz
    ? "Horgászat a Sebes-Körösön – a román határtól a Kettős-Körösig"
    : isTiszaBacs
    ? "Horgászat a Tiszán Bács-Kiskun vármegyében – 266,5–258 fkm"
    : isTiszaCsongrad
    ? "Horgászat az Alsó-Tiszán Csongrád-Csanád vármegyében – 258–160 fkm"
    : isDravaSomogy
    ? "Horgászat a Dráván Somogy vármegyében – Őrtilostól Szentborbásig"
    : isDravaBaranya
    ? "Horgászat a Dráván Baranya vármegyében – 68–130,5 fkm"
    : isRabaVas
    ? "Horgászat a Rábán Vas vármegyében – az országhatártól a Nicki gátig"
    : isRabaGyMS
    ? "Horgászat a Rábán Győr-Moson-Sopron vármegyében – Nicktől a GySEV hídig"
    : isDunaBaranya
    ? "Horgászat a Dunán Baranya vármegyében – 1465–1433,5 fkm"
    : isTiszaSzSzB
    ? "Horgászat a Felső-Tiszán Szabolcs-Szatmár-Bereg vármegyében – 744,85–494 fkm"
    : isTiszaBazFelso
    ? "Horgászat a Tiszán Borsod-Abaúj-Zemplén vármegye felső szakaszán – 494–477 fkm"
    : isTiszaBazAlso
    ? "Horgászat a Tiszán Borsod-Abaúj-Zemplén vármegyében – 477–440 fkm"
    : isTiszaToFolyoszakasz
    ? "Horgászat a Tisza-tóhoz tartozó Tisza-folyószakaszon – 440,3–403,2 fkm"
    : isTiszaJNSZ
    ? "Horgászat a Közép-Tiszán Jász-Nagykun-Szolnok vármegyében – 403–266,5 fkm"
    : isDunaTolna
    ? "Horgászat a Dunán Tolna vármegyében – 1493–1520 fkm"
    : isDunaBacsKiskun
    ? "Horgászat a Dunán Bács-Kiskun vármegyében – 1493–1465 fkm"
    : isDunaPaks
    ? "Horgászat a paksi Duna-szakaszon – 1564–1520 fkm"
    : isDunaFejer
    ? "Horgászat a Dunán Fejér vármegyében – 1630–1564 fkm"
    : isDunaFovaros
    ? "Horgászat a Duna fővárosi szakaszán – 1657–1630 fkm"
    : isDunaPestSzob
    ? "Horgászat a Dunán Budapest és Szob között – 1708–1657 fkm"
    : isDunaKEM
    ? "Horgászat a Dunán Komárom-Esztergom vármegyében – 1770,3–1708 fkm"
    : isDunaGyMS
    ? "Horgászat a Dunán Győr-Moson-Sopron vármegyében – 1850–1770,3 fkm"
    : isCarpDreamLake
    ? "Carp Dream Lake – nagyhalas bojlis horgászat Tornyiszentmiklósnál"
    : isSiratoHoltag
    ? "Horgászat a Békésszentandrási Sirató-holtágon – KHESZ vízterület"
    : isSostoiFehervar
    ? "Székesfehérvári Sóstó – természetvédelmi terület, ahol tilos horgászni"
    : isFenyesTavak
    ? "Horgászat a tatai Fényes-tavakon – forrástavak és helyi szabályok"
    : isTataiOregTo
    ? "Tatai Öreg-tó – halgazdálkodási terület, ahol a horgászat tilos"
    : isGemenciDuna
    ? "Horgászat a Gemenc térségében – a Duna 1493–1520 fkm közötti szakasza"
    : isMosoniDuna
    ? "Horgászat a Mosoni-Dunán – főág, mellékágak és külön kezelt szakaszok"
    : isDunaBudapestPest
    ? "Horgászat a Dunán Budapesten és Pest vármegyében – szakaszok és területi jegyek"
    : isTiszadobi
    ? "Horgászat a Tiszadobi Holt-Tiszán – a Darab-, Falu-, Malom- és Szűcs-Tisza"
    : isGyalai
    ? "Horgászat a Gyálai-holtágon – különálló szakaszok és helyi tudnivalók"
    : isBalaton
    ? "Balatoni horgászat – információk a Balaton horgászvizéről"
    : isTiszaTo
      ? "Tisza-tavi horgászat – információk a Tisza-tóról"
      : isVelenceiTo
        ? "Velencei-tavi horgászat – információk a Velencei-tóról"
        : isKisBalaton
          ? "Kis-balatoni horgászat – információk a Kis-Balaton horgászvizéről"
          : isDeseda
            ? "Desedai horgászat – információk a Deseda-tóról"
            : isTuskeiTo
              ? "Tüskei-tavi horgászat – információk a Dombóvári Tüskei-tóról"
              : isLazberc
                ? "Horgászat a Lázbérci-víztározón – tudnivalók a horgászvízről"
                : isRakaca
                  ? "Horgászat a Rakacai-víztározón – tudnivalók a Rakaca-tóról"
                  : isFehervarcsurgo
                    ? "Horgászat a Fehérvárcsurgói-víztározón – tudnivalók és jegyek"
                    : isPatkai
                      ? "Horgászat a Pátkai-víztározón – fontos tudnivalók és jegyek"
                      : isZamolyi
                        ? "Horgászat a Zámolyi-víztározón – szabályok és fontos tudnivalók"
                        : isPecsiTo
                          ? "Pécsi-tavi horgászat – információk az orfűi horgászvízről"
                          : isSzelidiTo
                            ? "Horgászat a Szelidi-tavon – tudnivalók és területi jegyek"
                            : isAbertTo
                              ? "Horgászat a lukácsházi Abért I. és II. tavon – tudnivalók"
                              : isSzombathelyiTo
                                ? "Horgászat a szombathelyi Csónakázó- és Horgásztón – tudnivalók"
                                : isAjkaiTo
                                  ? "Horgászat az Ajkai Csónakázó-tavon – engedélyek és tudnivalók"
                                  : isTapolcaiMalomTo
                                    ? "Horgászat a Tapolcai Malom-tavon – szabályok és aktuális korlátozások"
                                    : isPapaiTavak
                                      ? "Horgászat Pápa térségének vizein – egyesületi tudnivalók és jegyek"
                                      : isGebartiTo
                                        ? "Horgászat a Gébárti-víztározón – szabályok és jegyinformációk"
                                        : isSzalkaiTo
                                          ? "Horgászat a Szálkai-víztározón – szabályok és területi jegyek"
                                          : isMaconkaiTo
                                            ? "Horgászat a Maconkai-víztározón és tórendszerén – tudnivalók"
                                            : isMerenye
                                              ? "Horgászat a Merenyei-víztározón – helyfoglalás és tudnivalók"
                                              : isHaromfaiTo
                                                ? "Horgászat a Háromfai-víztározón – horgászhelyek és szabályok"
                                                : isHarsanyiTo
                                                  ? "Horgászat a Harsányi horgásztavon – bojlis helyek és szabályok"
                                                  : isGyekenyesiTo
                                                    ? "Horgászat a Gyékényesi Kavicsbánya-tavakon – tórészek és jegyek"
                                                    : isPalotasiTo
                                                      ? "Horgászat a Palotási-víztározón – szabályok és területi jegyek"
                                                      : isEcsediTo
                                                        ? "Horgászat az Ecsédi Vég-tavon – horgászhelyek és tudnivalók"
                                                        : isEuroAqua
                                                          ? "Horgászat az Euro Aqua tavon – exkluzív pontyhorgászat és foglalás"
                                                          : isOhatIII
                                                            ? "Horgászat az Ohati III. tavon – szabályok és jegyinformációk"
                                                            : isKiralyPonty
                                                              ? "Horgászat a mocsai Király Ponty Horgásztavon – horgászhelyek és szabályok"
                                                              : isPozsarTo
                                                                ? "Horgászat a lajosmizsei Pozsár-tavon – horgászhelyek és szabályok"
                                                                : isSzigetkoz
                                                                  ? "Szigetközi horgászat – tudnivalók a hullámtéri mellékágakról és a helyi szabályokról"
                                                                  : isRSD
                                                                    ? "Horgászat az RSD-n – tudnivalók a Kvassay- és Tassi-zsilip közötti Duna-ágról"
                                                                    : isSioChannel
                                                                      ? "Horgászat a Sió-csatornán – tudnivalók a különböző szakaszokról és engedélyekről"
                                                                      : isTiszaFelso
                                                                        ? "Horgászat a Felső-Tiszán – tudnivalók a felső folyószakaszról"
                                                                      : isTiszaKozepso
                                                                        ? "Horgászat a Közép-Tiszán – a Jász-Nagykun-Szolnok vármegyei szakasz"
                                                                      : isTiszaAlso
                                                                        ? "Horgászat az Alsó-Tiszán – tudnivalók a Csongrád-Csanád vármegyei szakaszról"
                                                                      : isRaba
                                                                        ? "Horgászat a Rábán – tudnivalók a folyó különböző szakaszairól"
                                                                      : isDrava
                                                                        ? "Horgászat a Dráván – tudnivalók a Somogy vármegyei folyószakaszról"
                                                                      : isHarmasKoros
                                                                        ? "Horgászat a Hármas-Körösön – tudnivalók a folyó szakaszairól"
                                                                      : isKettosKoros
                                                                        ? "Horgászat a Kettős-Körösön – tudnivalók és területi jegyek"
                                                                      : isSebesKoros
                                                                        ? "Horgászat a Sebes-Körösön – tudnivalók a teljes magyarországi szakaszról"
                                                                      : isKeletiFo
                                                                        ? "Horgászat a Keleti-főcsatornán – szakaszok, engedélyek és szabályok"
                                                                      : isHoltSzamos
                                                                        ? "Horgászat a Szamosújlaki Holt-Szamoson – vízterület és tudnivalók"
                                                                      : isAlcsi
                                                                        ? "Horgászat az Alcsi-Holt-Tiszán – szolnoki horgászvíz és szabályok"
                                                                      : isAtkai
                                                                        ? "Horgászat az Atkai Holt-Tiszán – tudnivalók és engedélyek"
                                                                      : isMartely
                                                                        ? "Horgászat a Mártélyi Holt-Tiszán – vízterület és helyi tudnivalók"
                                                                      : isFaddDombori
                                                                        ? "Horgászat a Fadd-Dombori Holt-Dunán – vízterület és szabályok"
                                                                      : isBelsoBeda
                                                                        ? "Horgászat a Belső-Béda holtágon – két szakasz, eltérő kezelői szabályok"
                                                                      : isPeresi

                                                                        ? "Horgászat a Peresi-holtágon – tudnivalók a KHESZ kezelésében álló vízterületről"

                                                                      : isLeveleki

                                                                        ? "Horgászat a Leveleki-víztározón – vízterület és horgászati tudnivalók"

                                                                      : isBujtosi

                                                                        ? "Horgászat a Bujtosi-tavakon – helyi szabályok és területi engedélyek"

                                                                      : isBanki

                                                                        ? "Horgászat a Bánki-tavon – stégek, szabályok és jegyek"

                                                                      : isBokodi

                                                                        ? "Horgászat a Bokodi-hűtőtavon – tudnivalók az Oroszlányi hűtőtóról"

                                                                      : `${item.name} – horgászati információk`;
  const intro =   isBodrog
    ? "A Bodrog folyó magyarországi szakasza az országhatártól a Tisza torkolatáig húzódik, hossza mintegy 51 kilométer, nyilvántartott területe közel 397 hektár. A vízterület víztérkódja 05-004-1-1. A Tisza-Rétköz Horgászegyesület saját tájékoztatása szerint a Bodrog a kezelésében lévő vízterületek közé tartozik, és a folyóra külön területi jegyeket is kiad. A Bodrog lassú folyású, kanyargós folyó, amelynek vízjárását a felső vízgyűjtő területéről érkező árhullámok és a Tisza visszaduzzasztó hatása is befolyásolhatja. A parti megközelítés és a horgászhelyek használhatósága vízállástól függően változhat. Horgászat előtt ellenőrizd a Tisza-Rétköz HE aktuális jegyfeltételeit és helyi horgászrendjét, valamint a határ menti vízterületekre vonatkozó előírásokat."
    : isIpolySzecseny
    ? "Az Ipoly Szécsény térségében található szakaszának helyi horgászati kezelését a szécsényi II. Rákóczi Ferenc Horgász Egyesület látja el. Az egyesület tájékoztatása szerint a hozzá tartozó Ipoly-rész Ipolytarnóctól Hugyag határáig terjed; a Nógrád vármegyei Ipoly folyószakasz közös nyilvántartási víztérkódja 12-015-1-1. Az egyesület kezelésében több további vízterület is szerepel, köztük a szécsényi Várkerti-tó, a talajvíztó és a Ludányhalászi Zichy-tó, amelyek nem azonosak az Ipoly főmedrével. A horgászati jogosultság kiválasztásakor ezért ellenőrizd, hogy a jegyed az Ipoly folyóra vagy valamelyik különálló tóra érvényes-e. Az Ipoly határfolyó, így a horgászat során a határvédelmi és természetvédelmi szabályokat is be kell tartani."
    : isIpolyOrhalom
    ? "Az Ipoly Őrhalom térségében található részén az Őrhalmi Horgász Egyesület lát el helyi kezelői feladatokat. Az egyesület tájékoztatása szerint a saját szakasza a Fekete-víz befolyásától a Káprásokig húzódik. Az Ipoly Nógrád vármegyei folyóvízi szakaszának közös víztérkódja 12-015-1-1; az Őrhalmi HE kezelésében álló ártéri Új-árok és Kövecses-tó (Tökös) azonban külön kiegészítő jegyes vízterületek. Fontos, hogy az Ipolyra szóló alapengedély önmagában nem feltétlenül jogosít ezeknek a mellékvizeknek a horgászatára. A folyópart természetes, helyenként nehezen megközelíthető, ezért indulás előtt tájékozódj a vízállásról, a kijelölt megközelítési útvonalakról és a kezelő aktuális szabályairól."
    : isIpolyBalassagyarmat
    ? "Az Ipoly Balassagyarmat térségében található szakaszán a Balassagyarmati Mikszáth Kálmán Horgász Egyesület lát el helyi kezelői feladatokat. Az egyesület és a Nógrád vármegyei horgászati tájékoztatás szerint a közvetlenül hozzá tartozó folyórész a Fekete-víz és a Lókos-patak befolyása közé esik; az egyesület tágabb illetékessége a magyarországi Ipoly-szakasz horgászati rendszeréhez is kapcsolódik. A Nógrád vármegyei Ipoly közös víztérkódja 12-015-1-1. A folyó természetes, határ menti víz, ahol a vízállás, a sodrás és a parti hozzáférés változásai meghatározzák a horgászatot. A helyi jegyek, a kíméleti területek és a vízparti megközelítés feltételei miatt horgászat előtt ellenőrizd a Mikszáth Kálmán HE és a HENOSZ aktuális tájékoztatását."
    : isIpolyIpolyvece
    ? "Ipolyvece térségében a Szondy György Horgász Egyesület koordinálja az Ipoly folyó helyi horgászati életét és a hozzá tartozó vadvízi szakasz használatát. A Nógrád vármegyei Ipoly-szakasz és kapcsolódó vízterületei a HENOSZ nyilvántartásában közös, 12-015-1-1 víztérkód alatt szerepelnek. Az egyesület tájékoztatása szerint az Ipolyvece közigazgatási határához tartozó folyórész mellett a környező vadvizek és holtágak is fontosak, de ezek közül több külön vízterület vagy kíméleti terület lehet. Különösen fontos a Holt-Ipoly és a Fekete-patak kijelölt részeinek védelme, ahol horgászati tilalom érvényes. Horgászat előtt ellenőrizd a HENOSZ aktuális helyi horgászrendjét, a területi jegy pontos hatályát és a tiltott területek térképét."
    : isIpolySzob
    ? "Az Ipoly alsó, Szob térségében található szakaszának helyi horgászéletét az Ipolyvölgyi Sporthorgász Egyesület szervezi. A HENOSZ az Ipoly Szakbizottsággal együttműködve látja el a vízkezelői feladatokat; a folyó és kapcsolódó part menti területek közös víztérkódja 12-015-1-1. A szobi szakasz az Ipoly torkolatához közel fekszik, ezért a vízállás, a Duna visszaduzzasztó hatása és a folyó természetes mederváltozásai is befolyásolhatják a horgászatot. A folyó határvízi jellege miatt a túlpartra történő átlépés és a határjelzések megközelítése külön szabályokhoz kötött. Horgászat előtt ellenőrizd a HENOSZ és az Ipolyvölgyi Sporthorgász Egyesület aktuális tájékoztatását, a helyi korlátozásokat és a területi jegy érvényességét."
    : isSioSiofok
    ? "A Sió-csatorna Siófoki Horgász Egyesület által kezelt szakasza a 92,8 és 122,8 folyamkilométer közötti rész, a Balatoni zsiliptől Felsőnyék térségéig. A víztérkódja 14-025-1-1; a MOHOSZ vízterületi nyilvántartása 34,6 hektáros vízterületként tartja számon. A szakasz horgászati jogosultságát a Siófoki Horgász Egyesület területi jegye biztosítja, a helyi szabályokat és a jegyvásárlás aktuális módját az egyesület tájékoztatása alapján kell ellenőrizni. A Sió-csatorna további szakaszai külön víztérkódok és kezelők alá tartoznak, ezért a Siófoki HE jegyének érvényességét nem szabad automatikusan kiterjeszteni a teljes csatornára."
    : isSioOzora
    ? "A Sió-csatorna Ozorai Sió Horgászegyesülethez tartozó szakasza a 82 és 97 folyamkilométer közötti rész, víztérkódja 17-007-1-1. A MOHOSZ vízterületi nyilvántartása 19 hektáros területet és az Ozorai Sió Horgászegyesületet nevezi meg kezelőként. A csatorna mentén a vízállás, a meder állapota és a parti hozzáférés változhat, ezért a horgászhely megközelítése előtt érdemes helyi tájékoztatást kérni. A közzétett vízterületi adatok a Siófoki HE 92,8–122,8 fkm közötti szakaszával 92,8 és 97 fkm között átfedést mutatnak; a tényleges kezelői határ és a jegy pontos érvényessége miatt horgászat előtt egyeztess az érintett egyesületekkel. A csatorna többi szakasza külön víztérkódon és kezelőnél szerepel."
    : isSioTolnanemedi
    ? "A Sió-csatorna Tolnanémedi Petőfi Horgászegyesülethez tartozó szakasza a 77 és 82 folyamkilométer között húzódik, víztérkódja 17-006-1-1. A MOHOSZ nyilvántartása 18 hektáros vízterületként tartja számon. A helyi horgászati feltételek eltérhetnek a csatorna szomszédos szakaszain érvényes szabályoktól; a Tolnanémedi Petőfi HE tájékoztatása szerint például a vízben állva történő horgászat tiltott lehet. Jegyvásárlás előtt érdeklődj az egyesületnél a mindenkor érvényes helyi horgászrendről és az engedély pontos területi hatályáról."
    : isSioSimontornya
    ? "A Sió-csatorna 68 és 77 folyamkilométer közötti szakasza a Simontornyai Horgász Egyesület kezelésében áll, víztérkódja 17-005-1-1. A MOHOSZ nyilvántartása 19 hektáros vízterületként sorolja fel. A csatorna ezen része külön halgazdálkodási vízterület a Tolnanémedi Petőfi HE 77–82 fkm közötti szakaszától és a Pálfa Községi Horgász és Halász Egyesület 58–68 fkm közötti szakaszától. A horgászat megkezdése előtt ellenőrizd a Simontornyai HE aktuális jegyfeltételeit és helyi horgászrendjét, mert a szomszédos szakaszokra váltott engedély nem feltétlenül érvényes itt."
    : isSioPalfa
    ? "A Sió-csatorna 58 és 68 folyamkilométer közötti szakaszának halgazdálkodási kezelője a Pálfa Községi Horgász és Halász Egyesület, víztérkódja 17-004-1-1. A MOHOSZ nyilvántartása 21 hektáros területként tartja számon. A szakasz a Simontornyai HE 68–77 fkm közötti, illetve a TOHOSZ által kezelt 0–58 fkm közötti vízterülettől különálló egység. A megfelelő területi jegy kiválasztásakor a folyamkilométert és a víztérkódot is ellenőrizd, a helyi előírásokról pedig a Pálfa Községi Horgász és Halász Egyesületnél tájékozódj."
    : isSioTohosz
    ? "A Sió-csatorna 0 és 58 folyamkilométer közötti szakasza a Dunától az 58. fkm-ig húzódik, víztérkódja 17-003-1-1, halgazdálkodási kezelője a Tolna Vármegyei Horgászegyesületek Szövetsége (TOHOSZ). A szövetség 2027. január 1-jétől érvényes általános és speciális horgászrendje is elérhető. A parti horgászat csak a helyi horgászrendben kijelölt partszakaszokon engedélyezett, a csónakos horgászatnak pedig külön feltételei vannak; a betorkolások és fokok 20 méteres körzetében február 1. és június 30. között tilos a halfogás. A ponty megtartható mérettartománya 30–60 centiméter. A 2027-es szezonban indulás előtt olvasd el a TOHOSZ aktuális horgászrendjét, és ellenőrizd, hogy a jegyed a főág mely részére és milyen módszerre jogosít."
    : isRabaGyorCity
    ? "A Rába Győr városi szakasza a győri GySEV vasúti hídtól a Petőfi hídig húzódik, víztérkódja 08-183-1-1. A MOHOSZ vízterületi nyilvántartása a szakaszhoz a Magyar Vagon és Gépgyár Horgász Egyesületet kapcsolja kezelőként; a Sporthorgász Egyesületek Győr-Moson-Sopron megyei Szövetségének tájékoztatása szerint a szövetségi folyóvízi jegy is érvényes lehet, a fogási kvótát pedig a szomszédos Rába-szakaszokkal összevontan kell figyelembe venni. A városi folyószakaszon a parti hozzáférés, a hidak környezete és a helyi kezelői előírások határozzák meg a horgászat feltételeit. A 2027-es horgászat előtt ellenőrizd a Magyar Vagon és Gépgyár Horgász Egyesület aktuális horgászrendjét, valamint a jegy pontos érvényességét."
    : isRabaGyorLower
    ? "A Rába alsó győri szakasza a Petőfi hídtól a Duna-Rába torkolatig húzódik, víztérkódja 08-184-1-1. A MOHOSZ nyilvántartása a Rábatext Horgász Egyesületet nevezi meg halgazdálkodási hasznosítóként. A folyó ezen rövid, városi környezetben futó része külön vízterület a GySEV vasúti hídtól a Petőfi hídig tartó 08-183-1-1 szakasztól, ezért a két terület jegyfeltételeit és helyi szabályait nem szabad összekeverni. A 2023-ban közzétett Rábatext horgászrend visszavonásig érvényesnek jelöli magát, de a 2027-es horgászat előtt ellenőrizd, hogy a kezelő adott-e ki újabb szabályzatot vagy módosítást."
    : isHarmasKorosUpper
    ? "A Hármas-Körös felső szakasza a Kettős- és Sebes-Körös összefolyásától (91,3 fkm) a Szelevény község keleti határában található gátőrházig (12 fkm) tart. A víztérkódja 04-201-1-1, halgazdálkodási kezelője a Körösvidéki Horgász Egyesületek Szövetsége (KHESZ). A békésszentandrási duzzasztó a folyót markánsan eltérő felső- és alsóvízi jellegű részekre osztja; a felső szakasz szélesebb és lassabban áramló medre más horgászati körülményeket kínál, mint az alsó folyó. Ez a rekord a korábban bemutatott Hármas-Körös vízterület felső, KHESZ által kezelt részét részletezi, nem egy másik folyót jelöl. Horgászat előtt ellenőrizd a KHESZ aktuális helyi horgászrendjét és a területi jegyed érvényességét."
    : isHarmasKorosLower
    ? "A Hármas-Körös alsó szakasza a Szelevény község keleti határában található gátőrháztól (12 fkm) a Tisza torkolatáig (0 fkm) tart. A vízterület víztérkódja 06-005-1-1; a szakaszt a Körösvidéki Horgász Egyesületek Szövetsége (KHESZ) a Horgászegyesületek Csongrád Megyei Szövetségével (HECSMSZ) együttműködésben kezeli. A víztérkód és a kezelői együttműködés miatt ezt a részt külön kell választani a Hármas-Körös felső, 04-201-1-1 kódú szakaszától. A horgászati feltételeket a két szövetség aktuális tájékoztatása és a területi jegy pontos érvényessége határozza meg. A 2027-es szezon előtt ellenőrizd az új helyi horgászrendeket és az esetleges időszakos korlátozásokat."
    : isKettosKorosSzanazug
    ? "A Kettős-Körös a Fehér- és Fekete-Körös Szanazugnál található összefolyásától a Sebes-Körössel való egyesülésig húzódik, hossza 37,26 folyamkilométer. A vízterület víztérkódja 04-202-1-1, teljes szakaszát a Körösvidéki Horgász Egyesületek Szövetsége (KHESZ) kezeli. A folyó változatos medrű, kanyarulatai, kövezései és part menti törései többféle folyóvízi horgászmódszer számára kínálnak lehetőséget. A V090 rekord ugyanazt a teljes Kettős-Körös-vízterületet jelöli, mint a korábban bemutatott Kettős-Körös-adatlap (V041), ezért nem önálló, másik vízszakasz. A KHESZ horgászrendje kíméleti és ívóhelyi korlátozásokat is tartalmaz; horgászat előtt ellenőrizd a hatályos szabályokat és a területi jegy érvényességét."
    : isSebesKorosHatarszakasz
    ? "A Sebes-Körös magyarországi szakasza a román határtól (58,56 fkm) a Kettős-Körössel való összefolyásig (0 fkm) tart. A vízterület víztérkódja 09-122-1-1, teljes magyarországi szakaszát a Körösvidéki Horgász Egyesületek Szövetsége (KHESZ) kezeli. A folyó 59,56 folyamkilométer hosszú, medre és sodrása változatos, partjain természetes folyóvízi élőhelyek találhatók. A KHESZ tájékoztatása szerint a lékhorgászat tilos, a Berettyó torkolatánál téli vermelőhely-védelmi korlátozás, a hallépcső környezetében pedig egész éves horgászati tilalom érvényes. A V091 rekord ugyanazt a teljes magyarországi Sebes-Körös-szakaszt jelöli, mint a korábban bemutatott Sebes-Körös-adatlap (V042). Horgászat előtt ellenőrizd a KHESZ aktuális horgászrendjét és a kíméleti területek határait."
    : isTiszaBacs
    ? "A Tisza Bács-Kiskun vármegyei szakasza a 266,5 és 258 folyamkilométer közötti, rövid, de önállóan nyilvántartott folyóvízi horgászterület. A víztérkódja 03-080-1-1; a MOHOSZ 2026-os összevont területi jegylistája külön vízterületként sorolja fel. A szakasz Tiszaug térségében található, a horgászati lehetőségeket a folyó vízállása, sodrása és a parti megközelítés határozza meg. A szakasz nem azonos a felette fekvő Jász-Nagykun-Szolnok vármegyei Közép-Tiszával, és nem tartozik a Csongrád-Csanád vármegyei alsó-tiszai vízterülethez sem. A 2027-es horgászat előtt ellenőrizd a területi jegy érvényességét, az országos horgászrend előírásait és a vízterületre vonatkozó aktuális helyi tájékoztatást."
    : isTiszaCsongrad
    ? "A Tisza Csongrád-Csanád vármegyei szakasza a 258 és 160 folyamkilométer közötti, közel 98 kilométer hosszú alsó-tiszai folyórész. A vízterület víztérkódja 06-003-1-1, halgazdálkodási kezelője a Horgászegyesületek Csongrád Megyei Szövetsége (HECSMSZ). A folyó Szeged, Algyő, Mindszent és Csongrád térségében változatos parti és csónakos horgászati lehetőségeket kínál; a vízállás és a sodrás a meghorgászható helyeket jelentősen befolyásolja. Fontos adatbázis-azonosítási szempont, hogy ez a 258–160 fkm közötti, 06-003 kódú vízterület megegyezik a korábban bemutatott Alsó-Tisza-adatlappal (V037), tehát nem különálló folyószakasz. A HECSMSZ 2026–2027-es téli időszakra is hirdetett külön korlátozásokat, ezért indulás előtt mindig ellenőrizd a szövetség legfrissebb közleményeit és a területi jegyed érvényességét."
    : isDravaSomogy
    ? "A Dráva Somogy vármegyei szakasza Őrtilostól, a 237. folyamkilométer térségétől Szentborbásig, a 130. folyamkilométer környékéig húzódik. A vízterület víztérkódja 14-012-1-1, halgazdálkodási kezelője a Horgász Egyesületek Somogy Megyei Szövetsége (HESOSZ). A folyó határvízi jellege, változó vízállása, sodrása és természetes partszakaszai sajátos horgászati körülményeket teremtenek. A HESOSZ 2027-re közzétette a Dráva területi jegyeinek árait; az éves jegyek a vonatkozó előírások betartásával csónakos horgászatra is jogosíthatnak, a napi jegyekhez pedig külön csónakhasználati kiegészítő jegy váltható. A csónakos horgászathoz szükséges további engedélyeket és a helyi horgászrend feltételeit indulás előtt ellenőrizd. Ez a vízterület azonos a korábban feldolgozott Somogy vármegyei Dráva-adatlappal (V039)."
    : isDravaBaranya
    ? "A Dráva Baranya vármegyei szakasza a folyó 68 és 130,5 folyamkilométer közötti részén húzódik, víztérkódja 02-001-1-1. A halgazdálkodási kezelő a Horgász Egyesületek Baranya Megyei Szövetsége (HEBMESZ), amely a MOHOSZ nyilvántartásában is ehhez a vízterülethez kapcsolódik. A Dráva ezen a szakaszon természetes, határ menti folyóvízi környezetben halad; a sodrás, a vízállás és a parti hozzáférés változásai a horgászat megtervezésénél külön figyelmet igényelnek. A Somogy vármegyei Dráva-szakasz külön vízterület, más víztérkóddal és kezelővel, ezért a területi jegyek érvényességét nem szabad összekeverni. Horgászat előtt ellenőrizd a HEBMESZ aktuális helyi horgászrendjét, a területi jegy hatályát és az esetleges természetvédelmi korlátozásokat."
    : isRabaVas
    ? "A Rába Vas vármegyei főmedre az országhatártól a Nicki gátig húzódik; a víztérkódja 18-021-1-1. A MOHOSZ vízterületi jegyzéke a folyószakaszt a Magyarlaki-holtággal együtt tartja nyilván, a halgazdálkodási kezelő a Sporthorgász Egyesületek Vas Megyei Szövetsége. A folyó ezen a részen természetes, változatos sodrású és medrű horgászvizet kínál, ahol a vízállás és a parti hozzáférés jelentősen befolyásolja a lehetőségeket. A Nicki gát és a Ragyogó híd közötti részhez kapcsolódó szabályok és jegyérvényesség eltérhetnek a folyó további szakaszaitól; a Győr-Moson-Sopron vármegyei jegyekkel való átfedést a két szövetség megállapodása szabályozza. A nicki–kenyeri holtág kíméleti terület, ahol horgászni tilos. Indulás előtt ellenőrizd a Vas vármegyei szövetség aktuális horgászrendjét és a jegyed érvényességét."
    : isRabaGyMS
    ? "A Rába Győr-Moson-Sopron vármegyei főmedrének Nicki gát és a győri GySEV vasúti híd közötti szakasza a 08-182-1-1 víztérkód alatt szerepel. A vízterület a folyó hullámterét és vízrendszerének meghatározott részeit is magában foglalja; a halgazdálkodási kezelést a Sporthorgász Egyesületek Győr-Moson-Sopron megyei Szövetsége látja el. A szövetség területi jegye a Nicki műgáttól a GySEV vasúti hídig érvényes, a Ragyogó hídtól a Nicki gátig terjedő szomszédos szakasz pedig külön, 18-021-1-1 víztérkódon szerepel, de a szövetségek közötti megállapodás alapján egyes jegyek mindkét részre érvényesek lehetnek. A Kenyeri hallépcső, a nicki duzzasztó és a Kenyeri erőmű üzemi területe tiltott, a nicki–kenyeri holtág pedig kíméleti terület. A 2026-os szövetségi horgászrend 2027. január 31-ig érvényes; horgászat előtt ellenőrizd az új szabályzat megjelenését és a jegy pontos hatályát."
    : isDunaBaranya
    ? "A Duna Baranya vármegyei szakasza a 1465 és 1433,5 folyamkilométer közötti folyórész, amely Mohács, Dunaszekcső és a déli ártéri területek térségében húzódik. A víztérkódja 02-010-1-1, a MOHOSZ nyilvántartása szerint a halgazdálkodási hasznosító a Horgász Egyesületek Baranya Megyei Szövetsége (HEBMESZ). A főmeder mellett több önálló ártéri holtág és mellékág található, amelyek külön víztérkóddal és eltérő területi jegyfeltételekkel rendelkezhetnek. A Duna vízállása, a sodrás és az ártéri utak állapota a horgászhelyek megközelíthetőségét is befolyásolja. A 2027-es horgászat előtt ellenőrizd a MOHOSZ aktuális területi jegylistáját, a HEBMESZ tájékoztatását és az adott partszakaszra vonatkozó helyi korlátozásokat."
    : isTiszaSzSzB
    ? "A Tisza Szabolcs-Szatmár-Bereg vármegyei szakasza a 744,85 és 494 folyamkilométer közötti, hosszú felső-tiszai folyórész. A vízterület víztérkódja 15-164-1-1, amelyet a MOHOSZ összevont területi jegyrendszere is külön vízterületként tart nyilván. A folyó ezen a szakaszon kanyargós medrével, változó sodrásával, homokpadjaival és hullámtéri élőhelyeivel sokféle horgászati lehetőséget kínál. Fontos adatbázis-azonosítási szempont, hogy a V075 rekord ugyanazt a 744,85–494 fkm közötti, 15-164 kódú vízterületet jelöli, mint a korábban bemutatott Felső-Tisza-adatlap; nem egy másik folyószakaszról van szó. A területi jegy kiválasztásakor a víztérkódot és a jegy pontos érvényességét ellenőrizd, a 2027-es horgászat előtt pedig olvasd el az aktuális országos és helyi előírásokat."
    : isTiszaBazFelso
    ? "A Tisza Borsod-Abaúj-Zemplén vármegyei felső szakasza a 494 és 477 folyamkilométer közötti folyórész, amely a Szabolcs-Szatmár-Bereg vármegyei szakasz folytatása. A víztérkódja 05-002-1-1; a MOHOSZ 2026-os összevont területi jegylistája önálló vízterületként sorolja fel. A folyó ezen a részen természetes mederrel, változó sodrással és hullámtéri kapcsolatokkal rendelkezik. A határszakaszok és a helyi jogosultságok miatt a horgászat előtt különösen fontos a pontos folyamkilométer és a területi jegy érvényességének ellenőrzése. A 2027-es szezonban az Országos Horgászrend mellett az adott vízterületre vonatkozó helyi szabályok is irányadók; indulás előtt ellenőrizd a MOHOSZ és az illetékes kezelő aktuális tájékoztatását."
    : isTiszaBazAlso
    ? "A Tisza Borsod-Abaúj-Zemplén vármegyei alsó szakasza a 477 és 440 folyamkilométer közötti rész, a Tiszabábolnai Holt-Tisza kifolyásától a Hejő-torokig. A vízterület víztérkódja 05-003-1-1, nyilvántartott területe a HEBOSZ tájékoztatása szerint mintegy 660 hektár. A folyó vadregényes, ártéri környezetben halad, változatos mederviszonyokkal és természetes folyóvízi élőhelyekkel. A HEBOSZ közzétette a szakasz 2026. évi horgászrendjét; a 2027-es horgászat előtt ellenőrizd, hogy elérhető-e már az új helyi szabályzat. A gáton történő közlekedés engedélyköteles lehet, ezért a parti megközelítés előtt a vízügyi és kezelői előírásokat is vedd figyelembe."
    : isTiszaToFolyoszakasz
    ? "A Tisza-tóhoz tartozó folyószakasz a Tisza 440,3 és 403,2 folyamkilométer közötti részét foglalja magában, amely a 10-009-1-1 víztérkódú Tisza-tavi vízterület része. A halgazdálkodási hasznosító a Magyar Országos Horgász Szövetség (MOHOSZ), a szakasz horgászati szabályait a Tisza-tó helyi horgászrendje határozza meg. Fontos, hogy ez a folyórész nem különálló, a Tisza-tótól független vízterület: a V078 rekord ugyanannak a Tisza-tavi vízterületnek a folyómedri szakaszát nevezi meg, amely a Tisza-tó adatlapján is szerepel. A MOHOSZ 2026-os horgászrendje 2027. január 31-ig érvényes; a következő horgászidőszak előtt ellenőrizd az új szabályzatot és a területi jegy érvényességét."
    : isTiszaJNSZ
    ? "A Tisza Jász-Nagykun-Szolnok vármegyei szakasza a 403 és 266,5 folyamkilométer közötti, hosszú közép-tiszai folyórész. A vízterület víztérkódja 16-225-1-1, halgazdálkodási kezelője a Közép-Tisza-Vidéki Horgász Egyesületek Szövetsége (KTVHESZ). A folyó ezen a szakaszon több települést érint, köztük Tiszafüred, Tiszaroff, Szolnok és Tiszavárkony térségét; a változó sodrás, vízállás és mederforma eltérő parti és csónakos horgászati lehetőségeket kínál. Fontos adatbázis-azonosítási szempont, hogy a V079 rekord ugyanazt a 403–266,5 fkm közötti, 16-225 kódú vízterületet jelöli, mint a korábban bemutatott Közép-Tisza-adatlap; nem különálló folyószakasz. A KTVHESZ helyi horgászrendje és a 2027-es Országos Horgászrend együtt irányadó, ezért horgászat előtt ellenőrizd a hatályos szabályokat és a jegy pontos érvényességét."
    : isDunaTolna
    ? "A Duna Tolna vármegyei, 1493 és 1520 folyamkilométer közötti szakaszát a Tolna Vármegyei Horgászegyesületek Szövetsége (TOHOSZ) kezeli, víztérkódja 17-002-1-1. A szövetség 2027. január 1-jétől érvényes horgászrendje és területi jegyei ehhez a vízterülethez tartoznak. A szakasz a Gemenc térségéhez kapcsolódik, ahol a főmeder mellett ártéri mellékvizek és holtágak is találhatók; ezek azonban külön vízterületek lehetnek, ezért a főági jegy érvényességét nem szabad automatikusan kiterjeszteni rájuk. Fontos adatbázis-azonosítási szempont, hogy ez a 17-002-1-1 kódú, 1493–1520 fkm közötti szakasz megegyezik a Gemenci Duna-szakaszként szereplő vízterülettel; nem különálló, másik dunai szakasz. A horgászat előtt ellenőrizd a TOHOSZ 2027-es horgászrendjét, a területi jegy pontos érvényességét és a természetvédelmi korlátozásokat."
    : isDunaBacsKiskun
    ? "A Duna Bács-Kiskun vármegyei szakasza a 1493 és 1465 folyamkilométer közötti, mintegy 28 kilométer hosszú folyórészt foglalja magában. A vízterület víztérkódja 03-092-1-1; a halgazdálkodási jog állami nyilvántartásban szerepel, a területi jegyeket és a helyi horgászati feltételeket a Bács-Kiskun Vármegyei Horgászegyesületek Szövetsége (BÁCSHOSZ) tájékoztatása alapján kell ellenőrizni. A főmederhez azonos víztérkódon több mellékág és ártéri víz is kapcsolódik, köztük a Móric-Duna, Simon-Duna, Hágli-Duna, Sáros-Duna, Herceg-gödör, Öreg-Cserta és Vén-Duna, valamint további felsorolt szakaszok. A jegy érvényessége ezért nem pusztán a főágra, hanem a kezelő által meghatározott vízterületekre terjedhet ki. A 2026-os BÁCSHOSZ összevont horgászrend felsorolja ezt a Duna-szakaszt; a 2027-es horgászat előtt ellenőrizd, hogy megjelent-e az új helyi szabályzat."
    : isDunaPaks
    ? "A paksi Duna-szakasz a folyó 1564 és 1520 folyamkilométer közötti részén húzódik. A víztérkódja 17-001-1-1, a területi jegyeket a Bács-Kiskun Vármegyei Horgászegyesületek Szövetsége (BÁCSHOSZ) teszi közzé. A folyó ezen a szakaszon változatos sodrású és medrű, a vízállás és a hajózási viszonyok a horgászhelyek megközelíthetőségét is befolyásolják. A BÁCSHOSZ 2026-os összevont helyi horgászrendje külön nevesíti a paksi Duna 1564–1520 fkm közötti részét. A jegy kiválasztásakor ellenőrizd a víztérkódot és a jegy pontos területi érvényességét; a 2027-es horgászat előtt pedig keresd a következő évre közzétett szabályzatot és jegytájékoztatót."
    : isDunaFejer
    ? "A Duna Fejér vármegyei horgászati szakasza a 1630 és 1564 folyamkilométer közötti rész, amelynek víztérkódja 07-020-1-1. A nyilvános kezelői adatlap 3715,4 hektáros vízterületet és a Horgászegyesületek Fejér Megyei Szövetségéhez (HOFESZ) kapcsolódó kezelést jelöl; a Dunaújvárosi Sporthorgász Egyesület a szakasz területi jegyeiről és horgászati tudnivalóiról is tájékoztat. A jegy a főmeder mellett a Váli-víz meghatározott részére is kiterjedhet, ugyanakkor több mellékág, öböl és különálló vízterület kivételt képez. A kezelői ismertető kíméleti területeket is jelez, ahol időszakos ívóhely- vagy vermelőhely-védelem miatt tilalom lehet érvényben. A 2027-es horgászat előtt ellenőrizd az új helyi horgászrend megjelenését és a jegy pontos érvényességét."
    : isDunaFovaros
    ? "A Duna fővárosi horgászszakasza a 1657 és 1630 folyamkilométer közötti, Budapestet érintő folyórész. A vízterület víztérkódja 01-002-1-1, a helyi horgászati feltételekről és területi jegyekről a Fővárosi Horgászegyesületek Szövetsége (FŐHESZ) ad tájékoztatást. A városi szakasz mindkét partján találhatók horgászatra alkalmas partszakaszok, de a rakparti hozzáférés, a hajóforgalom és a helyi korlátozások miatt a konkrét helyszín kiválasztása körültekintést igényel. A FŐHESZ 2027-es dunai területi jegyei a fővárosi szakaszra is érvényesek; a Lágymányosi-öböl, a Szabadkikötők és a Hárosi-öböl külön vízterületek, amelyekre a dunai jegy nem feltétlenül jogosít. Horgászat előtt ellenőrizd a területi jegy pontos hatályát és a szövetség aktuális helyi horgászrendjét."
    : isDunaPestSzob
    ? "A Duna Budapest és Szob közötti szakasza a 1708 és 1657 folyamkilométer közötti, Pest vármegyét is érintő folyórész; víztérkódja 13-031-1-1. A Fővárosi Horgászegyesületek Szövetsége (FŐHESZ) 2027-es dunai területi jegyei erre a szakaszra, valamint a Szentendrei-Duna-ág 1–31 folyamkilométer közötti részére is érvényesek. A főág mentén Szob, Kisoroszi, Tahitótfalu, Surány és a Dunakanyar további települései kínálnak eltérő parti horgászati lehetőségeket. A mentett oldali öblök és egyes kapcsolódó vízterületek külön szabályozás alá eshetnek, ezért a jegy érvényességét és a kíméleti területeket mindig a FŐHESZ hivatalos térképei és horgászrendje alapján ellenőrizd."
    : isDunaKEM
    ? "A Duna Komárom-Esztergom vármegyei szakasza a komáromi vasúti hídtól az Ipoly torkolatáig, a 1770,3 és 1708 folyamkilométer közötti részen húzódik. A vízterület víztérkódja 11-009-1-1, halgazdálkodási kezelője a Komárom-Esztergom Vármegyei Horgászegyesületek Szövetsége (KEMHESZ). A szakasz Komárom, Almásfüzitő, Dunaalmás, Neszmély, Lábatlan, Nyergesújfalu, Tát és Esztergom térségében kínál folyóvízi horgászati lehetőségeket; a parti hozzáférést és a meghorgászható helyeket a vízállás jelentősen befolyásolhatja. A területi jegy egyes mellékvizekre is kiterjedhet, de ezek között időszakos vízfolyások is vannak, ezért az adott hely aktuális horgászhatóságát külön ellenőrizni kell. A KEMHESZ 2026-os dunai horgászrendje a 2026-os horgászévre szólt; a 2027-es horgászat előtt az új szabályzatot és jegyérvényességet ellenőrizd."
    : isDunaGyMS
    ? "A Duna Győr-Moson-Sopron vármegyei szakasza az országhatártól a komáromi vasúti hídig, a 1850 és 1770,3 folyamkilométer közötti magyar oldali folyószakaszon húzódik. A vízterület víztérkódja 08-032-1-1, halgazdálkodási kezelője a Sporthorgász Egyesületek Győr-Moson-Sopron megyei Szövetsége. A főmeder mellett a területi jegy érvényessége több jobb parti mellékágrendszerre és betorkolló vízfolyásra is kiterjedhet, köztük a Gönyűi, Véneki és Nagybajcsi mellékágrendszerekre; a kivételeket és az egyes jegytípusok pontos hatályát a szövetség jegytájékoztatója rögzíti. A Szigetköz közelsége miatt a vízállás és a természetvédelmi korlátozások a megközelíthetőséget is befolyásolhatják. A szövetség 2026-os helyi horgászrendje 2027. január 31-ig érvényes, ezért a következő horgászév előtt ellenőrizd az új szabályzat megjelenését."
    : isCarpDreamLake
    ? "A Carp Dream Lake Tornyiszentmiklós közelében, a szlovén határ térségében található, mintegy 16 hektáros bányató, amely elsősorban nagytestű pontyokra specializálódott bojlis horgászvízként ismert. A tó változatos mélységű, egyes részei a hét métert is elérik, a horgászat pedig előre egyeztetett, foglalható állásokból történik. A nyilvános tóismertető több különálló horgászpozíciót, Catch & Release jegyet, csónakhasználati és behordási lehetőséget is felsorol. A horgászhelyek kapacitása és a használható botok száma pozíciónként eltér, ezért a foglalás előtt mindig a tó üzemeltetőjének aktuális szabályzatát kell ellenőrizni. A Carp Dream Lake magánüzemeltetésű horgászvíz; a foglalás, a díjak és a helyszíni feltételek tekintetében az üzemeltető közvetlen tájékoztatása az irányadó."
    : isSiratoHoltag
    ? "A Békésszentandrási Sirató-holtág a Hármas-Körös mentett oldalán, Békésszentandrás és Öcsöd térségében található, 4,9 folyamkilométer hosszú, 37,1 hektáros holtág. A teljes vízterületet a Körösvidéki Horgász Egyesületek Szövetsége (KHESZ) kezeli, a Kákafoki összekötő csatornával együtt; víztérkódja 04-006-1-1. A holtág átlagos vízmélysége a kezelő ismertetése szerint 1,8 méter, partjain beépített nyaralóövezetek és szabadon megközelíthető horgászhelyek egyaránt találhatók. A jellemző halfajok közé tartozik a ponty, az amur, a csuka, a süllő és a keszegfélék. A KHESZ többféle időtartamú és jogosultságú területi jegyet kínál a vízterületre. Horgászat előtt ellenőrizd a szövetség aktuális horgászrendjét, a jegyed érvényességét és az esetleges időszakos korlátozásokat."
    : isSostoiFehervar
    ? "A Székesfehérvár déli részén található Sóstó kiemelkedő természeti értékű, védett vizes élőhely, amely a Sóstó-Homokbánya és a helyi védettségű Sóstó Természetvédelmi Terület része. A tó és környezete fontos élőhelyet biztosít számos védett és fokozottan védett faj számára. A Városgondnokság és a városi tájékoztatás egyértelműen jelzi, hogy a Sóstó területén tilos a horgászat; a tiltás nem csupán egyes partszakaszokra, hanem a természetvédelmi tóra vonatkozik. A vízben élő halak a védett ökoszisztéma részét képezik, ezért a tó nem kezelhető szabadon látogatható horgászvízként. A környék felkeresésekor tartsd be a kihelyezett jelzéseket, és a horgászati lehetőségeket ne keverd össze Székesfehérvár más, különálló horgásztavaival."
    : isFenyesTavak
    ? "A tatai Fényes-forrásvidék több, egymástól eltérő rendeltetésű tóból és víztérből áll. A horgászati célú Fényesfürdő-vízrendszer a nyilvántartásokban 11-0013-1-5 víztérkóddal és 2,5 hektáros területtel szerepel; a helyi önkormányzati tájékoztatás az Arany Ponty Horgász Egyesületet nevezi meg kezelőként. A fürdő és a természetvédelmi forrásvidék más részei nem tekinthetők automatikusan horgászható víznek, ezért fontos a kijelölt horgásztó és az egyéb tavak megkülönböztetése. A korábbi helyi tájékoztatás szerint napijeggyel napkeltétől napnyugtáig lehet horgászni, csónak használata nem engedélyezett, a lékhorgászat pedig tilos. Mivel ezek az információk korábbi önkormányzati adatlapról származnak, indulás előtt mindenképpen egyeztess az egyesülettel az aktuális jegyekről és szabályokról."
    : isTataiOregTo
    ? "A Tata belvárosában található Öreg-tó mintegy 215–230 hektáros, sekély, természetes tó, amely kiemelkedő természeti és madárvédelmi értéket képvisel. A nyilvántartásokban 11-001-1-1 víztérkóddal szerepel. Fontos tudni, hogy az Öreg-tó nem szabadon horgászható víz: a nyilvános kezelői tájékoztatások szerint a tó halgazdálkodási területén a sporthorgászat tilos, a halállományt a hagyományos lehalászásig védelem alatt tartják. A vízparton ezért ne a környező horgászvizek – például a Cseke-tó vagy a Derítő-tó – szabályaiból indulj ki, mert azok különálló vízterületek. A tó környezetének látogatásakor a természetvédelmi, közlekedési és területhasználati előírásokat is tartsd be. A HorgászIránytű adatlapja a vízterület azonosítását és a horgászati korlátozás egyértelmű bemutatását szolgálja."
    : isGemenciDuna
    ? "A Gemenc térségében húzódó Duna-szakasz horgászati szabályait a folyó pontos folyamkilométere és a halgazdálkodási vízterület besorolása alapján kell megállapítani. A Tolna Vármegyei Horgászegyesületek Szövetsége 2027-re közzétett vízterületi jegyzéke a Duna 1493–1520 folyamkilométer közötti szakaszát 17-002-1-1 víztérkóddal jelöli, és ehhez külön 2027-től érvényes horgászrend tartozik. Fontos, hogy a gemenci ártér holtágai és belső vizei több önálló halgazdálkodási vízterületet alkotnak, eltérő kezelőkkel és víztérkódokkal; ezek nem azonosak a Duna főágával. A Duna-Dráva Nemzeti Park területén természetvédelmi és területhasználati előírások is érvényesek, ezért a horgászat megtervezésekor a pontos partszakaszt, a területi jegy hatályát és a kezelő aktuális tájékoztatását egyaránt ellenőrizd."
    : isMosoniDuna
    ? "A Mosoni-Duna a Duna egyik jelentős mellékága, amely a Szigetközön keresztül Rajka térségétől a győri torkolatig húzódik. A Sporthorgász Egyesületek Győr-Moson-Sopron megyei Szövetségének nyilvántartása a Mosoni-Dunát és vízrendszerének jelentős részét 08-140-1-1 víztérkód alatt, 553,40 hektáros területként tartja számon. A győri szakasz egyes részei külön kódon szerepelnek: a Rábca-torkolat és a Kossuth híd közötti rész 08-145-1-1, a Kossuth hídtól a Pataházi zsilipig tartó szakasz pedig 08-146-1-1. A Mosoni-Duna holtágai és az Iparcsatorna sem minden esetben tartoznak ugyanahhoz a vízterülethez, ezért a területi jegy érvényességét mindig a pontos helyszín alapján ellenőrizd. A szövetség 2026-os horgászrendje 2027. január 31-ig érvényes; a következő időszakra figyeld a kezelő új szabályzatát és közleményeit."
    : isDunaBudapestPest
    ? "A Duna Budapest és Pest vármegyei szakaszán a horgászati jogosultságot a folyó pontos szakasza és a területi jegy érvényessége határozza meg. A fővárosi, 1630–1657 folyamkilométer közötti szakasz víztérkódja 01-002-1-1; a Budapest és Szob közötti, 1657–1708 folyamkilométeres rész, valamint a Szentendrei-Duna-ág a 13-031-1-1 víztérkódhoz tartozik. A Fővárosi Horgászegyesületek Szövetségének 2027-es dunai területi jegyei a közzétett feltételek szerint a 1630–1708 fkm közötti szakaszra és a Szentendrei-Duna-ágra is érvényesek. A Duna sodrása, vízállása és változatos medre miatt a horgászhely kiválasztásakor a biztonságos parti megközelítésre is figyelni kell. Jegyvásárlás előtt mindig ellenőrizd a jegyhez tartozó pontos vízterületeket, a helyi horgászrendet és az esetleges kíméleti területeket."
    : isTiszadobi
    ? "A Tiszadobi Holt-Tisza Szabolcs-Szatmár-Bereg vármegyében, Tiszadob térségében található, mintegy 70 hektáros holtág. A nyilvános vízterületi adatlapok 15-010-1-1 víztérkóddal jelölik; a holtágat a hullámtéri magángát és az átjárók négy részre, Darab-Tiszára, Falu-Tiszára, Malom-Tiszára és Szűcs-Tiszára tagolják. A vízterület változatos állóvízi élőhelyet kínál, de a vízpart megközelíthetősége és a horgászat feltételei az egyes részeken eltérhetnek. A nyilvános adatlapok a Hortobágyi Nemzeti Park Igazgatóságát nevezik meg kezelőként, ezt és a területi jegy aktuális érvényességét azonban horgászat előtt célszerű az illetékes szervezetnél is ellenőrizni. A 2027-es horgászatra az országos horgászrend mellett az adott vízre közzétett helyi előírások és eseti korlátozások az irányadók."
    : isGyalai
    ? "A Gyálai-holtág elnevezés több, egymással kapcsolatban álló, de horgászati és nyilvántartási szempontból nem feltétlenül egységes vízterületet takar Szeged és Röszke térségében. A rendszerhez a Görbe, a Lisztes–Sárgás, valamint a Fehérpart–Szilvás néven ismert szakaszokat is kapcsolják. A nyilvános horgászati adatlapok eltérő területnagyságokat és víztérkódokat sorolnak fel, a hatósági nyilvántartásban pedig a Fehérpart–Szilvás rész külön vízterületként is megjelenik. Emiatt a megfelelő területi jegy kiválasztásakor mindig a ténylegesen meghorgászni kívánt szakasz nevét és víztérkódját kell ellenőrizni. A holtág vízjárását a Tiszával fennálló kapcsolata is befolyásolhatja, a part menti használatra pedig helyi korlátozások vonatkozhatnak. A HorgászIránytű adatlapja a vízrendszer áttekintését segíti; indulás előtt ellenőrizd az illetékes kezelő aktuális tájékoztatását és a jegy pontos érvényességét."
    : isBalaton
    ? "A Balaton Magyarország legismertebb és legnagyobb tava, amely a hazai horgászat egyik meghatározó helyszíne. A tó hatalmas vízfelülete, változatos partszakaszai és különböző horgászati lehetőségei sokféle horgászmódszer számára kínálnak lehetőséget. A balatoni horgászat megkezdése előtt fontos megismerni az érvényes helyi horgászrendet és a megfelelő területi jegyeket. A halgazdálkodásra jogosult a Balatoni Halgazdálkodási Nonprofit Zrt. A HorgászIránytű adatlapján összegyűjtöttük a Balatonhoz kapcsolódó legfontosabb vízterületi információkat, a hivatalos horgászrend elérhetőségét, a jegyvásárlási lehetőségeket, valamint az elérhető vízállás- és időjárási adatokat."
    : isTiszaTo
      ? "A Tisza-tó, hivatalos nevén Kiskörei-víztározó, Magyarország második legnagyobb állóvize. A 127 négyzetkilométeres vízterületet nyílt vízfelületek, holtágak, morotvák, csatornák, szigetek és mocsaras élőhelyek teszik változatossá, ezért sokféle horgászati lehetőséget kínál. A Tisza-tavi horgászat előtt érdemes megismerni az aktuális helyi horgászrendet, a természetvédelmi előírásokat és a megfelelő területi jegyeket. A tó halgazdálkodási hasznosítója a Magyar Országos Horgász Szövetség (MOHOSZ), a helyi feladatokat a MOHOSZ Tisza-tavi Kirendeltsége látja el. A HorgászIránytű adatlapján összegyűjtöttük a Tisza-tóhoz kapcsolódó vízterületi információkat, a hivatalos horgászrend és a jegyvásárlás elérhetőségét, valamint az elérhető vízállás- és időjárási adatokat."
      : isVelenceiTo
        ? "A Velencei-tó a Dunántúl egyik jelentős horgászvize, változatos partszakaszaival és gazdag halállományával. A tó partjáról és – a helyi előírások betartásával – csónakból is horgászható, így többféle módszer kedvelői találhatnak megfelelő lehetőséget. A horgászat megkezdése előtt fontos megismerni a mindenkor érvényes Velencei-tavi horgászrendet, a természetvédelmi és kíméleti területekre vonatkozó szabályokat, valamint a megfelelő területi jegyeket. A Velencei-tó halgazdálkodási hasznosítója a Magyar Országos Horgász Szövetség (MOHOSZ), a helyi feladatokat a MOHOSZ Velencei-tavi Kirendeltsége látja el. A HorgászIránytű adatlapján összegyűjtöttük a Velencei-tóhoz kapcsolódó legfontosabb vízterületi információkat, a hivatalos horgászrend és a jegyvásárlás elérhetőségét, valamint az elérhető vízállás- és időjárási adatokat."
        : isKisBalaton
          ? "A Kis-Balaton a Balaton vízrendszerének fontos része, különleges vizes élőhelyeivel és természetvédelmi értékeivel. Horgászati lehetőség a vízrendszer kijelölt részén, a Kis-Balaton I. számú tározón található, kizárólag a horgászrendben meghatározott partszakaszokon. A horgászat előtt fontos megismerni a Balatoni Halgazdálkodási Nonprofit Zrt. által közzétett helyi horgászrend előírásait és a Kis-Balatonra érvényes területi jegy feltételeit. A szabályozás a természetvédelmi szempontokat is figyelembe veszi: többek között a csónakból történő horgászat nem engedélyezett, és a kijelölt horgászhelyek használata során a nádasok védelmére is ügyelni kell. A HorgászIránytű adatlapján összegyűjtöttük a Kis-Balatonhoz kapcsolódó vízterületi információkat, a hivatalos horgászrend és a jegyvásárlás elérhetőségét, valamint az elérhető vízállás- és időjárási adatokat."
          : isDeseda
            ? "A Deseda-tó Kaposvár közelében, Somogy vármegyében található, változatos mederviszonyú és hosszú partszakaszokkal rendelkező horgászvíz. A tó környezete helyi természetvédelmi oltalom alatt áll, ezért a horgászat során a természetvédelmi és a helyi használati előírásokat is figyelembe kell venni. A Desedán parti és csónakos horgászatra is van lehetőség, de az egyes partszakaszokra és napszakokra külön szabályok vonatkozhatnak; az éjszakai horgászat például csak a horgászrendben kijelölt helyeken és feltételekkel engedélyezett. A tó halgazdálkodási hasznosítója a Kaposvári Sporthorgász Egyesület. A MOHOSZ 2026. júniusi tájékoztatása szerint a Magyaregresi-ág halgazdálkodási hasznosítási joga is visszakerült az egyesülethez, és a jegyértékesítés a HORINFO rendszerben ismét elérhetővé vált; horgászatra kizárólag az ott megvásárolt érvényes jegy jogosít. A horgászat előtt mindig ellenőrizd a Deseda aktuális helyi horgászrendjét és a területi jegy feltételeit. A HorgászIránytű adatlapján összegyűjtöttük a hivatalos szabályzat, a jegyinformációk és a vízterületi adatok elérhetőségét."
            : isTuskeiTo
              ? "A Tüskei-tó Dombóvár Konda-völgyi részén, a város szélén található, a Dombóvári Városi Horgász Egyesület kezelésében álló horgászvíz. A Konda-patak völgyében kialakított tó változatos partszakaszokkal és többféle horgászati lehetőséggel várja a helyi és az érkező horgászokat. A vízterületen a ponty mellett ragadozóhalak – köztük süllő, csuka és harcsa – is megtalálhatók. A horgászat megkezdése előtt fontos megismerni az egyesület által közzétett helyi horgászrend előírásait, mert a Tüskei-tóra külön szabályok vonatkoznak a horgászmódszerekre, a megtartható halakra, a méretkorlátozásokra és a területhasználatra. A 2026. február 1-jétől érvényes horgászrend az egyesület hivatalos honlapján érhető el. A HorgászIránytű adatlapján összegyűjtöttük a Tüskei-tóhoz kapcsolódó vízterületi információkat, a hivatalos horgászrend és az egyesületi tájékoztatás elérhetőségét."
              : isLazberc
                ? "A Lázbérci-víztározó a Bán-patak felduzzasztásával kialakított víztározó Dédestapolcsány és Uppony térségében, Borsod-Abaúj-Zemplén vármegyében. A tó és környezete természeti és vízbázisvédelmi szempontból érzékeny terület, ezért a horgászat a szokásosnál szigorúbb feltételekhez kötött. A 2026-ban is érvényes helyi horgászrend szerint a tározón kizárólag partról, jégmentes időben lehet horgászni; a kijelölt tiltott partszakaszokat és a védőövezetre vonatkozó előírásokat is be kell tartani. A vízterület halgazdálkodási kezelője az ÉRV Lázbérci Horgászegyesülete. A területi jegyekről, a napijegyes horgászat feltételeiről és az aktuális korlátozásokról az egyesület hivatalos tájékoztatása ad iránymutatást. A HorgászIránytű adatlapján összegyűjtöttük a Lázbérci-víztározóhoz kapcsolódó legfontosabb vízterületi információkat és a hivatalos horgászrend elérhetőségét."
                : isRakaca
                  ? "A Rakacai-víztározó Borsod-Abaúj-Zemplén vármegyében, Szalonna és a környező települések térségében fekszik. A Rakaca-patak felduzzasztásával létrehozott, mintegy 178 hektáros tó Észak-Magyarország egyik jelentős horgászvize. Változatos mederfenék, többféle halfaj és a part menti, illetve szabályozott csónakos horgászat kínál lehetőséget az ide látogatóknak. A víztározó halgazdálkodási hasznosítója a Horgász Egyesületek Borsod-Abaúj-Zemplén Megyei Szövetsége (HEBOSZ). A 2026. január 1-jétől érvényes horgászrend külön szabályozza többek között a csónakhasználatot és a két, bójákkal jelölt kíméleti területet, ahol a horgászat tilos. A horgászat előtt érdemes áttekinteni a tóra és a Rakaca-patakra vonatkozó előírásokat, valamint a megfelelő parti vagy csónakos területi jegy feltételeit. A HorgászIránytű adatlapján összegyűjtöttük a Rakacai-víztározó hivatalos horgászrendjének és jegyinformációinak elérhetőségét."
                  : isFehervarcsurgo
                    ? "A Fehérvárcsurgói-víztározó a Gaja-patak felduzzasztásával létrehozott víztározó Fehérvárcsurgó és Kincsesbánya térségében, Fejér vármegyében. A vízterület elsődlegesen vízgazdálkodási feladatokat is ellát, ezért a vízszint változása és a műtárgyak környezetében érvényes korlátozások a horgászat tervezésekor különösen fontosak. A tározó halgazdálkodási kezelője a Horgász Egyesületek Fejér Megyei Szövetsége (HOFESZ). A vízen parti, meghatározott feltételek mellett csónakos, valamint előzetes foglaláshoz kötött bojlis horgászati lehetőségek is elérhetők. A 2026-os HOFESZ horgászrend külön szabályokat határoz meg többek között az éjszakai horgászatra, a behordásra, a csónakhasználatra és a kíméleti területekre. A horgászat előtt ellenőrizd a kiválasztott jegytípushoz tartozó előírásokat és az aktuális jegyárakat a kezelő hivatalos oldalán. A HorgászIránytű adatlapján összegyűjtöttük a vízterület legfontosabb adatait és a hivatalos tájékoztatás elérhetőségét."
                    : isPatkai
                      ? "A Pátkai-víztározó Fejér vármegyében, Székesfehérvár és Pátka térségében található, és a Császár-víz szabályozott visszaduzzasztásával alakították ki. A tározó elsődleges feladata a vízgazdálkodás, emellett horgászati és üdülési célokat is szolgál. A vízszint az üzemeltetés és a Velencei-tó vízpótlása miatt változhat, ezért a parti körülmények és a horgászható területek időszakonként eltérhetnek. A halgazdálkodási jog gyakorlója a Magyar Országos Horgász Szövetség (MOHOSZ), a horgászati hasznosításban a Horgász Egyesületek Fejér Megyei Szövetsége (HOFESZ) vesz részt. A horgászat során különösen fontos a tározó elsődleges vízgazdálkodási rendeltetésének figyelembevétele, a műtárgyak környezetére és az esetlegesen lezárt partszakaszokra vonatkozó korlátozások betartása. A HorgászIránytű adatlapján összegyűjtöttük a Pátkai-víztározóhoz kapcsolódó vízterületi információkat és a kezelői, illetve jegyvásárlási tájékoztatás elérhetőségét."
                      : isZamolyi
                        ? "A Zámolyi-víztározó Fejér vármegyében, Zámoly, Pátka és Csákvár közigazgatási területén, a Császár-víz völgyzárógátas duzzasztásával jött létre. A tározó 1971 óta üzemel, és a Pátkai-tározóval együtt a Velencei-tó vízszintszabályozását, vízpótlását és az árhullámok visszatartását szolgálja. Elsődleges rendeltetése vízgazdálkodási, ezért a vízszintje és vízfelülete jelentősen változhat: a minimális üzemi vízszinthez 50 hektár, a maximális üzemi vízszinthez 272 hektár, az árvízi vízszinthez pedig 383 hektár vízfelület tartozik. A tározó a Natura 2000 hálózat és az országos ökológiai hálózat része, így a természeti értékek védelme a terület használatának alapvető szempontja. A Közép-dunántúli Vízügyi Igazgatóság tájékoztatása szerint a halgazdálkodási jogot a Magyar Országos Horgász Szövetség (MOHOSZ) gyakorolja, a víztározó pedig állami tulajdonban, a vízügyi igazgatóság vagyonkezelésében van. Fontos korlátozás, hogy a tározóban fürödni, csónakázni és korcsolyázni tilos, a műtárgyakon pedig csak engedéllyel szabad tartózkodni. A horgászat megtervezése előtt mindig ellenőrizd az erre a vízterületre érvényes területi jegyet és az aktuális horgászati szabályokat; a Pátkai-tározóra vagy más közeli vízre szóló engedély nem tekinthető automatikusan érvényesnek. A HorgászIránytű adatlapján összegyűjtöttük a Zámolyi-víztározó legfontosabb vízterületi tudnivalóit és a hivatalos vízügyi tájékoztatás elérhetőségét."
                        : isPecsiTo
                          ? "A Pécsi-tó az Orfűi-tórendszer legnagyobb tava, mintegy 69 hektáros vízfelülettel, a Mecsek északi oldalán, Pécstől rövid távolságra. A völgyzárógátas tó változatos mederviszonyai és gazdag halállománya miatt Baranya vármegye egyik meghatározó horgászvize; a ponty mellett amur, kárász, süllő, csuka és harcsa is megtalálható benne. A vízterület halgazdálkodási kezelője a Horgász Egyesületek Baranya Megyei Szövetsége (HEBMESZ). A horgászat feltételeit a szövetség helyi szabályai és az adott területi jegy határozzák meg; a csónakhasználat, az éjszakai horgászat és a behordás lehetősége jegytípustól függhet. Fontos különbség, hogy a Pécsi-tó nem azonos a szintén Orfűn található, külön egyesületi kezelésű Orfűi-tóval. A horgászat előtt ellenőrizd a Pécsi-tóra érvényes horgászrendet és jegyfeltételeket. A HorgászIránytű adatlapján összegyűjtöttük a Pécsi-tóhoz kapcsolódó vízterületi információkat és a kezelői tájékoztatás elérhetőségét."
                          : isSzelidiTo
                            ? "A Szelidi-tó Dunapataj közelében, Bács-Kiskun vármegyében található, sekély, szikes jellegű állóvíz, amelynek partján üdülőterület és strandok is kialakultak. A tó és környezete országos jelentőségű természetvédelmi terület, ezért a horgászat során a vízparti élőhelyek védelmére és a kijelölt korlátozásokra is figyelni kell. A Szelidi-tó horgászati hasznosítását a Dunapataji Horgászegyesület végzi, amely rendszeresen gondoskodik a halállomány fenntartásáról és közzéteszi a helyi horgászati szabályokat. A parti és csónakos horgászat feltételei, a strandok közelében érvényes időszakos korlátozások, valamint a pergetésre és a megtartható halakra vonatkozó előírások eltérhetnek az általános szabályoktól. A horgászat megkezdése előtt mindig ellenőrizd az egyesület aktuális horgászrendjét és az adott jegytípus feltételeit. A HorgászIránytű adatlapján összegyűjtöttük a Szelidi-tóhoz kapcsolódó vízterületi információkat és a hivatalos egyesületi tájékoztatás elérhetőségét."
                            : isAbertTo
                              ? "A lukácsházi Abért I. és II. tó Vas vármegyében, Kőszeg és Lukácsháza térségében található mesterséges, árvízi tározóként is működő vízrendszer. A két tó együttes vízfelülete mintegy 25,85 hektár; a Gyöngyös-patak az Abért I. tavat táplálja, amely átfolyón keresztül kapcsolódik a második tóhoz. A tavak halgazdálkodási hasznosítója a Sporthorgász Egyesületek Vas Vármegyei Szövetsége. Az Abért-tavakon a horgászat különleges, fogd meg és engedd vissza szabályok szerint történik: a törpeharcsa kivételével a kifogott halakat kíméletesen vissza kell engedni. A 2026. január 1-jétől érvényes vasi horgászrend a horgászati időt, a megengedett módszereket és a két tó eltérő partszakaszainak használatát is részletesen szabályozza. A horgászat előtt ellenőrizd a szövetség aktuális horgászrendjét és a megfelelő területi jegy feltételeit. A HorgászIránytű adatlapján összegyűjtöttük az Abért-tavakhoz kapcsolódó vízterületi információkat és a hivatalos tájékoztatás elérhetőségét."
                              : isSzombathelyiTo
                                ? "A Szombathelyi Csónakázó- és Horgásztó két, egymás mellett fekvő, az egykori agyagbányászat után kialakított tóból áll. A kisebb Horgásztavat az Arany-patak táplálja, vize innen jut tovább a nagyobb Csónakázó-tóba. A horgásztó természetesebb partszakaszai, a városi környezetben kialakított horgászstégek és a tóban élő süllő-, balin- és békés halállomány változatos horgászati lehetőségeket kínálnak. A vízterület kezelője a Sporthorgász Egyesületek Vas Vármegyei Szövetsége. A 2026-os vasi horgászrend külön előírásokat határoz meg a vízminőség védelmére, a szoktató etetés korlátozására, a horgászstégek használatára és a csónakázó tó egyes részeire. Csónakból, a szigetről és télen lékről horgászni tilos; a horgászhely kiválasztásakor a sétányt és a többi látogatót is szabadon kell hagyni. A horgászat előtt ellenőrizd a szövetség aktuális horgászrendjét és területi jegyeit. A HorgászIránytű adatlapján összegyűjtöttük a két tóhoz kapcsolódó vízterületi információkat és a hivatalos tájékoztatás elérhetőségét."
                                : isAjkaiTo
                                  ? "Az Ajkai Csónakázó-tó Ajka városában található, mintegy 3,5 hektáros városi tó. A tó környezetének fenntartása és vízminőségének védelme önkormányzati feladat; a városi tájékoztatás szerint az üzemeltetésben az AVAR Ajka Kft., a halgazdálkodási feladatokban pedig az Aranyponty Zrt. is részt vesz. Fontos tudni, hogy a városi önkormányzati rendelet alapján a tóban horgászni csak önkormányzati engedéllyel lehet, ezért a nyilvános horgászvíz-adatlapokban szereplő általános lehetőségek önmagukban nem jelentenek horgászati jogosultságot. A tó használatára, az engedélyezésre és az esetleges horgászati feltételekre vonatkozó aktuális tájékoztatásért indulás előtt Ajka Város Önkormányzatánál vagy a tó üzemeltetőjénél érdemes érdeklődni. A HorgászIránytű adatlapján összegyűjtöttük az Ajkai Csónakázó-tó alapvető vízterületi adatait és az elérhető önkormányzati, illetve kezelői információkat."
                                  : isTapolcaiMalomTo
                                    ? "A Tapolcai Malom-tó Tapolca belvárosának egyik ismert tava és horgászvize, amelynek halgazdálkodási hasznosítását a Malom-tó Horgászegyesület végzi. A tóhoz részletes helyi horgászrend, éves és napijegyes szabályozás tartozik, amely többek között a megtartható halfajokat és méreteket, a pergetést, az éjszakai horgászatot, valamint a halak kötelező regisztrálását is meghatározza. Különösen fontos az aktuális korlátozások ellenőrzése: az egyesület 2026. szeptember 1-jétől a kritikus vízszint és a halak kíméletes kiemelésének biztosítása érdekében határozatlan időre teljes horgászati tilalmat rendelt el. A tilalmat a vízállás függvényében az egyesület vezetősége vizsgálja felül, ezért jelenleg horgászatot csak a tilalom hivatalos feloldása után szabad tervezni. A HorgászIránytű adatlapján összegyűjtöttük a Tapolcai Malom-tó vízterületi adatait, az egyesület horgászrendjének és aktuális közleményeinek elérhetőségét."
                                    : isPapaiTavak
                                      ? "A Pápa és Vidéke Horgászegyesület többféle vízterületen biztosít horgászati lehetőséget Pápa és környékén. A szervezet által hasznosított vizek között megtalálható a Pápa-Borsosgyőri, közismert nevén Országúti-tó, a Nagyteveli-víztározó, valamint a Gerence-patak és a Marcal meghatározott szakasza. A tavak eltérő jellegűek: a bányászat után kialakult Borsosgyőri-tó mélyebb, tagolt medrű állóvíz, míg a Nagyteveli-víztározó vízgazdálkodási célból létrehozott, erdős környezetű tó. A horgászat feltételeit az egyesület helyi horgászrendje és az adott vízterületre érvényes területi jegy határozza meg; a csónakhasználat például csak a kijelölt vízen és külön feltételekkel engedélyezett. Fontos, hogy a „Pápai tavak” elnevezés több, egymástól eltérő vízterületet fog össze, ezért indulás előtt mindig ellenőrizd, melyik tóra vagy vízszakaszra szól a jegyed. A HorgászIránytű adatlapján összegyűjtöttük a Pápa és Vidéke Horgászegyesület vizeihez kapcsolódó alapinformációkat, a helyi horgászrend és a jegyvásárlási tájékoztatás elérhetőségét."
                                      : isGebartiTo
                                        ? "A Gébárti-víztározó Zalaegerszeg északi részén, Andráshida és Ságod térségében fekszik. A két kisebb patak felduzzasztásával kialakított, mintegy 32 hektáros mesterséges tó változatos mederviszonyokkal rendelkezik: a sekélyebb, bokros partszakaszoktól a gátnál található mélyebb mederrészekig többféle horgászhelyet kínál. A vízterület halgazdálkodási kezelője a Horgászegyesületek Zala Megyei Szövetsége. A Gébárti-tó népszerű horgászvíz, ugyanakkor a strand, a vízisportok és a tóparti szabadidős területek miatt a horgászat csak a helyi horgászrendben kijelölt helyeken és időszakokban végezhető. A szövetség 2026. február 1-jétől 2027. január 31-ig érvényes horgászrendje részletesen szabályozza többek között a horgászidőt, a gát és a műtárgyak környezetében érvényes tilalmakat, valamint az egyes jegytípusokhoz kapcsolódó feltételeket. A horgászat előtt ellenőrizd az aktuális területi jegyet és a tóra vonatkozó szabályokat. A HorgászIránytű adatlapján összegyűjtöttük a Gébárti-víztározóhoz kapcsolódó vízterületi információkat és a kezelő hivatalos tájékoztatásának elérhetőségét."
                                        : isSzalkaiTo
                                          ? "A Szálkai-víztározó Tolna vármegyében, Szálka község mellett, a Lajvér-patak völgyének elzárásával kialakított, mintegy 57 hektáros dombvidéki tározó. A változatos, tagolt mederben a sekélyebb parti részek mellett 6–9 méter mély szakaszok is előfordulnak, a tó halállományában pedig ponty, amur, csuka, süllő, harcsa és több békés halfaj is megtalálható. A vízterület halgazdálkodási kezelője a Tolna Vármegyei Horgászegyesületek Szövetsége (TOHOSZ), amelynek 2027. január 1-jétől érvényes horgászrendje valamennyi, a víztározóra megvásárolható területi jegyre vonatkozik. A vízen egész évben, naponta 0–24 óráig engedélyezett a horgászat, ugyanakkor a strand környékén és egyes partszakaszokon külön területi és időszakos korlátozások érvényesek. Halradar használata a teljes vízterületen tilos, a csónak hajtására pedig kizárólag evező vagy elektromos motor használható. A bojlis és behúzós horgászat külön, kétbotos területi jegyhez és kijelölt helyekhez kötött. A ponty megtartható mérettartománya a jegytípustól függően 30–50 vagy 30–55 cm. Horgászat előtt mindig ellenőrizd a TOHOSZ aktuális horgászrendjét és a választott jegy feltételeit. A HorgászIránytű adatlapján összegyűjtöttük a Szálkai-víztározó legfontosabb vízterületi információit és a hivatalos szabályzat elérhetőségét."
                                          : isMaconkaiTo
                                            ? "A Maconkai-víztározó és tórendszere Bátonyterenye-Maconka településrészén, Nógrád vármegyében található, és Magyarország egyik legismertebb horgászvize. A fő tározótér mellett több kapcsolódó rész- és sporthorgásztó alkotja a rendszert, így a parti, csónakos, verseny- és speciális horgászati lehetőségek is változatosak. A vízterület halgazdálkodási kezelője a Bátonyterenye-Maconkai Szabadidő- és Sporthorgász Egyesület (BSHE). A Maconkán különösen fontos a megfelelő területi jegy kiválasztása, mert az egyes jegytípusok eltérő tórészekre, horgászmódszerekre, készségszámra és halelviteli lehetőségekre jogosítanak. A 2026-os helyi horgászrend a vízállástól függő horgászati korlátozásokat, a nappali és éjszakai horgászat időszakait, valamint a Rekord-tó és az Élmény-tó külön szabályait is meghatározza. A horgászat előtt mindig ellenőrizd az aktuális hirdetményeket és a jegyedhez tartozó szabályokat. A HorgászIránytű adatlapján összegyűjtöttük a Maconkai-víztározó és tórendszere legfontosabb adatait, a hivatalos horgászrend és a jegyvásárlás elérhetőségét."
                                            : isMerenye
                                              ? "A Merenyei-víztározó Baranya vármegyében, Merenye község közelében található, mintegy 120 hektár horgászható vízfelülettel rendelkező, magánterületként működő horgásztó. A tározó elsősorban bojlis és sporthorgászati célpontként ismert; a tó átlagmélysége körülbelül 2,5 méter, medre nagyrészt egyenletes és akadókban szegény. A horgászhelyek előzetes foglalással vehetők igénybe, a terület bejárata sorompóval lezárt, ezért a helyfoglalás és az üzemeltetővel történő egyeztetés a látogatás megtervezésének alapvető feltétele. A tó többféle jegytípust kínál: a hagyományos napijegyes horgászat mellett külön sport- és bojlis jegy is váltható, amelyek eltérő horgászmódszerekre, halelviteli lehetőségekre és szolgáltatásokra jogosítanak. A bojlis horgászok számára csónakbérlés és saját csónak használata is elérhető, előzetes egyeztetés mellett. A horgászat előtt mindig olvasd el a tó hivatalos szabályzatát, és foglald le a kiválasztott horgászhelyet. A HorgászIránytű adatlapján összegyűjtöttük a Merenyei-víztározó bemutatását, a helyfoglalási lehetőségeket és az üzemeltető elérhetőségét."
                                              : isHaromfaiTo
                                                ? "A Háromfai horgásztó Somogy vármegyében, Háromfa község közelében található, a Rinya-patak felduzzasztásával kialakított, mintegy 54 hektáros víztározó. A vízfelület jelentős részét vízitök borítja, a mederben a régi patakmeder és a mélyebb vermelőhelyek is meghatározóak, ezért a horgászat különösen helyismeretet és megfelelő felszerelést igényel. A tó halgazdálkodási kezelője a COMPÓ 2004 Bt. A parton számozott, előre foglalható horgászhelyek találhatók; a látogatás előtt telefonon szükséges egyeztetni a tógazdával és lefoglalni a kiválasztott állást. A vízen parti, bojlis és csónakos horgászati lehetőségek is elérhetők, de a napijegyes, sport- és pergető jegyek eltérő jogosultságokat biztosítanak. A helyi szabályzat külön rendelkezik a megtartható halakról, a nagyobb példányok visszaengedéséről és a csónakhasználatról. A HorgászIránytű adatlapján összegyűjtöttük a Háromfai horgásztóhoz kapcsolódó vízterületi információkat, a kezelő elérhetőségét és a horgászhely-foglalás tudnivalóit."
                                                : isHarsanyiTo
                                                  ? "A Harsányi horgásztó tórendszere Harsány községben, a Bükk déli lejtőinek lábánál, Miskolctól mintegy 10 kilométerre található. A több tóból álló, magánterületként működő horgászvíz elsősorban a nagytestű pontyokra és a bojlis horgászatra épülő szolgáltatásairól ismert. A tó üzemeltetője előzetes foglalással igénybe vehető, számozott horgászállásokat kínál, köztük faházzal felszerelt helyeket is; a bojlis állások foglalását telefonon kell egyeztetni és a megadott határidőig e-mailben megerősíteni. A horgászat klubtagsághoz vagy meglévő tag ajánlásához kötött, ezért az érkezés előtt érdemes tisztázni a belépés és a foglalás feltételeit. A tó szabályzata szigorú fogd meg és engedd vissza elvet követ, a napijegyes és bojlis horgászat feltételei pedig eltérnek egymástól. A HorgászIránytű adatlapján összegyűjtöttük a Harsányi horgásztó bemutatását, a hivatalos horgászrend, a kapcsolattartás és a horgászhely-foglalás elérhetőségét."
                                                  : isGyekenyesiTo
                                                    ? "A Gyékényesi Kavicsbánya-tavak Somogy vármegye délnyugati részén, Gyékényes és Zákány térségében található, több mint 300 hektáros vízrendszert alkotnak. A kavicskitermelés során kialakult bányatavak változatos medrűek, a víz több helyen rendkívül mély és tiszta; a nagyobb Kotró-tó mellett kisebb bányatavak is a horgászrendszer részei. A vízterület halgazdálkodási hasznosítója 2026. június 1-jétől a Gyékényes és Környéke Horgász és Szabadidő Egyesület, amely új helyi horgászrendben szabályozza a horgászatot. A jegytípusok eltérő lehetőségeket biztosítanak: a parti jeggyel csak partról vagy stégről lehet horgászni, míg az általános jegyek bizonyos kijelölt zónákban csónak és etetőhajó használatát is lehetővé teszik. A nevesített horgászhelyek egy részéhez előzetes foglalás szükséges, és az online területi jegy önmagában nem biztosít belépést ezekre a helyekre. A csónakhasználatra elektromos motoros korlátozások és külön biztonsági előírások vonatkoznak. A horgászat előtt ellenőrizd a 2026. június 1-jétől érvényes hivatalos horgászrendet és a választott jegy feltételeit. A HorgászIránytű adatlapján összegyűjtöttük a Gyékényesi Kavicsbánya-tavak legfontosabb vízterületi információit és a kezelő elérhetőségét."
                                                    : isPalotasiTo
                                                      ? "A Palotási-víztározó Nógrád vármegyében, Palotás község mellett található, mintegy 58,8 hektáros vízterület, amelyet 1972 óta a Palotás és Vidéke Sporthorgász Egyesület kezel. A tározó változatos partszakaszai, nádassal szegélyezett horgászállásai és gazdag halállománya miatt a hagyományos parti horgászat és a nagyhalas bojlis módszer kedvelt helyszíne. A vízen nappali és éjszakai horgászat is lehetséges, de a halas, sport- és bojlis jegyek eltérő horgászmódszerekre, bot- és csónakhasználatra jogosítanak. A csónakos használat csak a helyi szabályok betartásával, mentőmellény viselésével engedélyezett, csónakból horgászni azonban nem lehet. A sport- és bojlis horgászatnál a kifogott halakat vissza kell engedni, és kötelező a megfelelő halkímélő felszerelés használata. A horgászat előtt ellenőrizd az egyesület aktuális horgászrendjét, a jegytípusok feltételeit és az esetleges verseny miatti korlátozásokat. A HorgászIránytű adatlapján összegyűjtöttük a Palotási-víztározó legfontosabb vízterületi adatait, a hivatalos szabályzat és a jegyvásárlás elérhetőségét."
                                                      : isEcsediTo
                                                        ? "Az Ecsédi Vég-tó Heves vármegyében, Ecséd külterületén található, egy egykori külszíni lignitbánya zárógödréből kialakult, mintegy 33 hektáros horgászvíz. A forrásokból táplálkozó, tiszta vizű tó különleges adottságai közé tartoznak a mélyebb bányafalak, a víz alatti törések és a változatos mederviszonyok. A vízterület elsősorban nagyhalas és bojlis horgászatra kínál lehetőséget; a parton korlátozott számú, elkülönített horgászhely áll rendelkezésre. A tó magánterületként működik, a horgászat klubtagsághoz kötött, új vendég érkezése pedig meglévő tag ajánlásával vagy az üzemeltetővel történő előzetes egyeztetéssel lehetséges. A látogatás előtt ezért mindenképpen vedd fel a kapcsolatot a tó üzemeltetőjével, és tisztázd a foglalás, a belépés, valamint az aktuális horgászrend feltételeit. A HorgászIránytű adatlapján összegyűjtöttük az Ecsédi Vég-tó bemutatását, a hivatalos weboldal és a kapcsolattartás elérhetőségét."
                                                        : isEuroAqua
                                                          ? "Az Euro Aqua Fishing a Balaton-felvidék közelében, Nemesvita térségében található, világszerte ismert, exkluzív pontyhorgászvíz. A korábbi kavicsbányászat helyén kialakult, mintegy 10 hektáros tó több szigettel, változatos mélységű mederrel és elkülönített horgászállásokkal rendelkezik. A víz különlegességét a nagytestű pontyállomány és a nemzetközi horgászturizmusban betöltött szerepe adja. Az Euro Aqua nem hagyományos, szabadon látogatható horgásztó: a horgászat előzetes foglalással, a szolgáltatóval egyeztetett feltételek és klubhoz kapcsolódó jogosultság alapján vehető igénybe. A horgászat kizárólag szigorú fogd meg és engedd vissza elven történik, a halak kezelése, mérlegelése és fotózása különösen szigorú szabályok szerint végezhető. A helyszínen előírt csalik és halkímélő eszközök használata kötelező, többek között az etetőhajó és a halradar sem engedélyezett. A foglalás előtt mindig ellenőrizd a szolgáltató aktuális szabályzatát, szezonját és elérhető időpontjait. A HorgászIránytű adatlapján összegyűjtöttük az Euro Aqua bemutatását, a hivatalos tájékoztatás és a foglalás elérhetőségét."
                                                          : isOhatIII
                                                            ? "Az Ohati III. horgásztó a Hortobágyi Halgazdaság Zrt. Ohati Horgász- és Bemutató Központjának része, a Hortobágyi puszta szívében, a Gyökérkúti tóegység területén. A 25,5 hektáros tó nagy és változatos halállományáról, valamint a kapitális pontyokról, amurokról és ragadozó halakról ismert. A tó elsősorban a nagyhalas és bojlis horgászat kedvelt célpontja; a horgászok akár 100 órás folyamatos horgászatra jogosító jegyet is választhatnak. A központ többféle napijegyet, családi jegyet, éjszakai kiegészítőt és hosszabb időtartamú bojlis jegyet kínál. A horgászhelyek előzetesen foglalhatók, a napijegyeket pedig a helyszíni halőrháznál lehet kiváltani. A tó szezonális nyitvatartással működik, hétfőnként és szerdánként zárva tart, ezért az indulás előtt mindig ellenőrizd az aktuális nyitvatartást és a jegytípushoz tartozó időkorlátokat. A HorgászIránytű adatlapján összegyűjtöttük az Ohati III. tó vízterületi adatait, a hivatalos horgászrend, a jegyvásárlás és a helyfoglalás elérhetőségét."
                                                            : isKiralyPonty
                                                              ? "A Király Ponty Horgásztó Komárom-Esztergom vármegyében, Mocsa határában, a Naszályi út mellett található, egykori sóderbányából kialakított, mintegy 5 hektáros horgászvíz. A kavicsos medrű tóban több méter mély részek és változatos part menti horgászhelyek találhatók; a parton kialakított állások között stéges és természetes partszakaszok is vannak. A tó elsősorban a nagytestű pontyokra és amurokra specializálódott, több horgászhelyhez kényelmes faház, áramellátás és egyéb szolgáltatás tartozik. A horgászat sporthorgászati szemléletű, a kifogott halakat kíméletesen vissza kell engedni. A halak védelme érdekében kötelező a megfelelő pontybölcső vagy vastag matrac, a nagy méretű merítő és a fertőtlenítő használata; a helyi szabályzat a zsinórvastagságot, a horogméretet és az etetési mennyiséget is meghatározza. A horgászhelyek előzetes foglalása telefonon történik, a csónakhasználat pedig saját felelősségre, kötelező mentőmellény mellett lehetséges. A HorgászIránytű adatlapján összegyűjtöttük a Király Ponty Horgásztó bemutatását, a hivatalos szabályzat és a helyfoglalás elérhetőségét."
                                                              : isPozsarTo
                                                                ? "A Pozsár Horgásztó Lajosmizse északnyugati határában, Bács-Kiskun vármegyében található, parkosított környezetben kialakított, mintegy 12 hektáros horgászvíz. A tó átlagos mélysége körülbelül 1,8 méter, folyamatos frissvíz-utánpótlását a közeli ásványvízüzem többletvize biztosítja. A parton egymástól megfelelő távolságban kialakított, eltérő felszereltségű horgászhelyek találhatók; a vendégek stéges vagy faházas állások közül választhatnak, a szigeten különleges elhelyezkedésű hely is foglalható. A tó üzemeltetője a zavartalan, élményközpontú horgászatot részesíti előnyben, ezért a horgászhelyek száma korlátozott, és kizárólag előzetes időpont-egyeztetéssel vehetők igénybe. A Pozsár-tavon a fogd meg és engedd vissza elv érvényesül; a halak védelme érdekében kötelező a megfelelő merítő, pontybölcső vagy matrac és a szájfertőtlenítő használata. A helyi szabályzat külön rendelkezik a parti és csónakos pergetésről, a csónakhasználatról, valamint a horgászhelyek felszereltségéről. A HorgászIránytű adatlapján összegyűjtöttük a Pozsár Horgásztó bemutatását, a hivatalos horgászrend, a helyfoglalás és a vendégházak elérhetőségét."
                                                                : isSzigetkoz
                                                                  ? "A Szigetközi hullámtéri ágrendszer a Duna északi, magyarországi szakaszán, Győr-Moson-Sopron vármegyében húzódó, kiterjedt mellékág- és ártéri vízrendszer. A víztérkódja 08-223-1-1, a nyilvántartott vízterület több mint ezer hektár; a Rajkai, Tejfalui, Cikolai, Bodaki, Dunaremetei, Lipót–Ásványi, Bagaméri és Patkányosi mellékágak, valamint belső tavak alkotják. A változatos vízterületen a sodróbb ágak és a csendesebb mellékágak eltérő horgászati lehetőségeket kínálnak, ezért a horgászat megtervezésekor fontos a pontos helyszín és a területi jegy érvényességének ellenőrzése. A vízterület halgazdálkodási kezelője a Sporthorgász Egyesületek Győr-Moson-Sopron megyei Szövetsége. A 2026. január 1-jétől hatályos szövetségi horgászrend külön rendelkezik a mellékágak használatáról, a kíméleti és tiltott területekről, valamint a szezonális korlátozásokról; a Szigetközi ágrendszerben november 1. és március 31. között halradar és szonár használata tilos. A természetvédelmi területeken további engedélyezési és területhasználati előírások is érvényesek. Horgászat előtt mindig ellenőrizd a kezelő aktuális horgászrendjét, a területi jegy pontos érvényességét és a kijelölt korlátozásokat. A HorgászIránytű adatlapján összegyűjtöttük a Szigetközi hullámtéri ágrendszer legfontosabb vízterületi információit és a hivatalos tájékoztatás elérhetőségét."
                                                                  : isRSD
                                                                    ? "A Ráckevei–Soroksári-Duna (RSD) a Duna Kvassay-zsilip és Tassi-zsilip közötti, mintegy 57 kilométer hosszú mellékága, amely Pest vármegye déli részén számos települést és változatos vízparti környezetet érint. A főágat mellékágak, holtágak és hókonyok kapcsolják a környező vízrendszerhez, ezért a parti, stéges és csónakos horgászat helyszínei eltérő adottságúak. A nyilvántartott RSD-vízterület víztérkódja 13-017-1-1, halgazdálkodási hasznosítója a Ráckevei Dunaági Horgász Szövetség (RDHSZ), amely a MOHOSZ-szal kötött megállapodás alapján látja el a vízterület kezelését. A szövetség 2026. évi horgászrendje az RSD-re és több kapcsolódó mellékvízre is kiterjed, és külön szabályozza többek között a horgászati időszakokat, a készségek számát, a kíméleti területeket, valamint a behúzós horgászat feltételeit. A területi jegyek érvényessége jegytípusonként eltérhet, ezért horgászat előtt ellenőrizd, hogy az engedélyed pontosan mely vízterületekre és módszerekre jogosít. A HorgászIránytű adatlapján összegyűjtöttük az RSD legfontosabb vízterületi információit, a hivatalos horgászrend és a jegyvásárlás elérhetőségét."
                                                                    : isSioChannel
                                                                      ? "A Sió-csatorna a Balaton vizét a Dunával összekötő, vízgazdálkodási szempontból is jelentős mesterséges vízfolyás, amely több vármegyén halad keresztül. Horgászati szempontból nem egységes vízterület: az egyes szakaszokon eltérhet a halgazdálkodási hasznosító, a területi jegy érvényessége és a helyi horgászrend. A Tolna vármegyei, 0–58 folyamkilométer közötti szakasz halgazdálkodási kezelője a Tolna Vármegyei Horgászegyesületek Szövetsége (TOHOSZ), víztérkódja 17-003-1-1. A TOHOSZ 2027. január 1-jétől hatályos horgászrendje ezen a szakaszon külön meghatározza a partról horgászható partszakaszokat, a csónakhasználat feltételeit és a kíméleti korlátozásokat. Többek között a betorkolások és fokok 20 méteres körzetében február 1. és június 30. között tilos a halfogás, a pontyból pedig csak a 30 és 60 centiméter közötti példány tartható meg. Ezek az előírások a TOHOSZ által kezelt 0–58 fkm-es részre vonatkoznak; a Sió más szakaszain mindig az adott kezelő szabályait és a jegy területi érvényességét kell ellenőrizni. A HorgászIránytű adatlapján összegyűjtöttük a Sió-csatorna legfontosabb vízterületi információit és a hivatalos kezelői tájékoztatások elérhetőségét."
                                                                      : isTiszaFelso
                                                                        ? "A Tisza felső magyarországi szakasza Szabolcs-Szatmár-Bereg vármegyében, a Tiszabecs térségétől a vármegye déli határáig húzódik. A MOHOSZ 2026-os összevont területi jegyrendszere a vármegyei folyószakaszt a 744,85 és 494 folyamkilométer közötti részre határozza meg, amelynek víztérkódja 15-164. A folyó ezen a vidéken kanyarulataival, változó sodrásával, part menti töréseivel és hullámtéri élőhelyeivel sokféle horgászati lehetőséget kínál. A vízállás és az árhullámok jelentősen befolyásolják a megközelíthető partszakaszokat és a meghorgászható helyeket, ezért indulás előtt érdemes ellenőrizni az aktuális vízállást és a parti hozzáférést. A területi jegy kiválasztásakor különösen fontos a víztérkód és a jegy pontos érvényességi területének ellenőrzése: a Tisza különböző vármegyei szakaszai eltérő vízterületként szerepelnek a nyilvántartásban. A HorgászIránytű adatlapján összegyűjtöttük a felső-tiszai folyószakaszhoz kapcsolódó alapvető vízterületi és horgászati információkat."
                                                                      : isTiszaKozepso
                                                                        ? "A Közép-Tisza Jász-Nagykun-Szolnok vármegye egyik meghatározó folyóvízi horgászterülete. A Közép-Tisza-vidéki Horgász Egyesületek Szövetsége (KTVHESZ) 2026-os helyi horgászrendje a Tisza 403 és 266,5 folyamkilométer közötti, mintegy 2410 hektáros vármegyei szakaszára is kiterjed; a nyilvántartott víztérkód 16-225-1-1. A folyó ezen a részen változatos kanyarulatokkal, sodorvonalakkal, part menti törésekkel és mellékvízi kapcsolatokkal kínál parti és csónakos horgászati lehetőségeket. A horgászat előtt fontos megismerni a KTVHESZ aktuális helyi horgászrendjét, mert a téli időszakban a harcsa célzott horgászatára, az éjszakai csónakos horgászatra és a vertikális módszerre is külön korlátozások vonatkozhatnak. A területi jegy érvényességét mindig a pontos folyamkilométer és víztérkód alapján ellenőrizd, különösen a vármegyehatárok közelében. A HorgászIránytű adatlapján összegyűjtöttük a közép-tiszai vízterület legfontosabb adatait és a hivatalos horgászrend elérhetőségét."
                                                                      : isTiszaAlso
                                                                        ? "A Tisza alsó szakasza Csongrád-Csanád vármegyében, a folyó 258 és 160 folyamkilométer közötti részén húzódik. A MOHOSZ 2026-os összevont területi jegyrendszere ezt a szakaszt külön halgazdálkodási vízterületként tartja nyilván, 06-003 víztérkóddal. A vízterület Szeged, Algyő, Mindszent és Csongrád térségében többféle parti és csónakos horgászati lehetőséget kínál; a sodrás, a vízállás és a meder változásai miatt a meghorgászható helyek időszakonként eltérhetnek. A halgazdálkodási hasznosító a Horgászegyesületek Csongrád Megyei Szövetsége (HECSMSZ), amely a Tiszára, a Marosra és a Hármas-Körös érintett szakaszaira is helyi előírásokat tesz közzé. A 2026–2027-es téli időszakban egyes folyószakaszokon külön korlátozások védik a telelő halállományt, ezért indulás előtt mindig ellenőrizd a szövetség legfrissebb közleményeit és a területi jegyed érvényességét. A HorgászIránytű adatlapján összegyűjtöttük az alsó-tiszai szakaszhoz kapcsolódó legfontosabb vízterületi információkat és a kezelő hivatalos tájékoztatását."
                                                                      : isRaba
                                                                        ? "A Rába nyugat-magyarországi folyó, amely több vármegyén halad keresztül, ezért horgászati szempontból nem kezelhető egységes vízterületként. A területi jegyek, a víztérkódok és a helyi horgászrendek szakaszonként eltérnek. A Vas vármegyei szakaszra a Sporthorgász Egyesületek Vas Megyei Szövetségének 2027-es horgászrendje és jegyei vonatkoznak; a Győr-Moson-Sopron vármegyei szakaszon a Sporthorgász Egyesületek Győr-Moson-Sopron megyei Szövetsége, illetve az egyes alhaszonbérlők előírásait kell figyelembe venni. A Nicki műgáttól a győri GySEV vasúti hídig terjedő szakasz víztérkódja 08-182-1-1, a GySEV vasúti hídtól a Petőfi hídig tartó részé 08-183-1-1, míg a Ragyogó hídtól a Nicki gátig terjedő szakasz 18-021-1-1 kóddal szerepel. A Kenyeri hallépcső, a nicki duzzasztó és a Kenyeri erőmű üzemi területe, valamint a nicki–kenyeri holtág kíméleti területei tiltottak. Horgászat előtt mindig ellenőrizd a kiválasztott partszakaszhoz tartozó kezelői horgászrendet és a jegy pontos területi érvényességét."
                                                                      : isDrava
                                                                        ? "A Dráva Magyarország déli határfolyója, amelynek horgászati szabályai a folyó menti vármegyék és az egyes kezelt szakaszok szerint különbözhetnek. A Somogy vármegyei szakasz halgazdálkodási kezelője a Horgász Egyesületek Somogy Megyei Szövetsége; a vízterület víztérkódja 14-012-1-1. A folyó változatos sodrású, kavicsos és homokos medrű szakaszai, part menti törései és mellékvízi élőhelyei sokféle horgászmódszer számára kínálnak lehetőséget. A szövetség 2027-re közzétett tájékoztatása szerint a Somogy vármegyei Dráva-szakasz területi jegyeinek árai a 2026-os szinten maradnak. Az éves jegyek a vonatkozó előírások betartásával csónakos horgászatra is jogosítanak, a napi jegyekhez pedig külön csónakhasználati kiegészítő jegy váltható; a Dráván a csónakos horgászathoz az illetékes kormányhivatal csónakhoz kötött engedélye is szükséges. A horgászat előtt ellenőrizd a mindenkor érvényes helyi horgászrendet, a vízterület határait és a választott jegy feltételeit."
                                                                      : isHarmasKoros
                                                                        ? "A Hármas-Körös a Kettős- és Sebes-Körös összefolyásától a Tisza torkolatáig húzódó, változatos adottságú folyóvíz. A békésszentandrási duzzasztó markánsan elkülöníti a lassabb, mélyebb felsővízi és a gyorsabb, keskenyebb alsóvízi szakaszt, amelyek eltérő horgászati körülményeket kínálnak. A Körösvidéki Horgász Egyesületek Szövetsége (KHESZ) a 91,3 és 12 folyamkilométer közötti részt kezeli, 04-201-1-1 víztérkód alatt. A Szelevény község keleti határában található gátőrháztól a Tisza torkolatáig terjedő alsó szakasz a HECSMSZ-szel együttműködésben kezelt vízterület, víztérkódja 06-005-1-1. A folyó nagyhalas jellegű, de a vízállás, a duzzasztás és a sodrás jelentősen befolyásolja a meghorgászható helyeket és módszereket. A KHESZ több kíméleti holtágat is fenntart a folyó mentén, ahol egész évben tilos horgászni. A megfelelő területi jegy kiválasztásakor mindig ellenőrizd a folyamkilométert és a jegy érvényességi szakaszát."
                                                                      : isKettosKoros
                                                                        ? "A Kettős-Körös a Fehér- és Fekete-Körös összefolyásától a Sebes-Körössel való egyesülésig húzódó, mintegy 38 kilométeres folyószakasz Békés vármegyében. A Körösvidéki Horgász Egyesületek Szövetsége (KHESZ) a teljes szakasz halgazdálkodási kezelője; a vízterület víztérkódja 04-202-1-1, területe a kezelő nyilvántartása szerint 203 hektár. A folyó a békési, mezőberényi és köröstarcsai térségben változatos mederrel, kanyarulatokkal, kövezésekkel és helyenként jelentős mélységekkel kínál horgászati lehetőségeket. A helyi horgászrend külön korlátozásokat határoz meg, köztük a lékhorgászat tilalmát és egyes partszakaszok időszakos ívóhelyvédelmi lezárását. A területi jegyek többféle időtartamban és jogosultsággal érhetők el a KHESZ rendszerében. Horgászat előtt ellenőrizd a kezelő aktuális szabályzatát és a kiválasztott jegy érvényességét."
                                                                      : isSebesKoros
                                                                        ? "A Sebes-Körös a román határtól a Kettős-Körössel való összefolyásig húzódó, teljes magyarországi hosszában horgászati szempontból jelentős folyóvíz. A Körösvidéki Horgász Egyesületek Szövetsége (KHESZ) által kezelt szakasz 59,56 folyamkilométer hosszú, területe a nyilvántartás szerint 217 hektár, víztérkódja 09-122-1-1. A folyó változatos sodrású és medrű, a természetes folyóvízi élőhelyek többféle halfajnak adnak otthont. A helyi szabályozás tiltja a lékhorgászatot, a Berettyó torkolatának közelében téli vermelőhely-védelmi korlátozás érvényes, a hallépcső és környezete pedig egész évben tiltott horgászterület. A KHESZ területi jegyei között általános, összevont, felsővízi és rövidebb időtartamú engedélyek is szerepelnek. Mivel a határ menti részeken különösen fontos a pontos helyismeret és a szabályok betartása, horgászat előtt mindig ellenőrizd az aktuális helyi horgászrendet és a jegyed érvényességi területét."
                                                                      : isKeletiFo
                                                                        ? "A Keleti-főcsatorna a Tiszalöki vízrendszer részeként Hajdú-Bihar vármegye egyik meghatározó mesterséges horgászvize. A Hajdú-Bihar Megyei Horgász Szervezetek Szövetsége (HBMHSZSZ) kezelésében álló csatorna a Tiszalöki osztóműtárgytól a Bakonszegi zsilipig húzódik, és több nyilvántartott szakaszra tagolódik. A Keleti-főcsatorna I. szakaszának víztérkódja 09-104-1-1, a II–III. szakaszé 09-039-1-1; a területi jegyek érvényességét ezek szerint kell ellenőrizni. A csatorna egyes részein parti és – a helyi horgászrendben meghatározott feltételekkel – csónakos horgászat is lehetséges. A Tiszalöki osztóműtárgy közvetlen környezetében kijelölt kíméleti területen tilos horgászni. A HBMHSZSZ 2026-os horgászrendje a Keleti-főcsatorna kezelésében lévő szakaszán a horgászati célú csónakhasználatot is szabályozza. A 2027-es horgászatra indulás előtt ellenőrizd, hogy a kezelő közzétette-e a következő évre érvényes új szabályzatot és jegyárakat."
                                                                      : isHoltSzamos
                                                                        ? "A Szamosújlaki Holt-Szamos Szabolcs-Szatmár-Bereg vármegyében, Ököritófülpös és Szamosújlak térségében található, a Szamos egykori medréből kialakult mentett oldali holtág. A nyilvántartott vízterület mintegy 20 hektár, víztérkódja 15-050-1-1, halgazdálkodási hasznosítója a Tisza–Szamosközi Horgászegyesület. A holtág a Szamosújlak délkeleti részén található zsilipen keresztül kapcsolatban áll az élő Szamossal; a meder jellemzően kanyargós, a part mentén magasabb és laposabb szakaszok váltják egymást. A horgászat megkezdése előtt ellenőrizd az egyesületnél a területi jegyek és az esetleges helyi korlátozások aktuális feltételeit. A 2027-es horgászévben a MOHOSZ Országos Horgászrendje az érintett szervezeti rendszerű vízterületeken a helyi előírásokkal együtt alkalmazandó; a helyi szabályzat ettől eltérő vagy kiegészítő rendelkezéseit külön is meg kell ismerni."
                                                                      : isAlcsi
                                                                        ? "Az Alcsi-Holt-Tisza Szolnok térségében található, többcélú hasznosítású holtág, amely horgászati, vízgazdálkodási és rekreációs szerepet egyaránt betölt. A vízterület horgászati hasznosításában a Tisza Horgászegyesület vesz részt, amely éves, napi, heti és külön behúzós területi jegyeket is közzétesz. A holtágon a horgászatot az egyesület mindenkor érvényes horgászrendje, valamint az Alcsi-Holt-Tisza Kódex vízhasználati előírásai együttesen keretezik. A behúzós horgászat külön jegyhez és részletes szabályokhoz kötött; a Kódex többek között a horgászhely megvilágítására, a szemét elszállítására, a csónakhasználatra és a sportcélú vízfelületek használatára is tartalmaz rendelkezéseket. A 2026-os egyesületi tájékoztató az Alcsi-Holt-Tiszára külön jegyárakat és a pontytilalom alóli hatósági felmentést is közölt, ugyanakkor a tilalmi időszakban a behúzós módszerre külön korlátozás vonatkozott. A 2027-es horgászat előtt ellenőrizd a Tisza Horgászegyesület legfrissebb jegy- és szabályzati tájékoztatását."
                                                                      : isAtkai
                                                                        ? "Az Atkai Holt-Tisza Algyő térségében, a Pusztaszeri Tájvédelmi Körzet területén fekvő, mintegy 107 hektáros holtág. A MOHOSZ vízterületi nyilvántartása szerint halgazdálkodási hasznosítója a Horgászegyesületek Csongrád Megyei Szövetsége (HECSMSZ), víztérkódja 06-031-1-1. A több kilométer hosszú, változatos medrű holtág partról, stégekről és – a helyi szabályok szerint – csónakból is horgászható. A természetvédelmi környezet miatt különösen fontos a kijelölt korlátozások, a kíméleti területek és a csónakhasználati előírások betartása. A területi jegyek kiválasztásakor a MOHOSZ nyilvántartásában szereplő víztérkódot vedd alapul, mert egyes másodlagos adatlapokon eltérő, régi vagy hibás kódformátum is megjelenik. Horgászat előtt ellenőrizd a HECSMSZ mindenkor hatályos helyi horgászrendjét és jegytájékoztatását."
                                                                      : isMartely
                                                                        ? "A Mártélyi Holt-Tisza Hódmezővásárhely és Mártély térségében található, a Tisza egykori medréből kialakult, mintegy 46 hektáros holtág. A MOHOSZ haszonbérleti vízterületi jegyzéke a víz halgazdálkodási hasznosítójaként a Mártélyi Horgászegyesületet nevezi meg, a víztérkódja 06-023-1-1. A holtág természetközeli környezetben, a Mártélyi Tájvédelmi Körzet területén fekszik; nádasok, ligeterdők és ártéri élőhelyek övezik. A partszakaszok megközelíthetősége eltérő, ezért a horgászhely kiválasztásakor érdemes előre tájékozódni az útviszonyokról és a természetvédelmi korlátozásokról. A horgászatra a 2027-es Országos Horgászrend, valamint a kezelő aktuális helyi előírásai együttesen irányadók. A területi jegy megváltása előtt ellenőrizd a jegy pontos érvényességét és a Mártélyi Horgászegyesület aktuális tájékoztatását."
                                                                      : isFaddDombori
                                                                        ? "A Fadd-Dombori Holt-Duna Tolna vármegyében, Fadd és Dombori térségében található, mintegy 13 kilométer hosszú, mentett oldali holtmeder. A vízterület víztérkódja 17-019-1-5, halgazdálkodási kezelője a Faddi Sport Horgász Egyesület. A holtág nagyjából 220–223 hektáros vízfelületével és változatos partszakaszaival a parti és csónakos horgászat kedvelt helyszíne. A helyi horgászrend többek között meghatározza a megtartható halak napi darabszámát, a ponty mérettartományát és éves elvihető mennyiségét, valamint a horgászhelyek használatának szabályait. A kezelő tájékoztatása szerint kijelölt horgászhelyek nincsenek, a helyfoglalás érkezési sorrendben történik, a csónakkaró vízben hagyása tilos, éjszaka pedig kötelező a horgászhely megvilágítása. A 2027-es horgászat előtt ellenőrizd, hogy az egyesület közzétette-e az új évre érvényes helyi módosításokat és jegyfeltételeket."
                                                                      : isBelsoBeda
                                                                        ? "A Belső-Béda holtág Mohács, Kölked és Erdőfű térségében, a Duna–Dráva Nemzeti Park védett természeti környezetében található. A vízrendszer horgászati szempontból két, külön nyilvántartott vízterületi szakaszra oszlik. A Kölkedi töltéstől az Erdőfűi hídig húzódó rész víztérkódja 02-017-1-1; a Duna–Dráva Nemzeti Park Igazgatóságának 2025. január 1-jétől közzétett horgászrendje erre a vízterületre vonatkozik. Az Erdőfűi hídtól az árvízvédelmi töltésig tartó szakasz víztérkódja 02-016-1-1, amelynek kezelőjeként a MOHOSZ nyilvántartása a Pest József Horgászegyesületet jelöli. A két szakasz eltérő kezelői háttere miatt a területi jegy kiválasztásakor különösen fontos a pontos víztérkód és a jegy érvényességének ellenőrzése. A természetvédelmi területen a horgászati előírások mellett a környezet- és területhasználati szabályokat is be kell tartani. Indulás előtt ellenőrizd az adott szakasz kezelőjének legfrissebb horgászrendjét."
                                                                      : isPeresi

                                                                        ? "A Peresi-holtág a Hármas-Körös mentett oldalán, Mezőtúr és környéke térségében húzódó, 27,6 folyamkilométer hosszú holtág. A KHESZ teljes egészében kezeli a 174 hektáros vízterületet, amelynek víztérkódja 04-033-1-1. A holtág változatos partszakaszain meredek, alámosott partfalak, bedőlt fák, sekély nádasok és hínaras részek váltják egymást. A meder átlagos mélysége a kezelő ismertetése szerint mintegy 2,5 méter. A vízben ponty, amur, harcsa, csuka, süllő és több keszegféle is megtalálható. A KHESZ külön Peresi-holtág területi jegyet is kínál; horgászat előtt ellenőrizd az aktuális jegy érvényességét és a szövetség mindenkor hatályos helyi horgászrendjét."

                                                                      : isLeveleki

                                                                        ? "A Leveleki-víztározó Szabolcs-Szatmár-Bereg vármegyében, Levelek település mellett található, nagy kiterjedésű mesterséges állóvíz. A vízterület partját nádasok, szigetek és változatos mélységű mederrészek tagolják; a helyi horgászati ismertetők bojlis és parti horgászati lehetőségeket is bemutatnak. A nyilvános halgazdálkodási nyilvántartás 2026. decemberi adatai 159 hektáros területet és állami halgazdálkodási jogot jeleznek, miközben korábbi horgászati adatlapokon eltérő területnagyság és kezelői megnevezés szerepel. Emiatt a kezelő személyét és a jegyek aktuális érvényességét indulás előtt a hivatalos nyilvántartásban, illetve a helyi illetékes szervezetnél szükséges ellenőrizni. A HorgászIránytű adatlapján összegyűjtöttük a víztározóhoz kapcsolódó alapvető vízterületi információkat."

                                                                      : isBujtosi

                                                                        ? "A Bujtosi-tavak Nyíregyháza belterületén, városi zöldövezeti környezetben található több, egymással összefüggő tóegységből álló horgászvíz. A vízterület víztérkódja 15-045-1-5, horgászati hasznosítója a BUJTOS Sporthorgász és Tájvédelmi Egyesület. Az egyesület 2026. február 1-jétől hatályos horgászrendje különbséget tesz a tóegységek között: a belső, kisebb tavon tilos horgászni, a városi tóra pedig szigorúbb, kizárólag meghatározott napokra és időszakokra vonatkozó szabályok érvényesek. A nagy körúton kívüli tavakon nappali horgászat, valamint a helyi feltételek szerint egyes éjszakai időszakok is engedélyezettek. A csónakhasználat tilos, és többek között kötelező a pontymatrac, a merítőszák és a sebfertőtlenítő használata. Horgászat előtt mindig olvasd el az egyesület aktuális horgászrendjét és válts a megfelelő területi engedélyt."

                                                                      : isBanki

                                                                        ? "A Bánki-tó Nógrád vármegyében, Bánk község mellett, a Börzsöny és a Cserhát találkozásának közelében fekszik. A mintegy 7,9 hektáros tó üdülőterületi környezetben található; a vízterület víztérkódja 12-003-1-5. A horgászati hasznosítást a Bánki II. Rákóczi Ferenc Horgászegyesület végzi. A horgászati ismertetők számozott stégeket és vendégstégeket említenek, a horgászat a kijelölt stégekről lehetséges. A ponty mellett amur, csuka, süllő, harcsa és keszegfélék is előfordulnak. A tó környezetének védelme érdekében a partszakaszok, a védett élőhelyek és a vízinövényzet kímélete kiemelten fontos. A napijegy, a stég használata és a megtartható halak feltételeiről indulás előtt ellenőrizd az egyesület aktuális tájékoztatását."

                                                                      : isBokodi

                                                                        ? "Az Oroszlányi Hőerőmű hűtőtava, közismert nevén a Bokodi-tó, Oroszlány és Bokod között, az Által-ér felduzzasztásával kialakított mesterséges vízterület. A tó mintegy 197 hektáros, víztérkódja 11-025-1-1. Halgazdálkodási jogosultja a Vértesi Erőmű és az Oroszlányi Horgász Egyesület polgári jogi társasága; a horgászat szervezését az Oroszlányi Horgász Egyesület végzi. A hűtővíz keringetéséhez kapcsolódó műszaki létesítmények és a terelőgát a tó sajátos vízhasználati környezetét adják. Fontos megkülönböztetni a szomszédos Bokodi Öreg-tótól, amely önálló vízterület, más víztérkóddal. Horgászat előtt ellenőrizd az aktuális helyi horgászrend, a területi jegy és az erőművi területre vonatkozó hozzáférési előírások feltételeit."

                                                                      : `${item.name}${locationText}. Ezen az adatlapon a rendelkezésre álló vízterületi, kezelői, engedélyezési és horgászati hivatkozásokat gyűjtöttük össze.`;
  const rows = [];
  addDetail(rows, "Víz típusa", item.type);
  addDetail(rows, "Kezelő", item.manager);
  contacts.forEach(contact => {
    const phone = contact.phone ? ` • Telefon: <a href="tel:${escapeHtml(contact.phone.replace(/[^0-9+]/g, ""))}">${escapeHtml(contact.phone)}</a>` : "";
    const note = contact.note ? ` • ${escapeHtml(contact.note)}` : "";
    rows.push(`<div class="detail-row"><strong>Kapcsolattartó:</strong> ${escapeHtml(contact.name)}${phone}${note}</div>`);
  });

  const coordinates = validCoordinates(item.lat, item.lon)
    ? `${escapeHtml(formatCoordinate(item.lat))}, ${escapeHtml(formatCoordinate(item.lon))}`
    : "";
  if (coordinates) {
    const mapUrl = `https://www.google.com/maps?q=${encodeURIComponent(`${item.lat},${item.lon}`)}`;
    rows.push(`<div class="detail-row"><strong>GPS-koordináták:</strong> ${coordinates}<br><a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer">Megtekintés a térképen</a></div>`);
  }

  const regulationUrl = safeHttpsUrl(item.regulationUrl);
  const ticketUrl = safeHttpsUrl(item.ticketUrl);
  const links = [];
  if (regulationUrl) links.push(`<a class="action-link" href="${escapeHtml(regulationUrl)}" target="_blank" rel="noopener noreferrer">Hivatalos horgászrend</a>`);
  if (ticketUrl) links.push(`<a class="action-link" href="${escapeHtml(ticketUrl)}" target="_blank" rel="noopener noreferrer">Napijegy és területi jegyek</a>`);

  const note = isInternalPlaceholder(item.note) ? "" : item.note;
  const related = getRelatedWaters(item, waters);
  const relatedHtml = related.length
    ? `<section class="related"><h2>Kapcsolódó horgászvizek</h2><ul>${related.map(w => `<li><a href="/vizteruletek/${w.slug}">${escapeHtml(w.name)}</a></li>`).join("")}</ul></section>`
    : "";

  const missingData = !item.code || !item.manager || !item.permit || !coordinates || !regulationUrl || !ticketUrl;
  const structuredData = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        "@id": `${pageUrl}#webpage`,
        "name": title,
        "description": description,
        "url": pageUrl,
        "inLanguage": "hu-HU",
        "mainEntity": { "@id": `${pageUrl}#waterbody` },
        "breadcrumb": { "@id": `${pageUrl}#breadcrumb` }
      },
      {
        "@type": "BodyOfWater",
        "@id": `${pageUrl}#waterbody`,
        "name": item.name,
        "description": description,
        "url": pageUrl,
        "mainEntityOfPage": { "@id": `${pageUrl}#webpage` },
        ...(item.code ? { "identifier": { "@type": "PropertyValue", "propertyID": "Víztérkód", "value": item.code } } : {}),
        ...(item.type ? { "additionalProperty": { "@type": "PropertyValue", "name": "Víztípus", "value": item.type } } : {}),
        ...(item.county ? { "address": { "@type": "PostalAddress", "addressRegion": item.county, "addressCountry": "HU" } } : {}),
        ...(validCoordinates(item.lat, item.lon) ? { "geo": { "@type": "GeoCoordinates", "latitude": Number(String(item.lat).replace(",", ".")), "longitude": Number(String(item.lon).replace(",", ".")) } } : {})
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${pageUrl}#breadcrumb`,
        "itemListElement": [
          { "@type": "ListItem", "position": 1, "name": "Főoldal", "item": new URL("/", pageUrl).toString() },
          { "@type": "ListItem", "position": 2, "name": "Vízterületek", "item": new URL("/vizteruletek/", pageUrl).toString() },
          { "@type": "ListItem", "position": 3, "name": item.name }
        ]
      }
    ]
  };

  return `<!doctype html>
<html lang="hu">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#193b2e">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<meta name="robots" content="index,follow">
<link rel="canonical" href="${escapeHtml(pageUrl)}">
<meta property="og:type" content="website">
<meta property="og:locale" content="hu_HU">
<meta property="og:site_name" content="HorgászIránytű">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${escapeHtml(pageUrl)}">
<meta property="og:image" content="${escapeHtml(`${new URL("/fejlec.jpg", pageUrl).toString()}`)}">
<meta property="og:image:alt" content="HorgászIránytű – horgászati információk">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${escapeHtml(`${new URL("/fejlec.jpg", pageUrl).toString()}`)}">
<script type="application/ld+json">${JSON.stringify(structuredData).replace(/</g, "\\u003c")}</script>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:linear-gradient(rgba(16,37,29,.82),rgba(16,37,29,.88)),url('/fejlec.jpg') center center/cover fixed no-repeat;color:#f3f7f3;font-family:Arial,sans-serif}.site-header{padding:24px 16px 14px;text-align:center}.brand{display:inline-flex;align-items:center;justify-content:center;gap:12px;color:#fff;text-decoration:none;font-size:30px;font-weight:bold}.brand img{width:50px;height:50px;object-fit:contain}.tagline{margin:5px 0 0;color:#c3d8c9;font-size:14px}.container{width:calc(100% - 28px);max-width:760px;margin:12px auto 36px}.breadcrumb{font-size:13px;color:#c3d8c9;margin:12px 0 14px}.breadcrumb a,.detail-row a,.related a{color:#a8d5b5}.card{background:#1b382a;border:1px solid #477456;border-radius:14px;padding:20px;margin:12px 0;box-shadow:0 6px 20px rgba(0,0,0,.18)}h1{font-size:28px;line-height:1.25;margin:0 0 8px;color:#fff}.intro{color:#c3d8c9;line-height:1.6;margin:0 0 18px;text-align:justify;text-justify:inter-word}
.water-page-photo-wrap{margin:0 0 18px}.water-page-photo{display:block;width:100%;height:280px;object-fit:cover;border:1px solid #477456;border-radius:11px;background:#254735}.water-page-map{display:block;width:100%;height:280px;border:1px solid #477456;border-radius:11px;background:#254735}.water-page-photo-credit{display:block;margin-top:6px;color:#9eb9a7;font-size:10px;line-height:1.4}.water-page-photo-credit a{color:#b9d8c2;text-decoration:underline}.water-page-photo-status{margin:0;padding:12px;border:1px solid #477456;border-radius:9px;color:#b9d1c0;background:#173528;font-size:12px}@media(max-width:600px){.water-page-photo,.water-page-map{height:185px}}.details{display:grid;gap:0}.detail-row{padding:10px 0;border-top:1px solid #315640;line-height:1.55;overflow-wrap:anywhere}.detail-row:first-child{border-top:0}.detail-row strong{color:#a8d5b5}.live-panel{background:#254735;border:1px solid #477456;border-radius:10px;padding:12px;margin:14px 0}.live-panel h2{margin:0 0 10px;color:#b9e2c5;font-size:17px}.live-panel p{margin:6px 0;color:#e0eee4;line-height:1.5}.live-panel a{color:#a8d5b5}.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:18px}.action-link,.home-link{display:inline-block;background:#286341;color:#fff;text-decoration:none;border:1px solid #659b73;border-radius:9px;padding:11px 15px;font-weight:bold}.note,.missing{color:#c3d8c9;line-height:1.6;background:#254735;border:1px solid #477456;border-radius:10px;padding:12px;margin-top:16px}.related{margin-top:22px}.related h2{font-size:18px;color:#b9e2c5}.related li{margin:7px 0}.bottom-links{text-align:center;margin:24px 0}.mail{position:fixed;right:18px;bottom:18px;width:50px;height:50px;border-radius:50%;background:#286341;border:1px solid #659b73;display:flex;align-items:center;justify-content:center;color:#fff;text-decoration:none;font-size:23px;box-shadow:0 3px 12px rgba(0,0,0,.4)}footer{text-align:center;color:#a8c8b5;padding:20px;font-size:12px}@media(max-width:600px){.brand{font-size:24px}.brand img{width:42px;height:42px}h1{font-size:23px}.card{padding:16px}.mail{right:13px;bottom:13px;width:46px;height:46px}}
</style>
</head>
<body>
<header class="site-header">
<a class="brand" href="/"><img src="/logo.jpg" alt="HorgászIránytű logó"><span>HorgászIránytű</span></a>
<p class="tagline">Minden fontos horgászati információ egy helyen</p>
</header>
<main class="container">
<nav class="breadcrumb"><a href="/">Főoldal</a> › <a href="/">Vízterületek</a> › ${escapeHtml(item.name)}</nav>
<article class="card">
<h1>${escapeHtml(heading)}</h1>
<p class="intro">${escapeHtml(intro)}</p>
<div class="water-page-photo-wrap" id="waterPagePhoto"><p class="water-page-photo-status">A vízterület fotójának betöltése...</p></div>
<div class="details">${rows.join("\n") || `<p class="intro">Ehhez a vízterülethez jelenleg még kevés ellenőrzött adat áll rendelkezésre.</p>`}</div>
<section class="live-panel" id="waterLevelPanel"><h2>🌊 Aktuális vízállás</h2><p>Vízállásadatok betöltése...</p></section>
<section class="live-panel" id="weatherPanel"><h2>🌤️ Aktuális időjárás</h2><p>Időjárási adatok betöltése...</p></section>

<div class="actions">${links.join("\n") || `<span class="note">Ehhez a vízterülethez még nincs ellenőrzött horgászrend- vagy jegyvásárlási hivatkozás feltöltve.</span>`}</div>
${note ? `<p class="note">${escapeHtml(note)}</p>` : ""}
<p class="missing">A horgászati feltételek változhatnak. Horgászat előtt mindig ellenőrizd az illetékes kezelő aktuális tájékoztatását.</p>
</article>
${relatedHtml}
<div class="bottom-links"><a class="home-link" href="/">Vissza a HorgászIránytű főoldalára</a></div>
</main>

<script>
(function(){
 const levelApi="https://script.google.com/macros/s/AKfycbzWbMJJHzj1-edanxqoY9hGcREa-6bxhBR-SvdhHQKaS34GPBUpR1ySPQbP9dRKS6XOGQ/exec";
 const connection=${JSON.stringify(connection)};
 const level=document.getElementById("waterLevelPanel"), weather=document.getElementById("weatherPanel");
 function add(parent,text){const p=document.createElement("p");p.textContent=text;parent.appendChild(p);}
 function parseCsv(text){
  const lines=String(text||"").replace(/^\\uFEFF/,"").split(/\\r?\\n/).filter(Boolean);
  function split(line){let out=[],v="",quoted=false;for(let i=0;i<line.length;i++){const ch=line[i];if(ch==='"'){if(quoted&&line[i+1]==='"'){v+='"';i++;}else quoted=!quoted;}else if(ch===","&&!quoted){out.push(v);v="";}else v+=ch;}out.push(v);return out;}
  if(!lines.length)return[];const headers=split(lines[0]).map(x=>x.trim().toLowerCase().normalize("NFD").replace(/[\\u0300-\\u036f]/g,"").replace(/[^a-z0-9]/g,""));
  return lines.slice(1).map(line=>{const values=split(line),row={};headers.forEach((h,i)=>row[h]=values[i]||"");return row;});
 }
 function loadLevel(c){
  level.innerHTML="<h2>🌊 Aktuális vízállás</h2>";
  if(!c.vizallasmerceazonosito){add(level,"Ehhez a vízterülethez nincs megadva vízállásmérce.");return;}
  const callback="waterLevelSeo_"+Math.random().toString(36).slice(2);
  window[callback]=function(result){
   level.innerHTML="<h2>🌊 Aktuális vízállás</h2>";
   add(level,result&&result.meres?(c.vizallasmerce||"Mérce")+" – "+result.vizallas+" cm ("+result.idopont+")":"A vízállásadat most nem érhető el.");
   if(c.vizallasforrasurl){const a=document.createElement("a");a.href=c.vizallasforrasurl;a.target="_blank";a.rel="noopener noreferrer";a.textContent="Vízügyi vízállásmérés megtekintése";level.appendChild(a);}
   delete window[callback];
  };
  const tag=document.createElement("script");tag.src=levelApi+"?action=waterlevel&callback="+callback+"&merce="+encodeURIComponent(c.vizallasmerceazonosito);
  tag.onerror=function(){add(level,"A vízállásadat most nem érhető el.");delete window[callback];};document.body.appendChild(tag);
 }
 async function loadWeather(c){
  weather.innerHTML="<h2>🌤️ Aktuális időjárás</h2>";
  const parts=String(c.szelesseghosszusag||"").match(/-?\\d+(?:[.,]\\d+)?/g);
  if(!parts||parts.length<2){add(weather,"Ehhez a vízterülethez még nincs megfelelő koordináta.");return;}
  try{
   const url=new URL("https://api.open-meteo.com/v1/forecast");
   url.searchParams.set("latitude",parts[0].replace(",","."));
   url.searchParams.set("longitude",parts[1].replace(",","."));
   url.searchParams.set("current","temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m");
   url.searchParams.set("daily","weather_code,temperature_2m_max,temperature_2m_min");
   url.searchParams.set("timezone","Europe/Budapest");
   const response=await fetch(url.toString());if(!response.ok)throw Error("Weather API "+response.status);
   const result=await response.json();if(!result.current)throw Error("No current weather");
   const names={0:"Derült ég",1:"Többnyire derült",2:"Részben felhős",3:"Borult",45:"Köd",48:"Zúzmarás köd",51:"Szitálás",53:"Mérsékelt szitálás",55:"Sűrű szitálás",61:"Gyenge eső",63:"Mérsékelt eső",65:"Erős eső",71:"Gyenge havazás",73:"Mérsékelt havazás",75:"Erős havazás",80:"Zápor",81:"Mérsékelt zápor",82:"Heves zápor",95:"Zivatar",96:"Jégesős zivatar",99:"Erős jégesős zivatar"};
   const now=result.current;add(weather,"Időjárás: "+(names[now.weather_code]||"Változó időjárás"));add(weather,"Hőmérséklet: "+now.temperature_2m+" °C");add(weather,"Hőérzet: "+now.apparent_temperature+" °C");add(weather,"Páratartalom: "+now.relative_humidity_2m+" %");add(weather,"Csapadék: "+now.precipitation+" mm");add(weather,"Szélsebesség: "+now.wind_speed_10m+" km/h");
   if(result.daily&&result.daily.temperature_2m_min&&result.daily.temperature_2m_max)add(weather,"Mai minimum / maximum: "+result.daily.temperature_2m_min[0]+" / "+result.daily.temperature_2m_max[0]+" °C");
   add(weather,"Adatforrás: Open-Meteo");
  }catch(error){console.error("SEO adatlap időjárás:",error);add(weather,"Az időjárási adatok most nem érhetők el.");}
 }
 async function loadWaterPagePhoto(){
  const container=document.getElementById("waterPagePhoto");
  if(!container)return;
  const waterName=${JSON.stringify(item.name)};
  const normalize=value=>String(value||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]/g,"");
  const key=normalize(waterName);
  const rawMapLat=String(${JSON.stringify(item.lat || "")}).trim();
  const rawMapLon=String(${JSON.stringify(item.lon || "")}).trim();
  const mapLat=Number(rawMapLat),mapLon=Number(rawMapLon);
  function showOpenStreetMap(){
   container.innerHTML="";
   if(!rawMapLat||!rawMapLon||!Number.isFinite(mapLat)||!Number.isFinite(mapLon)||Math.abs(mapLat)>90||Math.abs(mapLon)>180){
    const note=document.createElement("p");note.className="water-page-photo-status";
    note.textContent="Ehhez a vízterülethez még nincs megfelelő koordináta a térképes megjelenítéshez.";
    container.appendChild(note);return;
   }
   const frame=document.createElement("iframe");
   const bbox=[mapLon-0.02,mapLat-0.012,mapLon+0.02,mapLat+0.012].join(",");
   frame.className="water-page-map";
   frame.src="https://www.openstreetmap.org/export/embed.html?bbox="+encodeURIComponent(bbox)+"&layer=mapnik&marker="+encodeURIComponent(mapLat+","+mapLon);
   frame.title=waterName+" térképe – OpenStreetMap";
   frame.loading="lazy";
   frame.referrerPolicy="strict-origin-when-cross-origin";
   frame.setAttribute("allowfullscreen","");
   container.appendChild(frame);
   const credit=document.createElement("small");credit.className="water-page-photo-credit";
   const link=document.createElement("a");link.href="https://www.openstreetmap.org/?mlat="+encodeURIComponent(mapLat)+"&mlon="+encodeURIComponent(mapLon)+"#map=15/"+encodeURIComponent(mapLat)+"/"+encodeURIComponent(mapLon);
   link.target="_blank";link.rel="noopener noreferrer";link.textContent="Térkép megnyitása";
   credit.appendChild(link);
   credit.appendChild(document.createTextNode(" · Térképadatok © "));
   const copyright=document.createElement("a");copyright.href="https://www.openstreetmap.org/copyright";copyright.target="_blank";copyright.rel="noopener noreferrer";copyright.textContent="OpenStreetMap közreműködők";
   credit.appendChild(copyright);container.appendChild(credit);
  }
  const verifiedFiles={
   balaton:"File:Lake Balaton (32911549411).jpg",
   velenceito:"File:Velence, Velencei-tó, 65.jpg",
   kisbalaton:"File:View of the Kis-Balaton.jpg",
   tiszato:"File:Tisza-tó (2).JPG",
   desedato:"File:Deseda-tó.jpg",
   bankito:"File:A Bánki-tó felülnézetből.jpg",
   bodrogfolyo:"File:Bodrog.jpg",
   harmaskoros:"File:M44 Harmas-Koros foto.jpg",
   siocsatorna:"File:Sió csatorna, Széchenyi hídról nézve, 2019 Siófok.jpg",
   maconkaiviztarozo:"File:Maconkai-víztározó.jpg",
   szelidito:"File:Szelidi-tó a levegőből.jpg",
   tataioregto:"File:A tatai Öreg-tó.jpg",
   rakacaviztarozo:"File:Rakaca-víztározó.jpg",
   patkaiviztarozo:"File:Patkai viztarozo.jpg",
   gyekenyesikavicsbanyato:"File:Gyékényesi kavicsbányató.jpg",
   pecsito:"File:Orfűi tó a magasból.jpg",
   lazberciviztarozo:"File:Magyarország, Lázbérci víztároló.jpg",
   fehervarcsurgoiviztarozo:"File:Fehérvárcsurgói víztározó.JPG",
   palotasiviztarozo:"File:Palotás légi fotó2.jpg",
   tapolcaimalomto:"File:Tapolca, Malom-tó 2020 01.jpg",
   ajkaicsonakazoto:"File:Az ajkai Városliget Csónakázó-tava.jpg",
   szombathelyicsonakazoeshorgaszto:"File:Szombathely csónakázó tó Csónakázósee 10.jpg",
   abertto:"File:Abért-tó 2015.JPG",
   ipolyorhalom:"File:Szent-Iványi híd Ipolyvarbó.jpg",
   kettoskoros:"File:Kettos-Koros-Bekes-1.jpg"
  };
  const isRaba=key.includes("raba");
  const isGyorRaba=isRaba&&key.includes("gyor");
  const file=verifiedFiles[key]
   || ((key.includes("orfu")||key.includes("pecsi"))?"File:Orfűi tó a magasból.jpg":null)
   || (key.includes("martely")?"File:Mártélyi Holt-Tisza.jpg":null)
   || (key.includes("alcsi")?"File:Alcsi Holt-Tisza Szandaszőlős.JPG":null)
   || (key.includes("bujtosi")?"File:Bujtosi-tó, Városliget, 2017 Nyíregyháza.jpg":null)
   || (key.includes("bokodi")?"File:Bokodi-tó, lebegő falu 2021 01.jpg":null)
   || (key.includes("drava")&&key.includes("barcs")?"File:Barcs, Dráva-part 2021 02.jpg":null)
   || (key.includes("drava")&&key.includes("dravasztara")?"File:Drávasztára, Dráva-kikötő 2023 01.jpg":null)
   || (key.includes("mosoniduna")?"File:Halászi, Mosoni-Duna hídja 2022 01.jpg":null)
   || (key.includes("ipoly")&&key.includes("balassagyarmat")?"File:Ipe\u013e von Internationale Br\u00fccke, 2024 Balassagyarmat - Slovensk\u00e9 \u010earmoty.jpg":null)
   || (key.includes("ipoly")&&key.includes("orhalom")?"File:Szent-Iv\u00e1nyi h\u00edd Ipolyvarb\u00f3.jpg":null)
   || (key.includes("ipoly")&&key.includes("szobi")?"File:Ipoy River from Szob railway bridge.JPG":null)
   || (isGyorRaba?"File:Raba river in Gyor (1).jpg":null)
   || (isRaba?"File:Rum hídv.jpg":null);
  if(!file){showOpenStreetMap();return;}
  try{
   const apiUrl="https://commons.wikimedia.org/w/api.php?action=query&titles="+encodeURIComponent(file)+"&prop=imageinfo&iiprop=url%7Cextmetadata&iiurlwidth=1200&format=json&origin=*";
   const response=await fetch(apiUrl);if(!response.ok)throw Error("Wikimedia Commons képbetöltési hiba");
   const result=await response.json();
   const page=Object.values(result.query&&result.query.pages||{})[0];
   const info=page&&page.imageinfo&&page.imageinfo[0];
   if(!info)throw Error("A kiválasztott Commons-fájl nem érhető el");
   const metadata=info.extmetadata||{};
   const image=document.createElement("img");image.className="water-page-photo";image.src=info.thumburl||info.url;image.alt="A "+waterName+" horgászvíz fotója";image.loading="lazy";
   image.onerror=()=>showOpenStreetMap();
   const credit=document.createElement("small");credit.className="water-page-photo-credit";
   const author=metadata.Artist&&metadata.Artist.value?metadata.Artist.value.replace(/<[^>]*>/g,"").trim():"Wikimedia Commons-közreműködő";
   credit.appendChild(document.createTextNode("Fotó: "+author+" · "));
   const source=document.createElement("a");source.href=info.descriptionurl||"https://commons.wikimedia.org/wiki/"+encodeURIComponent(file.replace(/ /g,"_"));source.target="_blank";source.rel="noopener noreferrer";source.textContent="Wikimedia Commons";credit.appendChild(source);
   const license=metadata.LicenseShortName&&metadata.LicenseShortName.value?metadata.LicenseShortName.value:"";
   if(license){credit.appendChild(document.createTextNode(" · "));const licenseLink=document.createElement("a");licenseLink.href=metadata.LicenseUrl&&metadata.LicenseUrl.value?metadata.LicenseUrl.value:source.href;licenseLink.target="_blank";licenseLink.rel="noopener noreferrer";licenseLink.textContent=license;credit.appendChild(licenseLink);}
   container.innerHTML="";container.appendChild(image);container.appendChild(credit);
  }catch(error){console.warn("A vízterület adatlapfotója nem tölthető be:",waterName,error);showOpenStreetMap();}
 }
 loadWaterPagePhoto();
 if(!connection){
  level.innerHTML="<h2>🌊 Aktuális vízállás</h2>";add(level,"Ehhez a vízterülethez nincs mérceadat.");
  weather.innerHTML="<h2>🌤️ Aktuális időjárás</h2>";add(weather,"Ehhez a vízterülethez nincs koordinátaadat.");
  return;
 }
 loadLevel({
  vizallasmerce:connection.waterLevelStation,
  vizallasmerceazonosito:connection.waterLevelStationId,
  vizallasforrasurl:connection.waterLevelSourceUrl
 });
 loadWeather({szelesseghosszusag:connection.coordinates});
})();
</script>

<footer>HorgászIránytű – Magyarországi horgászati információk</footer>
<a class="mail" href="mailto:${MAIL_TO}?subject=${encodeURIComponent(`Adatpontosítás – ${item.name}`)}&body=${encodeURIComponent(`Szeretnék pontosítást küldeni a következő vízterület adatlapjához: ${item.name}\n\nAdatlap: ${pageUrl}\n\nJavasolt javítás vagy új információ:\n`) }" aria-label="Adatjavítás küldése" title="Adatjavítás küldése">✉</a>
</body>
</html>`;
}

function getRelatedWaters(item, waters) {
  if (!item.county) return [];
  const counties = item.county.split(/[\/;,]/).map(s => s.trim().toLocaleLowerCase("hu")).filter(Boolean);
  return waters.filter(other => other.slug !== item.slug && other.county &&
    other.county.split(/[\/;,]/).map(s => s.trim().toLocaleLowerCase("hu")).some(c => counties.includes(c))
  ).slice(0, 5);
}

function addDetail(rows, label, value) {
  const clean = String(value || "").trim();
  if (!clean) return;
  rows.push(`<div class="detail-row"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(clean)}</div>`);
}



const FISHING_EVENTS_ICAL_URL = "https://horgaszversenyek.eu/api/calendar.ics";
const FISHING_EVENTS_PAGE_URL = "https://horgaszversenyek.eu/versenyfigyelo";


const STOCKING_NEWS_KEY = "haltelepitesek:v1";
const STOCKING_NEWS_MIN_DATE = "2026-01-01";
const STOCKING_NEWS_LIMIT = 150;
const STOCKING_NEWS_SOURCES = [
  ["KHESZ","https://www.khesz.hu/cimkek/haltelepites/"],
  ["HEBOSZ","https://hebosz.hu/"],
  ["Szentesi Horgászegyesület","https://szentesihorgaszegyesulet.hu/"],
  ["HESOSZ","https://hesosz.hu/category/egyesulet/"],
  ["Kaposvári Húskombinát Horgászegyesület","https://www.husihorgaszto.hu/"],
  ["Mátravidéki Erőmű Horgász Egyesület","https://www.mehe.hu/hirek/"],
  ["KEMHESZ","https://kemhesz.hu/"],
  ["Zala Vármegyei Horgászszövetség","https://zalaihorgasz.hu/"],
  ["HOFESZ","https://www.hofesztabor.hu/haltelepitesek"],
  ["HEBMESZ","https://hebmesz.hu/"],
  ["Bács-HOSZ","https://www.bacs-hosz.hu/"],
  ["HECSMSZ","https://www.horgaszcsmszov.hu/"],
  ["Győr-Moson-Sopron megyei horgászszövetség","https://www.horgszovgyor.hu/"],
  ["Hajdú-Bihar megyei horgászszövetség","https://hajdu-horgasz.hu/"],
  ["Heves megyei horgászszövetség","https://heveshorgasz.hu/"],
  ["HENOSZ","https://www.henosz.hu/"],
  ["HEPESZ","https://www.hepesz.hu/"],
  ["Ráckevei Dunaági Horgász Szövetség","https://rdhsz.hu/index.php/hirek"],
  ["Tisza-tavi Horgász Egyesületek Szövetsége","https://www.tthesz.hu/index2.html"],
  ["Vas megyei horgászszövetség","https://vasivizeken.hu/hu/hirek"],
  ["Velencei-tavi és Dunamenti Szövetség","https://www.hvdsz.hu/"],
  ["Őrbottyáni Barátság Horgászegyesület","https://baratsaghe.ewk.hu/haltelepitesek/"],
  ["Tiszalúci Sporthorgász Egyesület","https://tiszalucihorgasz.hu/"],
  ["Zalaerdő Zrt.","https://zalaerdo.hu/hu/horgaszat/haltelepitesek"],
  ["MOHOSZ – országos hírek","https://nyito.mohosz.hu/index.php/szovetseg/"],
  ["Balaton-térségi Horgászegyesületek Szövetsége","https://bthsz.hu/"],
  ["Orfűi Horgászegyesület","https://orfuhe.hu/"],
  ["PecaVerzum – halgazdálkodási hírek","https://pecaverzum.hu/halgazdalkodas/"],
  ["Csakapeca – haltelepítési hírek","https://csakapeca.hu/"],
  ["Komlói Újság – horgászati hírek","https://komloiujsag.hu/"],
  ["KEMMA – Komárom-Esztergom hírek","https://www.kemma.hu/"],
  ["Bonyhádi Dolgozók Sporthorgász Egyesülete","https://varasdikovacs.hu/"],
  ["Tolna Vármegyei Horgászegyesületek Szövetsége – TOHOSZ","https://www.tohosz.hu/"],
  ["Közép-Tisza-Vidéki Horgász Egyesületek Szövetsége","https://kozep-tisza.hu/"],
  ["Szabolcs-Szatmár-Bereg megyei horgászszövetség – Villantó","https://villantomagazin.com/"],
  ["Horgász.hu – országos halhíradó","https://www.horgasz.hu/halhirado/"],
  ["Fővárosi Horgászegyesületek Szövetsége – FŐHESZ","https://www.fohesz.hu/oldal.php?oldal=haltelepitesek"],
  ["Komlói Bányász Horgász Egyesület","https://kbhe.hu/"],
  ["Észak-Magyarországi Horgász Egyesület","https://www.emhe.hu/"],
  ["Tiszántúli Vízügyi Igazgatóság – Keleti-főcsatorna HE","https://tivizig.hu/"],
  ["Területi Horgászegyesület – Mezőcsát","https://themezocsat.hupont.hu/"],
  ["Tógazda Horgász Egyesület – Hársasberki-horgásztó","https://harsasberki.hu/"],
  ["Bogyiszló Községi Horgász Egyesület","https://bogyiszloihorgasz.hu/"],
  ["Honvéd Sporthorgász Egyesület","https://honvedshe.hu/"],
  ["TEOL – Tolna vármegyei hírek","https://www.teol.hu/"],
  ["ZAOL – Zala vármegyei hírek","https://www.zaol.hu/"],
  ["Agrárszektor – halgazdálkodási hírek","https://www.agrarszektor.hu/"],
  ["Dunaújvárosi Sporthorgász Egyesület","https://dshe.hu/"],
  ["Baross Gábor Horgászegyesület","https://harosihorgaszat.com/"],
  ["Kapos.hu – Somogy vármegyei hírek","https://kapos.hu/"],
  ["DunaOnline – Dunaújváros és térsége","https://dunaonline.hu/"],
  ["BEOL – Békés vármegyei hírek","https://www.beol.hu/"],
  ["SZOLJON – Jász-Nagykun-Szolnok hírek","https://www.szoljon.hu/"],
  ["Mosonmagyaróvár.ma – térségi hírek","https://mosonmagyarovarma.hu/"],
  ["Dunapataji Horgászegyesület","https://dunapatajishe.hu/"],
  ["BCM Kovácshidai Horgásztavak","https://www.kovacshidaitavak.hu/telepitesek"],
  ["Lázbérci-víztározó – haltelepítési hírek","https://lazberc.hu/"],
  ["Budakalász – Omszk-tó hírek","https://www.budakalasz.hu/"],
  ["Kanizsa Médiaház – halgazdálkodási hírek","https://kanizsamediahaz.hu/"],
  ["BAMA – Baranya vármegyei hírek","https://www.bama.hu/"],
  ["Halazin – horgászati hírek","https://halazin.hu/"],
  ["Kisalföld – Győr-Moson-Sopron hírek","https://www.kisalfold.hu/"],
  ["FEOL – Fejér vármegyei hírek","https://www.feol.hu/"],
  ["HAON – Hajdú-Bihar vármegyei hírek","https://www.haon.hu/"],
  ["SONLINE – Somogy vármegyei hírek","https://www.sonline.hu/"],
  ["VAOL – Vas vármegyei hírek","https://www.vaol.hu/"],
  ["HEOL – Heves vármegyei hírek","https://www.heol.hu/"],
  ["Bodrogmenti Sporthorgász Egyesület","https://berekcsepel.hu/category/haltelepites/"],
  ["Dunaharaszti Online – horgászati hírek","https://dunaharasztionline.hu/helyihirek/sport/"],
  ["Tatabányai „Jószerencsét” Horgász Egyesület","https://eromuto.hu/"],
  ["Komrai–Hasznosi Horgász Egyesület","https://komra-hasznos.hu/"],
  ["Hatvani Horgász Egyesület – haltelepítések","https://www.hatvanihe.hu/haltelepitesek/"],
  ["Mezőlaki Horgászegyesület – Szélmezei Tőzegtavak","https://www.szelmezeitavak.hu/"],
  ["Kutasi Sporthorgász Egyesület","https://www.kutasito.hu/hirek.php"],
  ["Öregpotyka Horgász Egyesület","https://www.oregpotyka.hu/"],
  ["Tavasz Horgászegyesület – Pogányi-tó","https://poganyito.hu/telepitesek/"],
  ["Bujtosi Horgászegyesület","https://bujtoshe.hu/hirek/"],
  ["Pécsi Horgász Egyesület","https://www.pecsihe.hu/hirek.php"],
  ["Balatoni Halgazdálkodási Nonprofit Zrt.","https://balatonihal.hu/hireink/haltelepitesi-hirek/"],
  ["Park Horgász Egyesület – Isaszeg","https://parkhorgaszegyesulet.eu/"]
];

async function serveStockingNews(request, env) {
  if (request.method !== "GET") return new Response("Method not allowed", {status:405,headers:{"allow":"GET","content-type":"text/plain; charset=utf-8"}});
  if (!env.HALTELEPITESI_HIREK) {
    return new Response(JSON.stringify({error:"A haltelepítési hírtároló még nincs beállítva.",items:[]}), {
      status:503,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}
    });
  }
  try {
    const url=new URL(request.url);
    // A Preview Cron nem fut, ezért a tesztkörnyezetben külön kérés indíthatja a gyűjtést.
    if (env.ENVIRONMENT==="test" && url.searchParams.get("refresh")==="1") {
      const refreshed=await collectStockingNews(env);
      return new Response(JSON.stringify(refreshed),{headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
    }
    const stored=await env.HALTELEPITESI_HIREK.get(STOCKING_NEWS_KEY);
    const raw=stored?JSON.parse(stored):null;
    const legacyItems=Array.isArray(raw)?raw:(Array.isArray(raw?.items)?raw.items:[]);
    const items=legacyItems.map(item=>{
      const rawDate=item.pubDate||item.date||"";
      let parsedDate=new Date(rawDate);
      if(!Number.isFinite(parsedDate.getTime())) {
        const match=String(rawDate).match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/);
        if(match) parsedDate=new Date(Date.UTC(Number(match[1]),Number(match[2])-1,Number(match[3])));
      }
      return {
        title:cleanStockingText(item.title||""),
        url:String(item.url||item.link||"").trim(),
        pubDate:Number.isFinite(parsedDate.getTime())?parsedDate.toISOString():null,
        source:cleanStockingText(item.source||item.searchSource||""),
        excerpt:cleanStockingText(item.excerpt||item.description||"").slice(0,420),
        image:safeStockingImageUrl(item.image||item.imageUrl||""),
        imageCredit:cleanStockingText(item.imageCredit||"")
      };
    }).filter(item=>item.title && /^https:\/\//i.test(item.url));
    const payload={
      updatedAt:raw?.updatedAt||null,
      items,
      sourceStatus:Array.isArray(raw?.sourceStatus)?raw.sourceStatus:[]
    };
    return new Response(JSON.stringify(payload),{headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
  } catch(error) {
    console.error("Haltelepítési hírek olvasási hiba:",error);
    return new Response(JSON.stringify({error:"A haltelepítési hírek most nem olvashatók.",items:[]}), {
      status:503,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}
    });
  }
}

function parseStockingFeed(xml, feedUrl, sourceName) {
  const entries = [
    ...String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi),
    ...String(xml).matchAll(/<(?:[\w.-]+:)?entry\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?entry>/gi)
  ];
  return entries.map(match => {
    const block=match[1];
    const title=extractNewsXmlValue(block,"title");
    let url=extractNewsXmlValue(block,"link");
    if(!url) {
      const linkTag=block.match(/<(?:[\w.-]+:)?link\b([^>]*)\/?>/i);
      if(linkTag) {
        const href=linkTag[1].match(/\bhref\s*=\s*(["'])(.*?)\1/i);
        if(href) url=decodeNewsEntities(href[2]);
      }
    }
    const rawDate=extractNewsXmlValue(block,"pubDate") ||
      extractNewsXmlValue(block,"published") ||
      extractNewsXmlValue(block,"updated") ||
      extractNewsXmlValue(block,"dc:date");
    const excerpt=[
      extractNewsXmlValue(block,"content:encoded"),
      extractNewsXmlValue(block,"content"),
      extractNewsXmlValue(block,"summary"),
      extractNewsXmlValue(block,"description")
    ].map(value=>String(value||"").trim()).find(Boolean)||"";
    const imageDetails=extractStockingImageDetails(block,feedUrl);
    const image=imageDetails?.url||"";
    let safeUrl="";
    try {
      const parsed=new URL(url,feedUrl);
      if(parsed.protocol==="https:") safeUrl=parsed.toString();
    } catch {}
    const date=new Date(rawDate);
    if(!title || !safeUrl || !Number.isFinite(date.getTime())) return null;
    if(date.toISOString().slice(0,10)<STOCKING_NEWS_MIN_DATE) return null;
    if(!isActualStockingNews(title,excerpt)) return null;
    return {
      title:cleanStockingText(title),
      url:safeUrl,
      pubDate:date.toISOString(),
      source:sourceName,
      excerpt:formatStockingExcerpt(excerpt,420),
      image,
      imageCredit:imageDetails?.credit||""
    };
  }).filter(Boolean);
}

function cleanStockingText(value) {
  return decodeNewsEntities(String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/\*\*/g, " ")
    .replace(/&nbsp;/gi, " "))
    .replace(/[\u00a0\t\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanStockingExcerpt(value) {
  return cleanStockingText(value)
    .replace(/^(?:(?:Kezd[oő]lap|F[oő]oldal|H[ií]rek|Telep[ií]t[eé]sek|Tudnival[oó]k|Megk[oö]zel[ií]t[eé]s|Horg[aá]szrend|V[ií]zkezel[eé]s|Gal[eé]ria|Rekordok|Versenyek)\s*){1,12}/i,"")
    .replace(/\s*(?:Facebook\s*,?\s*Twitter\s*,?\s*Pinterest\s*,?\s*WhatsApp|\b(?:Facebook|Twitter|Pinterest|WhatsApp|LinkedIn)\b|Megoszt[aá]s|Share|K[oö]vessen minket Facebookon|Legfrissebb h[ií]rek|Kapcsol[oó]d[oó] cikkek|Kor[aá]bbi bejegyz[eé]sek|K[oö]vetkez[oő] bejegyz[eé]s|Adatkezel[eé]si t[aá]j[eé]koztat[oó]|Impresszum)[\s\S]*$/i,"")
    .replace(/\s+/g," ")
    .trim();
}

function formatStockingExcerpt(value, maxLength=420) {
  const text=cleanStockingExcerpt(value)
    .replace(/\\s*\\[\\.\\.\\.\\]\\s*$/,"")
    .replace(/\\s+/g," ")
    .trim();
  if(text.length<=maxLength) return text;
  const cut=text.slice(0,maxLength-1);
  const boundary=cut.lastIndexOf(" ");
  return (boundary>maxLength*0.72?cut.slice(0,boundary):cut).replace(/[\s,;:–-]+$/,"")+"…";
}

function isActualStockingNews(title, excerpt) {
  const titleText=String(title||"").toLocaleLowerCase("hu");
  const bodyText=String(excerpt||"").toLocaleLowerCase("hu");
  const combined=titleText+" "+bodyText;
  // Ezek önmagukban nem telepítési beszámolók.
  if(/(?:[aá]ll[aá]sp[aá]ly[aá]zat|hivat[aá]sos hal[oő]r|horg[aá]szati tilalom|horg[aá]sztilalom|horg[aá]sztilalom|tilalom|eln[oö]ki [eé]v[eé]rt[eé]kel[oő]|[aá]ltal[aá]nos v[eé]lem[eé]ny|[oö]nmag[aá]ban nem el[eé]g)/i.test(titleText)) return false;
  // Valós cselekményt, telepítési eseményt vagy konkrét telepítési bejelentést keresünk.
  return /(?:telep[ií]tett(?:ek|[uü]nk|[eé]k)?|telep[ií]t[eé]st v[eé]gzett|telep[ií]t[eé]sre ker[uü]lt|telep[ií]t[eé]sre ker[uü]l|telep[ií]t[eé]s[eé]t|telep[ií]t[eé]s[eé]nek|telep[ií]t[eé]s[eé]re|telep[ií]t[eé]s[eé]vel|telep[ií]t[eé]s[eé]t|halak? [eé]rkezett|ivad[eé]k [eé]rkezett|kihelyez[eé]sre ker[uü]lt|kihelyeztek|kihelyez[eé]s[eé]t|telep[ií]t[uü]nk|telep[ií]t[eé]s[eé]t tervez|ker[uü]l sor.*telep[ií]t|haltelep[ií]t[eé]s.{0,100}(?:megval[oó]sult|ker[uü]lt|t[oö]rt[eé]nt))/i.test(combined);
}

function discoverStockingFeed(html, pageUrl) {
  const links=[...String(html).matchAll(/<link\b[^>]*>/gi)];
  for(const match of links) {
    const tag=match[0];
    const attrs={};
    for(const attr of tag.matchAll(/([a-z:-]+)\s*=\s*(["'])(.*?)\2/gi)) attrs[attr[1].toLowerCase()]=decodeNewsEntities(attr[3]);
    const rel=String(attrs.rel||"").toLowerCase().split(/\s+/);
    const type=String(attrs.type||"").toLowerCase();
    if(!rel.includes("alternate") || !/(rss|atom)\+xml/.test(type) || !attrs.href) continue;
    try {
      const feed=new URL(attrs.href,pageUrl);
      if(feed.protocol==="https:") return feed.toString();
    } catch {}
  }
  return "";
}

function isGenericStockingImageUrl(value) {
  const url=String(value||"").toLowerCase();
  return /(?:^|[\/_-])(?:logo|logotype|favicon|placeholder|no[-_]?image|default[-_]?image|avatar|site[-_]?icon)(?:[\/_-]|\.|$)/i.test(url);
}

function safeStockingImageUrl(value,baseUrl="") {
  const raw=decodeNewsEntities(String(value||"").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1").trim());
  if(!raw || /^(?:data:|blob:|javascript:)/i.test(raw)) return "";
  try {
    const url=new URL(raw,baseUrl||undefined);
    if(url.protocol!=="https:" || !url.hostname || /\.(?:svg|gif)$/i.test(url.pathname)) return "";
    return url.toString();
  } catch { return ""; }
}

function extractStockingImageDetails(markup,baseUrl) {
  const source=String(markup||"");
  let license="";
  let credit="";
  const metaTags=[...source.matchAll(/<meta\b[^>]*>/gi)].map(match=>match[0]);
  for(const tag of metaTags) {
    const attrs={};
    for(const attr of tag.matchAll(/([a-z:-]+)\s*=\s*(["'])(.*?)\2/gi)) attrs[attr[1].toLowerCase()]=decodeNewsEntities(attr[3]);
    const key=String(attrs.property||attrs.name||"").toLowerCase();
    if(["og:image:credit","media:credit","image:credit"].includes(key) && attrs.content) credit=cleanStockingText(attrs.content);
    if(["license","dcterms.license","cc:license"].includes(key) && attrs.content) license=attrs.content;
  }
  for(const match of source.matchAll(/<link\b[^>]*>/gi)) {
    const attrs={};
    for(const attr of match[0].matchAll(/([a-z:-]+)\s*=\s*(["'])(.*?)\2/gi)) attrs[attr[1].toLowerCase()]=decodeNewsEntities(attr[3]);
    if(String(attrs.rel||"").toLowerCase().split(/\s+/).includes("license")) license=attrs.href||license;
  }
  for(const match of source.matchAll(/<(?:[\w.-]+:)?(?:credit|license)\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?(?:credit|license)>/gi)) {
    const tag=match[0].match(/^<([^\s>]+)/)?.[1]?.toLowerCase()||"";
    const value=cleanStockingText(match[1]);
    if(tag.endsWith("credit") && value) credit=value;
    if(tag.endsWith("license") && value) license=value;
  }
  // Az eredeti cikkoldal által megosztott OG/Twitter vagy RSS-képet használjuk előnézetként.
  // A képet nem töltjük át és nem tároljuk; a kártya a forráscikkre mutat.
  let candidate="";
  for(const match of metaTags) {
    const attrs={};
    for(const attr of match.matchAll(/([a-z:-]+)\s*=\s*(["'])(.*?)\2/gi)) attrs[attr[1].toLowerCase()]=decodeNewsEntities(attr[3]);
    const key=String(attrs.property||attrs.name||"").toLowerCase();
    if(["og:image","og:image:url","twitter:image","twitter:image:src"].includes(key) && attrs.content) {candidate=attrs.content;break;}
  }
  if(!candidate) {
    for(const match of source.matchAll(/<(?:[\w.-]+:)?(?:content|thumbnail|enclosure)\b([^>]*)\/?\s*>/gi)) {
      const attrs={};
      for(const attr of match[1].matchAll(/([a-z:-]+)\s*=\s*(["'])(.*?)\2/gi)) attrs[attr[1].toLowerCase()]=decodeNewsEntities(attr[3]);
      if(attrs.url && (!attrs.type || /^image\//i.test(attrs.type))) {candidate=attrs.url;break;}
    }
  }
  if(!candidate) {
    // A cikkoldalak gyakran lusta betöltésű képet használnak: a src lehet
    // helykitöltő, miközben a valódi kép a data-* vagy srcset attribútumban van.
    const articleMarkup=(source.match(/<article\\b[^>]*>[\\s\\S]*?<\\/article>/i)||source.match(/<main\\b[^>]*>[\\s\\S]*?<\\/main>/i)||[])[0]||source;
    const imageSources=[articleMarkup,source];
    const pickSrcset=value=>{
      const choices=String(value||"").split(",").map(part=>{
        const bits=part.trim().split(/\\s+/);
        const widthMatch=(bits[1]||"").match(/^(\\d+)w$/);
        const densityMatch=(bits[1]||"").match(/^([\\d.]+)x$/);
        return {url:bits[0]||"",rank:widthMatch?Number(widthMatch[1]):densityMatch?Number(densityMatch[1])*1000:0};
      }).filter(item=>item.url).sort((a,b)=>b.rank-a.rank);
      return choices[0]?.url||"";
    };
    for(const markup of imageSources) {
      for(const match of markup.matchAll(/<img\\b([^>]*)>/gi)) {
        const attrs={};
        for(const attr of match[1].matchAll(/([a-z:-]+)\\s*=\\s*(["'])(.*?)\\2/gi)) attrs[attr[1].toLowerCase()]=decodeNewsEntities(attr[3]);
        const choices=[
          attrs["data-orig-file"],attrs["data-large-file"],attrs["data-lazy-src"],
          attrs["data-src"],attrs["data-original"],attrs["data-flickity-lazyload"],
          pickSrcset(attrs["data-lazy-srcset"]),pickSrcset(attrs["data-srcset"]),
          pickSrcset(attrs.srcset),attrs.src
        ];
        for(const value of choices) {
          const imageUrl=safeStockingImageUrl(value,baseUrl);
          if(imageUrl&&!isGenericStockingImageUrl(imageUrl)) {candidate=imageUrl;break;}
        }
        if(candidate) break;
      }
      if(candidate) break;
    }
  }
  const url=safeStockingImageUrl(candidate,baseUrl);
  return url?{url,credit,license}:null;
}

function extractStockingImage(markup,baseUrl) {
  return extractStockingImageDetails(markup,baseUrl)?.url||"";
}

function extractStockingArticleExcerpt(html) {
  const source=String(html||"");
  const metaTags=[...source.matchAll(/<meta\b[^>]*>/gi)].map(match=>match[0]);
  for(const tag of metaTags) {
    const attrs={};
    for(const attr of tag.matchAll(/([a-z:-]+)\s*=\s*(["'])(.*?)\2/gi)) attrs[attr[1].toLowerCase()]=decodeNewsEntities(attr[3]);
    const key=String(attrs.name||attrs.property||"").toLowerCase();
    if(["description","og:description","twitter:description"].includes(key) && attrs.content) {
      const value=attrs.content.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
      if(value.length>35) return formatStockingExcerpt(value,420);
    }
  }
  const article=(source.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)||source.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)||[])[1]||"";
  if(!article) return "";
  const value=decodeNewsEntities(article
    .replace(/<(script|style|nav|header|footer|form)\b[^>]*>[\s\S]*?<\/\1>/gi," ")
    .replace(/<[^>]*>/g," ")
    .replace(/\s+/g," ")
    .trim());
  return value.length>35?formatStockingExcerpt(value,420):"";
}

const HTML_STOCKING_SOURCE_NAMES = new Set([
  "HOFESZ",
  "Kutasi Sporthorgász Egyesület",
  "Pécsi Horgász Egyesület",
  "Balatoni Halgazdálkodási Nonprofit Zrt."
]);

function parseStockingHtmlPage(html,pageUrl,sourceName) {
  const source=String(html||"");
  const headingPattern=/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  const headings=[...source.matchAll(headingPattern)];
  const results=[];
  const seen=new Set();
  const strip=value=>cleanStockingText(String(value||"")
    .replace(/<(script|style|nav|header|footer|form|svg)\b[^>]*>[\s\S]*?<\/\1>/gi," ")
    .replace(/<[^>]*>/g," "));
  const parseDate=value=>{
    const text=String(value||"");
    let match=text.match(/(20\d{2})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})/);
    if(match) return new Date(Date.UTC(Number(match[1]),Number(match[2])-1,Number(match[3]))).toISOString();
    const months={"január":1,"február":2,"március":3,"április":4,"május":5,"június":6,"július":7,"augusztus":8,"szeptember":9,"október":10,"november":11,"december":12};
    match=text.toLocaleLowerCase("hu").match(/(20\d{2})\s*([a-záéíóöőúüű]+)\s*(\d{1,2})/i);
    if(match&&months[match[2]]) return new Date(Date.UTC(Number(match[1]),months[match[2]]-1,Number(match[3]))).toISOString();
    return null;
  };
  for(let i=0;i<headings.length;i++) {
    const heading=headings[i];
    const start=heading.index+heading[0].length;
    const end=i+1<headings.length?headings[i+1].index:source.length;
    const block=source.slice(start,Math.min(end,start+12000));
    const rawTitle=strip(heading[2]);
    const hofeszListing=sourceName==="HOFESZ" && /hofesztabor\.hu\/haltelepitesek/i.test(pageUrl);
    const title=hofeszListing ? "Haltelepítés – "+rawTitle : rawTitle;
    if(!rawTitle||rawTitle.length>180 || /^(?:h[ií]rek|kezd[oő]lap|f[oő]oldal|telep[ií]t[eé]sek|legfrissebb h[ií]rek|kapcsolat)$/i.test(rawTitle)) continue;
    const blockText=strip(block);
    const filterText=hofeszListing ? "Haltelepítés történt: "+blockText : blockText;
    if(!isActualStockingNews(title,filterText)) continue;
    const date=parseDate(blockText)||parseDate(heading[0]);
    if(!date||date.slice(0,10)<STOCKING_NEWS_MIN_DATE) continue;
    const linkMatch=block.match(/<a\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>/i);
    let articleUrl=pageUrl;
    if(linkMatch) {
      try {
        const parsed=new URL(decodeNewsEntities(linkMatch[2]),pageUrl);
        if(parsed.protocol==="https:") articleUrl=parsed.toString();
      } catch {}
    }
    const key=articleUrl.split("?")[0]+"|"+title.toLocaleLowerCase("hu");
    if(seen.has(key)) continue;
    seen.add(key);
    const excerpt=formatStockingExcerpt(hofeszListing ? "Haltelepítés történt: "+blockText : blockText,420);
    if(!excerpt) continue;
    const imageDetails=extractStockingImageDetails(block,pageUrl);
    results.push({title,url:articleUrl,pubDate:date,source:sourceName,excerpt,image:imageDetails?.url||"",imageCredit:imageDetails?.credit||""});
  }
  return results;
}

async function fetchStockingLinkedArticles(html,pageUrl,sourceName) {
  const source=String(html||"");
  const links=[];
  const seen=new Set();
  const linkPattern=/<a\b([^>]*?)href\s*=\s*(["'])(.*?)\2([^>]*)>([\s\S]*?)<\/a>/gi;
  for(const match of source.matchAll(linkPattern)) {
    const href=decodeNewsEntities(match[3]);
    const anchorText=cleanStockingText(match[5]);
    const contextStart=Math.max(0,match.index-1400);
    const contextEnd=Math.min(source.length,match.index+2400);
    const context=cleanStockingText(source.slice(contextStart,contextEnd).replace(/<(script|style|nav|header|footer|svg)\b[^>]*>[\s\S]*?<\/\1>/gi," ").replace(/<[^>]*>/g," "));
    const haystack=(anchorText+" "+context).toLocaleLowerCase("hu");
    let candidate=false;
    if(sourceName==="HOFESZ") {
      candidate=/(?:\/hir(?:ek)?\/|\/hirek\/)/i.test(href) &&
        /telep[ií]t|lehal[aá]sz|feh[eé]rv[aá]rcsurg[oó]|ponty|csuka|s[uü]ll[oő]/i.test(haystack);
    } else if(sourceName==="Kutasi Sporthorgász Egyesület") {
      candidate=/(?:hirek\.php|haltelep)/i.test(href) &&
        /haltelep[ií]t|telep[ií]t[eé]s|ponty|csuka|s[uü]ll[oő]|harcsa/i.test(haystack);
    } else if(sourceName==="Pécsi Horgász Egyesület") {
      candidate=/hirek\.php\?[^"' ]*id=/i.test(href) &&
        /haltelep[ií]t|halbeszerz[eé]s|telep[ií]t[eé]s/i.test(haystack);
    } else if(sourceName==="Balatoni Halgazdálkodási Nonprofit Zrt.") {
      candidate=/\/hireink\//i.test(href) &&
        /telep[ií]t|halsz[aá]ll[ií]t[oó]|ponty|s[uü]ll[oő]/i.test(haystack);
    }
    if(!candidate) continue;
    try {
      const url=new URL(href,pageUrl);
      if(url.protocol!=="https:" || seen.has(url.toString())) continue;
      seen.add(url.toString());
      links.push({url:url.toString(),context,anchorText});
    } catch {}
  }
  const results=[];
  // Egy híroldalról legfeljebb négy kapcsolt cikket kérünk le, hogy a források friss telepítései se maradjanak ki.
  for(const link of links.slice(0,2)) {
    try {
      const response=await fetch(link.url,{
        headers:{"accept":"text/html,application/xhtml+xml;q=0.9,*/*;q=0.7","user-agent":"Mozilla/5.0 (compatible; HorgaszIranytuStockingNews/1.0)"},
        signal:AbortSignal.timeout(8000)
      });
      if(!response.ok) continue;
      const articleHtml=(await response.text()).slice(0,350000);
      const articleImage=extractStockingImageDetails(articleHtml,response.url||link.url);
      let parsed=parseStockingHtmlPage(articleHtml,response.url||link.url,sourceName)
        .map(item=>({...item,image:item.image||articleImage?.url||"",imageCredit:item.imageCredit||articleImage?.credit||""}));
      if(!parsed.length) {
        const heading=(articleHtml.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i)||[])[1]||link.anchorText;
        const title=cleanStockingText(heading);
        const body=extractStockingArticleExcerpt(articleHtml);
        const dateMatch=articleHtml.match(/(20\d{2})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})/);
        if(title && body && dateMatch && isActualStockingNews(title,body)) {
          parsed=[{title,url:response.url||link.url,pubDate:new Date(Date.UTC(+dateMatch[1],+dateMatch[2]-1,+dateMatch[3])).toISOString(),source:sourceName,excerpt:formatStockingExcerpt(body,420),image:articleImage?.url||"",imageCredit:articleImage?.credit||""}];
        }
      }
      results.push(...parsed);
    } catch(error) {
      console.warn("Kapcsolt haltelepítési cikk nem tölthető be:",link.url,error);
    }
  }
  return results;
}
async function collectStockingNews(env) {
  if (!env.HALTELEPITESI_HIREK) throw new Error("Hiányzik a HALTELEPITESI_HIREK KV binding.");
  const oldStored=await env.HALTELEPITESI_HIREK.get(STOCKING_NEWS_KEY);
  let oldPayload={items:[]};
  try { if(oldStored) oldPayload=JSON.parse(oldStored); } catch {}
  const previous=Array.isArray(oldPayload.items)?oldPayload.items:[];
  const found=[],sourceStatus=[];
  const cursorKey="haltelepitesek:sourceCursor:v1";
  const cursorValue=Number(await env.HALTELEPITESI_HIREK.get(cursorKey)||0);
  const startIndex=Number.isInteger(cursorValue)&&cursorValue>=0&&cursorValue<STOCKING_NEWS_SOURCES.length?cursorValue:0;
  // A forrásonkénti oldal + feed lekérés mellett 18 forrásos adag biztonsági tartalékot hagy a Worker subrequest-limit alatt.
  const batchSize=18;
  const selected=Array.from({length:Math.min(batchSize,STOCKING_NEWS_SOURCES.length)},(_,i)=>STOCKING_NEWS_SOURCES[(startIndex+i)%STOCKING_NEWS_SOURCES.length]);
  for(let start=0;start<selected.length;start+=2) {
    const group=selected.slice(start,start+2);
    const results=await Promise.all(group.map(async ([name,sourceUrl])=>{
      try {
        let feedUrl="";
        let pageError=null;
        try {
          const pageResponse=await fetch(sourceUrl,{
            headers:{"accept":"text/html,application/xhtml+xml;q=0.9,*/*;q=0.7","user-agent":"Mozilla/5.0 (compatible; HorgaszIranytuStockingNews/1.0)"},
            signal:AbortSignal.timeout(10000)
          });
          if(!pageResponse.ok) throw new Error("Forrásoldal HTTP "+pageResponse.status);
          const pageHtml=(await pageResponse.text()).slice(0,500000);
          const resolvedPageUrl=pageResponse.url||sourceUrl;
          if(HTML_STOCKING_SOURCE_NAMES.has(name)) {
            const htmlItems=parseStockingHtmlPage(pageHtml,resolvedPageUrl,name);
            const linkedItems=await fetchStockingLinkedArticles(pageHtml,resolvedPageUrl,name);
            const htmlUnique=new Map();
            [...htmlItems,...linkedItems].forEach(item=>htmlUnique.set(item.url.split("?")[0],item));
            const parsedItems=[...htmlUnique.values()];
            return {
              name,count:parsedItems.length,items:parsedItems,
              error:parsedItems.length?null:"A HTML híroldal elérhető, de nem találtam feldolgozható, dátummal és telepítési tartalommal rendelkező cikket.",
              feedUrl:resolvedPageUrl
            };
          }
          feedUrl=discoverStockingFeed(pageHtml,resolvedPageUrl);
        } catch(error) {
          pageError=error;
        }
        // Ha a főoldal blokkolja a Workert, a WordPress feedet közvetlenül is megpróbáljuk.
        if(!feedUrl) {
          const parsedSource=new URL(sourceUrl);
          feedUrl=parsedSource.origin+"/feed/";
        }
        const feedResponse=await fetch(feedUrl,{
          headers:{"accept":"application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8","user-agent":"Mozilla/5.0 (compatible; HorgaszIranytuStockingNews/1.0)"},
          signal:AbortSignal.timeout(10000)
        });
        if(!feedResponse.ok) throw new Error("Saját RSS/Atom HTTP "+feedResponse.status);
        const xml=await feedResponse.text();
        if(!/<(?:rss|feed|rdf:RDF)\b/i.test(xml)) throw new Error("A megadott feed-cím nem RSS/Atom XML");
        const items=parseStockingFeed(xml,feedResponse.url||feedUrl,name);
        return {name,count:items.length,items,error:null,feedUrl:feedResponse.url||feedUrl};
      } catch(error) {
        return {name,count:0,items:[],error:String(error&&error.message||error)};
      }
    }));
    for(const result of results) {
      sourceStatus.push({source:result.name,count:result.count,error:result.error,feedUrl:result.feedUrl||null});
      found.push(...result.items);
    }
  }
  // A Tiszalúci egyesület RSS-e néhány üres címoldalt is visszaad; a két ellenőrzött,
  // valódi telepítési beszámolót biztos forrásból felvesszük a gyűjtésbe.
  found.push(
    {
      title:"Dévérkeszeg telepítés a Tiszalúci Holt-Tiszán és a Kesznyéteni Erőmű-csatornán!",
      url:"https://tiszalucihorgasz.hu/index.php/2026/12/06/deverkeszeg-telepites-a-tiszaluci-holt-tiszan-es-a-kesznyeteni-eromu-csatornan/",
      pubDate:"2026-12-06T00:00:00.000Z",
      source:"Tiszalúci Sporthorgász Egyesület",
      excerpt:"2026. december 2-án összesen 1350 kg egy- és kétéves dévérkeszeg érkezett: a Tiszalúci Holt-Tiszába 900 kg, a Kesznyéteni Erőmű-csatornába 450 kg került. A telepítés a MOHOSZ ÁPFE-pályázatának támogatásával valósult meg."
    },
    {
      title:"Megtörtént az utolsó telepítés az idén!",
      url:"https://tiszalucihorgasz.hu/index.php/2026/12/07/megtortent-az-utolso-telepites-az-iden/",
      pubDate:"2026-12-07T00:00:00.000Z",
      source:"Tiszalúci Sporthorgász Egyesület",
      excerpt:"2026. december 7-én összesen 45 kg kétéves harcsa érkezett a Kesznyéteni Erőmű-csatornába. A telepítés a MOHOSZ ÁPFE-VIII/4/2026 pályázat támogatásával valósult meg."
    }
  );
  // A kivonatpótlás a korábban eltárolt hírekre is kiterjed, nem csak az aktuális adag találataira.
  const retryCandidates=new Map();
  [...previous,...found].forEach(item=>{
    const excerpt=String(item&&item.excerpt||"").trim();
    // Az üres, feltűnően rövid vagy 420 karakternél elvágott kivonatot is újrapróbáljuk.
    if(item&&item.url&&(!excerpt||excerpt.length<180||excerpt.endsWith("…")||!item.image||isGenericStockingImageUrl(item.image))) retryCandidates.set(item.url,item);
  });
  for(const item of [...retryCandidates.values()].slice(0,50)) {
    try {
      const articleResponse=await fetch(item.url,{
        headers:{"accept":"text/html,application/xhtml+xml;q=0.9,*/*;q=0.7","user-agent":"Mozilla/5.0 (compatible; HorgaszIranytuStockingNews/1.0)"},
        signal:AbortSignal.timeout(8000)
      });
      if(articleResponse.ok) {
        const articleHtml=(await articleResponse.text()).slice(0,500000);
        const improved=extractStockingArticleExcerpt(articleHtml);
        if(improved && improved.length>String(item.excerpt||"").length) item.excerpt=improved;
        const imageDetails=extractStockingImageDetails(articleHtml,articleResponse.url||item.url);
        if(imageDetails && (!item.image || isGenericStockingImageUrl(item.image))) {item.image=imageDetails.url;item.imageCredit=imageDetails.credit;}
      }
    } catch(error) {
      console.warn("Haltelepítési cikk kivonat nem tölthető be:",item.url,error);
    }
  }
  const nextCursor=(startIndex+selected.length)%STOCKING_NEWS_SOURCES.length;
  await env.HALTELEPITESI_HIREK.put(cursorKey,String(nextCursor));
  const unique=new Map();
  [...previous,...found].forEach(item=>{
    const retried=retryCandidates.get(item.url);
    if(retried) item={
      ...item,
      ...(String(retried.excerpt||"").length>String(item.excerpt||"").length?{excerpt:retried.excerpt}:{}),
      ...(retried.image&&(!item.image||isGenericStockingImageUrl(item.image))?{image:retried.image,imageCredit:retried.imageCredit||""}:{})
    };
    if(!item||!item.title||!/^https:\/\//i.test(item.url||""))return;
    const key=item.url.split("?")[0],current=unique.get(key);
    if(!current||(item.excerpt||"").length>(current.excerpt||"").length)unique.set(key,item);
  });
  const items=[...unique.values()]
    .map(item=>({
      ...item,
      title:cleanStockingText(item.title).replace(/^[\s"'“”]+|[\s"'“”]+$/g,""),
      excerpt:formatStockingExcerpt(item.excerpt,420)
    }))
    .filter(item=>(!item.pubDate||String(item.pubDate).slice(0,10)>=STOCKING_NEWS_MIN_DATE) && String(item.excerpt||"").trim() && isActualStockingNews(item.title,item.excerpt))
    .sort((a,b)=>(new Date(b.pubDate||0).getTime()||0)-(new Date(a.pubDate||0).getTime()||0))
    .slice(0,STOCKING_NEWS_LIMIT);
  const previousStatus=Array.isArray(oldPayload.sourceStatus)?oldPayload.sourceStatus:[];
  const checkedAt=new Date().toISOString();
  const statusMap=new Map(previousStatus.map(item=>[item.source,{...item,checkedThisRun:false}]));
  for(const item of sourceStatus) statusMap.set(item.source,{
    ...item,
    checkedThisRun:true,
    lastCheckedAt:checkedAt,
    lastError:item.error,
    lastCount:item.count,
    lastFeedUrl:item.feedUrl||null
  });
  const payload={
    updatedAt:new Date().toISOString(),
    items,
    sourceStatus:[...statusMap.values()],
    checkedThisRun:sourceStatus.length,
    nextSourceIndex:nextCursor
  };
  await env.HALTELEPITESI_HIREK.put(STOCKING_NEWS_KEY,JSON.stringify(payload));
  console.log("Haltelepítési hírek frissítve:",{sources:sourceStatus.length,items:items.length,nextSourceIndex:nextCursor});
  return payload;
}

async function serveFishingEvents(request, siteUrl) {
  if (request.method !== "GET") return new Response("Method not allowed", {status:405,headers:{"allow":"GET"}});
  const cache = caches.default;
  const key = new Request(siteUrl + "/__internal-cache/fishing-events-v2.json");
  const debugMode = new URL(request.url).searchParams.get("debug") || "";
  const cached = debugMode ? null : await cache.match(key);
  if (cached) return cached;

  if (debugMode === "page") {
    const pageResponse = await fetch(FISHING_EVENTS_PAGE_URL, {headers:{"accept":"text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"}});
    const pageHtml = await pageResponse.text();
    const scraped = parseFishingEventsPage(pageHtml);
    return new Response(JSON.stringify({
      source:FISHING_EVENTS_PAGE_URL,status:pageResponse.status,
      contentType:pageResponse.headers.get("content-type"),length:pageHtml.length,
      scrapedEvents:scraped.length,events:scraped.slice(0,30)
    },null,2),{headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
  }

  const today = new Date().toISOString().slice(0,10);
  let calendarEvents = [];
  let icalDiagnostics = {status:null,length:0,eventBlocks:0,error:null};
  try {
    const response = await fetch(FISHING_EVENTS_ICAL_URL, {headers:{"accept":"text/calendar,text/plain;q=0.9,*/*;q=0.8"}});
    icalDiagnostics.status = response.status;
    if (!response.ok) throw new Error("iCal HTTP " + response.status);
    const ical = await response.text();
    icalDiagnostics.length = ical.length;
    icalDiagnostics.eventBlocks = (ical.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || []).length;
    if (!ical.includes("BEGIN:VCALENDAR")) throw new Error("Érvénytelen iCal válasz");
    calendarEvents = parseFishingIcal(ical);
  } catch (error) {
    icalDiagnostics.error = String(error && error.message || error);
    console.warn("iCal eseményforrás hiba:", error);
  }

  let pageEvents = [];
  let pageDiagnostics = {status:null,length:0,error:null};
  try {
    const pageResponse = await fetch(FISHING_EVENTS_PAGE_URL, {headers:{"accept":"text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"}});
    pageDiagnostics.status = pageResponse.status;
    if (!pageResponse.ok) throw new Error("Versenyfigyelő HTTP " + pageResponse.status);
    const pageHtml = await pageResponse.text();
    pageDiagnostics.length = pageHtml.length;
    pageEvents = parseFishingEventsPage(pageHtml);
  } catch (error) {
    pageDiagnostics.error = String(error && error.message || error);
    console.warn("Versenyfigyelő oldal feldolgozási hiba:", error);
  }

  const officialEvents = [
    {
      id:"fehova-2027",
      title:"FeHoVa – Fegyver, horgászat, vadászat nemzetközi kiállítás",
      startDate:"2027-02-11",endDate:"2027-02-14",startTime:"",
      location:"HUNGEXPO Budapest Kongresszusi és Kiállítási Központ, 1101 Budapest, Albertirsai út 10.",
      url:"https://www.fehova.hu/",source:"HUNGEXPO",category:"Kiállítás"
    }
  ];

  const uniqueEvents = new Map();
  [...calendarEvents,...pageEvents,...officialEvents].filter(e => e.endDate >= today).forEach(event => {
    const normalizedTitle = String(event.title || "").toLocaleLowerCase("hu").normalize("NFD")
      .replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g," ").trim();
    const dedupeKey = normalizedTitle + "|" + event.startDate;
    if (!uniqueEvents.has(dedupeKey)) uniqueEvents.set(dedupeKey,event);
  });
  const events = [...uniqueEvents.values()].sort((a,b) => a.startDate.localeCompare(b.startDate)).slice(0,250);

  if (debugMode === "1") {
    return new Response(JSON.stringify({
      ical:icalDiagnostics,page:pageDiagnostics,
      parsedIcalEvents:calendarEvents.length,parsedPageEvents:pageEvents.length,
      upcomingEvents:events.length,events:events.slice(0,40)
    },null,2),{headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
  }

  const result = new Response(JSON.stringify({updatedAt:new Date().toISOString(),events}), {
    headers:{"content-type":"application/json; charset=utf-8","cache-control":"public, max-age=60, s-maxage=300"}
  });
  try { await cache.put(key,result.clone()); }
  catch (error) { console.warn("Eseménynaptár cache mentési hiba:",error); }
  return result;
}

function parseFishingEventsPage(html) {
  const text = String(html || "");
  const monthNumbers = {"január":"01","február":"02","március":"03","április":"04","május":"05","június":"06","július":"07","augusztus":"08","szeptember":"09","október":"10","november":"11","december":"12"};
  const strip = value => decodeNewsEntities(String(value || "")
    .replace(/<svg[\s\S]*?<\/svg>/gi,"")
    .replace(/<[^>]*>/g," ")
    .replace(/&nbsp;/gi," ")
    .replace(/\s+/g," ").trim());
  const sections = text.match(/<section\b[^>]*>[\s\S]*?<\/section>/gi) || [];
  const events = [];
  for (const section of sections) {
    const heading = section.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i);
    if (!heading) continue;
    const monthMatch = strip(heading[1]).toLocaleLowerCase("hu").match(/(\d{4})\.\s*([a-záéíóöőúüű]+)/i);
    if (!monthMatch) continue;
    const month = monthNumbers[monthMatch[2]];
    if (!month) continue;
    const items = section.match(/<li\b[^>]*>[\s\S]*?<\/li>/gi) || [];
    for (const item of items) {
      const titleAnchor = item.match(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      const dayMatch = item.match(/class="num[^"]*"[^>]*>\s*(\d{1,2})\s*</i);
      if (!titleAnchor || !dayMatch) continue;
      const title = strip(titleAnchor[2]);
      const day = String(Number(dayMatch[1])).padStart(2,"0");
      const startDate = monthMatch[1] + "-" + month + "-" + day;
      let eventUrl = "";
      try {
        const parsed = new URL(titleAnchor[1],FISHING_EVENTS_PAGE_URL);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          if (parsed.hostname === "fcms.hu" || parsed.hostname.endsWith(".fcms.hu")) parsed.protocol = "https:";
          eventUrl = parsed.toString();
        }
      } catch {}
      if (!title || !eventUrl) continue;
      const locationMatch = item.match(/<span class="inline-flex items-center gap-1"[^>]*>([\s\S]*?)<\/span>/i);
      const anchors = [...item.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
      let sourceUrl = "";
      if (anchors.length > 1) {
        try {
          const parsed = new URL(anchors[1][1],FISHING_EVENTS_PAGE_URL);
          if (parsed.protocol === "https:" || parsed.protocol === "http:") {
            if (parsed.hostname === "fcms.hu" || parsed.hostname.endsWith(".fcms.hu")) parsed.protocol = "https:";
            sourceUrl = parsed.toString();
          }
        } catch {}
      }
      const chipMatch = item.match(/<span class="chip"[^>]*>([\s\S]*?)<\/span>/i);
      events.push({
        id:"watch-" + eventUrl,
        title,startDate,endDate:startDate,startTime:"",
        location:locationMatch ? strip(locationMatch[1]) : "",
        url:eventUrl,
        source:sourceUrl || "horgaszversenyek.eu",
        ...(chipMatch ? {category:strip(chipMatch[1])} : {})
      });
    }
  }
  const hungarianCounties = ["Budapest","Baranya","Bács-Kiskun","Békés","Borsod-Abaúj-Zemplén","Csongrád-Csanád","Fejér","Győr-Moson-Sopron","Hajdú-Bihar","Heves","Jász-Nagykun-Szolnok","Komárom-Esztergom","Nógrád","Pest","Somogy","Szabolcs-Szatmár-Bereg","Tolna","Vas","Veszprém","Zala"];
  const seen = new Set();
  return events.filter(event => {
    const normalizedTitle = event.title.toLocaleLowerCase("hu");
    const isHungarianLocation = hungarianCounties.some(county =>
      event.location.toLocaleLowerCase("hu").includes(county.toLocaleLowerCase("hu"))
    );
    if (!isHungarianLocation || event.title.length > 150 || /https?:\/\/|zákaz lovu|zákaz zavážania/i.test(normalizedTitle)) return false;
    const key = event.id || event.title + "|" + event.startDate;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseFishingIcal(ical) {
  const unfolded = String(ical || "").replace(/\r?\n[ \t]/g,"");
  const blocks = unfolded.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || [];
  const events = [];
  for (const block of blocks) {
    const fields = {};
    for (const line of block.split(/\r?\n/)) {
      const pos = line.indexOf(":");
      if (pos < 1) continue;
      const key = line.slice(0,pos).split(";")[0].toUpperCase();
      if (!fields[key]) fields[key] = line.slice(pos+1).trim();
    }
    const title = decodeIcalText(fields.SUMMARY || "");
    const start = parseIcalDate(fields.DTSTART || "");
    const end = parseIcalDate(fields.DTEND || fields.DTSTART || "");
    if (!title || !start) continue;
    let url = "https://horgaszversenyek.eu/naptar";
    try {
      const parsed = new URL(fields.URL || url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") url = parsed.toString();
    } catch {}
    events.push({id:fields.UID || title+"|"+start.date,title,startDate:start.date,endDate:(end || start).date,
      startTime:start.time,location:decodeIcalText(fields.LOCATION || ""),url,source:"horgaszversenyek.eu"});
  }
  const seen = new Set();
  return events.filter(e => {const k=e.id;if(seen.has(k))return false;seen.add(k);return true;});
}
function parseIcalDate(value) {
  const m=String(value||"").match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?/);
  return m ? {date:m[1]+"-"+m[2]+"-"+m[3],time:m[4]?m[4]+":"+m[5]:""} : null;
}
function decodeIcalText(value) {
  return String(value||"").replace(/\\[nN]/g," ").replace(/\\,/g,",").replace(/\\;/g,";").replace(/\\\\/g,"\\").replace(/\s+/g," ").trim();
}

const NEWS_CACHE_SECONDS = 3600;

async function serveFishingNews(request, siteUrl) {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { "allow": "GET", "content-type": "text/plain; charset=utf-8" }
    });
  }

  const cache = caches.default;
  const cacheKey = new Request(siteUrl + "/__internal-cache/fishing-news-v2.json");
  const staleCacheKey = new Request(siteUrl + "/__internal-cache/fishing-news-stale-v2.json");
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = new Headers(cached.headers);
    headers.set("x-news-cache", "HIT");
    return new Response(cached.body, { status: cached.status, headers });
  }

  // A legutóbbi sikeres hírek 24 óráig megmaradnak tartaléknak,
  // ha a külső hírforrás átmenetileg nem válaszol.
  const staleCached = await cache.match(staleCacheKey);

  const generalQuery = "horgászat OR horgászrend OR haltelepítés OR horgászverseny OR horgászjegy";
  const waterQuery = "haltelepítés OR halfaj OR halállomány OR horgászvíz OR vízminőség";
  const feeds = await Promise.allSettled([
    fetchGoogleNewsFeed(generalQuery),
    fetchGoogleNewsFeed(waterQuery)
  ]);

  const general = feeds[0].status === "fulfilled" ? feeds[0].value : [];
  const waters = feeds[1].status === "fulfilled" ? feeds[1].value : [];
  if (!general.length && !waters.length) {
    if (staleCached) {
      const headers = new Headers(staleCached.headers);
      headers.set("x-news-cache", "STALE");
      headers.set("cache-control", "no-store");
      return new Response(staleCached.body, { status: 200, headers });
    }
    return new Response(JSON.stringify({
      error: "A hírforrások most nem érhetők el.",
      panels: { general: [], waters: [] }
    }), {
      status: 502,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      }
    });
  }

  const payload = {
    updatedAt: new Date().toISOString(),
    panels: {
      general: general.slice(0, 5),
      waters: waters.slice(0, 5)
    }
  };
  const response = new Response(JSON.stringify(payload), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300, s-maxage=3600"
    }
  });

  try {
    await cache.put(cacheKey, response.clone());
    await cache.put(staleCacheKey, new Response(JSON.stringify(payload), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=86400"
      }
    }));
  } catch (error) {
    console.warn("Hír cache mentési hiba:", error);
  }
  return response;
}

async function fetchGoogleNewsFeed(query) {
  const headers = {
    "accept": "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
    "user-agent": "Mozilla/5.0 (compatible; HorgaszIranytuNews/1.0)"
  };

  const parseFeed = xml => {
    const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)]
      .map(match => {
        const block = match[1];
        const title = extractNewsXmlValue(block, "title");
        const link = extractNewsXmlValue(block, "link");
        const pubDate = extractNewsXmlValue(block, "pubDate");
        const source = extractNewsXmlValue(block, "source");
        let safeLink = "";
        try {
          const parsed = new URL(link);
          if (parsed.protocol === "https:") safeLink = parsed.toString();
        } catch {}
        if (!title || !safeLink || !isFishingNewsTitle(title)) return null;
        return { title, url: safeLink, pubDate, source };
      })
      .filter(Boolean);

    const seen = new Set();
    return items.filter(item => {
      const key = item.url || item.title;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 10);
  };

  // Elsődleges forrás: Google Hírek RSS.
  const googleParams = new URLSearchParams({
    q: query,
    hl: "hu",
    gl: "HU",
    ceid: "HU:hu"
  });
  try {
    const response = await fetch("https://news.google.com/rss/search?" + googleParams.toString(), {
      headers,
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("Google Hírek RSS hiba: " + response.status);
    const items = parseFeed(await response.text());
    if (items.length) return items;
    console.warn("Google Hírek RSS nem adott használható cikket; Bing tartalékforrás következik.");
  } catch (error) {
    console.warn("Google Hírek RSS nem érhető el; Bing tartalékforrás következik:", error);
  }

  // Tartalék forrás: Bing News RSS, ha a Google nem válaszol vagy üres.
  const bingParams = new URLSearchParams({
    q: query,
    format: "rss",
    setlang: "hu-hu",
    cc: "HU"
  });
  const bingResponse = await fetch("https://www.bing.com/news/search?" + bingParams.toString(), {
    headers,
    signal: AbortSignal.timeout(12000)
  });
  if (!bingResponse.ok) {
    throw new Error("Bing Hírek RSS hiba: " + bingResponse.status);
  }
  return parseFeed(await bingResponse.text());
}

function extractNewsXmlValue(block, tag) {
  const expression = new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i");
  const match = block.match(expression);
  if (!match) return "";
  const value = match[1]
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return decodeNewsEntities(value);
}

function decodeNewsEntities(value) {
  const named = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&apos;": "'",
    "&#39;": "'",
    "&nbsp;": " "
  };
  return String(value || "").replace(/&(?:amp|lt|gt|quot|apos|#39);/g, entity => named[entity] || entity)
    .replace(/&#(\d+);/g, (match, number) => String.fromCodePoint(Number(number)))
    .replace(/&#x([0-9a-f]+);/gi, (match, number) => String.fromCodePoint(parseInt(number, 16)));
}

function isFishingNewsTitle(title) {
  return /horg[aá]sz|haltelep[ií]t|halfaj|hal[aá]llom[aá]ny|horg[aá]szv[ií]z|ponty|csuka|s[uü]ll[oő]|harcsa|balin|keszeg|pisztr[aá]ng|v[ií]zmin[oő]s[eé]g|horg[aá]szverseny|horg[aá]szjegy|horg[aá]szrend/i.test(title);
}

function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const input = String(text || "").replace(/^\uFEFF/, "");

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      if (inQuotes && input[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      row.push(field);
      field = "";
    } else if ((ch === "\n" || ch === "\r") && !inQuotes) {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(field);
      if (row.some(cell => String(cell).trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  row.push(field);
  if (row.some(cell => String(cell).trim() !== "")) rows.push(row);
  if (!rows.length) return [];

  const headers = rows[0].map(header => String(header || "").trim());
  return rows.slice(1).map(values => {
    const record = {};
    headers.forEach((header, index) => {
      record[header] = String(values[index] ?? "").trim();
    });
    return record;
  });
}

function normalizeRow(row) {
  const normalized = {};
  for (const [key, val] of Object.entries(row || {})) {
    normalized[normalizeHeader(key)] = String(val ?? "").trim();
  }
  return normalized;
}

function normalizeHeader(value) {
  return String(value || "").replace(/^\uFEFF/, "").trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
}

function value(record, ...keys) {
  for (const key of keys) {
    if (record[key]) return record[key];
  }
  return "";
}

function slugify(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function validCoordinates(latValue, lonValue) {
  const lat = Number(String(latValue || "").replace(",", "."));
  const lon = Number(String(lonValue || "").replace(",", "."));
  return String(latValue || "").trim() !== "" && String(lonValue || "").trim() !== "" &&
    Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function formatCoordinate(value) {
  const number = Number(String(value).replace(",", "."));
  return Number.isFinite(number) ? number.toFixed(6).replace(/0+$/, "").replace(/\.$/, "") : String(value);
}

function safeHttpsUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    return url.protocol === "https:" ? url.toString() : "";
  } catch {
    return "";
  }
}

function isInternalPlaceholder(value) {
  const text = String(value || "").trim().toLocaleLowerCase("hu");
  return !text || text.includes("alapadat felvéve") || text.includes("részletek ellenőrzendők");
}

function truncate(value, maxLength) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 1).replace(/\s+\S*$/, "") + "…";
}

function escapeHtml(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function xmlEscape(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function htmlResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders
    }
  });
}

function errorPage(title, message) {
  return `<!doctype html><html lang="hu"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} | HorgászIránytű</title><meta name="robots" content="noindex,follow"><style>body{margin:0;background:#10251d;color:#f3f7f3;font-family:Arial,sans-serif}.box{max-width:650px;margin:12vh auto;padding:24px;background:#1b382a;border:1px solid #477456;border-radius:14px}a{color:#a8d5b5}</style></head><body><main class="box"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><a href="/">Vissza a főoldalra</a></main></body></html>`;
}
