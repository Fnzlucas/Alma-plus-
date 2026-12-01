/*
 * free-maps.js — remplace Google Maps par des services gratuits, sans clé ni carte bancaire.
 *
 * Expose le même objet `google.maps` (et `markerClusterer`) que le reste du dashboard utilise,
 * pour ne rien changer ailleurs :
 *   - Carte et marqueurs : Leaflet + tuiles OpenStreetMap (vue satellite : Esri World Imagery)
 *   - Géocodage des villes : API Adresse de l'État (api-adresse.data.gouv.fr)
 *   - Recherche d'établissements : API Recherche d'entreprises de l'État (recherche-entreprises.api.gouv.fr)
 *   - Téléphone / site web : OpenStreetMap via Overpass, quand c'est renseigné
 *
 * Pas de notes ni d'avis Google : rating et user_ratings_total restent vides.
 */
(function () {
  'use strict';

  // ─── utilitaires ─────────────────────────────────────────────────────────
  const norm = (s) => (s || '').toString().toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

  async function getJSON(url, opts) {
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  // ─── LatLng / bounds / géométrie ─────────────────────────────────────────
  class LatLng {
    constructor(lat, lng) {
      if (lat && typeof lat === 'object') { lng = typeof lat.lng === 'function' ? lat.lng() : lat.lng; lat = typeof lat.lat === 'function' ? lat.lat() : lat.lat; }
      this._lat = +lat; this._lng = +lng;
    }
    lat() { return this._lat; }
    lng() { return this._lng; }
    toJSON() { return { lat: this._lat, lng: this._lng }; }
    toString() { return '(' + this._lat + ', ' + this._lng + ')'; }
  }
  const toLL = (p) => (p instanceof LatLng ? p : new LatLng(p));

  class LatLngBounds {
    constructor() { this.pts = []; }
    extend(p) { if (p) this.pts.push(toLL(p)); return this; }
    isEmpty() { return !this.pts.length; }
    getCenter() {
      if (!this.pts.length) return new LatLng(46.6, 2.4);
      const la = this.pts.reduce((a, p) => a + p.lat(), 0) / this.pts.length;
      const ln = this.pts.reduce((a, p) => a + p.lng(), 0) / this.pts.length;
      return new LatLng(la, ln);
    }
    _leaflet() { return L.latLngBounds(this.pts.map((p) => [p.lat(), p.lng()])); }
  }

  function distance(a, b) {
    a = toLL(a); b = toLL(b);
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat() - a.lat()) * rad, dLng = (b.lng() - a.lng()) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat() * rad) * Math.cos(b.lat() * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  // ─── carte (Leaflet) ─────────────────────────────────────────────────────
  const TILES = {
    roadmap: () => L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }),
    satellite: () => L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: '© Esri' }),
  };

  class GMap {
    constructor(el, opts) {
      opts = opts || {};
      const c = toLL(opts.center || { lat: 46.6, lng: 2.4 });
      this._l = L.map(el, { zoomControl: true, attributionControl: true }).setView([c.lat(), c.lng()], opts.zoom || 6);
      this._type = null;
      this.setMapTypeId(opts.mapTypeId || 'roadmap');
      setTimeout(() => this._l.invalidateSize(), 50);
      setTimeout(() => this._l.invalidateSize(), 400);
    }
    setMapTypeId(t) {
      const kind = (t === 'satellite' || t === 'hybrid') ? 'satellite' : 'roadmap';
      if (this._type === kind) return;
      if (this._tiles) this._l.removeLayer(this._tiles);
      this._tiles = TILES[kind]().addTo(this._l); this._type = kind;
    }
    setCenter(p) { const q = toLL(p); this._l.setView([q.lat(), q.lng()], this._l.getZoom()); }
    panTo(p) { const q = toLL(p); this._l.panTo([q.lat(), q.lng()]); }
    getCenter() { const c = this._l.getCenter(); return new LatLng(c.lat, c.lng); }
    setZoom(z) { this._l.setZoom(z); }
    getZoom() { return this._l.getZoom(); }
    fitBounds(b) {
      if (!b || b.isEmpty()) return;
      this._l.invalidateSize();
      if (b.pts.length === 1) this._l.setView([b.pts[0].lat(), b.pts[0].lng()], 15);
      else this._l.fitBounds(b._leaflet(), { padding: [30, 30] });
    }
    addListener(ev, fn) { this._l.on(ev === 'idle' ? 'moveend' : ev, fn); return { remove: () => this._l.off(ev, fn) }; }
  }

  function makeIcon(icon) {
    if (!icon) return new L.Icon.Default();
    if (typeof icon === 'string') return L.icon({ iconUrl: icon, iconSize: [32, 32], iconAnchor: [16, 32] });
    if (icon.path === 'CIRCLE') {
      const r = (icon.scale || 6), d = r * 2;
      const html = '<span style="display:block;width:' + d + 'px;height:' + d + 'px;border-radius:50%;background:' + (icon.fillColor || '#0055D4') +
        ';opacity:' + (icon.fillOpacity == null ? 1 : icon.fillOpacity) + ';border:' + (icon.strokeWeight || 1) + 'px solid ' + (icon.strokeColor || '#fff') + '"></span>';
      return L.divIcon({ html, className: 'fm-dot', iconSize: [d, d], iconAnchor: [r, r] });
    }
    const w = icon.scaledSize ? icon.scaledSize.width : 32, h = icon.scaledSize ? icon.scaledSize.height : 32;
    const ax = icon.anchor ? icon.anchor.x : w / 2, ay = icon.anchor ? icon.anchor.y : h;
    return L.icon({ iconUrl: icon.url, iconSize: [w, h], iconAnchor: [ax, ay], popupAnchor: [0, -ay] });
  }

  class Marker {
    constructor(o) {
      o = o || {};
      const p = toLL(o.position || { lat: 0, lng: 0 });
      this._pos = p;
      this._l = L.marker([p.lat(), p.lng()], { icon: makeIcon(o.icon), title: o.title || '' });
      this._map = null;
      if (o.map) this.setMap(o.map);
    }
    setMap(m) {
      if (this._map) this._map._l.removeLayer(this._l);
      this._map = m || null;
      if (m) this._l.addTo(m._l);
    }
    getMap() { return this._map; }
    getPosition() { return this._pos; }
    setPosition(p) { this._pos = toLL(p); this._l.setLatLng([this._pos.lat(), this._pos.lng()]); }
    setIcon(i) { this._l.setIcon(makeIcon(i)); }
    getTitle() { return this._l.options.title; }
    addListener(ev, fn) { this._l.on(ev, fn); return { remove: () => this._l.off(ev, fn) }; }
  }

  class InfoWindow {
    constructor(o) { this._content = (o && o.content) || ''; this._p = null; }
    setContent(c) { this._content = c; if (this._p) this._p.setContent(c); }
    open(map, marker) {
      if (map && !(map instanceof GMap) && map.map) { marker = map.anchor; map = map.map; }
      const pos = marker ? marker.getPosition() : map.getCenter();
      this._p = L.popup({ maxWidth: 260 }).setLatLng([pos.lat(), pos.lng()]).setContent(this._content).openOn(map._l);
    }
    close() { if (this._p) this._p.remove(); }
  }

  // ─── regroupement des marqueurs ──────────────────────────────────────────
  class MarkerClusterer {
    constructor(o) {
      this._map = o.map; this._markers = [];
      this._group = (L.markerClusterGroup ? L.markerClusterGroup() : L.layerGroup()).addTo(this._map._l);
      (o.markers || []).forEach((m) => this.addMarker(m));
    }
    addMarker(m) { if (m._map) { m._map._l.removeLayer(m._l); } m._map = null; this._group.addLayer(m._l); this._markers.push(m); }
    addMarkers(ms) { ms.forEach((m) => this.addMarker(m)); }
    clearMarkers() { this._group.clearLayers(); this._markers = []; }
    setMap(m) { if (!m) this._map._l.removeLayer(this._group); else this._group.addTo(m._l); }
  }

  // ─── géocodage (API Adresse) ─────────────────────────────────────────────
  const geoCache = new Map();
  async function geocodeCity(text) {
    const q = (text || '').replace(/,?\s*france\s*$/i, '').trim();
    if (!q) return null;
    const key = norm(q);
    if (geoCache.has(key)) return geoCache.get(key);
    let f = null;
    try {
      let d = await getJSON('https://api-adresse.data.gouv.fr/search/?type=municipality&limit=1&q=' + encodeURIComponent(q));
      f = d.features && d.features[0];
      if (!f || f.properties.score < 0.4) {
        d = await getJSON('https://api-adresse.data.gouv.fr/search/?limit=1&q=' + encodeURIComponent(q));
        f = d.features && d.features[0];
      }
    } catch (e) { f = null; }
    const out = f ? {
      label: f.properties.label, city: f.properties.city || f.properties.name, citycode: f.properties.citycode,
      postcode: f.properties.postcode, dep: (f.properties.context || '').split(',')[0].trim(),
      location: new LatLng(f.geometry.coordinates[1], f.geometry.coordinates[0]), score: f.properties.score,
    } : null;
    geoCache.set(key, out);
    return out;
  }

  class Geocoder {
    geocode(req, cb) {
      const addr = req && (req.address || '');
      const p = geocodeCity(addr).then((g) => {
        const res = g ? [{ geometry: { location: g.location }, formatted_address: g.label, place_id: 'city-' + g.citycode }] : [];
        const st = g ? 'OK' : 'ZERO_RESULTS';
        if (cb) cb(res, st);
        return { results: res };
      });
      return p;
    }
  }

  // ─── métiers → codes NAF ─────────────────────────────────────────────────
  const NAF = [
    [['plombier', 'plomberie', 'chauffagiste', 'chauffage', 'climatisation', 'clim', 'pompe a chaleur'], ['43.22A', '43.22B']],
    [['electricien', 'electricite'], ['43.21A']],
    [['macon', 'maconnerie', 'gros oeuvre'], ['43.99C', '41.20A', '41.20B']],
    [['menuisier', 'menuiserie'], ['43.32A', '16.23Z']],
    [['peintre', 'peinture', 'plaquiste', 'platrier'], ['43.34Z', '43.31Z']],
    [['carreleur', 'carrelage', 'revetement sol'], ['43.33Z']],
    [['couvreur', 'toiture', 'charpentier', 'charpente', 'zingueur'], ['43.91A', '43.91B']],
    [['serrurier', 'serrurerie', 'metallier'], ['43.32B', '25.11Z']],
    [['paysagiste', 'jardinier', 'espaces verts', 'elagage'], ['81.30Z']],
    [['piscine', 'pisciniste'], ['43.99D', '42.99Z']],
    [['renovation', 'travaux', 'batiment', 'artisan btp', 'entreprise generale'], ['43.39Z', '41.20A', '43.99C']],
    [['garage', 'garagiste', 'mecanique auto', 'mecanicien', 'carrosserie', 'carrossier'], ['45.20A', '45.20B']],
    [['concession', 'vente voiture', 'voitures occasion', 'automobile', 'auto occasion'], ['45.11Z']],
    [['restaurant', 'restauration', 'pizzeria', 'brasserie', 'traiteur'], ['56.10A', '56.10C', '56.21Z']],
    [['bar', 'cafe', 'pub'], ['56.30Z']],
    [['boulangerie', 'boulanger', 'patisserie', 'patissier'], ['10.71C', '10.71D', '47.24Z']],
    [['boucherie', 'boucher', 'charcuterie'], ['47.22Z', '10.13B']],
    [['coiffeur', 'coiffure', 'barbier'], ['96.02A']],
    [['esthetique', 'estheticienne', 'institut beaute', 'onglerie', 'beaute'], ['96.02B']],
    [['hotel', 'hotellerie', 'chambre d hote', 'gite'], ['55.10Z', '55.20Z']],
    [['immobilier', 'agence immobiliere', 'agent immobilier'], ['68.31Z']],
    [['avocat'], ['69.10Z']],
    [['comptable', 'expert comptable', 'comptabilite'], ['69.20Z']],
    [['architecte'], ['71.11Z']],
    [['dentiste', 'chirurgien dentiste'], ['86.23Z']],
    [['medecin', 'cabinet medical', 'generaliste'], ['86.21Z', '86.22C']],
    [['kine', 'kinesitherapeute', 'osteopathe', 'infirmier', 'paramedical'], ['86.90E', '86.90F', '86.90D']],
    [['pharmacie', 'pharmacien'], ['47.73Z']],
    [['veterinaire'], ['75.00Z']],
    [['fleuriste'], ['47.76Z']],
    [['opticien'], ['47.78A']],
    [['salle de sport', 'fitness', 'coach sportif', 'sport'], ['93.13Z', '85.51Z']],
    [['nettoyage', 'menage', 'proprete'], ['81.21Z', '81.22Z']],
    [['demenagement', 'demenageur'], ['49.42Z']],
    [['taxi', 'vtc'], ['49.32Z', '49.39A']],
    [['auto ecole'], ['85.53Z']],
    [['agence web', 'web', 'informatique', 'developpeur'], ['62.01Z', '62.02A', '63.12Z']],
    [['communication', 'marketing', 'publicite'], ['73.11Z', '70.21Z']],
    [['photographe'], ['74.20Z']],
    [['assurance', 'courtier'], ['66.22Z']],
    [['epicerie', 'superette', 'alimentation'], ['47.11B', '47.11C', '47.29Z']],
    [['vetement', 'pret a porter', 'boutique'], ['47.71Z']],
    [['camping'], ['55.30Z']],
    [['creche'], ['88.91A']],
  ];
  function nafFor(activity) {
    const a = ' ' + norm(activity) + ' ';
    for (const [words, codes] of NAF) {
      if (words.some((w) => a.includes(' ' + w + ' ') || a.includes(' ' + w + 's '))) return codes;
    }
    return null;
  }

  // Sépare « plombier carpentras » en { activité, ville }
  async function splitQuery(query, location) {
    const words = (query || '').trim().split(/\s+/);
    for (let n = Math.min(4, words.length - 1); n >= 1; n--) {
      const cityTxt = words.slice(words.length - n).join(' ');
      const g = await geocodeCity(cityTxt);
      if (g && g.score > 0.6 && norm(g.city).includes(norm(cityTxt).split(' ')[0])) {
        return { activity: words.slice(0, words.length - n).join(' '), geo: g };
      }
    }
    return { activity: query, geo: null, location };
  }

  // ─── téléphone / site via OpenStreetMap ─────────────────────────────────
  const osmCache = new Map(); // clé de zone → [{n, phone, website}]
  async function osmContacts(loc) {
    if (!loc) return [];
    const key = loc.lat().toFixed(2) + ',' + loc.lng().toFixed(2);
    if (osmCache.has(key)) return osmCache.get(key);
    const p = (async () => {
      const q = '[out:json][timeout:20];nwr["name"][~"^(phone|contact:phone|website|contact:website)$"~"."](around:8000,' +
        loc.lat() + ',' + loc.lng() + ');out tags center 3000;';
      const MIRRORS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
      let d = null;
      for (const m of MIRRORS) {
        const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 10000);
        try { d = await getJSON(m, { method: 'POST', body: 'data=' + encodeURIComponent(q), signal: ctrl.signal }); } catch (e) { d = null; }
        clearTimeout(to);
        if (d && d.elements) break;
      }
      if (!d || !d.elements) { osmCache.delete(key); return []; } // serveurs saturés : on réessaiera à la prochaine recherche
      try {
        return (d.elements || []).map((e) => ({
          n: norm(e.tags.name), phone: e.tags.phone || e.tags['contact:phone'] || null,
          website: e.tags.website || e.tags['contact:website'] || null,
          lat: e.lat != null ? e.lat : (e.center && e.center.lat), lon: e.lon != null ? e.lon : (e.center && e.center.lon),
        }));
      } catch (e) { return []; }
    })();
    osmCache.set(key, p);
    return p;
  }
  const STOP = new Set(['sarl', 'sas', 'sasu', 'eurl', 'sa', 'sci', 'ets', 'etablissements', 'societe', 'ste', 'le', 'la', 'les', 'de', 'du', 'des', 'et', 'chez', 'au', 'aux', 'l', 'd', 'restaurant', 'garage', 'boulangerie', 'cafe', 'bar']);
  const toks = (s) => norm(s).split(' ').filter((w) => w.length > 2 && !STOP.has(w));
  function matchContact(list, names, loc) {
    const cands = names.map(norm).filter((n) => n.length > 2);
    for (const c of cands) {
      const hit = list.find((o) => o.n === c) || list.find((o) => o.n.length > 3 && (c.includes(o.n) || o.n.includes(c)));
      if (hit) return hit;
    }
    if (!loc) return null;
    const nameToks = new Set(names.flatMap(toks));
    let best = null, bestD = Infinity;
    for (const o of list) {
      if (o.lat == null) continue;
      const dd = distance(loc, new LatLng(o.lat, o.lon));
      const shared = toks(o.n).some((w) => nameToks.has(w));
      if ((shared && dd < 300) || dd < 12) { if (dd < bestD) { best = o; bestD = dd; } }
    }
    return best;
  }

  // ─── recherche d'établissements (API Recherche d'entreprises) ────────────
  const placeStore = new Map(); // place_id → données complètes

  function cleanName(r, et) {
    const nc = et && et.nom_commercial;
    const ens = et && et.liste_enseignes && et.liste_enseignes[0];
    const raw = nc || ens || r.nom_complet || r.nom_raison_sociale || 'entreprise';
    return raw.replace(/\s*\(.*?\)\s*$/, '').trim();
  }

  async function searchCompanies(query, location) {
    const { activity, geo } = await splitQuery(query, location);
    const codes = nafFor(activity);
    const base = 'https://recherche-entreprises.api.gouv.fr/search?etat_administratif=A&per_page=25';
    let urls = [];
    if (geo) {
      if (codes) {
        urls.push(base + '&activite_principale=' + codes.join(',') + '&code_commune=' + geo.citycode);
        if (geo.dep) urls.push(base + '&activite_principale=' + codes.join(',') + '&departement=' + encodeURIComponent(geo.dep));
      }
      if (activity) urls.push(base + '&q=' + encodeURIComponent(activity) + '&code_postal=' + geo.postcode);
      if (activity && geo.dep) urls.push(base + '&q=' + encodeURIComponent(activity) + '&departement=' + encodeURIComponent(geo.dep));
    } else {
      urls.push(base + (codes ? '&activite_principale=' + codes.join(',') : '&q=' + encodeURIComponent(activity || query)));
    }

    const center = geo ? geo.location : (location ? toLL(location) : null);
    const out = [], seen = new Set();
    for (const u of urls) {
      if (out.length >= 40) break;
      for (const page of [1, 2]) {
        let d;
        try { d = await getJSON(u + '&page=' + page); } catch (e) { break; }
        for (const r of d.results || []) {
          const ets = (r.matching_etablissements && r.matching_etablissements.length ? r.matching_etablissements : [r.siege]).filter(Boolean);
          let et = ets[0];
          if (geo) et = ets.find((e) => e.commune === geo.citycode) || ets.find((e) => (e.code_postal || '').slice(0, 2) === geo.postcode.slice(0, 2)) || et;
          if (!et || !et.siret || seen.has(et.siret)) continue;
          if (et.statut_diffusion_etablissement && et.statut_diffusion_etablissement !== 'O') continue; // a demandé à ne pas être diffusé
          if (/non-diffusible/i.test(et.adresse || '')) continue;
          const lat = parseFloat(et.latitude), lng = parseFloat(et.longitude);
          const loc = isFinite(lat) && isFinite(lng) ? new LatLng(lat, lng) : null;
          if (center && loc && distance(center, loc) > 40000) continue;
          seen.add(et.siret);
          const id = 'siret-' + et.siret;
          const name = cleanName(r, et);
          const place = {
            place_id: id, id, name,
            formatted_address: (et.adresse || '').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()),
            vicinity: et.libelle_commune || '',
            geometry: { location: loc || center || new LatLng(46.6, 2.4) },
            rating: undefined, user_ratings_total: undefined, types: [et.activite_principale || ''], business_status: 'OPERATIONAL',
            _source: 'annuaire-entreprises', _siret: et.siret, _siren: r.siren, _naf: et.activite_principale,
            _date_creation: et.date_creation || r.date_creation, _dirigeants: (r.dirigeants || []).slice(0, 3).map((x) => [x.prenoms, x.nom].filter(Boolean).join(' ') || x.denomination).filter(Boolean),
            _names: [name, r.nom_complet, r.nom_raison_sociale, et.nom_commercial].filter(Boolean),
            _osmCenter: center || loc, _hasCoords: !!loc,
            url: 'https://annuaire-entreprises.data.gouv.fr/etablissement/' + et.siret,
          };
          placeStore.set(id, place);
          out.push(place);
        }
        if (!d.total_pages || page >= d.total_pages) break;
      }
    }
    if (center) out.sort((a, b) => distance(center, a.geometry.location) - distance(center, b.geometry.location));
    if (center) osmContacts(center); // précharge téléphones / sites
    return out;
  }

  class PlacesService {
    constructor() {}
    textSearch(req, cb) {
      const query = (req && (req.query || req.keyword)) || '';
      searchCompanies(query, req && req.location).then((res) => {
        cb(res.length ? res : [], res.length ? 'OK' : 'ZERO_RESULTS', { hasNextPage: false, nextPage() {} });
      }).catch(() => cb([], 'UNKNOWN_ERROR', { hasNextPage: false, nextPage() {} }));
    }
    nearbySearch(req, cb) { this.textSearch({ query: req.keyword || req.name || '', location: req.location }, cb); }
    findPlaceFromQuery(req, cb) { this.textSearch({ query: req.query }, (r, s) => cb(r.slice(0, 1), s)); }
    getDetails(req, cb) {
      const p = placeStore.get(req && req.placeId);
      if (!p) { cb(null, 'NOT_FOUND'); return; }
      osmContacts(p._osmCenter).then((list) => {
        const hit = matchContact(list, p._names, p._hasCoords ? p.geometry.location : null);
        const phone = hit && hit.phone ? hit.phone : null;
        cb(Object.assign({}, p, {
          formatted_phone_number: phone, international_phone_number: phone,
          website: hit && hit.website ? hit.website : null, reviews: [],
        }), 'OK');
      });
    }
  }

  // ─── objet google.maps de remplacement ──────────────────────────────────
  const maps = {
    Map: GMap, Marker, InfoWindow, LatLng, LatLngBounds, Geocoder,
    Size: function (w, h) { this.width = w; this.height = h; },
    Point: function (x, y) { this.x = x; this.y = y; },
    SymbolPath: { CIRCLE: 'CIRCLE' },
    GeocoderStatus: { OK: 'OK', ZERO_RESULTS: 'ZERO_RESULTS' },
    MapTypeId: { ROADMAP: 'roadmap', SATELLITE: 'satellite', HYBRID: 'hybrid' },
    event: {
      trigger(obj, ev) { if (obj && obj._l && ev === 'resize' && obj._l.invalidateSize) obj._l.invalidateSize(); },
      addListener(obj, ev, fn) { return obj && obj.addListener ? obj.addListener(ev, fn) : { remove() {} }; },
      clearListeners() {},
    },
    geometry: { spherical: { computeDistanceBetween: distance } },
    places: {
      PlacesService,
      PlacesServiceStatus: { OK: 'OK', ZERO_RESULTS: 'ZERO_RESULTS', NOT_FOUND: 'NOT_FOUND', UNKNOWN_ERROR: 'UNKNOWN_ERROR' },
    },
    importLibrary: async () => maps,
    _free: true,
  };
  window.google = window.google || {};
  window.google.maps = maps;
  window.markerClusterer = { MarkerClusterer };
  window.HuntlistFreeMaps = { searchCompanies, geocodeCity, osmContacts };
})();
