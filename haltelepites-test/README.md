# HorgászIránytű – haltelepítési kereső teszt

Ez egy különálló, kulcs nélküli teszt-Worker. A production Workerhez és a `main` branchhez nem nyúl.

## Mit csinál?
- Google News RSS és Bing News RSS keresés 5 célzott magyar kifejezéssel.
- A találatok egyszerű relevanciaszűrése és URL-alapú duplikációszűrése.
- A telepítés státuszának óvatos előzetes besorolása: `planned`, `completed`, `pending_verification`.
- JSON teszteredményt ad vissza; semmit nem publikál.

## Fontos korlátok
- Ez csak keresési prototípus. A státuszbesorolás nem tekinthető hiteles tényellenőrzésnek.
- A feedek elérhetősége, teljessége és szolgáltatói feltételei változhatnak.
- A Google News RSS feltételei korlátozzák a feed saját webhelyen történő újraközlését. Ezért a Google News találatai ebben a prototípusban csak belső tesztelésre szolgálnak; éles megjelenítés előtt a közvetlen kiadói forrás és a felhasználási feltételek ellenőrzése szükséges.
- Nincs ütemezés, adatbázis, automatikus közzététel vagy titkos kulcs.

## Külön teszt-Worker telepítése
A mappában futtatva: `wrangler deploy`. A Cloudflare Worker neve: `horgasziranytu-haltelepites-test`.
A teszt URL gyökérútvonala JSON-t ad vissza. Egyetlen kereséshez: `/?q=%22haltelepítés%22%20Magyarország`.
